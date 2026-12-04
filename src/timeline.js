/**
 * 今日共享时间线 & 私聊↔亲密群无缝接话引擎（src/timeline.js）
 *
 * 解决两大跨聊/中期失忆痛点：
 *   1. 今日共享时间线（state/today-timeline.json）：
 *      - 群里一天刷上千条水话时，滚动摘要很快就会把 2~12 小时前的关键决定（如“改吃麻辣烫”“不加宽粉”“这周只修 bug”）洗掉；
 *      - 后台由免费 helperLlm 定期将当天【主人私聊 + 亲密小群】合并提炼成 6~8 条纯事实时间线（总计 ~180 字，次日零点自动清空）；
 *      - 私聊与亲密小群共享同一份今日大脑，彻底消除跨聊失忆断层；严格隔离普通外群与熟人群（0 泄漏）。
 *   2. 私聊 ↔ 亲密群无缝接话桥（buildCrossChatBridgeBlock）：
 *      - 默认仅对无状态 HTTP 模型（sessionMode === 'http'）生效，用完即丢不写入 context.db；
 *      - 当从亲密群刚聊完切到私聊（或私聊刚聊完切回亲密群）时，当轮临时带入另一边最近几条原话，消除窗口割裂感。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getBotRuntime } from './runtime.js';

const ROOT = getBotRuntime().dataRoot;
const DEFAULT_MEMORY_DB_PATH = path.join(ROOT, 'state', 'memory.db');
const DEFAULT_TIMELINE_PATH = path.join(ROOT, 'state', 'today-timeline.json');

let cachePath = '';
let cacheData = null;
const pendingCount = { count: 0, ownerTouched: false };
let inFlight = false;
let lastAttemptAt = 0;

export function getTimelineFilePath() {
  return DEFAULT_TIMELINE_PATH;
}

export function getLocalDayString(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getLocalDayStartSec(date = new Date()) {
  return Math.floor(new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0).getTime() / 1000);
}

function formatHHMM(tsSec) {
  const d = new Date(Number(tsSec || 0) * 1000);
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function emptyStore(day = getLocalDayString()) {
  return {
    day,
    lastMsgId: 0,
    updatedAt: 0,
    items: [],
  };
}

export function ensureTimelineFile(filePath = DEFAULT_TIMELINE_PATH) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, JSON.stringify(emptyStore(), null, 2), 'utf8');
  }
}

function loadTimelineStore(filePath = DEFAULT_TIMELINE_PATH) {
  const today = getLocalDayString();
  if (cacheData && cachePath === filePath && cacheData.day === today) {
    return cacheData;
  }
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (parsed && parsed.day === today && Array.isArray(parsed.items)) {
        cachePath = filePath;
        cacheData = parsed;
        return cacheData;
      }
    }
  } catch {}
  cachePath = filePath;
  cacheData = emptyStore(today);
  return cacheData;
}

function saveTimelineStore(store, filePath = DEFAULT_TIMELINE_PATH) {
  ensureTimelineFile(filePath);
  cachePath = filePath;
  cacheData = store;
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

/** 读取今天【主人私聊 + 亲密小群】新增消息（优先完整保留主人发言与关键互动，防群里水话挤爆输入） */
function readTodaySharedRows({
  sinceId = 0,
  ownerId = 0,
  trustedGroups = [],
  memoryDbPath = DEFAULT_MEMORY_DB_PATH,
} = {}) {
  if (!fs.existsSync(memoryDbPath)) return { rows: [], maxId: sinceId };
  const ownerNum = Number(ownerId || 0);
  const tNums = (trustedGroups || []).map(Number).filter((n) => Number.isFinite(n) && n > 0);
  const dayStart = getLocalDayStartSec();

  const scopes = [];
  const params = [];
  if (ownerNum > 0) {
    scopes.push(`(scope = 'private' AND (who = ? OR is_self = 1))`);
    params.push(ownerNum);
  }
  if (tNums.length > 0) {
    scopes.push(`(scope = 'group' AND group_id IN (${tNums.map(() => '?').join(',')}))`);
    params.push(...tNums);
  }
  if (scopes.length === 0) return { rows: [], maxId: sinceId };

  let db;
  try {
    db = new DatabaseSync(memoryDbPath, { readOnly: true });
    // 1. 取出今天最新 80 条新增的主人发言（倒序取最新再正序排，绝不被早上的闲聊挤掉晚上的大事）
    const ownerRows =
      ownerNum > 0
        ? db
            .prepare(
              `SELECT id, scope, group_id, who, who_name, is_self, text, ts
               FROM msg
               WHERE kind = 'message' AND ts >= ? AND id > ?
                 AND who = ? AND is_self = 0
                 AND (${scopes.join(' OR ')})
               ORDER BY ts DESC, id DESC
               LIMIT 80`
            )
            .all(dayStart, sinceId, ownerNum, ...params)
            .reverse()
        : [];

    // 2. 再取最近 40 条共享会话互动（含机器人与亲密群成员上下文）
    const recentRows = db
      .prepare(
        `SELECT id, scope, group_id, who, who_name, is_self, text, ts
         FROM msg
         WHERE kind = 'message' AND ts >= ? AND id > ?
           AND (${scopes.join(' OR ')})
         ORDER BY ts DESC, id DESC
         LIMIT 40`
      )
      .all(dayStart, sinceId, ...params)
      .reverse();

    const byId = new Map();
    for (const r of [...ownerRows, ...recentRows]) {
      const txt = String(r.text || '').trim();
      if (!txt || txt === '[图片]' || txt === '[动画表情]') continue;
      byId.set(r.id, r);
    }
    const merged = [...byId.values()].sort((a, b) => a.ts - b.ts || a.id - b.id);
    const maxIdRow = db
      .prepare(
        `SELECT MAX(id) AS mid FROM msg WHERE kind = 'message' AND ts >= ? AND (${scopes.join(' OR ')})`
      )
      .get(dayStart, ...params);
    return { rows: merged, maxId: Math.max(sinceId, Number(maxIdRow?.mid || 0)) };
  } catch {
    return { rows: [], maxId: sinceId };
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

function parseTimelineLines(raw, maxItems = 8, maxCharsPerItem = 40) {
  const cleaned = String(raw || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/```[a-z]*\s*/gi, '')
    .replace(/```/g, '')
    .trim();
  if (!cleaned || /^(无|暂无|没有新事件|NONE)$/i.test(cleaned)) return [];

  const items = [];
  const seen = new Set();
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.replace(/^(?:[\s\-*•]+|\d+[.)、]\s*)+/, '').trim();
    if (!line || line.length < 6) continue;
    const m = line.match(/^\[?(\d{1,2}:\d{2})\]?\s*(?:\[?(私聊|亲密群|群聊)\]?)?\s*[:：\-]?\s*(.+)$/);
    let time = '';
    let source = '';
    let text = line;
    if (m) {
      time = m[1].padStart(5, '0');
      source = m[2] === '群聊' ? '亲密群' : m[2] || '';
      text = m[3].trim();
    }
    text = text.replace(/\s+/g, ' ').slice(0, maxCharsPerItem);
    if (text.length < 4) continue;
    const dedup = `${time}|${text.slice(0, 14)}`;
    if (seen.has(dedup)) continue;
    seen.add(dedup);
    items.push({ time, source, text });
    if (items.length >= maxItems) break;
  }
  return items;
}

