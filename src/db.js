/**
 * 全量 SQLite + FTS5 长期记忆库桥接层（对接 scripts/memory-db.py 与 scripts/recall.py）
 *
 * 读写双常驻进程架构（WAL 并发无阻塞、0 冷启动）：
 *   - writer（memory-db.py --stdio）：独占写队列（ingest-msg / ingest-diary / update-msg-text）；
 *   - reader（recall.py --stdio，只读 autocommit 懒启动）：独立读队列，绝不阻塞消息写入，
 *     若遇到慢查询超时则仅熔断杀掉并自动重启 reader，不影响 writer 队列。
 *   - 两个 worker 共用同一套 reqId 强匹配 + stderr 持续排空协议，彻底杜绝管道写满死锁与回调错位。
 */
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { writeJsonAtomic } from './memory.js';
import { CODE_ROOT, getBotRuntime } from './runtime.js';

const DEFAULT_MEMORY_DB_SCRIPT = path.join(CODE_ROOT, 'scripts', 'memory-db.py');
const DEFAULT_RECALL_SCRIPT = path.join(CODE_ROOT, 'scripts', 'recall.py');
const METRICS_SCHEMA_VERSION = 1;
const METRICS_WINDOW_SIZE = 200;
const SLOW_QUERY_LIMIT = 10;

let customDbPath = '';
let writerScriptPath = DEFAULT_MEMORY_DB_SCRIPT;
let readerScriptPath = DEFAULT_RECALL_SCRIPT;
let writerTimeoutMs = 15000;
let readerTimeoutMs = 12000;
let warnHandler = (msg) => console.warn(msg);

const processStartedAt = new Date().toISOString();
let metricsPersistEnabled = false;
let metricsDebounceMs = 30000;
let metricsHeartbeatMs = 300000;
let metricsStaleAfterMs = 600000;
let slowQueryThresholdMs = 50;
let metricsDebounceTimer = null;
let metricsHeartbeatTimer = null;
let beforeExitHookBound = false;
const slowQueries = [];

/** 动态基于 getBotRuntime().dataRoot 解析 state/memory.db 路径（不受 cwd 变化影响） */
export function getMemoryDbPath() {
  return customDbPath || path.join(getBotRuntime().dataRoot, 'state', 'memory.db');
}

/** 指标快照落盘路径：严格与 getMemoryDbPath() 同目录，不依赖 cwd */
export function getMemoryMetricsPath() {
  return path.join(path.dirname(getMemoryDbPath()), 'memory-metrics.json');
}

function summarizeQueryForMetrics(op, data) {
  if (!data || typeof data !== 'object') return '';
  if (op === 'recall') {
    const parts = [];
    if (data.keyword) parts.push(`kw=${String(data.keyword)}`);
    if (data.source && data.source !== 'chat') parts.push(`src=${data.source}`);
    if (data.scope) parts.push(`scope=${data.scope}`);
    if (data.who !== null && data.who !== undefined) parts.push(`who=${data.who}`);
    if (data.since) parts.push(`since=${data.since}`);
    return parts.join(' ').slice(0, 120);
  }
  if (op === 'ingest-diary') return `day=${String(data.day || '')}`.slice(0, 120);
  if (op === 'ingest-msg' || op === 'update-msg-text') return `scope=${String(data.scope || '')}`.slice(0, 120);
  return String(op || '').slice(0, 120);
}

function recordSlowQuery({ op, ms, cold, query }) {
  slowQueries.push({
    op: String(op || ''),
    ms: Math.round(ms),
    ts: new Date().toISOString(),
    cold: Boolean(cold),
    query: String(query || '').slice(0, 120),
  });
  if (slowQueries.length > SLOW_QUERY_LIMIT) slowQueries.shift();
}

function scheduleMetricsFlush(immediate = false) {
  if (!metricsPersistEnabled) return;
  if (immediate) {
    if (metricsDebounceTimer) {
      clearTimeout(metricsDebounceTimer);
      metricsDebounceTimer = null;
    }
    flushMemoryMetricsNow();
    return;
  }
  if (metricsDebounceTimer) return;
  metricsDebounceTimer = setTimeout(() => {
    metricsDebounceTimer = null;
    flushMemoryMetricsNow();
  }, Math.max(10, metricsDebounceMs));
  metricsDebounceTimer.unref?.();
}

