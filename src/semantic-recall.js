/**
 * 免费 BAAI/bge-m3 本地向量语义联想引擎（src/semantic-recall.js）
 *
 * 设计目标：
 *   1. 补齐关键词检索的盲区：换个说法提几天前的事（如“上次那辆四十多万的车”→“领克900L”，“忌口/不吃啥”→“备注不加宽粉”），也能精准联想；
 *   2. 零外部向量库依赖：直接使用 Node 22 内置 node:sqlite（state/vectors.db）存储 L2 归一化 Float32Array BLOB，2000 条向量全量点积仅耗时 < 2ms；
 *   3. 零额外费用：默认调用硅基流动免费模型 BAAI/bge-m3（复用 SILICONFLOW_API_KEY），未配 Key 时静默降级为纯关键词召回；
 *   4. 严格遵守 memoryPrivacy 三级隐私边界（普通外群绝不检索私聊、亲密群、日记或今日时间线向量）；
 *   5. 强防阻塞：查询带 2500ms 硬超时熔断，异常静默回退，绝不拖慢或打断正常聊天。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getBotRuntime } from './runtime.js';

const ROOT = getBotRuntime().dataRoot;
const DEFAULT_MEMORY_DB_PATH = path.join(ROOT, 'state', 'memory.db');
const DEFAULT_VECTORS_DB_PATH = path.join(ROOT, 'state', 'vectors.db');
const DEFAULT_TIMELINE_PATH = path.join(ROOT, 'state', 'today-timeline.json');

const TRIVIAL_QUERY_RE =
  /^(?:哈哈+|呵呵+|嘿嘿+|呜呜+|嗯+|哦+|好[的吧呀啊]?|行[吧呀]?|可以[的吧]?|ok|yes|no|早安|晚安|睡了|吃饭|在吗|确实|真假|牛|离谱|笑死|无语|收到|明白|知道[了啦]?|谢谢|不客气)[！!？?。.~～\s]*$/i;

let syncInFlight = false;
let lastSyncAt = 0;
let pendingMsgCounter = 0;
let cachedDbPath = '';
let cachedModel = '';
let cachedRows = null;

export function getVectorsDbPath() {
  return DEFAULT_VECTORS_DB_PATH;
}

function expandEnvString(val) {
  if (typeof val !== 'string') return '';
  return val.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, k) => process.env[k] || '').trim();
}

export function resolveSemanticConfig(autoRecallConfig = {}) {
  const s = autoRecallConfig?.semantic || {};
  const enabled = s.enabled !== false;
  const apiKey = expandEnvString(s.apiKey || '${SILICONFLOW_API_KEY}') || process.env.SILICONFLOW_API_KEY || '';
  const baseUrl = (expandEnvString(s.baseUrl || '') || 'https://api.siliconflow.cn/v1').replace(/\/+$/, '');
  const model = String(s.model || 'BAAI/bge-m3').trim();
  const minScore = Math.max(0.35, Math.min(0.9, Number(s.minScore ?? 0.56)));
  const timeoutMs = Math.max(800, Math.min(8000, Number(s.timeoutMs ?? 2500)));
  const maxVectors = Math.max(300, Math.min(6000, Number(s.maxVectors ?? 2000)));
  const batchSize = Math.max(4, Math.min(32, Number(s.batchSize ?? 24)));
  return {
    enabled: enabled && Boolean(apiKey),
    configuredEnabled: enabled,
    hasApiKey: Boolean(apiKey),
    apiKey,
    baseUrl,
    model,
    minScore,
    timeoutMs,
    maxVectors,
    batchSize,
  };
}

function ensureVectorsSchema(db) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS mem_vec (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT NOT NULL,
      ref_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      group_id INTEGER DEFAULT 0,
      who INTEGER DEFAULT 0,
      who_name TEXT DEFAULT '',
      is_self INTEGER DEFAULT 0,
      ts INTEGER DEFAULT 0,
      day TEXT DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      text TEXT NOT NULL,
      vec BLOB NOT NULL,
      UNIQUE(source, ref_id)
    );
    CREATE INDEX IF NOT EXISTS idx_mem_vec_scope_ts ON mem_vec(scope, group_id, ts DESC);
  `);
}

export function ensureVectorsDb(vectorsDbPath = DEFAULT_VECTORS_DB_PATH) {
  const dir = path.dirname(vectorsDbPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  let db;
  try {
    db = new DatabaseSync(vectorsDbPath);
    ensureVectorsSchema(db);
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

function normalizeFloat32(arr) {
  const f = new Float32Array(arr.length);
  let sum = 0;
  for (let i = 0; i < arr.length; i++) {
    const v = Number(arr[i]) || 0;
    f[i] = v;
    sum += v * v;
  }
  const norm = Math.sqrt(sum);
  if (norm > 1e-8) {
    for (let i = 0; i < f.length; i++) f[i] /= norm;
  }
  return f;
}

function float32ToBuffer(f32) {
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

function bufferToFloat32(buf) {
  const u8 = buf instanceof Uint8Array ? buf : Buffer.from(buf);
  const aligned = new Uint8Array(u8.byteLength);
  aligned.set(u8);
  return new Float32Array(aligned.buffer);
}

function dotProduct(a, b) {
  const n = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < n; i++) sum += a[i] * b[i];
  return sum;
}

async function fetchEmbeddings(texts, cfg, { timeoutMs } = {}) {
  if (!cfg.enabled || !Array.isArray(texts) || texts.length === 0) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.max(800, Number(timeoutMs || cfg.timeoutMs || 2500)));
  try {
    const res = await fetch(`${cfg.baseUrl}/embeddings`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: cfg.model,
        input: texts.map((t) => String(t || '').slice(0, 500)),
      }),
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    const data = await res.json();
    const list = Array.isArray(data?.data) ? data.data : [];
    if (list.length !== texts.length) return null;
    list.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    return list.map((item) => normalizeFloat32(item.embedding || []));
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function cleanTextForEmbedding(raw) {
  return String(raw || '')
    .replace(/\[(?:图片|动画表情|表情|语音|视频|戳一戳|合并转发|回复|引用|@[^\]]*)[^\]]*\]/g, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatMonthDayTime(tsOrDay) {
  if (typeof tsOrDay === 'string' && /^\d{4}-\d{2}-\d{2}/.test(tsOrDay)) {
    return tsOrDay.slice(5, 10);
  }
  const d = new Date(Number(tsOrDay || 0) * 1000);
  if (Number.isNaN(d.getTime())) return '';
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

function getLocalTodayStr(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** 清理已过期日期的今日时间线向量（检索时本就只认 day === todayStr，旧日期向量永远不命中） */
export function pruneExpiredTimelineVectors(vdb, todayStr = getLocalTodayStr()) {
  if (!vdb || !todayStr) return 0;
  const info = vdb
    .prepare(`DELETE FROM mem_vec WHERE source = 'timeline' AND day != '' AND day < ?`)
    .run(todayStr);
  return Number(info?.changes || 0);
}

