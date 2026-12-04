/**
 * 免费小模型滚动聊天摘要引擎（src/summary.js）
 *
 * 设计目标：
 *   1. 直接通过 Node 22 原生 `node:sqlite` 只读查询 `state/memory.db` 的 `msg` 表（私聊与群聊同表，毫秒级读取）；
 *   2. 后台异步调用共用免费小模型（如智谱 glm-4-flash），按会话分桶增量滚动生成 ≤200 字精炼摘要，落盘至 `state/summaries.json`，回复主路径 0ms 零延迟；
 *   3. 注入主模型时严格遵守 `memoryPrivacy` 三级隔离：
 *      - 主人私聊 / 亲密小群（trustedGroups）：自动拼装本会话摘要 + 互通侧摘要（清晰标明来源，防串台）；
 *      - 熟人互通群（privateMemoryGroups）：拼本群摘要 + 带防泄密硬约束的主人近况参考；
 *      - 普通外部群 / 非主人私聊：严格只注入本会话自身摘要，绝不泄露私聊或他群内容；
 *   4. 当本会话已有新鲜摘要时，自动将每轮原始对话窗瘦身为 `slimContextTurns`（默认 5 轮）+ 群聊原话 `slimGroupRecentMessages`（默认 4 条），大幅省主模型 token；无摘要或小模型未配置时自动无缝回退完整条数。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getBotRuntime } from './runtime.js';

const ROOT = getBotRuntime().dataRoot;
const DEFAULT_SUMMARY_PATH = path.join(ROOT, 'state', 'summaries.json');
const DEFAULT_MEMORY_DB_PATH = path.join(ROOT, 'state', 'memory.db');

const pendingCounts = new Map();
const lastAttemptAt = new Map();
const inFlight = new Set();

let cachedStore = null;
let cachedMtimeMs = 0;

export function getSummaryFilePath() {
  return DEFAULT_SUMMARY_PATH;
}

export function ensureSummaryFile(filePath = DEFAULT_SUMMARY_PATH) {
  const existed = fs.existsSync(filePath);
  if (!existed) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, '{}\n', 'utf8');
  }
  return existed;
}

export function loadSummaries(filePath = DEFAULT_SUMMARY_PATH) {
  try {
    if (!fs.existsSync(filePath)) return {};
    const stat = fs.statSync(filePath);
    if (filePath === DEFAULT_SUMMARY_PATH && cachedStore && stat.mtimeMs === cachedMtimeMs) {
      return cachedStore;
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const clean = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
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

export function getSummaryRecord(chatKey, filePath = DEFAULT_SUMMARY_PATH) {
  const store = loadSummaries(filePath);
  const rec = store[String(chatKey || '')];
  return rec && typeof rec === 'object' && typeof rec.text === 'string' && rec.text.trim() ? rec : null;
}

function formatShortTs(tsSec) {
  const d = new Date(Number(tsSec || 0) * 1000);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * 直接用 Node 原生只读 SQLite 读取 state/memory.db 中某会话的近期记录（毫秒级，不拉起 Python）
 */