/** 查找 Python 可执行文件（优先使用 config.paths.pythonBin 或 PYTHON_BIN 环境变量） */
function resolvePythonBin(customBin = '') {
  if (customBin && fs.existsSync(customBin)) {
    return customBin;
  }
  if (process.env.PYTHON_BIN && fs.existsSync(process.env.PYTHON_BIN)) {
    return process.env.PYTHON_BIN;
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

let pythonBin = resolvePythonBin();

/** 创建独立常驻 --stdio 子进程控制器（带 stderr 持续排空、reqId 强匹配与超时自愈） */
function createStdioWorker({ label, getScriptPath, getTimeoutMs, killOnTimeout = false, recordSlow = false }) {
  let proc = null;
  let queue = Promise.resolve();
  let nextReqId = 1;
  const pendingById = new Map();
  let lastStderrWarnAt = 0;
  let lastProtoWarnAt = 0;
  let spawnCount = 0;
  let timeoutCount = 0;
  let totalCalls = 0;
  let coldStartMs = null;
  let lastTimeoutAt = null;
  let lastError = null;
  let nextCallIsCold = false;
  const recentLatenciesMs = [];
  const recentWarmLatenciesMs = [];
  const warmHistogram = { le10: 0, le25: 0, le50: 0, le100: 0, le250: 0, gt250: 0 };

  function addHistogram(ms) {
    if (ms <= 10) warmHistogram.le10 += 1;
    else if (ms <= 25) warmHistogram.le25 += 1;
    else if (ms <= 50) warmHistogram.le50 += 1;
    else if (ms <= 100) warmHistogram.le100 += 1;
    else if (ms <= 250) warmHistogram.le250 += 1;
    else warmHistogram.gt250 += 1;
  }

  function emitWarn(kind, msg) {
    const now = Date.now();
    if (kind === 'stderr') {
      if (now - lastStderrWarnAt < 3000) return;
      lastStderrWarnAt = now;
    } else {
      if (now - lastProtoWarnAt < 3000) return;
      lastProtoWarnAt = now;
    }
    try {
      warnHandler(msg);
    } catch {}
  }

  function start() {
    if (proc && !proc.killed) return proc;
    spawnCount += 1;
    nextCallIsCold = true;
    const dbPath = getMemoryDbPath();
    const child = spawn(pythonBin, [getScriptPath(), '--stdio'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', RECALL_DB: dbPath },
    });

    // 持续排空 stderr，防止 Windows 4~64KB 管道写满导致子进程永久阻塞死锁
    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        const text = String(chunk || '').replace(/\s+/g, ' ').trim();
        if (text) {
          emitWarn('stderr', `[${label} stderr] ${text.slice(0, 200)}`);
        }
      });
    }

    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      const trimmed = String(line || '').trim();
      if (!trimmed) return;
      let parsed = null;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        emitWarn('proto', `[${label} proto] 丢弃非 JSON stdout 行: ${trimmed.slice(0, 160)}`);
        return;
      }
      const reqId = parsed?.reqId;
      if (reqId === undefined || reqId === null || !pendingById.has(reqId)) {
        emitWarn('proto', `[${label} proto] 丢弃未匹配 reqId 的 stdout 响应: ${trimmed.slice(0, 160)}`);
        return;
      }
      const entry = pendingById.get(reqId);
      pendingById.delete(reqId);
      if (entry.timer) clearTimeout(entry.timer);
      if (entry.startedAt) {
        const elapsed = Date.now() - entry.startedAt;
        totalCalls += 1;
        recentLatenciesMs.push(elapsed);
        if (recentLatenciesMs.length > METRICS_WINDOW_SIZE) recentLatenciesMs.shift();
        if (entry.isCold) {
          coldStartMs = elapsed;
        } else {
          recentWarmLatenciesMs.push(elapsed);
          if (recentWarmLatenciesMs.length > METRICS_WINDOW_SIZE) recentWarmLatenciesMs.shift();
          addHistogram(elapsed);
        }
        if (recordSlow && elapsed > slowQueryThresholdMs) {
          recordSlowQuery({ op: entry.op, ms: elapsed, cold: entry.isCold, query: entry.query });
        }
        if (parsed && parsed.ok === false && parsed.error) {
          lastError = String(parsed.error).slice(0, 200);
        }
        scheduleMetricsFlush(false);
      }
      entry.resolve(parsed);
    });

    child.on('exit', () => {
      if (proc === child) proc = null;
      let hadInflight = false;
      for (const [id, entry] of pendingById.entries()) {
        if (entry.child !== child) continue;
        hadInflight = true;
        pendingById.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        lastError = `${label} exited`;
        entry.resolve({ ok: false, reqId: id, error: `${label} exited` });
      }
      if (hadInflight) scheduleMetricsFlush(true);
    });

    proc = child;
    if (spawnCount > 1) scheduleMetricsFlush(true);
    return child;
  }

  function send(op, data) {
    const task = () =>
      new Promise((resolve) => {
        const reqId = nextReqId++;
        try {
          const child = start();
          const isCold = nextCallIsCold;
          nextCallIsCold = false;
          const query = recordSlow ? summarizeQueryForMetrics(op, data) : '';
          const timeoutMs = Math.max(100, Number(getTimeoutMs() || 12000));
          const timer = setTimeout(() => {
            if (!pendingById.has(reqId)) return;
            pendingById.delete(reqId);
            timeoutCount += 1;
            lastTimeoutAt = new Date().toISOString();
            lastError = `${label} timeout (${timeoutMs}ms)`;
            if (recordSlow) {
              recordSlowQuery({ op, ms: timeoutMs, cold: isCold, query });
            }
            emitWarn('proto', `[${label} proto] op=${op} reqId=${reqId} 响应超时 (${timeoutMs}ms, timeouts=${timeoutCount})`);
            if (killOnTimeout && proc === child) {
              proc = null;
              try {
                child.kill('SIGKILL');
              } catch {
                try {
                  child.kill();
                } catch {}
              }
            }
            scheduleMetricsFlush(true);
            resolve({ ok: false, reqId, error: `${label} timeout` });
          }, timeoutMs);
          pendingById.set(reqId, { resolve, timer, child, startedAt: Date.now(), isCold, op, query });
          child.stdin.write(`${JSON.stringify({ reqId, op, data })}\n`);
        } catch (err) {
          pendingById.delete(reqId);
          lastError = String(err?.message || err).slice(0, 200);
          scheduleMetricsFlush(true);
          resolve({ ok: false, reqId, error: err?.message || String(err) });
        }
      });
    queue = queue.then(task, task);
    return queue;
  }

  function flush() {
    return queue.catch(() => {});
  }

  async function close() {
    await flush();
    if (proc && !proc.killed) {
      const target = proc;
      proc = null;
      try {
        target.stdin.end();
      } catch {}
      try {
        target.kill();
      } catch {}
    }
  }

  function getStats() {
    const calcPct = (arr, q) => {
      if (!arr.length) return 0;
      const sorted = [...arr].sort((a, b) => a - b);
      return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
    };
    return {
      spawns: spawnCount,
      restarts: Math.max(0, spawnCount - 1),
      timeouts: timeoutCount,
      totalCalls,
      samples: recentLatenciesMs.length,
      p50Ms: calcPct(recentLatenciesMs, 0.5),
      p95Ms: calcPct(recentLatenciesMs, 0.95),
      coldStartMs,
      warmSamples: recentWarmLatenciesMs.length,
      warmP50Ms: calcPct(recentWarmLatenciesMs, 0.5),
      warmP95Ms: calcPct(recentWarmLatenciesMs, 0.95),
      warmHistogram: { ...warmHistogram },
      lastTimeoutAt,
      lastError,
    };
  }

  return { send, flush, close, getStats };
}

