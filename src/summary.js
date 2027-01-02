/**
 * 免费小模型滚动聊天摘要引擎（src/summary.js）
 *
 * 设计目标：
 *   1. 直接通过 Node 22 原生 `node:sqlite` 只读查询 `state/memory.db` 的 `msg` 表（私聊与群聊同表，毫秒级读取）；
 *   2. 三级静默梯度 + 按真人发言时间（lastHumanMsgTs，剔除 Bot 自言自语）判定活跃度：
 *      - 停聊收尾补齐（idleFlushMs，默认 3 分钟）：聊完停下后自动把最后 1~5 条尾巴收进 summaries.json，之后彻底休眠 0 调用；
 *      - 极短内容免注水（≤2 条且总字数 <50 字）：直接原话落盘（0 小模型调用、0 脑补）；
 *      - 静默跳过预热（inactiveSummaryMinutes，默认 60 分钟）：超 1 小时无真人发言直接跳过开机补算；
 *      - 静默撤出注入（inactiveInjectMinutes，默认 120 分钟，亲密群与普通群统一）：超 2 小时无真人发言自动从每轮正文注入撤出，仅留 1 行极短归档路标，正文保留在 summaries.json 供 chat_summary_read 按需查档；
 *   3. 防旧稿冒充双保险：
 *      - 注入前核对 memory.db 最新真人发言时间与摘要 writtenAt，若滞后超过 maxSummaryLagMinutes（默认 15 分钟）一律拒注旧稿；
 *      - 沉寂群复活空窗期原话顶上硬封顶（最多 4 条/220 字），未总结新消息 >6 条时直接退为极简路标，绝不撑爆上下文；
 *   4. 严格遵守 memoryPrivacy 三级隔离（外部普通群绝不泄露私聊或亲密群摘要）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getBotRuntime } from './runtime.js';
import {
  cleanSpeakerName,
  resolveCanonicalSpeakerName,
  buildTranscriptSpeakerIndex,
  normalizeSummaryAliases,
} from './identity.js';

const ROOT = getBotRuntime().dataRoot;
const DEFAULT_SUMMARY_PATH = path.join(ROOT, 'state', 'summaries.json');
const DEFAULT_MEMORY_DB_PATH = path.join(ROOT, 'state', 'memory.db');

const pendingCounts = new Map();
const lastAttemptAt = new Map();
const idleFlushTimers = new Map();
const inFlight = new Set();

let cachedStore = null;
let cachedMtimeMs = 0;

export function getSummaryFilePath() {
  return DEFAULT_SUMMARY_PATH;
}

export function normalizeGroupIdList(list) {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map((x) => String(x ?? '').trim()).filter((s) => /^\d+$/.test(s)))];
}

export function isGroupSummaryAllowed(groupId, summaryConfig = {}) {
  const gid = String(groupId ?? '').trim();
  if (!gid) return false;
  const excludeList = normalizeGroupIdList(summaryConfig?.excludeGroups);
  if (excludeList.includes(gid)) return false;
  const allowList = normalizeGroupIdList(summaryConfig?.groups);
  if (allowList.length > 0) {
    return allowList.includes(gid);
  }
  return true;
}

export function isChatSummaryAllowed(chatKey, summaryConfig = {}) {
  const key = String(chatKey || '').trim();
  if (!key) return false;
  if (key.startsWith('group:')) {
    return isGroupSummaryAllowed(key.slice('group:'.length), summaryConfig);
  }
  return true;
}

export function ensureSummaryFile(filePath = DEFAULT_SUMMARY_PATH) {
  const existed = fs.existsSync(filePath);
  if (!existed) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, '{}\n', 'utf8');
  }
  return existed;
}

export function getLogicalDayKey(date = new Date(), resetHour = 5) {
  const h = Math.max(0, Math.min(23, Number(resetHour ?? 5)));
  const shifted = new Date(date.getTime() - h * 3600 * 1000);
  const y = shifted.getFullYear();
  const m = String(shifted.getMonth() + 1).padStart(2, '0');
  const d = String(shifted.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function getLogicalDayStartSec(date = new Date(), resetHour = 5) {
  const h = Math.max(0, Math.min(23, Number(resetHour ?? 5)));
  const shifted = new Date(date.getTime() - h * 3600 * 1000);
  const start = new Date(shifted.getFullYear(), shifted.getMonth(), shifted.getDate(), h, 0, 0);
  return Math.floor(start.getTime() / 1000);
}

export function loadSummaries(filePath = DEFAULT_SUMMARY_PATH, { resetHour = 5, autoReset = true } = {}) {
  try {
    if (!fs.existsSync(filePath)) return {};
    const stat = fs.statSync(filePath);
    const todayKey = getLogicalDayKey(new Date(), resetHour);
    if (filePath === DEFAULT_SUMMARY_PATH && cachedStore && stat.mtimeMs === cachedMtimeMs) {
      if (!autoReset || cachedStore._meta?.day === todayKey) {
        return cachedStore;
      }
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const clean = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    if (autoReset && inFlight.size === 0) {
      const storedDay = String(clean._meta?.day || '');
      const hasChatKeys = Object.keys(clean).some((k) => k.startsWith('group:') || k.startsWith('private:'));
      if (storedDay !== todayKey && (hasChatKeys || storedDay)) {
        const fresh = { _meta: { day: todayKey, resetAt: Date.now() } };
        try {
          saveSummaries(fresh, filePath);
        } catch {}
        return fresh;
      }
    }
    if (filePath === DEFAULT_SUMMARY_PATH) {
      cachedStore = clean;
      cachedMtimeMs = stat.mtimeMs;
    }
    return clean;
  } catch {
    return {};
  }
}

function saveSummaries(store, filePath = DEFAULT_SUMMARY_PATH) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, filePath);
  if (filePath === DEFAULT_SUMMARY_PATH) {
    try {
      cachedStore = store;
      cachedMtimeMs = fs.statSync(filePath).mtimeMs;
    } catch {
      cachedStore = store;
    }
  }
}

export function getSummaryRecord(chatKey, filePath = DEFAULT_SUMMARY_PATH, { resetHour = 5 } = {}) {
  const store = loadSummaries(filePath, { resetHour });
  const rec = store[String(chatKey || '')];
  const todayKey = getLogicalDayKey(new Date(), resetHour);
  if (!rec || typeof rec !== 'object' || typeof rec.text !== 'string' || !rec.text.trim()) return null;
  if (rec.day && rec.day !== todayKey) return null;
  return rec;
}

function formatShortTs(tsSec) {
  const d = new Date(Number(tsSec || 0) * 1000);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatHHMM(tsSec) {
  const s = formatShortTs(tsSec);
  return s ? s.slice(-5) : '';
}

function clearIdleFlushTimer(chatKey) {
  const old = idleFlushTimers.get(chatKey);
  if (old) {
    clearTimeout(old);
    idleFlushTimers.delete(chatKey);
  }
}

function getRecordHumanActivityMs(rec) {
  const humanTs = Number(rec?.lastHumanMsgTs || 0);
  if (humanTs > 0) return humanTs * 1000;
  const lastTs = Number(rec?.lastMsgTs || 0);
  if (lastTs > 0) return lastTs * 1000;
  return Number(rec?.writtenAt || rec?.updatedAt || 0);
}

function getRecordWrittenAtMs(rec) {
  return Number(rec?.writtenAt || rec?.updatedAt || 0);
}

function getGroupInactiveInjectMs(gid, trustedSet, summaryConfig = {}) {
  const baseMin = Math.max(5, Number(summaryConfig?.inactiveInjectMinutes ?? 120));
  if (trustedSet?.has?.(String(gid)) && summaryConfig?.trustedInactiveInjectMinutes != null) {
    const trustedMin = Number(summaryConfig.trustedInactiveInjectMinutes);
    if (Number.isFinite(trustedMin) && trustedMin > 0) {
      return Math.max(5, trustedMin) * 60 * 1000;
    }
  }
  return baseMin * 60 * 1000;
}

/**
 * 0.2ms 查询某群当前生活日内最后一条真人发言的时间戳与消息 ID（剔除 is_self = 1）
 */