/** 后台调用免费小模型更新今天的共享大事记时间线 */
export async function refreshTodayTimeline({
  helperClient,
  preferredModel = '',
  timelineConfig = {},
  botName = '我',
  ownerId = 0,
  ownerTitle = '主人',
  trustedGroups = [],
  memoryDbPath = DEFAULT_MEMORY_DB_PATH,
  timelineFilePath = DEFAULT_TIMELINE_PATH,
  force = false,
  log = () => {},
} = {}) {
  if (timelineConfig?.enabled === false || !helperClient?.quickText) {
    return { ok: false, skipped: true, reason: 'disabled_or_no_helper' };
  }
  if (inFlight) return { ok: false, skipped: true, reason: 'in_flight' };

  const store = loadTimelineStore(timelineFilePath);
  const maxItems = Math.max(4, Math.min(12, Number(timelineConfig?.maxItems ?? 8)));
  const maxCharsPerItem = Math.max(24, Math.min(60, Number(timelineConfig?.maxCharsPerItem ?? 40)));
  const { rows, maxId } = readTodaySharedRows({
    sinceId: store.lastMsgId,
    ownerId,
    trustedGroups,
    memoryDbPath,
  });
  if (rows.length === 0) {
    return { ok: true, updated: false, reason: 'no_new_rows' };
  }
  if (!force && store.items.length > 0 && rows.length < 3) {
    return { ok: true, updated: false, reason: 'too_few_rows' };
  }

  inFlight = true;
  lastAttemptAt = Date.now();
  try {
    const ownerNum = Number(ownerId || 0);
    const transcript = rows
      .map((r) => {
        const ch = r.scope === 'private' ? '私聊' : '亲密群';
        const who = r.is_self
          ? botName
          : ownerNum > 0 && Number(r.who) === ownerNum
            ? ownerTitle
            : String(r.who_name || '成员').slice(0, 10);
        const body = String(r.text || '').replace(/\s+/g, ' ').slice(0, 100);
        return `${formatHHMM(r.ts)} [${ch}] ${who}: ${body}`;
      })
      .join('\n');

    const prevBlock =
      store.items.length > 0
        ? `【已整理的今日大事记】\n${store.items
            .map((it) => `${it.time || '--:--'} ${it.source ? `[${it.source}] ` : ''}${it.text}`)
            .join('\n')}\n\n`
        : '';

    const prompt =
      `你是「${botName}」的今日生活记忆整理员。请从下面的【私聊 + 亲密群】今日聊天记录中，用**第三人称事实总结**提炼并合并成一份极简的「今日大事记时间线」，确保${botName}在私聊和亲密群之间切换时永远记得今天发生过的真实正事。\n` +
      `严格要求：\n` +
      `1. 最多输出 ${maxItems} 行，每行严格格式：HH:MM [私聊或亲密群] 一句第三人称事实总结（每行不超过 ${maxCharsPerItem} 字），例如：18:30 [亲密群] ${ownerTitle}临时改主意换了晚饭并提到个人忌口\n` +
      `2. 严禁直接照抄原话台词、玩梗段子、歌词、角色扮演整活语录（如学猫叫、自称某AI、玩梗台词等一律忽略）；\n` +
      `3. 只提炼真实生活事实与决定：${ownerTitle}今天吃了/点了什么、买了什么、到家/出门行程、计划变更（如取消某事改做另一事）、新透露的饮食/生活偏好、对项目/功能的安排或明确约定；\n` +
      `4. 若后面的消息推翻/更新了前面的计划，必须保留最新结论并删掉已过时的旧计划；不要输出任何开场白、序号或解释；若没有实质事实，只输出 NONE。\n\n` +
      `${prevBlock}【今日新增聊天记录（共 ${rows.length} 条）】\n${transcript}`;

    const raw = await helperClient.quickText(prompt, {
      preferredModel: preferredModel || '',
      maxTokens: 420,
      timeoutMs: Math.max(8000, Number(timelineConfig?.timeoutMs ?? 20000)),
    });
    const parsedItems = parseTimelineLines(raw, maxItems, maxCharsPerItem);
    const nextStore = {
      day: getLocalDayString(),
      lastMsgId: maxId,
      updatedAt: Date.now(),
      items: parsedItems.length > 0 ? parsedItems : store.items,
    };
    saveTimelineStore(nextStore, timelineFilePath);
    pendingCount.count = 0;
    pendingCount.ownerTouched = false;
    log(`[timeline] 已更新今日共享时间线（吸收 ${rows.length} 条 -> ${nextStore.items.length} 条大事记）`);
    return { ok: true, updated: true, count: nextStore.items.length, items: nextStore.items };
  } catch (err) {
    log('[timeline] 更新今日共享时间线失败:', err?.message || err);
    return { ok: false, updated: false, error: err?.message || String(err) };
  } finally {
    inFlight = false;
  }
}