const writerWorker = createStdioWorker({
  label: 'memory-db',
  getScriptPath: () => writerScriptPath,
  getTimeoutMs: () => writerTimeoutMs,
  killOnTimeout: false,
  recordSlow: false,
});

const readerWorker = createStdioWorker({
  label: 'memory-recall',
  getScriptPath: () => readerScriptPath,
  getTimeoutMs: () => readerTimeoutMs,
  killOnTimeout: true,
  recordSlow: true,
});

/** 应用来自 config.json -> paths.pythonBin 的自定义 Python 路径及可选测试注入参数 */
export function configureMemoryDb({
  pythonBin: customBin = '',
  writerScriptPath: customWriterScript = '',
  readerScriptPath: customReaderScript = '',
  dbPath = '',
  writerTimeoutMs: wTimeout = 0,
  readerTimeoutMs: rTimeout = 0,
  onWarn = null,
  metricsPersist,
  metricsDebounceMs: mDebounce = 0,
  metricsHeartbeatMs: mHeartbeat = 0,
  metricsStaleAfterMs: mStale = 0,
  slowQueryThresholdMs: sThresh = 0,
} = {}) {
  if (customBin) {
    pythonBin = resolvePythonBin(String(customBin).trim());
  }
  if (customWriterScript !== undefined && customWriterScript !== '') {
    writerScriptPath = String(customWriterScript).trim();
  }
  if (customReaderScript !== undefined && customReaderScript !== '') {
    readerScriptPath = String(customReaderScript).trim();
  }
  if (dbPath !== undefined && dbPath !== '') {
    customDbPath = path.resolve(String(dbPath).trim());
  }
  if (Number.isFinite(Number(wTimeout)) && Number(wTimeout) > 0) {
    writerTimeoutMs = Number(wTimeout);
  }
  if (Number.isFinite(Number(rTimeout)) && Number(rTimeout) > 0) {
    readerTimeoutMs = Number(rTimeout);
  }
  if (typeof onWarn === 'function') {
    warnHandler = onWarn;
  }
  if (typeof metricsPersist === 'boolean') {
    metricsPersistEnabled = metricsPersist;
  }
  if (Number.isFinite(Number(mDebounce)) && Number(mDebounce) > 0) {
    metricsDebounceMs = Number(mDebounce);
  }
  if (Number.isFinite(Number(mHeartbeat)) && Number(mHeartbeat) > 0) {
    metricsHeartbeatMs = Number(mHeartbeat);
  }
  if (Number.isFinite(Number(mStale)) && Number(mStale) > 0) {
    metricsStaleAfterMs = Number(mStale);
  }
  if (Number.isFinite(Number(sThresh)) && Number(sThresh) > 0) {
    slowQueryThresholdMs = Number(sThresh);
  }
}

