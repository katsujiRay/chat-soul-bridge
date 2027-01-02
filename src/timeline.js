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

/** 读取今天【主人私聊 + 亲密小群】新增消息（只以主人发言为主体，必要时为超短回复补 1 句紧邻上文问题） */
function readTodaySharedRows({
  sinceId = 0,
  ownerId = 0,
  trustedGroups = [],
  maxRows = 300,
  memoryDbPath = DEFAULT_MEMORY_DB_PATH,
} = {}) {
  if (!fs.existsSync(memoryDbPath)) return { rows: [], maxId: sinceId, hasMore: false };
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
  if (scopes.length === 0) return { rows: [], maxId: sinceId, hasMore: false };

  let db;
  try {
    db = new DatabaseSync(memoryDbPath, { readOnly: true });
    // 按 id 升序顺序消费（绝不跳段丢消息）：图片/表情等无文本占位在 SQL 层直接排除，不再占用名额；
    // 只以主人本人发言为主体（防把机器人自己的台词或群友胡扯当成主人的事实）
    const fetched = db
      .prepare(
        `SELECT id, scope, group_id, who, who_name, is_self, text, ts
         FROM msg
         WHERE kind = 'message' AND ts >= ? AND id > ?
           AND is_self = 0
           AND who = ?
           AND text NOT IN ('[图片]', '[动画表情]', '[表情]')
           AND (${scopes.join(' OR ')})
         ORDER BY id ASC
         LIMIT ?`
      )
      .all(dayStart, sinceId, ownerNum, ...params, maxRows + 1);
    const hasMore = fetched.length > maxRows;
    const rows = (hasMore ? fetched.slice(0, maxRows) : fetched).filter((r) => String(r.text || '').trim().length >= 2);
    const lastId = rows.length > 0 ? Number(rows[rows.length - 1].id) : sinceId;

    // 为“超短回复”（如“韭黄炒肉丝”“香肠”）补一句 3 分钟内同会话紧邻的对方提问，防止脱离语境看不出是在聊午饭还是晚饭
    const prevStmt = db.prepare(
      `SELECT text, ts FROM msg
       WHERE kind = 'message'
         AND scope = ?
         AND COALESCE(group_id, 0) = ?
         AND id < ?
         AND ts >= ?
         AND who != ?
         AND text NOT IN ('[图片]', '[动画表情]', '[表情]')
       ORDER BY id DESC
       LIMIT 1`
    );
    for (const r of rows) {
      const clean = String(r.text || '').trim();
      if (clean.length <= 12) {
        try {
          const prev = prevStmt.get(r.scope, Number(r.group_id || 0), Number(r.id), Number(r.ts) - 180, ownerNum);
          const ptext = String(prev?.text || '').replace(/\s+/g, ' ').trim();
          if (ptext && ptext.length >= 2 && /[?？吗呢啥什么吃买去哪几几点]/.test(ptext)) {
            r._prevPrompt = ptext.slice(0, 36);
          }
        } catch {}
      }
    }

    // 无更多时推进到全量最新 id（含被过滤的图片/自己发言），避免下次重复扫描
    let maxId = lastId;
    if (!hasMore) {
      const maxIdRow = db
        .prepare(
          `SELECT MAX(id) AS mid FROM msg WHERE kind = 'message' AND ts >= ? AND (${scopes.join(' OR ')})`
        )
        .get(dayStart, ...params);
      maxId = Math.max(lastId, Number(maxIdRow?.mid || 0));
    }
    return { rows, maxId: Math.max(sinceId, maxId), hasMore };
  } catch {
    return { rows: [], maxId: sinceId, hasMore: false };
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

/** 压缩单条消息内的恶意复读/刷屏（如同一句话连续贴 10 遍）并清理合并转发 ID 噪音 */
function cleanMessageTextForTimeline(text) {
  let s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  s = s.replace(/\[合并转发\s+id=[^\]]+\]\s*/g, '[合并转发] ');
  s = s.replace(/(.{4,32}?)\1{2,}/g, '$1');
  return s.slice(0, 100).trim();
}

/** 将同一渠道 4 分钟内主人的连续碎句合并为 1 条语义段，并自动去除误发复读 */
function mergeConsecutiveOwnerRows(rows, gapSec = 240, maxMergedChars = 180) {
  const merged = [];
  for (const r of rows) {
    const chKey = `${r.scope}:${Number(r.group_id || 0)}`;
    const body = cleanMessageTextForTimeline(r.text);
    if (!body || body.length < 2) continue;
    const prev = merged[merged.length - 1];
    const canMerge =
      prev &&
      prev._chKey === chKey &&
      Number(r.ts) - Number(prev._lastTs) <= gapSec &&
      prev._parts.join('；').length + body.length + 2 <= maxMergedChars;
    if (canMerge) {
      if (!prev._parts.includes(body)) prev._parts.push(body);
      if (!prev._prevPrompt && r._prevPrompt) prev._prevPrompt = r._prevPrompt;
      prev._lastTs = Number(r.ts);
      prev.endId = Number(r.id);
    } else {
      merged.push({
        id: Number(r.id),
        endId: Number(r.id),
        ts: Number(r.ts),
        _lastTs: Number(r.ts),
        _chKey: chKey,
        scope: r.scope,
        group_id: r.group_id,
        who: r.who,
        who_name: r.who_name,
        _prevPrompt: r._prevPrompt || '',
        _parts: [body],
      });
    }
  }
  return merged.map((m) => ({
    ...m,
    text: m._parts.join('；'),
  }));
}

export function parseTimelineLines(raw, maxItems = 10, maxCharsPerItem = 40, ownerTitle = '主人') {
  const cleaned = String(raw || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/```[a-z]*\s*/gi, '')
    .replace(/```/g, '')
    .trim();
  if (!cleaned || /^(无|暂无|没有新事件|NONE)$/i.test(cleaned)) return [];

  const items = [];
  const seen = new Set();
  const speakerPrefixRe = new RegExp(`^(?:${ownerTitle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}|主人|我|用户)\\s*[:：]\\s*`);
  const linePrefixRe = /^[\[\【\(（]?(\d{1,2})[:：](\d{2})[\]\】\)）]?\s*(?:[\[\【\(（]?(私聊|亲密群|群聊)[\]\】\)）]?)?\s*[:：\-—]?\s*(.+)$/;
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.replace(/^(?:[\s\-*•]+|\d+[.)、]\s*)+/, '').trim();
    if (!line || line.length < 6) continue;
    let time = '';
    let source = '';
    let text = line;
    const m = line.match(linePrefixRe);
    if (m) {
      time = `${m[1].padStart(2, '0')}:${m[2]}`;
      source = m[3] === '群聊' ? '亲密群' : m[3] || '';
      text = m[4].trim();
      // 若压缩阶段偶发双层时间戳前缀（如 "17:00 17:02 [亲密群] ..."），继续剥离内层时间与渠道标签
      const inner = text.match(linePrefixRe);
      if (inner) {
        if (!source && inner[3]) source = inner[3] === '群聊' ? '亲密群' : inner[3];
        time = `${inner[1].padStart(2, '0')}:${inner[2]}`;
        text = inner[4].trim();
      }
    }
    text = text.replace(speakerPrefixRe, '').replace(/\s+/g, ' ').trim().slice(0, maxCharsPerItem);
    if (text.length < 4) continue;
    const dedup = `${time}|${text.slice(0, 14)}`;
    if (seen.has(dedup)) continue;
    seen.add(dedup);
    items.push({ time, source, text });
    if (items.length >= maxItems) break;
  }
  return items;
}