/** 收到/发出私聊或亲密群消息后 0ms 记录，达到条件时后台异步更新今日共享时间线 */
export function noteMessageForTimeline({
  chatKey = '',
  isOwnerSender = false,
  isProactive = false,
  ownerId = 0,
  trustedGroups = [],
  helperClient,
  preferredModel = '',
  timelineConfig = {},
  botName = '我',
  ownerTitle = '主人',
  memoryDbPath = DEFAULT_MEMORY_DB_PATH,
  timelineFilePath = DEFAULT_TIMELINE_PATH,
  log = () => {},
} = {}) {
  if (timelineConfig?.enabled === false || !helperClient?.quickText) return;
  if (isProactive || inFlight) return;

  const key = String(chatKey || '');
  const ownerKey = ownerId ? `private:${ownerId}` : '';
  const trustedSet = new Set((trustedGroups || []).map((g) => `group:${g}`));
  if (key !== ownerKey && !trustedSet.has(key)) return;

  pendingCount.count += 1;
  if (isOwnerSender) pendingCount.ownerTouched = true;

  const store = loadTimelineStore(timelineFilePath);
  const minIntervalMs = Math.max(60000, Number(timelineConfig?.minIntervalMs ?? 900000));
  const triggerEvery = Math.max(4, Number(timelineConfig?.triggerEveryMessages ?? 16));
  const lastAt = Math.max(Number(store.updatedAt || 0), lastAttemptAt);
  const elapsed = Date.now() - lastAt;

  // 若今天还没有时间线，主人一说话过 2 分钟就首建；已有时间线则按冷却 +（主人发言或消息条数）滚动更新
  const shouldInit = store.items.length === 0 && (pendingCount.ownerTouched || pendingCount.count >= 4) && elapsed >= 120000;
  const shouldRoll =
    store.items.length > 0 &&
    elapsed >= minIntervalMs &&
    (pendingCount.ownerTouched || pendingCount.count >= triggerEvery);
  if (!shouldInit && !shouldRoll) return;

  void refreshTodayTimeline({
    helperClient,
    preferredModel,
    timelineConfig,
    botName,
    ownerId,
    ownerTitle,
    trustedGroups,
    memoryDbPath,
    timelineFilePath,
    log,
  });
}