function invalidateVectorCache() {
  cachedRows = null;
}

function loadVectorCache(vectorsDbPath, model) {
  if (cachedRows && cachedDbPath === vectorsDbPath && cachedModel === model) {
    return cachedRows;
  }
  if (!fs.existsSync(vectorsDbPath)) return [];
  let db;
  try {
    db = new DatabaseSync(vectorsDbPath, { readOnly: true });
    const rows = db
      .prepare(
        `SELECT id, source, ref_id, scope, group_id, who, who_name, is_self, ts, day, text, vec
         FROM mem_vec
         WHERE model = ?
         ORDER BY ts DESC, id DESC`
      )
      .all(model);
    const parsed = rows.map((r) => ({
      ...r,
      f32: bufferToFloat32(r.vec),
    }));
    cachedDbPath = vectorsDbPath;
    cachedModel = model;
    cachedRows = parsed;
    return parsed;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

/**
 * 增量后台同步高价值向量索引（日记 + 近 45 天主人/高信息量消息 + 今日共享大事记）
 */
export async function syncSemanticVectors({
  autoRecallConfig = {},
  ownerId = 0,
  trustedGroups = [],
  maxItemsPerSync = 96,
  memoryDbPath = DEFAULT_MEMORY_DB_PATH,
  vectorsDbPath = DEFAULT_VECTORS_DB_PATH,
  timelineFilePath = DEFAULT_TIMELINE_PATH,
  log = () => {},
} = {}) {
  const cfg = resolveSemanticConfig(autoRecallConfig);
  if (!cfg.enabled || !fs.existsSync(memoryDbPath)) {
    return { ok: false, skipped: true, reason: !cfg.enabled ? 'disabled_or_no_key' : 'no_memory_db' };
  }
  if (syncInFlight) return { ok: false, skipped: true, reason: 'in_flight' };

  syncInFlight = true;
  lastSyncAt = Date.now();
  let vdb;
  let mdb;
  try {
    ensureVectorsDb(vectorsDbPath);
    vdb = new DatabaseSync(vectorsDbPath);
    ensureVectorsSchema(vdb);
    mdb = new DatabaseSync(memoryDbPath, { readOnly: true });

    const existingSet = new Set(
      vdb
        .prepare(`SELECT source || ':' || ref_id AS k FROM mem_vec WHERE model = ?`)
        .all(cfg.model)
        .map((r) => r.k)
    );

    const pending = [];
    const ownerNum = Number(ownerId || 0);
    const trustedSet = new Set((trustedGroups || []).map(Number).filter((n) => Number.isFinite(n) && n > 0));

    // 1. 全部历史日记（最高价值，全量索引）
    try {
      const diaries = mdb
        .prepare(`SELECT id, day, text FROM diary_chunk ORDER BY day DESC, id DESC LIMIT 400`)
        .all();
      for (const d of diaries) {
        const refId = String(d.id);
        if (existingSet.has(`diary:${refId}`)) continue;
        const clean = cleanTextForEmbedding(d.text);
        if (clean.length < 10) continue;
        pending.push({
          source: 'diary',
          ref_id: refId,
          scope: 'diary',
          group_id: 0,
          who: 0,
          who_name: '',
          is_self: 1,
          ts: Math.floor((new Date(`${d.day}T22:00:00`).getTime() || Date.now()) / 1000),
          day: String(d.day || ''),
          text: clean.slice(0, 420),
        });
      }
    } catch {}

    // 2. 今日共享时间线（每条事实极短高密，换说法必中）
    try {
      if (fs.existsSync(timelineFilePath)) {
        const tl = JSON.parse(fs.readFileSync(timelineFilePath, 'utf8'));
        if (tl?.day && Array.isArray(tl.items)) {
          for (let i = 0; i < tl.items.length; i++) {
            const it = tl.items[i];
            const clean = cleanTextForEmbedding(it?.text || '');
            if (clean.length < 6) continue;
            const refId = `${tl.day}#${it.time || i}#${clean.slice(0, 12)}`;
            if (existingSet.has(`timeline:${refId}`)) continue;
            const hhmm = /^\d{2}:\d{2}$/.test(it.time || '') ? it.time : '12:00';
            const ts = Math.floor((new Date(`${tl.day}T${hhmm}:00`).getTime() || Date.now()) / 1000);
            pending.push({
              source: 'timeline',
              ref_id: refId,
              scope: 'timeline',
              group_id: 0,
              who: ownerNum,
              who_name: it.source || '今日',
              is_self: 0,
              ts,
              day: String(tl.day),
              text: clean.slice(0, 200),
            });
          }
        }
      }
    } catch {}

    // 3. 近 45 天高信息量聊天消息（优先主人私聊/亲密群发言，过滤水话与纯图）
    const since45d = Math.floor(Date.now() / 1000) - 45 * 86400;
    try {
      const msgRows = mdb
        .prepare(
          `SELECT id, scope, group_id, who, who_name, is_self, text, ts
           FROM msg
           WHERE kind = 'message' AND ts >= ?
           ORDER BY ts DESC, id DESC
           LIMIT 1800`
        )
        .all(since45d);
      for (const m of msgRows) {
        if (pending.length >= maxItemsPerSync) break;
        const refId = String(m.id);
        if (existingSet.has(`msg:${refId}`)) continue;
        const clean = cleanTextForEmbedding(m.text);
        const isOwner = ownerNum > 0 && Number(m.who) === ownerNum && !m.is_self;
        const isPrivateOrTrusted = m.scope === 'private' || trustedSet.has(Number(m.group_id || 0));
        const minLen = isOwner && isPrivateOrTrusted ? 10 : isPrivateOrTrusted ? 18 : 20;
        if (clean.length < minLen) continue;
        if (TRIVIAL_QUERY_RE.test(clean)) continue;
        pending.push({
          source: 'msg',
          ref_id: refId,
          scope: m.scope === 'group' ? 'group' : 'private',
          group_id: Number(m.group_id || 0),
          who: Number(m.who || 0),
          who_name: String(m.who_name || '').slice(0, 16),
          is_self: m.is_self ? 1 : 0,
          ts: Number(m.ts || 0),
          day: '',
          text: clean.slice(0, 300),
        });
      }
    } catch {}

    const prunedTimelines = pruneExpiredTimelineVectors(vdb, getLocalTodayStr());
    if (prunedTimelines > 0) {
      invalidateVectorCache();
    }

    const workList = pending.slice(0, maxItemsPerSync);
    if (workList.length === 0) {
      return { ok: true, indexed: 0, prunedTimelines };
    }

    const insertStmt = vdb.prepare(`
      INSERT OR REPLACE INTO mem_vec
        (source, ref_id, scope, group_id, who, who_name, is_self, ts, day, model, text, vec)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    let indexed = 0;
    for (let i = 0; i < workList.length; i += cfg.batchSize) {
      const batch = workList.slice(i, i + cfg.batchSize);
      const vecs = await fetchEmbeddings(
        batch.map((b) => b.text),
        cfg,
        { timeoutMs: 12000 }
      );
      if (!vecs) break;
      for (let j = 0; j < batch.length; j++) {
        const item = batch[j];
        insertStmt.run(
          item.source,
          item.ref_id,
          item.scope,
          item.group_id,
          item.who,
          item.who_name,
          item.is_self,
          item.ts,
          item.day,
          cfg.model,
          item.text,
          float32ToBuffer(vecs[j])
        );
        indexed += 1;
      }
    }

    // 超出总量上限时，按最旧 ts 统一淘汰 msg 与 diary 向量（避免日记按年累积吃空配额，仅保留当日 timeline）
    const totalRow = vdb.prepare(`SELECT COUNT(*) AS c FROM mem_vec WHERE model = ?`).get(cfg.model);
    if (Number(totalRow?.c || 0) > cfg.maxVectors) {
      const overflow = Number(totalRow.c) - cfg.maxVectors;
      vdb
        .prepare(
          `DELETE FROM mem_vec WHERE id IN (
             SELECT id FROM mem_vec WHERE model = ? AND source IN ('msg', 'diary') ORDER BY ts ASC, id ASC LIMIT ?
           )`
        )
        .run(cfg.model, overflow);
    }

    if (indexed > 0) {
      invalidateVectorCache();
      log(`[semantic-recall] 已增量索引 ${indexed} 条向量（${cfg.model} -> ${path.basename(vectorsDbPath)}）`);
    }
    return { ok: true, indexed };
  } catch (err) {
    log('[semantic-recall] 向量索引同步异常:', err?.message || err);
    return { ok: false, error: err?.message || String(err) };
  } finally {
    syncInFlight = false;
    try {
      mdb?.close();
    } catch {}
    try {
      vdb?.close();
    } catch {}
  }
}

/** 收到/发出消息时 0ms 记录，攒够一批且过冷却后后台悄悄增量建索引 */
export function noteMessageForSemanticIndex({
  autoRecallConfig = {},
  ownerId = 0,
  trustedGroups = [],
  log = () => {},
} = {}) {
  const cfg = resolveSemanticConfig(autoRecallConfig);
  if (!cfg.enabled || syncInFlight) return;
  pendingMsgCounter += 1;
  if (pendingMsgCounter < 12) return;
  if (Date.now() - lastSyncAt < 3 * 60 * 1000) return;
  pendingMsgCounter = 0;
  void syncSemanticVectors({
    autoRecallConfig,
    ownerId,
    trustedGroups,
    maxItemsPerSync: 48,
    log,
  });
}

/**
 * 向量语义 Top-K 召回（2500ms 硬超时防阻塞，严格按 memoryPrivacy 三级隔离过滤）
 */
export async function searchSemanticVectors({
  queryText = '',
  chatKey = '',
  autoRecallConfig = {},
  ownerId = 0,
  trustedGroups = [],
  privateMemoryGroups = [],
  hasCue = false,
  maxHits = 2,
  maxChars = 70,
  minAgeMinutes = 90,
  vectorsDbPath = DEFAULT_VECTORS_DB_PATH,
} = {}) {
  const cfg = resolveSemanticConfig(autoRecallConfig);
  if (!cfg.enabled) return [];

  const cleanQuery = cleanTextForEmbedding(queryText);
  if (cleanQuery.length < 6 || TRIVIAL_QUERY_RE.test(cleanQuery)) return [];

  const rows = loadVectorCache(vectorsDbPath, cfg.model);
  if (!rows || rows.length === 0) return [];

  const embList = await fetchEmbeddings([cleanQuery], cfg, { timeoutMs: cfg.timeoutMs });
  if (!embList || !embList[0] || embList[0].length === 0) return [];
  const qVec = embList[0];

  const key = String(chatKey || '');
  const isGroup = key.startsWith('group:');
  const groupId = isGroup ? Number(key.slice('group:'.length)) : 0;
  const userId = key.startsWith('private:') ? Number(key.slice('private:'.length)) : 0;
  const ownerNum = Number(ownerId || 0);
  const trustedSet = new Set((trustedGroups || []).map(Number).filter((n) => Number.isFinite(n) && n > 0));
  const privMemSet = new Set((privateMemoryGroups || []).map(Number).filter((n) => Number.isFinite(n) && n > 0));

  const isOwnerPrivate = !isGroup && ownerNum > 0 && userId === ownerNum;
  const isTrustedGroup = isGroup && trustedSet.has(groupId);
  const isPrivateMemoryGroup = isGroup && !isTrustedGroup && privMemSet.has(groupId);
  const includeDiary = autoRecallConfig?.includeDiary !== false && (isOwnerPrivate || isTrustedGroup);

  const nowSec = Math.floor(Date.now() / 1000);
  const todayDate = new Date();
  const todayStr = `${todayDate.getFullYear()}-${String(todayDate.getMonth() + 1).padStart(2, '0')}-${String(todayDate.getDate()).padStart(2, '0')}`;
  const sameChatCutoffTs = nowSec - Math.max(15, Number(minAgeMinutes) || 90) * 60;
  const crossChatCutoffTs = nowSec + 120;

  const scored = [];
  for (const r of rows) {
    let allowed = false;
    let isCross = false;

    if (r.source === 'timeline') {
      // 历史旧日期的时间线绝不再冒充“[今日大事]”乱入当天
      if (includeDiary && String(r.day || '') === todayStr) {
        allowed = true;
        isCross = true;
      }
    } else if (r.source === 'diary') {
      if (includeDiary) {
        allowed = true;
        isCross = true;
      }
    } else if (isOwnerPrivate) {
      if (r.scope === 'private') {
        allowed = r.ts <= sameChatCutoffTs;
      } else if (r.scope === 'group' && trustedSet.has(r.group_id)) {
        allowed = r.ts <= crossChatCutoffTs;
        isCross = true;
      }
    } else if (isTrustedGroup || isPrivateMemoryGroup) {
      if (r.scope === 'group' && r.group_id === groupId) {
        allowed = r.ts <= sameChatCutoffTs;
      } else if (r.scope === 'private' && ownerNum > 0 && (r.who === ownerNum || r.is_self === 1)) {
        allowed = r.ts <= crossChatCutoffTs;
        isCross = true;
      }
    } else if (isGroup && groupId > 0) {
      if (r.scope === 'group' && r.group_id === groupId) {
        allowed = r.ts <= sameChatCutoffTs;
      }
    } else if (userId > 0) {
      if (r.scope === 'private' && r.who === userId) {
        allowed = r.ts <= sameChatCutoffTs;
      }
    }

    if (!allowed) continue;

    const ageHours = Math.max(0, (nowSec - Number(r.ts || 0)) / 3600);
    // 分级时效门槛：无明确怀旧线索时，超过 3 天的陈年旧账需极高语义相似度(>=0.70)才放行，彻底防 12-02/12-03 乱入当天
    const effectiveMinScore =
      ageHours <= 24
        ? cfg.minScore
        : ageHours <= 72
          ? Math.max(cfg.minScore, 0.6)
          : hasCue
            ? Math.max(cfg.minScore + 0.05, 0.61)
            : Math.max(cfg.minScore + 0.14, 0.7);

    const sim = dotProduct(qVec, r.f32);
    if (sim < effectiveMinScore) continue;

    // 近期优先加权 + 主人本人发言/今日时间线温和加权
    const isOwnerMsg = ownerNum > 0 && r.who === ownerNum && !r.is_self;
    const recencyBonus = ageHours <= 24 ? 0.04 : ageHours <= 72 ? 0.01 : -0.03;
    const bonus =
      recencyBonus +
      (r.source === 'diary' ? 0.01 : 0) +
      (r.source === 'timeline' ? 0.04 : 0) +
      (isOwnerMsg ? 0.03 : 0) +
      (isCross ? 0.01 : 0);

    const sourceTag =
      r.source === 'diary'
        ? '日记'
        : r.source === 'timeline'
          ? '今日大事'
          : r.scope === 'private'
            ? isPrivateMemoryGroup
              ? '私聊参考·勿外泄'
              : '私聊'
            : '群聊';
    const timeLabel = r.source === 'diary' ? formatMonthDayTime(r.day) : formatMonthDayTime(r.ts);
    const body = r.text.length > maxChars ? `${r.text.slice(0, maxChars)}…` : r.text;
    const prefix =
      r.source === 'diary' || r.source === 'timeline'
        ? `- [${timeLabel} ${sourceTag}] ${body}`
        : `- [${timeLabel} ${sourceTag}] ${r.is_self ? '我' : String(r.who_name || '对方').slice(0, 10)}: ${body}`;

    scored.push({
      sim,
      rankScore: sim + bonus,
      ts: Number(r.ts || 0),
      msgId: r.source === 'msg' ? Number(r.ref_id || 0) : 0,
      line: prefix,
      dedupKey: r.text.slice(0, 24),
    });
  }

  scored.sort((a, b) => b.rankScore - a.rankScore || b.ts - a.ts);
  const seen = new Set();
  const out = [];
  for (const h of scored) {
    if (seen.has(h.dedupKey)) continue;
    seen.add(h.dedupKey);
    out.push(h);
    if (out.length >= maxHits) break;
  }
  return out;
}