function toBigrams(s) {
  const clean = String(s || '').replace(/[^\u4e00-\u9fa5A-Za-z0-9]+/g, '');
  const out = new Set();
  for (let i = 0; i < clean.length - 1; i++) out.add(clean.slice(i, i + 2).toLowerCase());
  return out;
}

const SUMMARY_GLUE_RE =
  /(?:表示|提到|说明|透露|宣布|确认|计划|打算|准备|决定|因为|所以|已经|正在|刚才|今天|明天|昨天|晚上|中午|早上|上午|下午|傍晚|自己|一起|可能|应该|没有|不是|还是|然后|但是|不过|而且|以及|认为|觉得|说要|说会|想要|需要|用于|用来|进行|完成|开始|结束|时候|之后|之前|目前|暂时|临时|大家|伙伴|对方)/g;

/** 防幻觉校验：剔除总结连接词后，核心事实双字片段必须在原文里有出处（拦截“点了外卖”等脑补，又不误杀合理改写） */
function isGroundedInTranscript(itemText, corpusBigrams, ownerTitle = '主人') {
  const escapedOwner = ownerTitle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const body = String(itemText || '')
    .replace(new RegExp(escapedOwner, 'g'), '')
    .replace(/主人/g, '')
    .replace(SUMMARY_GLUE_RE, '');
  const grams = [...toBigrams(body)];
  if (grams.length < 2) return true;
  let hit = 0;
  for (const g of grams) if (corpusBigrams.has(g)) hit += 1;
  return hit >= 2 && hit / grams.length >= 0.3;
}