function getLatestGroupHumanMeta(gid, { dayStartSec = 0, memoryDbPath = DEFAULT_MEMORY_DB_PATH } = {}) {
  const gNum = Number(gid || 0);
  if (!Number.isFinite(gNum) || gNum <= 0 || !fs.existsSync(memoryDbPath)) {
    return { latestHumanTs: 0, latestHumanId: 0 };
  }
  let db;
  try {
    db = new DatabaseSync(memoryDbPath, { readOnly: true });
    const row = db
      .prepare(
        `SELECT id, ts FROM msg
         WHERE scope = 'group' AND group_id = ? AND kind = 'message'
           AND is_self = 0 AND ts >= ?
           AND text NOT IN ('[图片]', '[动画表情]', '[表情]')
         ORDER BY id DESC
         LIMIT 1`
      )
      .get(gNum, Number(dayStartSec || 0));
    return {
      latestHumanTs: Number(row?.ts || 0),
      latestHumanId: Number(row?.id || 0),
    };
  } catch {
    return { latestHumanTs: 0, latestHumanId: 0 };
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

/**
 * 直接用 Node 原生只读 SQLite 读取 state/memory.db 中某会话的近期记录（毫秒级，不拉起 Python）
 */
export function readRecentMemoryRows(
  chatKey,
  {
    limit = 45,
    sinceId = 0,
    maxAgeHours = 24,
    minTsSec = 0,
    ownerId = 0,
    memoryDbPath = DEFAULT_MEMORY_DB_PATH,
  } = {}
) {
  if (!fs.existsSync(memoryDbPath)) return [];
  const key = String(chatKey || '');
  const cap = Math.max(5, Math.min(80, Number(limit) || 45));
  const ageMinTs = Date.now() / 1000 - Math.max(1, Number(maxAgeHours) || 24) * 3600;
  const minTs = Math.max(ageMinTs, Number(minTsSec || 0));
  const minId = Math.max(0, Number(sinceId) || 0);

  let db;
  try {
    db = new DatabaseSync(memoryDbPath, { readOnly: true });
    let rows = [];
    if (key.startsWith('group:')) {
      const gid = Number(key.slice('group:'.length));
      if (!Number.isFinite(gid) || gid <= 0) return [];
      rows = db
        .prepare(
          `SELECT id, who, who_name, is_self, text, ts
           FROM msg
           WHERE scope = 'group' AND group_id = ? AND kind = 'message' AND ts >= ? AND id > ?
             AND text NOT IN ('[图片]', '[动画表情]', '[表情]')
           ORDER BY id DESC
           LIMIT ?`
        )
        .all(gid, minTs, minId, cap);
    } else if (key.startsWith('private:')) {
      const uid = Number(key.slice('private:'.length));
      if (!Number.isFinite(uid) || uid <= 0) return [];
      const isOwner = Boolean(ownerId) && String(uid) === String(ownerId);
      const sql = isOwner
        ? `SELECT id, who, who_name, is_self, text, ts
           FROM msg
           WHERE scope = 'private' AND (who = ? OR is_self = 1) AND kind = 'message' AND ts >= ? AND id > ?
             AND text NOT IN ('[图片]', '[动画表情]', '[表情]')
           ORDER BY id DESC
           LIMIT ?`
        : `SELECT id, who, who_name, is_self, text, ts
           FROM msg
           WHERE scope = 'private' AND who = ? AND kind = 'message' AND ts >= ? AND id > ?
             AND text NOT IN ('[图片]', '[动画表情]', '[表情]')
           ORDER BY id DESC
           LIMIT ?`;
      rows = db.prepare(sql).all(uid, minTs, minId, cap);
    }
    return rows.reverse();
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

/**
 * 确定性摘要后处理：
 * 1. 剥离 <think>、标题前缀、外层引号与多余换行；
 * 2. 若提供 aliasIndex，做单遍无冲突孤立别名归一（跳过「…」/『…』/“…”直接引语）；
 * 3. 按分号切分事件短句，超过 maxClauses（默认 8 条）时只保留最新后半段；
 * 4. 清理句末冗余「。」/「；」，超 maxChars 时优先丢弃最旧的前置分句再兜底按字数截断。
 */
export function cleanSummaryOutput(raw, maxChars = 480, { maxClauses = 8, aliasIndex = null } = {}) {
  let s = String(raw || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^["'「『【]+|["'」』】]+$/g, '')
    .replace(/^(?:摘要|总结|聊天摘要|近期聊天摘要)\s*[:：]\s*/i, '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!s) return '';

  if (aliasIndex) {
    s = normalizeSummaryAliases(s, aliasIndex);
  }

  const cap = Math.max(120, Math.min(800, Number(maxChars) || 480));
  const clauseLimit = Math.max(0, Number(maxClauses ?? 8));

  let clauses = s
    .split(/[；;]+/)
    .map((c) => c.trim().replace(/[。；;]+$/g, '').trim())
    .filter(Boolean);

  if (clauses.length > 0) {
    if (clauseLimit > 0 && clauses.length > clauseLimit) {
      clauses = clauses.slice(-clauseLimit);
    }
    // 若仍超过 maxChars，优先从最旧分句开始丢弃，保住后半段最新事件完整不被拦腰截断
    while (clauses.length > 1 && clauses.join('；').length > cap) {
      clauses.shift();
    }
    s = clauses.join('；');
  } else {
    s = s.replace(/[。；;]+$/g, '').trim();
  }

  if (s.length > cap) {
    const cut = s.slice(0, cap);
    const lastEnd = Math.max(cut.lastIndexOf('；'), cut.lastIndexOf('。'), cut.lastIndexOf('！'), cut.lastIndexOf('？'));
    if (lastEnd >= Math.floor(cap * 0.6)) {
      s = cut.slice(0, lastEnd).replace(/[。；;]+$/g, '').trim();
    } else {
      s = `${cut.slice(0, cap - 1).trim()}…`;
    }
  }
  return s;
}

function resolveTranscriptSpeaker(row, { botName = '机器人', ownerId = 0, ownerTitle = '主人', identity = null } = {}) {
  return resolveCanonicalSpeakerName(row, { botName, ownerId, ownerTitle, identity });
}

/**
 * 纯只读辅助查询：找出紧跟在同一人发 `[图片]/[动画表情]/[表情]` 后 2 分钟内的短文本行 ID，
 * 仅用于在 transcript 中追加 `（配图发言）` 标注，绝不往 rows 塞占位行（零污染 rows.length 与 lastHumanTs）。
 */
export function findRecentImageCaptionRowIds(
  chatKey,
  rows = [],
  { ownerId = 0, memoryDbPath = DEFAULT_MEMORY_DB_PATH, windowSec = 120, maxShortChars = 40 } = {}
) {
  const matched = new Set();
  if (!Array.isArray(rows) || rows.length === 0 || !fs.existsSync(memoryDbPath)) return matched;
  const key = String(chatKey || '');
  const shortCandidates = rows.filter((r) => {
    const len = String(r?.text || '').replace(/\s+/g, ' ').trim().length;
    return len > 0 && len <= maxShortChars;
  });
  if (shortCandidates.length === 0) return matched;

  let minTs = Infinity;
  let maxTs = 0;
  for (const r of shortCandidates) {
    const ts = Number(r.ts || 0);
    if (ts > 0 && ts < minTs) minTs = ts;
    if (ts > maxTs) maxTs = ts;
  }
  if (!Number.isFinite(minTs) || maxTs <= 0) return matched;

  let db;
  try {
    db = new DatabaseSync(memoryDbPath, { readOnly: true });
    let mediaRows = [];
    if (key.startsWith('group:')) {
      const gid = Number(key.slice('group:'.length));
      if (!Number.isFinite(gid) || gid <= 0) return matched;
      mediaRows = db
        .prepare(
          `SELECT id, who, ts FROM msg
           WHERE scope = 'group' AND group_id = ? AND kind = 'message'
             AND ts BETWEEN ? AND ?
             AND text IN ('[图片]', '[动画表情]', '[表情]')
           ORDER BY id ASC`
        )
        .all(gid, minTs - windowSec, maxTs + 30);
    } else if (key.startsWith('private:')) {
      const uid = Number(key.slice('private:'.length));
      if (!Number.isFinite(uid) || uid <= 0) return matched;
      const isOwner = Boolean(ownerId) && String(uid) === String(ownerId);
      const sql = isOwner
        ? `SELECT id, who, ts FROM msg
           WHERE scope = 'private' AND (who = ? OR is_self = 1) AND kind = 'message'
             AND ts BETWEEN ? AND ?
             AND text IN ('[图片]', '[动画表情]', '[表情]')
           ORDER BY id ASC`
        : `SELECT id, who, ts FROM msg
           WHERE scope = 'private' AND who = ? AND kind = 'message'
             AND ts BETWEEN ? AND ?
             AND text IN ('[图片]', '[动画表情]', '[表情]')
           ORDER BY id ASC`;
      mediaRows = db.prepare(sql).all(uid, minTs - windowSec, maxTs + 30);
    }
    if (mediaRows.length === 0) return matched;

    for (const r of shortCandidates) {
      const rid = Number(r.id || 0);
      const rts = Number(r.ts || 0);
      const rwho = String(r.who || '');
      const hasPriorMedia = mediaRows.some((m) => {
        if (String(m.who || '') !== rwho) return false;
        if (rid > 0 && Number(m.id || 0) >= rid) return false;
        const delta = rts - Number(m.ts || 0);
        return delta >= -30 && delta <= windowSec;
      });
      if (hasPriorMedia) matched.add(rid);
    }
  } catch {
    return matched;
  } finally {
    try {
      db?.close();
    } catch {}
  }
  return matched;
}

/**
 * 纯函数构建发给 helperLlm 的聊天记录转录稿与冲突安全别名表：
 * - 按 id ASC 因果顺序单调钳制展示时间（展示时间以因果顺序为准，可能与真实 ts 相差 < 1 分钟，不改写原始 row.ts）；
 * - 相邻消息间隔 >= gapMinutes（默认 20 分钟）自动插入新时段分隔线，防跨时段串主语；
 * - 对 mediaContextIds 命中的配图短文补标 `（配图发言）`，不向 rows 插入占位行。
 */
export function buildSummaryTranscript(
  rows = [],
  {
    botName = '机器人',
    ownerId = 0,
    ownerTitle = '主人',
    identity = null,
    mediaContextIds = null,
    gapMinutes = 20,
    maxBodyChars = 120,
  } = {}
) {
  const cleanBot = cleanSpeakerName(botName, '机器人');
  const cleanOwner = cleanSpeakerName(ownerTitle || identity?.ownerTitle || '主人', '主人');
  const { getDisplayName, aliasGuide } = buildTranscriptSpeakerIndex(rows, {
    botName: cleanBot,
    ownerId,
    ownerTitle: cleanOwner,
    identity,
  });

  const gapSec = Math.max(5, Number(gapMinutes) || 20) * 60;
  const lines = [];
  const displayTimestamps = [];
  let prevDisplayTs = 0;

  for (const r of rows || []) {
    const rawTs = Number(r?.ts || 0);
    const displayTs = prevDisplayTs > 0 && rawTs > 0 ? Math.max(prevDisplayTs, rawTs) : rawTs || prevDisplayTs;
    if (prevDisplayTs > 0 && displayTs > prevDisplayTs && displayTs - prevDisplayTs >= gapSec) {
      const mins = Math.round((displayTs - prevDisplayTs) / 60);
      lines.push(`---（间隔 ${mins} 分钟，新时段）---`);
    }
    const who = getDisplayName(r);
    const body = String(r?.text || '').replace(/\s+/g, ' ').trim().slice(0, maxBodyChars);
    const isMediaCaption = mediaContextIds instanceof Set && mediaContextIds.has(Number(r?.id || 0));
    const tag = isMediaCaption ? '（配图发言）' : '';
    lines.push(`${formatShortTs(displayTs)} ${who}${tag}: ${body}`);
    displayTimestamps.push(displayTs);
    if (displayTs > 0) prevDisplayTs = displayTs;
  }

  return {
    transcript: lines.join('\n'),
    aliasGuide,
    displayTimestamps,
  };
}

export function formatCompactRawDigest(
  rows,
  { botName = '机器人', ownerId = 0, ownerTitle = '主人', identity = null, maxPerMsg = 48, maxTotalChars = 220 } = {}
) {
  const { getDisplayName } = buildTranscriptSpeakerIndex(rows, { botName, ownerId, ownerTitle, identity });
  const parts = [];
  let total = 0;
  let prevDisplayTs = 0;
  for (const r of rows || []) {
    const rawTs = Number(r?.ts || 0);
    const displayTs = prevDisplayTs > 0 && rawTs > 0 ? Math.max(prevDisplayTs, rawTs) : rawTs || prevDisplayTs;
    if (displayTs > 0) prevDisplayTs = displayTs;
    const hhmm = formatHHMM(displayTs);
    const who = getDisplayName(r).slice(0, 12);
    const body = String(r.text || '').replace(/\s+/g, ' ').trim().slice(0, maxPerMsg);
    if (!body) continue;
    const seg = `${hhmm ? `${hhmm} ` : ''}${who}: ${body}`;
    if (total + seg.length > maxTotalChars && parts.length > 0) break;
    parts.push(seg);
    total += seg.length + 2;
  }
  return parts.join('；');
}

/**
 * 为单个会话基于「当前生活日滑动窗口」从零重写最新摘要：
 * - 极短内容（≤2 条且总字数 <50 字）直接原话落盘，0 小模型调用、0 脑补；
 * - 剔除 Bot 自言自语，仅按真人发言时间 lastHumanMsgTs 判活跃度；
 * - 已总结到最新一条消息，或 skipIfInactive 时超静默期，直接跳过（0 调用）。
 */
/**
 * 纯函数构建发给 helperLlm 的摘要重写提示词（导出供离线 smoke 评测与单测复用，确保零漂移）
 */
export function buildSummaryPrompt({
  rows = [],
  isGroup = false,
  botName = '机器人',
  ownerId = 0,
  ownerTitle = '主人',
  identity = null,
  mediaContextIds = null,
  maxChars = 480,
} = {}) {
  const cleanBot = cleanSpeakerName(botName, '机器人');
  const cleanOwner = cleanSpeakerName(ownerTitle || identity?.ownerTitle || '主人', '主人');
  const { transcript, aliasGuide } = buildSummaryTranscript(rows, {
    botName: cleanBot,
    ownerId,
    ownerTitle: cleanOwner,
    identity,
    mediaContextIds,
  });
  const aliasSection = aliasGuide ? `\n\n${aliasGuide}` : '';
  const targetCap = Math.max(140, maxChars - 40);
  const sceneLabel = isGroup ? '群聊' : '私聊';
  const maxClauses = rows.length <= 4 ? 3 : 6;
  const aliasRule = aliasGuide
    ? `严格按下方【人物同一性对照】统一使用规范名（如「${cleanOwner}」「${cleanBot}」或具体群友名），绝不可把同一人的别名拆成另一个人，也不可在同段中混用规范名与其别名；`
    : `统一使用记录里的规范人名（如「${cleanOwner}」「${cleanBot}」或具体群友名），绝不可把同一人的不同称呼拆成两个人，也不可在同段中混用简称与全称；`;

  return (
    `你是聊天记录整理助手。请根据下面【当前最新 ${rows.length} 条${sceneLabel}记录】，用纯第三人称客观视角从零重写一份紧凑新鲜的中文脉络摘要，供角色「${cleanBot}」精准接上当下正在聊的话题。\n` +
    `要求：\n` +
    `1. 按时间顺序写成 1~${maxClauses} 条用中文分号「；」分隔的单行事件短句（不要换行分点、不要标题、不要引号），总字数控制在 ${Math.round(targetCap * 0.45)}~${targetCap} 字以内（宁精勿长，绝不超过 ${maxChars} 字）；\n` +
    `2. 每条短句必须显式写出施事者与对象（谁对谁说了什么/做了什么/确认了什么），严禁使用第一/第二人称「我」「你」，严禁使用「他们」「两人」「双方」「对方」等代词合并事件，严禁照抄寒暄原句导致主语混淆；\n` +
    `3. ${aliasRule}\n` +
    `4. 重点保留后半段最新话题、最终结论、关键细节与约定（已被纠正的误会必须写清最终事实）；遇到「---新时段---」分隔线或「（配图发言）」标注时，绝不可把不同时段合并为同一因果，也不可脑补原文未出现的动作（如凭空写「收到」）。${aliasSection}\n\n` +
    `【近期对话记录（按时间从早到晚，共 ${rows.length} 条）】\n${transcript}`
  );
}

export async function refreshChatSummary({
  chatKey,
  helperClient,
  preferredModel = '',
  summaryConfig = {},
  botName = '机器人',
  ownerId = 0,
  ownerTitle = '主人',
  identity = null,
  memoryDbPath = DEFAULT_MEMORY_DB_PATH,
  summaryFilePath = DEFAULT_SUMMARY_PATH,
  log = () => {},
  force = false,
  skipIfInactive = false,
} = {}) {
  const key = String(chatKey || '');
  if (!key) {
    return { ok: false, updated: false, reason: 'no_key' };
  }
  if (!isChatSummaryAllowed(key, summaryConfig)) {
    return { ok: true, updated: false, reason: 'group_not_allowed' };
  }
  if (inFlight.has(key)) {
    return { ok: false, updated: false, reason: 'in_flight' };
  }

  const isGroup = key.startsWith('group:');
  const resetHour = Math.max(0, Math.min(23, Number(summaryConfig?.dailyResetHour ?? 5)));
  const maxAgeHours = Math.max(4, Number(summaryConfig?.maxSummaryAgeHours ?? 24));
  const activityWindowHours = Math.max(1, Number(summaryConfig?.activityWindowHours ?? maxAgeHours));
  const maxSource = Math.max(10, Math.min(80, Number(summaryConfig?.maxSourceMessages ?? 45)));
  const maxChars = Math.max(120, Math.min(800, Number(summaryConfig?.maxSummaryChars ?? 480)));
  const minGroupMessages = Math.max(1, Math.min(30, Number(summaryConfig?.minGroupMessages ?? 1)));
  const minPrivateMessages = Math.max(1, Math.min(10, Number(summaryConfig?.minPrivateMessages ?? 1)));
  const minRequiredMessages = isGroup ? minGroupMessages : minPrivateMessages;
  const inactiveSummarySec = Math.max(5, Number(summaryConfig?.inactiveSummaryMinutes ?? 60)) * 60;
  const shortRawMaxMessages = Math.max(0, Math.min(4, Number(summaryConfig?.shortRawMaxMessages ?? 2)));
  const shortRawMaxChars = Math.max(0, Math.min(120, Number(summaryConfig?.shortRawMaxChars ?? 50)));
  const todayKey = getLogicalDayKey(new Date(), resetHour);
  const dayStartSec = getLogicalDayStartSec(new Date(), resetHour);

  const existing = getSummaryRecord(key, summaryFilePath, { resetHour });
  const existingLastId = Number(existing?.lastMsgId || 0);

  const rows = readRecentMemoryRows(key, {
    limit: maxSource,
    sinceId: 0,
    maxAgeHours: isGroup ? activityWindowHours : maxAgeHours,
    minTsSec: dayStartSec,
    ownerId,
    memoryDbPath,
  });

  if (rows.length === 0) {
    return { ok: true, updated: false, reason: 'no_new_rows' };
  }
  const latestRow = rows[rows.length - 1];
  const latestRowId = Number(latestRow?.id || 0);
  if (!force && existing && latestRowId <= existingLastId) {
    return { ok: true, updated: false, reason: 'no_new_rows' };
  }

  // 严格按真人发言（is_self = 0）计算最后活跃时间，防止 Bot 自言自语给冷群续活
  let lastHumanTs = 0;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (!rows[i].is_self) {
      lastHumanTs = Number(rows[i].ts || 0);
      break;
    }
  }
  if (isGroup && !force && lastHumanTs <= 0) {
    return { ok: true, updated: false, reason: 'no_human_activity' };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (isGroup && !force && skipIfInactive && lastHumanTs > 0 && nowSec - lastHumanTs > inactiveSummarySec) {
    return { ok: true, updated: false, reason: 'inactive_group' };
  }
  if (!force && rows.length < minRequiredMessages) {
    return { ok: true, updated: false, reason: 'too_few_rows' };
  }

  // 极短内容（≤2 条且总字数 <50 字）直接原话落盘，0 小模型调用、0 脑补注水
  const totalBodyChars = rows.reduce((sum, r) => sum + String(r.text || '').replace(/\s+/g, ' ').trim().length, 0);
  const isUltraShort = shortRawMaxMessages > 0 && rows.length <= shortRawMaxMessages && totalBodyChars < shortRawMaxChars;
  if (!isUltraShort && !helperClient?.quickText) {
    return { ok: false, updated: false, reason: 'no_helper' };
  }

  inFlight.add(key);
  lastAttemptAt.set(key, Date.now());
  try {
    let text = '';
    let mode = 'llm';
    if (isUltraShort) {
      text = formatCompactRawDigest(rows, { botName, ownerId, ownerTitle, identity, maxPerMsg: 60, maxTotalChars: 180 });
      mode = 'raw_short';
    } else {
      const mediaContextIds = findRecentImageCaptionRowIds(key, rows, { ownerId, memoryDbPath });
      const aliasIndex = buildTranscriptSpeakerIndex(rows, {
        botName,
        ownerId,
        ownerTitle,
        identity,
      });
      const prompt = buildSummaryPrompt({
        rows,
        isGroup,
        botName,
        ownerId,
        ownerTitle,
        identity,
        mediaContextIds,
        maxChars,
      });

      const raw = await helperClient.quickText(prompt, {
        preferredModel: preferredModel || '',
        maxTokens: Math.max(320, Math.round(maxChars * 1.5)),
        timeoutMs: Math.max(6000, Number(summaryConfig?.timeoutMs ?? 25000)),
      });
      const maxClauses = Math.max(3, Math.min(12, Number(summaryConfig?.maxClauses ?? 8)));
      text = cleanSummaryOutput(raw, maxChars, { maxClauses, aliasIndex });
    }

    if (!text) {
      return { ok: false, updated: false, reason: 'empty_output' };
    }

    const writtenAt = Date.now();
    const store = loadSummaries(summaryFilePath, { resetHour, autoReset: false });
    const isStaleDayStore = store._meta?.day && store._meta.day !== todayKey;
    const nextStore = isStaleDayStore ? { _meta: { day: todayKey, resetAt: writtenAt } } : { ...store };
    nextStore._meta = { day: todayKey, updatedAt: writtenAt };
    nextStore[key] = {
      day: todayKey,
      text,
      mode,
      lastMsgId: latestRowId,
      lastMsgTs: Number(latestRow.ts || Math.floor(writtenAt / 1000)),
      lastHumanMsgTs: lastHumanTs > 0 ? lastHumanTs : Number(latestRow.ts || Math.floor(writtenAt / 1000)),
      writtenAt,
      updatedAt: writtenAt,
      sourceCount: rows.length,
    };
    saveSummaries(nextStore, summaryFilePath);
    pendingCounts.set(key, 0);
    clearIdleFlushTimer(key);
    log(
      `[summary] 已更新 ${key} 摘要（${todayKey}，${mode === 'raw_short' ? '极短原话直存' : '小模型重写'}，窗口 ${rows.length} 条 -> ${text.length} 字）`
    );
    return { ok: true, updated: true, text, mode, sourceCount: rows.length };
  } catch (err) {
    log(`[summary] 更新 ${key} 摘要失败:`, err?.message || err);
    return { ok: false, updated: false, error: err?.message || String(err) };
  } finally {
    inFlight.delete(key);
  }
}

/**
 * 收到/发出一条消息后调用：
 * - 0ms 记录计数并重置 3 分钟停聊收尾定时器（聊完停下自动把最后几条收进 summaries.json，之后彻底休眠 0 调用）；
 * - 热聊中满 triggerEveryMessages 且过冷却即滚动重写。
 */
export function noteMessageForSummary({
  chatKey,
  helperClient,
  preferredModel = '',
  summaryConfig = {},
  botName = '机器人',
  ownerId = 0,
  ownerTitle = '主人',
  identity = null,
  isProactive = false,
  memoryDbPath = DEFAULT_MEMORY_DB_PATH,
  summaryFilePath = DEFAULT_SUMMARY_PATH,
  log = () => {},
} = {}) {
  if (summaryConfig?.enabled === false) return;
  if (isProactive) return; // 单方面主动冒泡绝不推动摘要刷新，防止冷群续活
  const key = String(chatKey || '');
  if (!key) return;
  if (!isChatSummaryAllowed(key, summaryConfig)) return;

  const count = (pendingCounts.get(key) || 0) + 1;
  pendingCounts.set(key, count);

  const triggerEvery = Math.max(3, Number(summaryConfig?.triggerEveryMessages ?? 6));
  const minIntervalMs = Math.max(15000, Number(summaryConfig?.minIntervalMs ?? 60000));
  const idleFlushMs = Math.max(0, Number(summaryConfig?.idleFlushMs ?? 180000));
  const resetHour = Math.max(0, Math.min(23, Number(summaryConfig?.dailyResetHour ?? 5)));
  const existing = getSummaryRecord(key, summaryFilePath, { resetHour });
  const lastAt = Math.max(Number(existing?.writtenAt || existing?.updatedAt || 0), lastAttemptAt.get(key) || 0);
  const elapsed = Date.now() - lastAt;

  // 重置停聊收尾定时器：停聊 idleFlushMs（默认 3 分钟）后自动把未总结尾巴补齐落盘
  if (idleFlushMs > 0) {
    clearIdleFlushTimer(key);
    const timer = setTimeout(() => {
      idleFlushTimers.delete(key);
      if (inFlight.has(key) || (pendingCounts.get(key) || 0) <= 0) return;
      void refreshChatSummary({
        chatKey: key,
        helperClient,
        preferredModel,
        summaryConfig,
        botName,
        ownerId,
        ownerTitle,
        identity,
        memoryDbPath,
        summaryFilePath,
        log,
        skipIfInactive: false,
      });
    }, idleFlushMs);
    timer.unref?.();
    idleFlushTimers.set(key, timer);
  }

  if (inFlight.has(key)) return;
  const shouldRoll = count >= triggerEvery && elapsed >= minIntervalMs;
  if (!shouldRoll) return;

  void refreshChatSummary({
    chatKey: key,
    helperClient,
    preferredModel,
    summaryConfig,
    botName,
    ownerId,
    ownerTitle,
    identity,
    memoryDbPath,
    summaryFilePath,
    log,
    skipIfInactive: false,
  });
}

/**
 * 启动预热：只为「仍在活跃期内（≤ inactiveSummaryMinutes）」且有未总结新消息的允许会话补齐摘要；持续不活跃群直接跳过
 */
export async function warmupSummaries({
  chatKeys = [],
  helperClient,
  preferredModel = '',
  summaryConfig = {},
  botName = '机器人',
  ownerId = 0,
  ownerTitle = '主人',
  identity = null,
  memoryDbPath = DEFAULT_MEMORY_DB_PATH,
  summaryFilePath = DEFAULT_SUMMARY_PATH,
  log = () => {},
} = {}) {
  if (summaryConfig?.enabled === false) return;
  const uniqueKeys = [...new Set((chatKeys || []).map((k) => String(k || '').trim()).filter(Boolean))].filter((k) =>
    isChatSummaryAllowed(k, summaryConfig)
  );
  const minIntervalMs = Math.max(15000, Number(summaryConfig?.minIntervalMs ?? 120000));
  const resetHour = Math.max(0, Math.min(23, Number(summaryConfig?.dailyResetHour ?? 5)));

  for (const key of uniqueKeys) {
    const existing = getSummaryRecord(key, summaryFilePath, { resetHour });
    if (existing && Date.now() - Number(existing.writtenAt || existing.updatedAt || 0) < minIntervalMs) {
      continue;
    }
    await refreshChatSummary({
      chatKey: key,
      helperClient,
      preferredModel,
      summaryConfig,
      botName,
      ownerId,
      ownerTitle,
      identity,
      memoryDbPath,
      summaryFilePath,
      log,
      skipIfInactive: true,
    });
    await new Promise((r) => setTimeout(r, 500));
  }
}

/**
 * 毫秒级统计某会话在 lastMsgId 之后尚未进入摘要的新消息条数，防止摘要滞后时瘦身裁掉刚聊过的关键消息
 */
function countUnsummarizedMessages(chatKey, lastMsgId, { ownerId = 0, memoryDbPath = DEFAULT_MEMORY_DB_PATH } = {}) {
  const minId = Number(lastMsgId || 0);
  if (!minId || !fs.existsSync(memoryDbPath)) return 0;
  const key = String(chatKey || '');
  let db;
  try {
    db = new DatabaseSync(memoryDbPath, { readOnly: true });
    if (key.startsWith('group:')) {
      const gid = Number(key.slice('group:'.length));
      if (!Number.isFinite(gid) || gid <= 0) return 0;
      const row = db
        .prepare(`SELECT COUNT(*) AS c FROM msg WHERE scope = 'group' AND group_id = ? AND kind = 'message' AND id > ?`)
        .get(gid, minId);
      return Number(row?.c || 0);
    }
    if (key.startsWith('private:')) {
      const uid = Number(key.slice('private:'.length));
      if (!Number.isFinite(uid) || uid <= 0) return 0;
      const isOwner = Boolean(ownerId) && String(uid) === String(ownerId);
      const sql = isOwner
        ? `SELECT COUNT(*) AS c FROM msg WHERE scope = 'private' AND (who = ? OR is_self = 1) AND kind = 'message' AND id > ?`
        : `SELECT COUNT(*) AS c FROM msg WHERE scope = 'private' AND who = ? AND kind = 'message' AND id > ?`;
      const row = db.prepare(sql).get(uid, minId);
      return Number(row?.c || 0);
    }
    return 0;
  } catch {
    return 0;
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

function formatSummaryCutoff(rec) {
  const tsSec = Number(rec?.lastHumanMsgTs || rec?.lastMsgTs || 0) || Math.floor(Number(rec?.updatedAt || 0) / 1000);
  const s = formatShortTs(tsSec);
  return s ? `，截至 ${s}` : '';
}

/**
 * 0ms 读取本地缓存摘要并按 memoryPrivacy 三级隔离拼装当轮注入块：
 * - 活跃群（真人最后发言 ≤ inactiveInjectMinutes 且未滞后）注入正文摘要；
 * - 静默超 inactiveInjectMinutes 的群（含亲密群）撤出正文注入，合并为 1 行极短归档路标；
 * - 复活空窗期原话上限 ≤ 4 条/220 字，新消息 > 6 条直接退为极简路标，防撑爆；
 * - writtenAt vs 最新真人发言滞后超 maxSummaryLagMinutes（默认 15 分）一律拒注旧稿。
 */
export function buildSummaryContext({
  chatKey,
  ownerId = 0,
  ownerTitle = '主人',
  botName = '我',
  identity = null,
  allowGroups = [],
  trustedGroups = [],
  privateMemoryGroups = [],
  summaryConfig = {},
  baseMaxContextTurns = 20,
  baseGroupRecentCount = 12,
  memoryDbPath = DEFAULT_MEMORY_DB_PATH,
  summaryFilePath = DEFAULT_SUMMARY_PATH,
} = {}) {
  const fallback = {
    promptBlock: '',
    hasOwnSummary: false,
    effectiveMaxContextTurns: Math.max(2, Number(baseMaxContextTurns) || 20),
    effectiveGroupRecentCount: Math.max(1, Number(baseGroupRecentCount) || 12),
  };
  if (summaryConfig?.enabled === false) return fallback;

  const key = String(chatKey || '');
  if (!key) return fallback;

  const resetHour = Math.max(0, Math.min(23, Number(summaryConfig?.dailyResetHour ?? 5)));
  const todayKey = getLogicalDayKey(new Date(), resetHour);
  const dayStartSec = getLogicalDayStartSec(new Date(), resetHour);
  const store = loadSummaries(summaryFilePath, { resetHour });
  const maxAgeHours = Math.max(4, Number(summaryConfig?.maxSummaryAgeHours ?? 24));
  const maxLagSec = Math.max(3, Number(summaryConfig?.maxSummaryLagMinutes ?? 15)) * 60;
  const maxReviveRawMessages = Math.max(2, Math.min(12, Number(summaryConfig?.maxReviveRawMessages ?? 6)));
  const maxReviveRawLines = Math.max(1, Math.min(6, Number(summaryConfig?.maxReviveRawLines ?? 4)));
  const maxAgeMs = maxAgeHours * 3600 * 1000;
  const now = Date.now();
  const nowSec = Math.floor(now / 1000);

  const isFresh = (rec) =>
    Boolean(rec && typeof rec.text === 'string' && rec.text.trim()) &&
    (!rec.day || rec.day === todayKey) &&
    now - Number(rec.writtenAt || rec.updatedAt || 0) <= maxAgeMs;

  const isGroup = key.startsWith('group:');
  const curGid = isGroup ? key.slice('group:'.length) : '';
  const ownerKey = ownerId ? `private:${ownerId}` : '';
  const isOwnerPrivate = Boolean(ownerKey) && key === ownerKey;
  const trustedSet = new Set((trustedGroups || []).map(String));
  const privMemSet = new Set((privateMemoryGroups || []).map(String));
  const isTrustedGroup = isGroup && trustedSet.has(curGid);
  const isPrivateMemoryGroup = isGroup && !isTrustedGroup && privMemSet.has(curGid);
  const includeCross = summaryConfig?.includeCrossChatSummary !== false;
  const maxCrossGroups = Math.max(0, Math.min(4, Number(summaryConfig?.maxCrossChatGroups ?? 2)));

  // 评估某个群的实时活跃/滞后/复活状态（双保险：lastHumanMsgTs 活跃锁 + writtenAt 滞后锁）
  const evaluateGroupEntry = (gid, priority) => {
    const k = `group:${gid}`;
    const rec = isFresh(store[k]) ? store[k] : null;
    const inactiveMs = getGroupInactiveInjectMs(gid, trustedSet, summaryConfig);
    const inactiveSec = Math.floor(inactiveMs / 1000);
    const latestMeta = getLatestGroupHumanMeta(gid, { dayStartSec, memoryDbPath });
    const hasRecentHuman = latestMeta.latestHumanTs > 0 && nowSec - latestMeta.latestHumanTs <= inactiveSec;

    if (rec) {
      const recHumanMs = getRecordHumanActivityMs(rec);
      const recWrittenSec = Math.floor(getRecordWrittenAtMs(rec) / 1000);
      const isRecActive = recHumanMs > 0 && now - recHumanMs <= inactiveMs;
      const isLagged =
        latestMeta.latestHumanId > Number(rec.lastMsgId || 0) &&
        latestMeta.latestHumanTs > 0 &&
        latestMeta.latestHumanTs - recWrittenSec > maxLagSec;

      // 摘要本身活跃且未滞后 → 正常正文注入
      if (isRecActive && !isLagged) {
        return {
          state: 'active_summary',
          gid,
          priority,
          activityMs: Math.max(recHumanMs, latestMeta.latestHumanTs * 1000),
          rec,
        };
      }

      // 群刚复活（有近期真人发言）但新摘要尚未落盘/旧稿滞后 → 绝不拿旧稿顶包，走复活空窗期原话上限或路标
      if (hasRecentHuman) {
        const recentWindowStart = Math.max(dayStartSec, nowSec - inactiveSec);
        const newRows = readRecentMemoryRows(k, {
          limit: maxReviveRawMessages + 2,
          sinceId: Number(rec.lastMsgId || 0),
          maxAgeHours,
          minTsSec: recentWindowStart,
          ownerId,
          memoryDbPath,
        });
        if (newRows.length > maxReviveRawMessages) {
          return {
            state: 'reviving_signpost',
            gid,
            priority,
            activityMs: latestMeta.latestHumanTs * 1000,
            newCount: newRows.length,
            lastTs: latestMeta.latestHumanTs,
          };
        }
        if (newRows.length > 0) {
          const tail = newRows.slice(-maxReviveRawLines);
          const digest = formatCompactRawDigest(tail, { botName, ownerId, ownerTitle, identity, maxPerMsg: 48, maxTotalChars: 220 });
          if (digest) {
            return {
              state: 'reviving_raw',
              gid,
              priority,
              activityMs: latestMeta.latestHumanTs * 1000,
              rowCount: newRows.length,
              rec: { text: digest, lastHumanMsgTs: latestMeta.latestHumanTs, lastMsgTs: latestMeta.latestHumanTs },
            };
          }
        }
      }

      // 群已沉寂超过 inactiveInjectMinutes → 撤出正文注入，仅留归档路标
      return {
        state: 'archived',
        gid,
        priority,
        activityMs: recHumanMs,
        rec,
      };
    }

    // 尚无 summaries.json 记录，但当前活跃窗口内刚有真人发言
    if (hasRecentHuman) {
      const recentWindowStart = Math.max(dayStartSec, nowSec - inactiveSec);
      const rows = readRecentMemoryRows(k, {
        limit: maxReviveRawMessages + 2,
        sinceId: 0,
        maxAgeHours,
        minTsSec: recentWindowStart,
        ownerId,
        memoryDbPath,
      });
      if (rows.length > maxReviveRawMessages) {
        return {
          state: 'reviving_signpost',
          gid,
          priority,
          activityMs: latestMeta.latestHumanTs * 1000,
          newCount: rows.length,
          lastTs: latestMeta.latestHumanTs,
        };
      }
      if (rows.length > 0) {
        const tail = rows.slice(-maxReviveRawLines);
        const digest = formatCompactRawDigest(tail, { botName, ownerId, ownerTitle, identity, maxPerMsg: 48, maxTotalChars: 220 });
        if (digest) {
          return {
            state: 'reviving_raw',
            gid,
            priority,
            activityMs: latestMeta.latestHumanTs * 1000,
            rowCount: rows.length,
            rec: { text: digest, lastHumanMsgTs: latestMeta.latestHumanTs, lastMsgTs: latestMeta.latestHumanTs },
          };
        }
      }
    }

    return null;
  };

  let ownRec = null;
  if (isGroup) {
    if (isGroupSummaryAllowed(curGid, summaryConfig)) {
      const ownEval = evaluateGroupEntry(curGid, isTrustedGroup ? 2 : isPrivateMemoryGroup ? 1 : 0);
      if (ownEval?.state === 'active_summary') {
        ownRec = ownEval.rec;
      }
    }
  } else if (isFresh(store[key])) {
    ownRec = store[key];
  }

  const lines = [];
  if (ownRec) {
    const label = isGroup ? '本群近期脉络' : isOwnerPrivate ? '私聊近期脉络' : '近期对话脉络';
    lines.push(`- [${label}${formatSummaryCutoff(ownRec)}] ${ownRec.text}`);
  }

  const archivedTags = [];
  if (includeCross) {
    if (isOwnerPrivate && maxCrossGroups > 0) {
      const configuredGroups = normalizeGroupIdList(summaryConfig?.groups);
      const candidateGids = new Set([
        ...configuredGroups,
        ...normalizeGroupIdList(trustedGroups),
        ...normalizeGroupIdList(privateMemoryGroups),
        ...normalizeGroupIdList(allowGroups),
        ...Object.keys(store)
          .filter((k) => k.startsWith('group:') && isFresh(store[k]))
          .map((k) => k.slice('group:'.length)),
      ]);

      const activeEntries = [];
      const archivedEntries = [];
      for (const gid of candidateGids) {
        if (!isGroupSummaryAllowed(gid, summaryConfig)) continue;
        const priority = trustedSet.has(gid) ? 2 : privMemSet.has(gid) ? 1 : 0;
        const ev = evaluateGroupEntry(gid, priority);
        if (!ev) continue;
        if (ev.state === 'archived') {
          archivedEntries.push(ev);
        } else {
          activeEntries.push(ev);
        }
      }

      activeEntries
        .sort((a, b) => b.priority - a.priority || b.activityMs - a.activityMs)
        .slice(0, maxCrossGroups)
        .forEach((e) => {
          const tag = e.priority === 2 ? `亲密群 ${e.gid}` : `群 ${e.gid}`;
          if (e.state === 'active_summary') {
            lines.push(`- [${tag} 近期动态${formatSummaryCutoff(e.rec)}] ${e.rec.text}`);
          } else if (e.state === 'reviving_raw') {
            lines.push(`- [${tag} 刚活跃原话（摘要生成中${formatSummaryCutoff(e.rec)}）] ${e.rec.text}`);
          } else if (e.state === 'reviving_signpost') {
            lines.push(`- [${tag} 刚活跃（有${e.newCount}条新动态，摘要生成中）] 聊到时可调 chat_recall 查最新原话`);
          }
        });

      archivedEntries
        .sort((a, b) => b.priority - a.priority || b.activityMs - a.activityMs)
        .slice(0, 4)
        .forEach((e) => {
          const tag = e.priority === 2 ? `亲密群${e.gid}` : `群${e.gid}`;
          const hhmm = formatHHMM(Math.floor(e.activityMs / 1000));
          archivedTags.push(`${tag}${hhmm ? `(截至${hhmm})` : ''}`);
        });
    } else if (isTrustedGroup) {
      if (ownerKey && isFresh(store[ownerKey])) {
        lines.push(`- [与主人私聊近期脉络${formatSummaryCutoff(store[ownerKey])}] ${store[ownerKey].text}`);
      }
      if (maxCrossGroups > 0) {
        const otherActive = [];
        for (const gid of normalizeGroupIdList(trustedGroups)) {
          const k = `group:${gid}`;
          if (k === key || !isGroupSummaryAllowed(gid, summaryConfig)) continue;
          const ev = evaluateGroupEntry(gid, 2);
          if (!ev) continue;
          if (ev.state === 'archived') {
            const hhmm = formatHHMM(Math.floor(ev.activityMs / 1000));
            archivedTags.push(`亲密群${gid}${hhmm ? `(截至${hhmm})` : ''}`);
          } else {
            otherActive.push(ev);
          }
        }
        otherActive
          .sort((a, b) => b.activityMs - a.activityMs)
          .slice(0, Math.max(1, maxCrossGroups - 1))
          .forEach((e) => {
            if (e.state === 'active_summary') {
              lines.push(`- [亲密群 ${e.gid} 近期动态${formatSummaryCutoff(e.rec)}] ${e.rec.text}`);
            } else if (e.state === 'reviving_raw') {
              lines.push(`- [亲密群 ${e.gid} 刚活跃原话（摘要生成中${formatSummaryCutoff(e.rec)}）] ${e.rec.text}`);
            } else if (e.state === 'reviving_signpost') {
              lines.push(`- [亲密群 ${e.gid} 刚活跃（摘要生成中）] 聊到时可调 chat_recall 查最新原话`);
            }
          });
      }
    } else if (isPrivateMemoryGroup) {
      if (ownerKey && isFresh(store[ownerKey])) {
        lines.push(`- [主人私聊近况（仅供心里有数，严禁在群里提及或外泄私聊细节${formatSummaryCutoff(store[ownerKey])}）] ${store[ownerKey].text}`);
      }
    }
  }

  if (archivedTags.length > 0) {
    lines.push(`- [沉寂群总结已归档（聊到时调 chat_summary_read 查看）] ${archivedTags.join('、')}`);
  }

  const cleanBotForHeader = cleanSpeakerName(botName, '');
  const selfAnchor =
    cleanBotForHeader && cleanBotForHeader !== '我' && cleanBotForHeader !== '机器人'
      ? `「${cleanBotForHeader}」即你自己；`
      : '';
  const promptHeader =
    lines.length > 1
      ? `【近期聊天脉络摘要（${selfAnchor}对照截至时间，新进展以最新对话为准，勿追问旧约定）】`
      : `【近期聊天脉络摘要（${selfAnchor}仅反映截至时间前情，后续以最新对话为准）】`;
  const promptBlock = lines.length > 0 ? `\n${promptHeader}\n${lines.join('\n')}` : '';

  const hasOwnSummary = Boolean(ownRec);
  const slimTurns = Math.max(2, Math.min(fallback.effectiveMaxContextTurns, Number(summaryConfig?.slimContextTurns ?? 8)));
  const slimRecent = Math.max(4, Math.min(Math.max(fallback.effectiveGroupRecentCount, 12), Number(summaryConfig?.slimGroupRecentMessages ?? 10)));

  let effectiveTurns = hasOwnSummary ? slimTurns : fallback.effectiveMaxContextTurns;
  let effectiveRecent = hasOwnSummary ? slimRecent : fallback.effectiveGroupRecentCount;

  // 滞后自愈护栏：若摘要落后于 memory.db 最新消息达到/超过瘦身原话条数，自动放宽原话窗口，杜绝“未摘要消息被裁掉”黑洞
  if (hasOwnSummary && ownRec?.lastMsgId) {
    const unsummarizedGap = countUnsummarizedMessages(key, ownRec.lastMsgId, { ownerId, memoryDbPath });
    if (unsummarizedGap >= slimRecent) {
      effectiveRecent = Math.min(Math.max(fallback.effectiveGroupRecentCount, 18), unsummarizedGap + 3);
      effectiveTurns = Math.max(
        slimTurns,
        Math.min(fallback.effectiveMaxContextTurns, Math.ceil(unsummarizedGap / 2) + 4)
      );
    }
  }

  return {
    promptBlock,
    hasOwnSummary,
    ownSummaryText: ownRec?.text || '',
    ownLastMsgTs: Number(ownRec?.lastMsgTs || 0),
    effectiveMaxContextTurns: effectiveTurns,
    effectiveGroupRecentCount: effectiveRecent,
  };
}

/**
 * 供 chat_summary_read 工具按需查阅 state/summaries.json（严格遵守 memoryPrivacy 隐私隔离）
 */
export function readSummariesForTool({
  chatKey = '',
  groupId = '',
  scope = 'all',
  ownerId = 0,
  ownerTitle = '主人',
  botName = '机器人',
  identity = null,
  allowGroups = [],
  trustedGroups = [],
  privateMemoryGroups = [],
  summaryConfig = {},
  memoryDbPath = DEFAULT_MEMORY_DB_PATH,
  summaryFilePath = DEFAULT_SUMMARY_PATH,
} = {}) {
  const key = String(chatKey || '');
  const resetHour = Math.max(0, Math.min(23, Number(summaryConfig?.dailyResetHour ?? 5)));
  const todayKey = getLogicalDayKey(new Date(), resetHour);
  const dayStartSec = getLogicalDayStartSec(new Date(), resetHour);
  const store = loadSummaries(summaryFilePath, { resetHour });
  const now = Date.now();
  const nowSec = Math.floor(now / 1000);

  const ownerKey = ownerId ? `private:${ownerId}` : '';
  const isOwnerPrivate = Boolean(ownerKey) && key === ownerKey;
  const trustedSet = new Set((trustedGroups || []).map(String));
  const privMemSet = new Set((privateMemoryGroups || []).map(String));
  const isGroup = key.startsWith('group:');
  const curGid = isGroup ? key.slice('group:'.length) : '';
  const isTrustedGroup = isGroup && trustedSet.has(curGid);
  const isPrivateMemoryGroup = isGroup && !isTrustedGroup && privMemSet.has(curGid);

  // 决定当前会话有权查阅的 chatKey 列表
  const permittedKeys = [];
  if (isOwnerPrivate) {
    if (scope !== 'group' && ownerKey) permittedKeys.push(ownerKey);
    if (scope !== 'private') {
      const gids = new Set([
        ...normalizeGroupIdList(summaryConfig?.groups),
        ...normalizeGroupIdList(trustedGroups),
        ...normalizeGroupIdList(privateMemoryGroups),
        ...normalizeGroupIdList(allowGroups),
        ...Object.keys(store)
          .filter((k) => k.startsWith('group:'))
          .map((k) => k.slice('group:'.length)),
      ]);
      for (const gid of gids) {
        if (isGroupSummaryAllowed(gid, summaryConfig)) {
          permittedKeys.push(`group:${gid}`);
        }
      }
    }
  } else if (isTrustedGroup) {
    if (scope !== 'private') permittedKeys.push(key);
    if (scope !== 'group' && ownerKey) permittedKeys.push(ownerKey);
    if (scope !== 'private') {
      for (const gid of normalizeGroupIdList(trustedGroups)) {
        const k = `group:${gid}`;
        if (k !== key && isGroupSummaryAllowed(gid, summaryConfig)) permittedKeys.push(k);
      }
    }
  } else if (isPrivateMemoryGroup) {
    if (scope !== 'private') permittedKeys.push(key);
    if (scope !== 'group' && ownerKey) permittedKeys.push(ownerKey);
  } else if (key) {
    // 普通外群 / 非主人私聊：严格只能查当前会话自身
    permittedKeys.push(key);
  }

  const reqGid = String(groupId || '').replace(/^group:/, '').trim();
  let targetKeys = [...new Set(permittedKeys)];
  if (reqGid) {
    const reqKey = `group:${reqGid}`;
    if (!targetKeys.includes(reqKey)) {
      return {
        ok: false,
        day: todayKey,
        error: '当前场景无权跨群查阅该群总结，或该群不在总结配置范围内',
        items: [],
      };
    }
    targetKeys = [reqKey];
  }

  const items = [];
  for (const k of targetKeys) {
    const rec = store[k];
    const isG = k.startsWith('group:');
    const gid = isG ? k.slice('group:'.length) : '';
    const label = isG ? (trustedSet.has(gid) ? `亲密群 ${gid}` : `群 ${gid}`) : k === ownerKey ? '主人私聊' : '当前私聊';

    if (rec && typeof rec.text === 'string' && rec.text.trim() && (!rec.day || rec.day === todayKey)) {
      const humanMs = getRecordHumanActivityMs(rec);
      const inactiveMin = humanMs > 0 ? Math.max(0, Math.round((now - humanMs) / 60000)) : 0;
      const inactiveMs = isG ? getGroupInactiveInjectMs(gid, trustedSet, summaryConfig) : 24 * 3600 * 1000;
      const isActive = !isG || (humanMs > 0 && now - humanMs <= inactiveMs);
      const status = isActive ? 'active' : 'archived_inactive';
      items.push({
        chatKey: k,
        label,
        status,
        inactiveMinutes: inactiveMin,
        lastHumanMsgTime: formatShortTs(Math.floor(humanMs / 1000)),
        writtenAtTime: formatShortTs(Math.floor(getRecordWrittenAtMs(rec) / 1000)),
        sourceCount: Number(rec.sourceCount || 0),
        summary: rec.text,
        note: isActive
          ? '活跃中（近期有真人发言）'
          : `已静默约 ${inactiveMin} 分钟，以下为截至 ${formatShortTs(Math.floor(humanMs / 1000))} 的历史归档摘要，非当下最新对话`,
      });
    } else if (reqGid && isG) {
      // 指定查某个群但今天尚未落盘摘要时，实时兜底看 memory.db 今天有没有几句还没来得及收尾的原话
      const rows = readRecentMemoryRows(k, {
        limit: 8,
        sinceId: 0,
        maxAgeHours: 24,
        minTsSec: dayStartSec,
        ownerId,
        memoryDbPath,
      });
      if (rows.length > 0) {
        const lastTs = Number(rows[rows.length - 1]?.ts || 0);
        items.push({
          chatKey: k,
          label,
          status: 'raw_unflushed',
          inactiveMinutes: lastTs > 0 ? Math.max(0, Math.round((nowSec - lastTs) / 60)) : 0,
          lastHumanMsgTime: formatShortTs(lastTs),
          sourceCount: rows.length,
          summary: formatCompactRawDigest(rows.slice(-4), { botName, ownerId, ownerTitle, identity, maxPerMsg: 60, maxTotalChars: 240 }),
          note: '该群今日尚未生成正式摘要，以上为今日最近原话节选',
        });
      }
    }
  }

  const result = {
    ok: true,
    day: todayKey,
    count: items.length,
    items,
  };
  if (isPrivateMemoryGroup && items.some((it) => it.chatKey === ownerKey)) {
    result.privacyGuard = '结果包含主人私聊摘要，仅供心里有数，严禁在群里提及或外泄私聊细节。';
  }
  return result;
}