/** 立即将当前常驻进程健康指标原子落盘到 state/memory-metrics.json */
export function flushMemoryMetricsNow() {
  if (metricsDebounceTimer) {
    clearTimeout(metricsDebounceTimer);
    metricsDebounceTimer = null;
  }
  const file = getMemoryMetricsPath();
  const payload = getMemoryDbMetrics();
  try {
    writeJsonAtomic(file, payload);
    return { ok: true, file, metrics: payload };
  } catch (err) {
    return { ok: false, file, error: err?.message || String(err) };
  }
}

/** 启动记忆库健康指标持久化：立刻落盘覆写旧 PID + 周期心跳(.unref) + beforeExit 落盘 */
export function startMemoryMetricsPersistence() {
  metricsPersistEnabled = true;
  if (!beforeExitHookBound) {
    beforeExitHookBound = true;
    process.once('beforeExit', () => {
      if (metricsPersistEnabled) flushMemoryMetricsNow();
    });
  }
  if (!metricsHeartbeatTimer && metricsHeartbeatMs > 0) {
    metricsHeartbeatTimer = setInterval(() => {
      if (metricsPersistEnabled) flushMemoryMetricsNow();
    }, metricsHeartbeatMs);
    metricsHeartbeatTimer.unref?.();
  }
  return flushMemoryMetricsNow();
}

/** 停止指标持久化定时器（供测试与优雅退出调用） */
export function stopMemoryMetricsPersistence() {
  if (metricsDebounceTimer) {
    clearTimeout(metricsDebounceTimer);
    metricsDebounceTimer = null;
  }
  if (metricsHeartbeatTimer) {
    clearInterval(metricsHeartbeatTimer);
    metricsHeartbeatTimer = null;
  }
}

/** 等待所有排队的写入操作（ingest-msg / ingest-diary）完成 SQLite commit，杜绝读写竞态 */
export function flushMemoryDbWrites() {
  return writerWorker.flush();
}

/** 优雅关闭常驻写入与只读检索子进程（供独立 CLI 脚本与测试退出前调用，防止进程残留） */
export async function closeMemoryDbWriter() {
  await Promise.all([writerWorker.close(), readerWorker.close()]);
  if (metricsPersistEnabled) {
    flushMemoryMetricsNow();
  }
  stopMemoryMetricsPersistence();
}

export const closeMemoryDbProcesses = closeMemoryDbWriter;

/** 返回读写常驻进程的健康指标（reader 重启/超时、近 200 次滑窗与累计暖查直方图、慢查与 WAL 大小） */
export function getMemoryDbMetrics() {
  const dbPath = getMemoryDbPath();
  let walBytes = 0;
  try {
    const walPath = `${dbPath}-wal`;
    if (fs.existsSync(walPath)) walBytes = fs.statSync(walPath).size;
  } catch {}
  const writer = writerWorker.getStats();
  const reader = readerWorker.getStats();
  const lastTimeoutAt =
    [writer.lastTimeoutAt, reader.lastTimeoutAt].filter(Boolean).sort().pop() || null;
  const lastError = reader.lastError || writer.lastError || null;
  return {
    schemaVersion: METRICS_SCHEMA_VERSION,
    pid: process.pid,
    startedAt: processStartedAt,
    updatedAt: new Date().toISOString(),
    staleAfterMs: metricsStaleAfterMs,
    windowSize: METRICS_WINDOW_SIZE,
    walBytes,
    writer,
    reader,
    lastTimeoutAt,
    lastError,
    slowQueries: slowQueries.map((item) => ({ ...item })),
  };
}