function buildTranscriptLines(mergedRows, { ownerTitle }) {
  return mergedRows.map((r) => {
    const ch = r.scope === 'private' ? '私聊' : '亲密群';
    const ctx = r._prevPrompt ? `（回应提问“${r._prevPrompt}”）` : '';
    return `${formatHHMM(r.ts)} [${ch}] ${ownerTitle}${ctx}: ${r.text}`;
  });
}

/** 兜底压缩：保留早中晚分布，同时强制保护最新 3 条，绝不因字数短砍掉最新进展 */
function fallbackCompactItems(items, maxItems) {
  if (items.length <= maxItems) return items;
  const protectTail = Math.min(3, Math.floor(maxItems / 3));
  const headPool = items.slice(0, items.length - protectTail);
  const tailKeep = items.slice(-protectTail);
  const headBudget = maxItems - tailKeep.length;
  if (headPool.length <= headBudget) return [...headPool, ...tailKeep];
  // 均匀跨时段采样（每个桶取信息量最高的一条）
  const picked = [];
  const step = headPool.length / headBudget;
  for (let b = 0; b < headBudget; b++) {
    const start = Math.floor(b * step);
    const end = Math.max(start + 1, Math.floor((b + 1) * step));
    const slice = headPool.slice(start, end);
    slice.sort((x, y) => String(y.text || '').length - String(x.text || '').length);
    if (slice[0]) picked.push(slice[0]);
  }
  return [...picked, ...tailKeep];
}