/** 0ms 读取今日共享时间线注入块（仅主人私聊 & 亲密小群可见，普通外群 0 透传） */
export function buildTodayTimelineBlock({
  chatKey = '',
  ownerId = 0,
  trustedGroups = [],
  timelineConfig = {},
  timelineFilePath = DEFAULT_TIMELINE_PATH,
} = {}) {
  if (timelineConfig?.enabled === false) return '';
  const key = String(chatKey || '');
  const ownerKey = ownerId ? `private:${ownerId}` : '';
  const trustedSet = new Set((trustedGroups || []).map((g) => `group:${g}`));
  if (key !== ownerKey && !trustedSet.has(key)) return '';

  const store = loadTimelineStore(timelineFilePath);
  if (!store.items || store.items.length === 0) return '';

  const lines = store.items.map((it) => {
    const prefix = [it.time, it.source].filter(Boolean).join(' ');
    return `- [${prefix || '今天'}] ${it.text}`;
  });
  return `\n【今日共享大事记（私聊与亲密群互通，最新进展以较晚时间为准，切勿追问已取消或已完成的旧事）】\n${lines.join('\n')}`;
}

export function shouldRunCrossChatBridge(timelineConfig = {}, sessionMode = 'other') {
  if (timelineConfig?.enabled === false || timelineConfig?.bridgeEnabled === false) return false;
  const mode = String(timelineConfig?.bridgeMode || 'http_only').trim().toLowerCase();
  if (mode === 'off' || mode === 'none' || mode === 'false') return false;
  if (mode === 'always' || mode === 'all') return true;
  if (mode === 'http_only' || mode === 'http') return sessionMode === 'http';
  if (mode === 'persistent_only' || mode === 'persistent') return sessionMode === 'persistent';
  return sessionMode === 'http';
}

/**
 * 私聊 ↔ 亲密群无缝接话桥（0ms 直读 state/memory.db，默认仅对无状态 http 模型生效，不写入 context.db）：
 * - 在私聊主人时：若亲密群在最近 bridgeWindowMinutes 内有较新对话（尤其是主人或自己参与过的互动），带入最近 4~6 条原话；
 * - 在亲密群里时：若主人私聊在最近 30 分钟内有较新对话，带入最近 3 条原话。
 */