/** 根据聊天消息特征计算静态权重与分层 */
function scoreMessageWeight({ text = '', scope = 'private', isOwner = false, isSelf = false, isTriggered = false }) {
  const len = String(text).trim().length;
  let w = 0.45;
  if (scope === 'private') w += 0.15;
  if (isOwner) w += 0.1;
  if (isSelf) w += 0.05;
  if (isTriggered) w += 0.1;
  if (len >= 20) w += 0.1;
  else if (len <= 3) w -= 0.15;
  w = Math.max(0.2, Math.min(0.95, Number(w.toFixed(2))));
  const tier = w >= 0.7 ? 'core' : w < 0.35 ? 'archive' : 'normal';
  return { weight: w, tier };
}

export function initMemoryDb() {
  const dbPath = getMemoryDbPath();
  return new Promise((resolve) => {
    execFile(
      pythonBin,
      [writerScriptPath, 'init'],
      {
        encoding: 'utf8',
        timeout: 10000,
        windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', RECALL_DB: dbPath },
      },
      (err, stdout) => {
        if (err) {
          resolve({ ok: false, error: err.message });
          return;
        }
        try {
          resolve(JSON.parse(stdout.trim()));
        } catch {
          resolve({ ok: true, db: dbPath });
        }
      }
    );
  });
}

export function saveChatMessageToDb({
  scope,
  groupId = null,
  messageId = '',
  who,
  whoName = '',
  isSelf = false,
  isOwner = false,
  isTriggered = false,
  text,
  ts = Date.now() / 1000,
  kind = 'message',
}) {
  const clean = String(text || '').trim();
  if (!clean) return Promise.resolve({ ok: false, skipped: true });
  const { weight, tier } = scoreMessageWeight({ text: clean, scope, isOwner, isSelf, isTriggered });
  const tags = scope === 'group' && groupId ? `group:${groupId}` : `private:${who}`;
  return writerWorker.send('ingest-msg', {
    scope,
    group_id: groupId,
    message_id: String(messageId || ''),
    who: Number(who || 0),
    who_name: String(whoName || ''),
    is_self: Boolean(isSelf),
    text: clean,
    weight,
    tier,
    ts,
    kind,
    tags,
  });
}

export function saveDiaryToDb({ content, day }) {
  return writerWorker.send('ingest-diary', { content, day });
}

/** 回填更新 state/memory.db 中某条消息的正文（例如补写图片文字图注并重建 FTS5 索引） */
export function updateChatMessageTextInDb({ scope, messageId, text }) {
  const clean = String(text || '').trim();
  const mid = String(messageId || '').trim();
  if (!clean || !mid) return Promise.resolve({ ok: false, skipped: true });
  return writerWorker.send('update-msg-text', {
    scope: scope === 'group' ? 'group' : 'private',
    message_id: mid,
    text: clean,
  });
}

/**
 * 历史记忆检索（走独立常驻只读 reader 进程 recall.py --stdio，零冷启动、与写队列彻底隔离）：
 * 查询前排空已排队的待写消息，确保刚收发的消息立即可搜；慢查超时自动杀掉并拉起新 reader，不影响写入。
 */
export async function recallFromDb({
  keyword = '',
  scope,
  groupId,
  allowPrivateAndGroup,
  who,
  since,
  until,
  limit = 6,
  source = 'chat',
  tier = 'default',
} = {}) {
  await flushMemoryDbWrites();

  const payload = {
    keyword: keyword ? String(keyword) : '',
    scope: scope === 'private' || scope === 'group' ? scope : null,
    group_id:
      groupId !== undefined && groupId !== null && String(groupId).trim() !== '' ? Number(groupId) : null,
    allow_private_and_group:
      allowPrivateAndGroup !== undefined &&
      allowPrivateAndGroup !== null &&
      String(allowPrivateAndGroup).trim() !== ''
        ? Number(allowPrivateAndGroup)
        : null,
    who: who !== undefined && who !== null && String(who).trim() !== '' ? Number(who) : null,
    since: since ? String(since) : null,
    until: until ? String(until) : null,
    limit: Math.max(1, Math.min(20, Number(limit) || 6)),
    source: ['chat', 'diary', 'all'].includes(source) ? source : 'chat',
    tier: ['default', 'all', 'core', 'normal', 'archive'].includes(tier) ? tier : 'default',
  };

  return readerWorker.send('recall', payload);
}