export function readRecentMemoryRows(
  chatKey,
  {
    limit = 35,
    sinceId = 0,
    maxAgeHours = 48,
    ownerId = 0,
    memoryDbPath = DEFAULT_MEMORY_DB_PATH,
  } = {}
) {
  if (!fs.existsSync(memoryDbPath)) return [];
  const key = String(chatKey || '');
  const cap = Math.max(5, Math.min(80, Number(limit) || 35));
  const minTs = Date.now() / 1000 - Math.max(1, Number(maxAgeHours) || 48) * 3600;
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
           ORDER BY ts DESC, id DESC
           LIMIT ?`
        )
        .all(gid, minTs, minId, cap);
    } else if (key.startsWith('private:')) {
      const uid = Number(key.slice('private:'.length));
      if (!Number.isFinite(uid) || uid <= 0) return [];
      const isOwner = Boolean(ownerId) && String(uid) === String(ownerId);
      // 主人私聊包含主人发言与机器人回复（is_self=1）；非主人私聊仅读取该用户记录防串线
      const sql = isOwner
        ? `SELECT id, who, who_name, is_self, text, ts
           FROM msg
           WHERE scope = 'private' AND (who = ? OR is_self = 1) AND kind = 'message' AND ts >= ? AND id > ?
           ORDER BY ts DESC, id DESC
           LIMIT ?`
        : `SELECT id, who, who_name, is_self, text, ts
           FROM msg
           WHERE scope = 'private' AND who = ? AND kind = 'message' AND ts >= ? AND id > ?
           ORDER BY ts DESC, id DESC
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

function cleanSummaryOutput(raw, maxChars = 480) {
  let s = String(raw || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^["'「『【]+|["'」』】]+$/g, '')
    .replace(/^(?:摘要|总结|聊天摘要|近期聊天摘要)\s*[:：]\s*/i, '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  const cap = Math.max(120, Math.min(800, Number(maxChars) || 480));
  if (s.length > cap) {
    s = `${s.slice(0, cap - 1).trim()}…`;
  }
  return s;
}

/**
 * 调用共用免费小模型为单个会话增量滚动生成摘要并落盘 state/summaries.json
 */
export async function refreshChatSummary({
  chatKey,
  helperClient,
  preferredModel = '',
  summaryConfig = {},
  botName = '我',
  ownerId = 0,
  memoryDbPath = DEFAULT_MEMORY_DB_PATH,
  summaryFilePath = DEFAULT_SUMMARY_PATH,
  log = () => {},
  force = false,
} = {}) {
  const key = String(chatKey || '');
  if (!key || !helperClient?.quickText) {
    return { ok: false, updated: false, reason: 'no_helper' };
  }
  if (inFlight.has(key)) {
    return { ok: false, updated: false, reason: 'in_flight' };
  }

  const maxAgeHours = Math.max(4, Number(summaryConfig?.maxSummaryAgeHours ?? 48));
  const maxSource = Math.max(10, Math.min(80, Number(summaryConfig?.maxSourceMessages ?? 45)));
  const maxChars = Math.max(120, Math.min(800, Number(summaryConfig?.maxSummaryChars ?? 480)));
  const minMessagesToInit = Math.max(3, Math.min(10, Math.min(Number(summaryConfig?.triggerEveryMessages ?? 6), 5)));

  const existing = getSummaryRecord(key, summaryFilePath);
  const existingValid =
    existing &&
    Date.now() - Number(existing.updatedAt || 0) <= maxAgeHours * 3600 * 1000 &&
    Number(existing.lastMsgId || 0) > 0;

  const rows = readRecentMemoryRows(key, {
    limit: maxSource,
    sinceId: existingValid ? Number(existing.lastMsgId || 0) : 0,
    maxAgeHours,
    ownerId,
    memoryDbPath,
  });

  if (rows.length === 0) {
    return { ok: true, updated: false, reason: 'no_new_rows' };
  }
  if (!existingValid && !force && rows.length < minMessagesToInit) {
    return { ok: true, updated: false, reason: 'too_few_rows' };
  }

  inFlight.add(key);
  lastAttemptAt.set(key, Date.now());
  try {
    const transcript = rows
      .map((r) => {
        const who = r.is_self ? botName : String(r.who_name || r.who || '对方').slice(0, 16);
        const body = String(r.text || '').replace(/\s+/g, ' ').slice(0, 120);
        return `${formatShortTs(r.ts)} ${who}: ${body}`;
      })
      .join('\n');

    const prevBlock = existingValid ? `【上一版摘要】\n${existing.text}\n\n` : '';
    const sceneLabel = key.startsWith('group:') ? '群聊' : '私聊';
    const prompt =
      `你是聊天记录整理助手。请把下面的${sceneLabel}近期对话整理成一段详尽但紧凑的中文脉络摘要，供角色「${botName}」在不翻看大量原始消息的情况下准确接上全部前情。\n` +
      `要求：\n` +
      `1. 字数控制在 ${Math.round(maxChars * 0.55)}~${maxChars} 字以内（内容少时简短如实总结，绝不凑字数），写成自然连贯的一段纯文本，不要分点列表、不要标题、不要引号；\n` +
      `2. 详细保留：具体人名与各自做了/说了什么、聊到的主要话题与关键细节、刚玩过的梗/外号/笑点原词、明确约定或待办事项、明显的情绪转折或互动氛围；\n` +
      `3. 若有【上一版摘要】，将其与新增记录融合成最新状态，保留仍有效的前情与约定，淘汰已过时的寒暄碎话；严格忠于原文，绝不编造未出现的信息。\n\n` +
      `${prevBlock}【新增近期记录（共 ${rows.length} 条）】\n${transcript}`;

    const raw = await helperClient.quickText(prompt, {
      preferredModel: preferredModel || '',
      maxTokens: Math.max(320, Math.round(maxChars * 1.6)),
      timeoutMs: Math.max(6000, Number(summaryConfig?.timeoutMs ?? 12000)),
    });
    const text = cleanSummaryOutput(raw, maxChars);
    if (!text) {
      return { ok: false, updated: false, reason: 'empty_output' };
    }

    const lastRow = rows[rows.length - 1];
    const store = loadSummaries(summaryFilePath);
    store[key] = {
      text,
      lastMsgId: Number(lastRow.id || 0),
      lastMsgTs: Number(lastRow.ts || Date.now() / 1000),
      updatedAt: Date.now(),
      sourceCount: rows.length,
    };
    saveSummaries(store, summaryFilePath);
    pendingCounts.set(key, 0);
    log(`[summary] 已更新 ${key} 滚动摘要（吸收 ${rows.length} 条 -> ${text.length} 字）`);
    return { ok: true, updated: true, text, sourceCount: rows.length };
  } catch (err) {
    log(`[summary] 更新 ${key} 摘要失败:`, err?.message || err);
    return { ok: false, updated: false, error: err?.message || String(err) };
  } finally {
    inFlight.delete(key);
  }
}

/**
 * 收到/发出一条消息后调用：0ms 记录计数，达到阈值且满足冷却时在后台异步刷新滚动摘要
 */
export function noteMessageForSummary({
  chatKey,
  helperClient,
  preferredModel = '',
  summaryConfig = {},
  botName = '我',
  ownerId = 0,
  isProactive = false,
  memoryDbPath = DEFAULT_MEMORY_DB_PATH,
  summaryFilePath = DEFAULT_SUMMARY_PATH,
  log = () => {},
} = {}) {
  if (summaryConfig?.enabled === false || !helperClient?.quickText) return;
  if (isProactive) return; // 单方面主动冒泡不推动摘要刷新，防止陈年旧话题自我循环续命
  const key = String(chatKey || '');
  if (!key || inFlight.has(key)) return;

  const count = (pendingCounts.get(key) || 0) + 1;
  pendingCounts.set(key, count);

  const triggerEvery = Math.max(3, Number(summaryConfig?.triggerEveryMessages ?? 6));
  const minIntervalMs = Math.max(15000, Number(summaryConfig?.minIntervalMs ?? 60000));
  const existing = getSummaryRecord(key, summaryFilePath);
  const lastAt = Math.max(Number(existing?.updatedAt || 0), lastAttemptAt.get(key) || 0);
  const elapsed = Date.now() - lastAt;

  // 若尚无摘要且已有一定历史，收到消息后尽快首建；已有摘要则按条数+冷却双门控滚动更新
  const shouldInit = !existing && elapsed >= Math.min(30000, minIntervalMs);
  const shouldRoll = Boolean(existing) && count >= triggerEvery && elapsed >= minIntervalMs;
  if (!shouldInit && !shouldRoll) return;

  void refreshChatSummary({
    chatKey: key,
    helperClient,
    preferredModel,
    summaryConfig,
    botName,
    ownerId,
    memoryDbPath,
    summaryFilePath,
    log,
  });
}

/**
 * 启动预热：后台串行温和为活跃会话补建/刷新缺失摘要（0 阻塞上线）
 */
export async function warmupSummaries({
  chatKeys = [],
  helperClient,
  preferredModel = '',
  summaryConfig = {},
  botName = '我',
  ownerId = 0,
  memoryDbPath = DEFAULT_MEMORY_DB_PATH,
  summaryFilePath = DEFAULT_SUMMARY_PATH,
  log = () => {},
} = {}) {
  if (summaryConfig?.enabled === false || !helperClient?.quickText) return;
  const uniqueKeys = [...new Set((chatKeys || []).map((k) => String(k || '').trim()).filter(Boolean))];
  const minIntervalMs = Math.max(15000, Number(summaryConfig?.minIntervalMs ?? 120000));

  for (const key of uniqueKeys) {
    const existing = getSummaryRecord(key, summaryFilePath);
    if (existing && Date.now() - Number(existing.updatedAt || 0) < minIntervalMs) {
      continue;
    }
    await refreshChatSummary({
      chatKey: key,
      helperClient,
      preferredModel,
      summaryConfig,
      botName,
      ownerId,
      memoryDbPath,
      summaryFilePath,
      log,
    });
    await new Promise((r) => setTimeout(r, 800));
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
  const tsSec = Number(rec?.lastMsgTs || 0) || Math.floor(Number(rec?.updatedAt || 0) / 1000);
  const s = formatShortTs(tsSec);
  return s ? `，截至 ${s}` : '';
}

/**
 * 0ms 读取本地缓存摘要并按 memoryPrivacy 三级隔离拼装当轮注入块，同时返回是否可瘦身原始上下文条数
 */
export function buildSummaryContext({
  chatKey,
  ownerId = 0,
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

  const store = loadSummaries(summaryFilePath);
  const maxAgeMs = Math.max(4, Number(summaryConfig?.maxSummaryAgeHours ?? 48)) * 3600 * 1000;
  const now = Date.now();
  const isFresh = (rec) =>
    Boolean(rec && typeof rec.text === 'string' && rec.text.trim()) &&
    now - Number(rec.updatedAt || 0) <= maxAgeMs;

  const ownRec = isFresh(store[key]) ? store[key] : null;
  const lines = [];

  const ownerKey = ownerId ? `private:${ownerId}` : '';
  const isOwnerPrivate = Boolean(ownerKey) && key === ownerKey;
  const trustedSet = new Set((trustedGroups || []).map(String));
  const privMemSet = new Set((privateMemoryGroups || []).map(String));
  const isGroup = key.startsWith('group:');
  const curGid = isGroup ? key.slice('group:'.length) : '';
  const isTrustedGroup = isGroup && trustedSet.has(curGid);
  const isPrivateMemoryGroup = isGroup && !isTrustedGroup && privMemSet.has(curGid);
  const includeCross = summaryConfig?.includeCrossChatSummary !== false;
  const maxCrossGroups = Math.max(0, Math.min(4, Number(summaryConfig?.maxCrossChatGroups ?? 2)));

  if (ownRec) {
    const label = isGroup ? '本群近期脉络' : isOwnerPrivate ? '私聊近期脉络' : '近期对话脉络';
    lines.push(`- [${label}${formatSummaryCutoff(ownRec)}] ${ownRec.text}`);
  }

  if (includeCross) {
    if (isOwnerPrivate && maxCrossGroups > 0) {
      const groupEntries = Object.entries(store)
        .filter(([k, rec]) => k.startsWith('group:') && isFresh(rec))
        .map(([k, rec]) => {
          const gid = k.slice('group:'.length);
          const priority = trustedSet.has(gid) ? 2 : privMemSet.has(gid) ? 1 : 0;
          return { gid, rec, priority };
        })
        .filter((e) => e.priority > 0 || now - Number(e.rec.updatedAt || 0) <= 24 * 3600 * 1000)
        .sort((a, b) => b.priority - a.priority || Number(b.rec.updatedAt || 0) - Number(a.rec.updatedAt || 0))
        .slice(0, maxCrossGroups);

      for (const e of groupEntries) {
        const tag = e.priority === 2 ? `亲密群 ${e.gid}` : `群 ${e.gid}`;
        lines.push(`- [${tag} 近期动态${formatSummaryCutoff(e.rec)}] ${e.rec.text}`);
      }
    } else if (isTrustedGroup) {
      if (ownerKey && isFresh(store[ownerKey])) {
        lines.push(`- [与主人私聊近期脉络${formatSummaryCutoff(store[ownerKey])}] ${store[ownerKey].text}`);
      }
      if (maxCrossGroups > 0) {
        const otherTrusted = Object.entries(store)
          .filter(([k, rec]) => k.startsWith('group:') && k !== key && trustedSet.has(k.slice('group:'.length)) && isFresh(rec))
          .sort((a, b) => Number(b[1].updatedAt || 0) - Number(a[1].updatedAt || 0))
          .slice(0, Math.max(1, maxCrossGroups - 1));
        for (const [k, rec] of otherTrusted) {
          lines.push(`- [亲密群 ${k.slice('group:'.length)} 近期动态${formatSummaryCutoff(rec)}] ${rec.text}`);
        }
      }
    } else if (isPrivateMemoryGroup) {
      if (ownerKey && isFresh(store[ownerKey])) {
        lines.push(`- [主人私聊近况（仅供心里有数，严禁在群里提及或外泄私聊细节${formatSummaryCutoff(store[ownerKey])}）] ${store[ownerKey].text}`);
      }
    }
  }

  const promptHeader =
    lines.length > 1
      ? '【近期聊天脉络摘要（小模型滚动整理；注意对照各渠道截至时间，若亲密群/私聊有更新进展，一律以较新时间点为准，勿再追问已变更的旧约定）】'
      : '【近期聊天脉络摘要（小模型滚动整理；仅反映截至括号时间的前情，之后的新进展一律以最新对话为准）】';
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