export function buildCrossChatBridgeBlock({
  chatKey = '',
  sessionMode = 'other',
  ownerId = 0,
  ownerTitle = '主人',
  trustedGroups = [],
  timelineConfig = {},
  memoryDbPath = DEFAULT_MEMORY_DB_PATH,
} = {}) {
  if (!shouldRunCrossChatBridge(timelineConfig, sessionMode)) return '';
  if (!fs.existsSync(memoryDbPath)) return '';

  const key = String(chatKey || '');
  const ownerNum = Number(ownerId || 0);
  if (!ownerNum) return '';
  const tNums = (trustedGroups || []).map(Number).filter((n) => Number.isFinite(n) && n > 0);
  if (tNums.length === 0) return '';

  const isOwnerPrivate = key === `private:${ownerNum}`;
  const isTrustedGroup = key.startsWith('group:') && tNums.includes(Number(key.slice('group:'.length)));
  if (!isOwnerPrivate && !isTrustedGroup) return '';

  const nowSec = Math.floor(Date.now() / 1000);
  const windowMin = Math.max(10, Math.min(180, Number(timelineConfig?.bridgeWindowMinutes ?? 45)));
  const maxMsgs = Math.max(2, Math.min(8, Number(timelineConfig?.bridgeMaxMessages ?? 6)));

  let db;
  try {
    db = new DatabaseSync(memoryDbPath, { readOnly: true });

    if (isOwnerPrivate) {
      const sinceTs = nowSec - windowMin * 60;
      const rows = db
        .prepare(
          `SELECT id, group_id, who, who_name, is_self, text, ts
           FROM msg
           WHERE kind = 'message'
             AND scope = 'group'
             AND group_id IN (${tNums.map(() => '?').join(',')})
             AND ts >= ? AND ts <= ?
           ORDER BY ts DESC, id DESC
           LIMIT 18`
        )
        .all(...tNums, sinceTs, nowSec - 2)
        .reverse();
      if (rows.length === 0) return '';

      // 确保里面确实有主人或机器人自己参与（避免纯陌生人刷屏）
      const relevant = rows.some((r) => Number(r.who) === ownerNum || Boolean(r.is_self));
      if (!relevant) return '';

      // 优先保留尾部连续对话（最多 maxMsgs 条），若主人发言在稍早一点也确保带进 1 条
      const tail = rows.slice(-maxMsgs);
      const hasOwnerInTail = tail.some((r) => Number(r.who) === ownerNum && !r.is_self);
      const picked = [...tail];
      if (!hasOwnerInTail) {
        const lastOwner = [...rows].reverse().find((r) => Number(r.who) === ownerNum && !r.is_self);
        if (lastOwner && !picked.some((p) => p.id === lastOwner.id)) {
          picked.unshift(lastOwner);
        }
      }

      const lines = picked
        .map((r) => {
          const who = r.is_self
            ? '我'
            : Number(r.who) === ownerNum
              ? ownerTitle
              : String(r.who_name || '群友').slice(0, 10);
          const body = String(r.text || '').replace(/\s+/g, ' ').trim().slice(0, 72);
          return `- [${formatHHMM(r.ts)}] ${who}: ${body}`;
        })
        .filter(Boolean);
      if (lines.length === 0) return '';
      return `\n【刚才在亲密群里的最近对话（无缝衔接参考，切勿再把群里已说过的事当不知道重问）】\n${lines.join('\n')}`;
    }

    // 亲密群里：仅在主人私聊最近 30 分钟内刚聊过时带入最后 3 条
    const privSince = nowSec - Math.min(windowMin, 30) * 60;
    const rows = db
      .prepare(
        `SELECT id, who, who_name, is_self, text, ts
         FROM msg
         WHERE kind = 'message'
           AND scope = 'private'
           AND (who = ? OR is_self = 1)
           AND ts >= ? AND ts <= ?
         ORDER BY ts DESC, id DESC
         LIMIT 3`
      )
      .all(ownerNum, privSince, nowSec - 2)
      .reverse();
    if (rows.length === 0) return '';
    const lines = rows.map((r) => {
      const who = r.is_self ? '我' : ownerTitle;
      const body = String(r.text || '').replace(/\s+/g, ' ').trim().slice(0, 72);
      return `- [${formatHHMM(r.ts)}] ${who}: ${body}`;
    });
    return `\n【刚才与${ownerTitle}私聊的最近几句（无缝衔接参考）】\n${lines.join('\n')}`;
  } catch {
    return '';
  } finally {
    try {
      db?.close();
    } catch {}
  }
}