/** 后台调用免费小模型更新今天的共享大事记时间线（按时间段合并碎句 + 分批顺序消费，绝不漏记早中晚） */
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
  rebuild = false,
  log = () => {},
} = {}) {
  if (timelineConfig?.enabled === false || !helperClient?.quickText) {
    return { ok: false, skipped: true, reason: 'disabled_or_no_helper' };
  }
  if (inFlight) return { ok: false, skipped: true, reason: 'in_flight' };

  let store = loadTimelineStore(timelineFilePath);
  if (rebuild) {
    store = { ...emptyStore(), items: [], lastMsgId: 0 };
  }
  const maxItems = Math.max(4, Math.min(14, Number(timelineConfig?.maxItems ?? 10)));
  const maxCharsPerItem = Math.max(24, Math.min(60, Number(timelineConfig?.maxCharsPerItem ?? 40)));
  const chunkSize = Math.max(8, Math.min(30, Number(timelineConfig?.chunkSize ?? 12)));
  const maxChunksPerRun = Math.max(1, Math.min(8, Number(timelineConfig?.maxChunksPerRun ?? 6)));
  const ownerNum = Number(ownerId || 0);

  const first = readTodaySharedRows({
    sinceId: store.lastMsgId,
    ownerId,
    trustedGroups,
    maxRows: 300,
    memoryDbPath,
  });
  if (first.rows.length === 0) {
    if (first.maxId > store.lastMsgId) {
      saveTimelineStore({ ...store, day: getLocalDayString(), lastMsgId: first.maxId }, timelineFilePath);
    }
    return { ok: true, updated: false, reason: 'no_new_rows' };
  }
  const ownerRowCount = first.rows.filter((r) => ownerNum > 0 && Number(r.who) === ownerNum).length;
  if (!force && !rebuild && store.items.length > 0 && ownerRowCount < 1 && first.rows.length < 6) {
    return { ok: true, updated: false, reason: 'too_few_rows' };
  }

  const mergedRows = mergeConsecutiveOwnerRows(first.rows);
  const totalChunks = Math.min(maxChunksPerRun, Math.ceil(mergedRows.length / chunkSize));
  const perChunkCap = totalChunks > 1 ? Math.max(4, Math.ceil(maxItems / totalChunks) + 1) : maxItems;

  inFlight = true;
  lastAttemptAt = Date.now();
  try {
    let items = [...store.items];
    let lastConsumedId = store.lastMsgId;
    let absorbedChunks = 0;
    let absorbedRaw = 0;
    let dropped = 0;

    for (let c = 0; c < totalChunks; c++) {
      const chunk = mergedRows.slice(c * chunkSize, (c + 1) * chunkSize);
      if (chunk.length === 0) break;
      const transcript = buildTranscriptLines(chunk, { ownerTitle }).join('\n');
      const corpusBigrams = toBigrams(transcript);

      const existingRef =
        items.length > 0
          ? `【已记录的今日大事记（仅供去重参考，严禁重复输出）】\n${items
              .map((it) => `${it.time || '--:--'} ${it.source ? `[${it.source}] ` : ''}${it.text}`)
              .join('\n')}\n\n`
          : '';

      const prompt =
        `你是「${botName}」的今日生活记忆整理员。请从下面【今日新增对话段】里提炼${ownerTitle}亲口说出的、真实发生的**关键新事实**，最多输出 ${perChunkCap} 行。\n` +
        `输出规则（严格执行）：\n` +
        `1. 每行格式：HH:MM [私聊或亲密群] 一句第三人称总结（每行 ≤ ${maxCharsPerItem} 字）；不要照抄“${ownerTitle}: 原句”；HH:MM 必须直接取自对应那段记录的时间戳；不同时间点（相差超过 30 分钟）的事必须分开写，严禁把不同时段的两件事拼在同一行；\n` +
        `2. 重点提炼：三餐吃/带了什么（含具体菜名）、买了/到了什么东西、上班/攒假/请假/下班/出行安排、生日/纪念日、重要决定与对${botName}或伙伴的明确安排；\n` +
        `3. 严禁脑补或颠倒原意：只能使用下面记录里出现过的词和事实，不得添加未提过的词，也不得把未发生/计划中写成已发生（例如“今天上班、在攒假”绝不能写成“已休假”）；\n` +
        `4. 忽略纯开玩笑调侃、吹牛玩梗（如夸张比喻、角色扮演、互怼背锅）、无具体信息的寒暄与语气词；已记录过的不要重复输出；\n` +
        `5. 若本批没有任何值得记的新事实，只输出 NONE；不要输出开场白、序号或解释。\n\n` +
        `${existingRef}【今日新增对话段（共 ${chunk.length} 段，已按时间顺序合并碎句）】\n${transcript}`;

      let raw = '';
      try {
        raw = await helperClient.quickText(prompt, {
          preferredModel: preferredModel || '',
          maxTokens: 460,
          timeoutMs: Math.max(8000, Number(timelineConfig?.timeoutMs ?? 20000)),
        });
      } catch (err) {
        log('[timeline] 分批提炼失败，保留已有进度:', err?.message || err);
        break;
      }

      const parsed = parseTimelineLines(raw, perChunkCap, maxCharsPerItem, ownerTitle);
      for (const it of parsed) {
        if (!isGroundedInTranscript(it.text, corpusBigrams, ownerTitle)) {
          dropped += 1;
          continue;
        }
        const itGrams = toBigrams(it.text);
        const isDup = items.some((old) => {
          const og = toBigrams(old.text);
          if (og.size === 0 || itGrams.size === 0) return false;
          let inter = 0;
          for (const g of itGrams) if (og.has(g)) inter += 1;
          return inter / Math.min(og.size, itGrams.size) >= 0.55;
        });
        if (!isDup) items.push(it);
      }
      absorbedChunks += 1;
      lastConsumedId = Number(chunk[chunk.length - 1].endId);
      absorbedRaw = first.rows.filter((r) => Number(r.id) <= lastConsumedId).length;
    }

    // 超出上限：用小模型合并压缩，同时保证早中晚与最新事件都不被砍掉
    if (items.length > maxItems) {
      const before = items;
      let compacted = null;
      try {
        const listText = before.map((it) => `${it.time || '--:--'} ${it.source ? `[${it.source}] ` : ''}${it.text}`).join('\n');
        const cprompt =
          `下面是「${botName}」今日大事记（${before.length} 行）。请合并压缩到最多 ${maxItems} 行：\n` +
          `- 同一件事的多行合并成 1 行，被后续推翻的旧计划删掉；\n` +
          `- 必须兼顾早、中、晚各时段以及最晚发生的几件事，绝不能把晚上的新进展砍掉；\n` +
          `- 每行格式：HH:MM [私聊或亲密群] 事实，不得新增原文没有的信息，不要输出解释。\n\n${listText}`;
        const craw = await helperClient.quickText(cprompt, {
          preferredModel: preferredModel || '',
          maxTokens: 520,
          timeoutMs: Math.max(8000, Number(timelineConfig?.timeoutMs ?? 20000)),
        });
        const cparsed = parseTimelineLines(craw, maxItems, maxCharsPerItem, ownerTitle);
        const origBigrams = toBigrams(listText);
        const okLines = cparsed.filter((it) => isGroundedInTranscript(it.text, origBigrams, ownerTitle));
        const latestOrigTime = String(before[before.length - 1]?.time || '');
        const keptLatest = !latestOrigTime || okLines.some((it) => String(it.time || '') >= latestOrigTime.slice(0, 2) + ':00');
        if (okLines.length >= Math.ceil(maxItems * 0.6) && okLines.length <= maxItems && keptLatest) {
          compacted = okLines;
        }
      } catch {}
      if (!compacted) {
        compacted = fallbackCompactItems(before, maxItems);
      }
      items = compacted;
    }

    const sortedItems = items
      .map((it, idx) => ({ ...it, _i: idx }))
      .sort((a, b) => String(a.time || '99:99').localeCompare(String(b.time || '99:99')) || a._i - b._i)
      .map(({ _i, ...rest }) => rest)
      .slice(-maxItems);
    const consumedAllMerged = absorbedChunks >= Math.ceil(mergedRows.length / chunkSize);
    const finalMaxId = consumedAllMerged && !first.hasMore ? Math.max(lastConsumedId, first.maxId) : lastConsumedId;
    const nextStore = {
      day: getLocalDayString(),
      lastMsgId: finalMaxId,
      updatedAt: Date.now(),
      items: sortedItems,
    };
    saveTimelineStore(nextStore, timelineFilePath);
    pendingCount.count = 0;
    pendingCount.ownerTouched = false;
    log(
      `[timeline] 已更新今日共享时间线（合并 ${absorbedRaw} 条 -> ${mergedRows.length} 段，分 ${absorbedChunks} 批提炼出 ${nextStore.items.length} 条大事记${dropped > 0 ? `，拦截 ${dropped} 条无出处脑补` : ''}${first.hasMore || !consumedAllMerged ? '，仍有积压待下轮' : ''}）`
    );
    return {
      ok: true,
      updated: true,
      count: nextStore.items.length,
      items: nextStore.items,
      dropped,
      hasMore: first.hasMore || !consumedAllMerged,
    };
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
           ORDER BY id DESC
           LIMIT 18`
        )
        .all(...tNums, sinceTs, nowSec + 120)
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
         ORDER BY id DESC
         LIMIT 3`
      )
      .all(ownerNum, privSince, nowSec + 120)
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
