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
import { CODE_ROOT, getBotRuntime } from './runtime.js';

const DEFAULT_MEMORY_DB_SCRIPT = path.join(CODE_ROOT, 'scripts', 'memory-db.py');
const DEFAULT_RECALL_SCRIPT = path.join(CODE_ROOT, 'scripts', 'recall.py');

let customDbPath = '';
let writerScriptPath = DEFAULT_MEMORY_DB_SCRIPT;
let readerScriptPath = DEFAULT_RECALL_SCRIPT;
let writerTimeoutMs = 15000;
let readerTimeoutMs = 12000;
let warnHandler = (msg) => console.warn(msg);

/** 动态基于 getBotRuntime().dataRoot 解析 state/memory.db 路径（不受 cwd 变化影响） */
export function getMemoryDbPath() {
  return customDbPath || path.join(getBotRuntime().dataRoot, 'state', 'memory.db');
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
function createStdioWorker({ label, getScriptPath, getTimeoutMs, killOnTimeout = false }) {
  let proc = null;
  let queue = Promise.resolve();
  let nextReqId = 1;
  const pendingById = new Map();
  let lastStderrWarnAt = 0;
  let lastProtoWarnAt = 0;
  let spawnCount = 0;
  let timeoutCount = 0;
  const recentLatenciesMs = [];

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
        recentLatenciesMs.push(Date.now() - entry.startedAt);
        if (recentLatenciesMs.length > 200) recentLatenciesMs.shift();
      }
      entry.resolve(parsed);
    });

    child.on('exit', () => {
      if (proc === child) proc = null;
      for (const [id, entry] of pendingById.entries()) {
        if (entry.child !== child) continue;
        pendingById.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        entry.resolve({ ok: false, reqId: id, error: `${label} exited` });
      }
    });

    proc = child;
    return child;
  }

  function send(op, data) {
    const task = () =>
      new Promise((resolve) => {
        const reqId = nextReqId++;
        try {
          const child = start();
          const timeoutMs = Math.max(100, Number(getTimeoutMs() || 12000));
          const timer = setTimeout(() => {
            if (!pendingById.has(reqId)) return;
            pendingById.delete(reqId);
            timeoutCount += 1;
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
            resolve({ ok: false, reqId, error: `${label} timeout` });
          }, timeoutMs);
          pendingById.set(reqId, { resolve, timer, child, startedAt: Date.now() });
          child.stdin.write(`${JSON.stringify({ reqId, op, data })}\n`);
        } catch (err) {
          pendingById.delete(reqId);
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
    const sorted = [...recentLatenciesMs].sort((a, b) => a - b);
    const p = (q) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] : 0);
    return {
      spawns: spawnCount,
      restarts: Math.max(0, spawnCount - 1),
      timeouts: timeoutCount,
      samples: sorted.length,
      p50Ms: p(0.5),
      p95Ms: p(0.95),
    };
  }

  return { send, flush, close, getStats };
}

const writerWorker = createStdioWorker({
  label: 'memory-db',
  getScriptPath: () => writerScriptPath,
  getTimeoutMs: () => writerTimeoutMs,
  killOnTimeout: false,
});

const readerWorker = createStdioWorker({
  label: 'memory-recall',
  getScriptPath: () => readerScriptPath,
  getTimeoutMs: () => readerTimeoutMs,
  killOnTimeout: true,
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
}

/** 等待所有排队的写入操作（ingest-msg / ingest-diary）完成 SQLite commit，杜绝读写竞态 */
export function flushMemoryDbWrites() {
  return writerWorker.flush();
}

/** 优雅关闭常驻写入与只读检索子进程（供独立 CLI 脚本与测试退出前调用，防止进程残留） */
export async function closeMemoryDbWriter() {
  await Promise.all([writerWorker.close(), readerWorker.close()]);
}

export const closeMemoryDbProcesses = closeMemoryDbWriter;

/** 返回读写常驻进程的健康指标（reader 重启次数、超时次数、p50/p95 延迟与 memory.db-wal 大小） */
export function getMemoryDbMetrics() {
  const dbPath = getMemoryDbPath();
  let walBytes = 0;
  try {
    const walPath = `${dbPath}-wal`;
    if (fs.existsSync(walPath)) walBytes = fs.statSync(walPath).size;
  } catch {}
  return {
    writer: writerWorker.getStats(),
    reader: readerWorker.getStats(),
    walBytes,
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
