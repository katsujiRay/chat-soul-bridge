/**
 * 每日自动写日记引擎（src/diary.js）
 *
 * 设计目标：
 *   1. 零轮询单一预约定时器：每晚固定时间（默认 22:40）自动汇总当日主人私聊与亲密小群（trustedGroups）的全天聊天脉络与心情，
 *      严格遵守 memoryPrivacy 隐私隔离（普通外群与非主人私聊绝不混入私密日记）；
 *   2. 全天分时段均匀采样：按 6 个自然时段（凌晨/早上/上午/下午/傍晚/晚上）均衡分配配额，每段优先保留有信息量的对话簇，
 *      彻底避免热聊日（上千条消息）只截取到睡前最后十几分钟而漏掉白天事件；
 *   3. 区分「白天随手记一笔」与「睡前全天自动日记」：通过 state/diary-state.json 幂等防重复，白天调 diary_write 记过瞬间心情不会阻断睡前全天总结（且会避开重复内容）；
 *   4. 漏写自动补记 + 主模型优先：次日启动自动补记昨日漏写；默认调用当前主模型（internal:diary 独立无工具会话，不污染上下文，agy-cli 用完即释放），异常自动回退 helperLlm。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getBotRuntime } from './runtime.js';
import { buildTranscriptSpeakerIndex } from './identity.js';
import { formatNow, readDiary, writeDiary } from './memory.js';

const ROOT = getBotRuntime().dataRoot;
const DEFAULT_MEMORY_DB_PATH = path.join(ROOT, 'state', 'memory.db');
const DEFAULT_DIARY_DIR = path.join(ROOT, 'tools', 'Diary');
const DEFAULT_DIARY_STATE_PATH = path.join(ROOT, 'state', 'diary-state.json');

const inFlightDays = new Set();

const DAY_SLOTS = [
  { id: 'dawn', label: '凌晨 00:00~06:00', startHour: 0, endHour: 6 },
  { id: 'morning', label: '早上 06:00~10:00', startHour: 6, endHour: 10 },
  { id: 'forenoon', label: '上午 10:00~13:00', startHour: 10, endHour: 13 },
  { id: 'afternoon', label: '下午 13:00~17:00', startHour: 13, endHour: 17 },
  { id: 'evening', label: '傍晚 17:00~20:00', startHour: 17, endHour: 20 },
  { id: 'night', label: '晚上 20:00~24:00', startHour: 20, endHour: 24 },
];

export function formatLocalDay(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function getYesterdayDay(now = new Date()) {
  const d = new Date(now.getTime());
  d.setDate(d.getDate() - 1);
  return formatLocalDay(d);
}

function loadDiaryState(statePath = DEFAULT_DIARY_STATE_PATH) {
  try {
    if (!fs.existsSync(statePath)) return { autoWrittenDays: {} };
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.autoWrittenDays && typeof parsed.autoWrittenDays === 'object') {
      return parsed;
    }
  } catch {}
  return { autoWrittenDays: {} };
}

function markAutoDiaryWritten(day, statePath = DEFAULT_DIARY_STATE_PATH) {
  const state = loadDiaryState(statePath);
  state.autoWrittenDays[String(day)] = Date.now();
  const keys = Object.keys(state.autoWrittenDays).sort();
  if (keys.length > 90) {
    for (const k of keys.slice(0, keys.length - 90)) {
      delete state.autoWrittenDays[k];
    }
  }
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const tmpPath = `${statePath}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, statePath);
}

export function hasDiaryForDay(day, diaryDir = DEFAULT_DIARY_DIR) {
  const cleanDay = String(day || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDay)) return false;
  const filePath = path.join(path.resolve(diaryDir || DEFAULT_DIARY_DIR), `${cleanDay}.md`);
  try {
    if (!fs.existsSync(filePath)) return false;
    return fs.readFileSync(filePath, 'utf8').trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * 判断某天是否已完成「每晚自动全天日记」：
 *   - 优先查 state/diary-state.json；
 *   - 向下兼容历史日期：若文件已有 22:xx 或 23:xx 的晚间记录，也视为已完成自动日记；
 *   - 若白天仅由模型主动调用 diary_write 记过瞬间心情（如 14:00 / 19:14），则不阻断睡前全天补写。
 */
export function hasAutoDiaryForDay(
  day,
  diaryDir = DEFAULT_DIARY_DIR,
  diaryStatePath = DEFAULT_DIARY_STATE_PATH
) {
  const cleanDay = String(day || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDay)) return false;
  const state = loadDiaryState(diaryStatePath);
  if (state.autoWrittenDays?.[cleanDay]) return true;

  const filePath = path.join(path.resolve(diaryDir || DEFAULT_DIARY_DIR), `${cleanDay}.md`);
  try {
    if (!fs.existsSync(filePath)) return false;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return false;
    return /^##\s+(?:2[23]:\d{2}|00:\d{2})/m.test(raw);
  } catch {
    return false;
  }
}

function readDayExistingNotes(day, diaryDir = DEFAULT_DIARY_DIR) {
  const cleanDay = String(day || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDay)) return '';
  const filePath = path.join(path.resolve(diaryDir || DEFAULT_DIARY_DIR), `${cleanDay}.md`);
  try {
    if (!fs.existsSync(filePath)) return '';
    return fs.readFileSync(filePath, 'utf8').trim().slice(0, 800);
  } catch {
    return '';
  }
}

function formatClock(tsSec) {
  const d = new Date(Number(tsSec || 0) * 1000);
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function getSlotForTs(tsSec) {
  const d = new Date(Number(tsSec || 0) * 1000);
  const h = Number.isNaN(d.getTime()) ? 12 : d.getHours();
  return DAY_SLOTS.find((s) => h >= s.startHour && h < s.endHour) || DAY_SLOTS[DAY_SLOTS.length - 1];
}

function scoreDiaryMessage(row, ownerNum) {
  const text = String(row?.text || '').trim();
  if (!text) return -10;
  let score = 0;
  const isMediaOnly = /^(?:\[(?:图片|动画表情|表情|语音|视频|戳一戳)[^\]]*\]\s*)+$/i.test(text);
  if (isMediaOnly) {
    score -= 4;
  } else if (text.length <= 2) {
    score -= 2;
  } else if (text.length >= 10) {
    score += 3;
  } else if (text.length >= 5) {
    score += 1;
  }
  if (row.scope === 'private') score += 2;
  if (ownerNum > 0 && Number(row.who) === ownerNum) score += 2;
  if (/\[画了一张图|\[合并转发|三视图|约定|答应|明天|周末|回家|开心|委屈|生气|喜欢|难受|谢谢|对不起|加班|夜班|晚安/.test(text)) {
    score += 3;
  }
  return score;
}

/**
 * 在单个时间段内按时间均匀划分若干小窗口，每个窗口取信息量最高的对话锚点及其紧邻回应（保持上下文连贯）
 */
function sampleSlotRows(slotRows, quota, ownerNum) {
  if (slotRows.length <= quota) return slotRows;
  if (quota <= 0) return [];

  const clusterSize = quota >= 6 ? 3 : 2;
  const windowCount = Math.max(1, Math.min(slotRows.length, Math.ceil(quota / clusterSize)));
  const selectedIdx = new Set();

  for (let w = 0; w < windowCount; w++) {
    const start = Math.floor((w * slotRows.length) / windowCount);
    const end = Math.max(start + 1, Math.floor(((w + 1) * slotRows.length) / windowCount));
    let bestIdx = start;
    let bestScore = -Infinity;
    for (let i = start; i < end; i++) {
      const sc = scoreDiaryMessage(slotRows[i], ownerNum);
      if (sc > bestScore) {
        bestScore = sc;
        bestIdx = i;
      }
    }
    selectedIdx.add(bestIdx);
    if (selectedIdx.size < quota && bestIdx + 1 < end) {
      selectedIdx.add(bestIdx + 1);
    }
    if (selectedIdx.size < quota && clusterSize >= 3 && bestIdx - 1 >= start) {
      selectedIdx.add(bestIdx - 1);
    }
  }

  if (selectedIdx.size < quota) {
    const rest = slotRows
      .map((r, idx) => ({ idx, sc: scoreDiaryMessage(r, ownerNum) }))
      .filter((x) => !selectedIdx.has(x.idx))
      .sort((a, b) => b.sc - a.sc || a.idx - b.idx);
    for (const item of rest) {
      if (selectedIdx.size >= quota) break;
      selectedIdx.add(item.idx);
    }
  }

  return [...selectedIdx]
    .sort((a, b) => a - b)
    .slice(0, quota)
    .map((idx) => slotRows[idx]);
}

/**
 * 全天分时段均衡采样：把整天消息分成 6 个自然时段，每个有聊天的时段都保证分到配额，绝不因晚间聊太多而裁掉整个白天
 */
export function sampleFullDayRows(allRows, cap = 90, ownerNum = 0) {
  const total = allRows.length;
  if (total === 0) return { rows: [], slotStats: [] };

  const bucketMap = new Map(DAY_SLOTS.map((s) => [s.id, []]));
  for (const r of allRows) {
    const slot = getSlotForTs(r.ts);
    bucketMap.get(slot.id).push(r);
  }

  const activeSlots = DAY_SLOTS.map((s) => ({
    ...s,
    items: bucketMap.get(s.id) || [],
  })).filter((s) => s.items.length > 0);

  if (total <= cap) {
    return {
      rows: allRows,
      slotStats: activeSlots.map((s) => ({
        id: s.id,
        label: s.label,
        total: s.items.length,
        sampled: s.items.length,
      })),
    };
  }

  const quotas = new Map();
  const baseFloor = Math.max(4, Math.floor((cap * 0.6) / activeSlots.length));
  let used = 0;
  for (const s of activeSlots) {
    const q = Math.min(s.items.length, baseFloor);
    quotas.set(s.id, q);
    used += q;
  }

  let remain = Math.max(0, cap - used);
  while (remain > 0) {
    const expandable = activeSlots.filter((s) => (quotas.get(s.id) || 0) < s.items.length);
    if (expandable.length === 0) break;
    const totalLeft = expandable.reduce((acc, s) => acc + (s.items.length - (quotas.get(s.id) || 0)), 0);
    let distributed = 0;
    for (const s of expandable) {
      if (remain <= 0) break;
      const room = s.items.length - (quotas.get(s.id) || 0);
      const share = Math.max(1, Math.min(room, Math.floor((remain * room) / Math.max(1, totalLeft))));
      quotas.set(s.id, (quotas.get(s.id) || 0) + share);
      remain -= share;
      distributed += share;
    }
    if (distributed === 0) break;
  }

  const sampledRows = [];
  const slotStats = [];
  for (const s of activeSlots) {
    const q = quotas.get(s.id) || 0;
    const picked = sampleSlotRows(s.items, q, ownerNum);
    sampledRows.push(...picked);
    slotStats.push({
      id: s.id,
      label: s.label,
      total: s.items.length,
      sampled: picked.length,
    });
  }

  return { rows: sampledRows, slotStats };
}

/**
 * 直接用 Node 22 原生只读 SQLite 读取某一天（本地时区 00:00~24:00）主人私聊 + 亲密小群（trustedGroups）的全天聊天消息
 */
export function readDayDiaryMessages(
  day,
  {
    ownerId = 0,
    trustedGroups = [],
    maxSourceMessages = 90,
    memoryDbPath = DEFAULT_MEMORY_DB_PATH,
  } = {}
) {
  const cleanDay = String(day || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDay) || !fs.existsSync(memoryDbPath)) {
    return { total: 0, rows: [], slotStats: [] };
  }

  const startDate = new Date(`${cleanDay}T00:00:00`);
  if (Number.isNaN(startDate.getTime())) return { total: 0, rows: [], slotStats: [] };
  const startTs = Math.floor(startDate.getTime() / 1000);
  const endTs = startTs + 86400;

  const ownerNum = Number(ownerId || 0);
  const trustedNums = (Array.isArray(trustedGroups) ? trustedGroups : [])
    .map((g) => Number(g))
    .filter((n) => Number.isFinite(n) && n > 0);

  const clauses = [];
  const params = [];
  if (Number.isFinite(ownerNum) && ownerNum > 0) {
    clauses.push(`(scope = 'private' AND (who = ? OR is_self = 1))`);
    params.push(ownerNum);
  }
  if (trustedNums.length > 0) {
    clauses.push(`(scope = 'group' AND group_id IN (${trustedNums.map(() => '?').join(',')}))`);
    params.push(...trustedNums);
  }
  if (clauses.length === 0) {
    return { total: 0, rows: [], slotStats: [] };
  }

  let db;
  try {
    db = new DatabaseSync(memoryDbPath, { readOnly: true });
    const sql = `
      SELECT id, scope, group_id, who, who_name, is_self, text, ts
      FROM msg
      WHERE kind = 'message'
        AND ts >= ? AND ts < ?
        AND (${clauses.join(' OR ')})
      ORDER BY ts ASC, id ASC
    `;
    const allRows = db
      .prepare(sql)
      .all(startTs, endTs, ...params)
      .filter((r) => String(r?.text || '').trim().length > 0);

    const total = allRows.length;
    const cap = Math.max(15, Math.min(160, Number(maxSourceMessages) || 90));
    const { rows, slotStats } = sampleFullDayRows(allRows, cap, ownerNum);
    return { total, rows, slotStats };
  } catch {
    return { total: 0, rows: [], slotStats: [] };
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

export function cleanDiaryOutput(raw, maxChars = 650) {
  let s = String(raw || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/\[\[TOOL_CALL:\{[\s\S]*?\}\]\]/g, '')
    .replace(/^\s*```[\w-]*\s*/i, '')
    .replace(/\s*```\s*$/, '')
    .replace(/^#{1,6}\s+[^\n]+\n+/g, '')
    .replace(/^(?:\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?[^\n]*)\n+/g, '')
    .replace(/^(?:今日日记|日记|小日记)\s*[:：]\s*/i, '')
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if ((s.startsWith('“') && s.endsWith('”')) || (s.startsWith('"') && s.endsWith('"'))) {
    s = s.slice(1, -1).trim();
  }

  const cap = Math.max(120, Math.min(1200, Number(maxChars) || 650));
  if (s.length > cap) {
    s = `${s.slice(0, cap - 1).trim()}…`;
  }
  return s;
}

export function buildDiaryPrompt({
  day,
  weekday,
  isBackfill = false,
  botName = '我',
  ownerId = 0,
  ownerTitle = '主人',
  identity = null,
  rows = [],
  slotStats = [],
  totalCount = 0,
  emotionHint = '',
  recentDiaries = [],
  earlierTodayNote = '',
  maxChars = 340,
}) {
  const statMap = new Map((slotStats || []).map((s) => [s.id, s]));
  const { getDisplayName, aliasGuide } = buildTranscriptSpeakerIndex(rows, {
    botName,
    ownerId,
    ownerTitle,
    identity,
  });
  const sections = [];
  let currentSlotId = '';
  for (const r of rows) {
    const slot = getSlotForTs(r.ts);
    if (slot.id !== currentSlotId) {
      currentSlotId = slot.id;
      const st = statMap.get(slot.id);
      const header = st
        ? `--- 【${slot.label}（本段共 ${st.total} 条，节选 ${st.sampled} 条）】 ---`
        : `--- 【${slot.label}】 ---`;
      sections.push(header);
    }
    const t = formatClock(r.ts);
    const place = r.scope === 'private' ? '私聊' : '亲密小群';
    const speaker = getDisplayName(r);
    const content = String(r.text || '').replace(/\s+/g, ' ').trim().slice(0, 140);
    sections.push(`[${t} ${place}] ${speaker}: ${content}`);
  }
  const aliasBlock = aliasGuide ? `\n\n${aliasGuide}` : '';

  const prevBlock =
    recentDiaries.length > 0
      ? `\n\n【前几天写过的日记（仅供保持连贯感，别重复开头套话）】\n${recentDiaries
          .map((d) => `- (${d.time}) ${String(d.content || '').replace(/\s+/g, ' ').slice(0, 100)}`)
          .join('\n')}`
      : '';

  const earlierBlock = earlierTodayNote
    ? `\n\n【你今天早些时候已经随手记过下面这段（本次睡前整日日记请补充今天其他时段发生的事，别重复抄写这段）】\n${earlierTodayNote}`
    : '';

  const moodBlock = emotionHint ? `\n\n【今日心情参考（自然流露，不要写阿拉伯数字分数）】\n${emotionHint}` : '';
  const timeNote = isBackfill ? `补记昨天（${day} ${weekday}）` : `今天（${day} ${weekday}）`;
  const targetLen = Math.max(150, Math.min(600, Number(maxChars) || 340));

  return (
    `（系统内部写日记任务：这不是发给任何人的聊天消息，不要打招呼，不要调用任何工具，也不要写日期标题或 Markdown 符号。）\n` +
    `请完全用你自己的人设和第一人称口吻，为${timeNote}写一篇属于自己的全天私密小日记。\n` +
    `写作要求：\n` +
    `1. **兼顾全天脉络（从早到晚）**：下面已经按早上/上午/下午/傍晚/晚上分段整理好了今天和${ownerTitle}及亲密小群的聊天，请纵观一整天，挑 2~4 件贯穿白天到晚上的最让你开心、好笑、在意、嘴硬或触动的真实片段来写，**千万不要只写睡前最后十几分钟发生的事**；\n` +
    `2. 带着真实小情绪和内心OS，像写给自己看的私密日记，别写成干巴巴的流水账汇报，也绝不编造没聊过的事件；\n` +
    `3. 字数控制在 140~${targetLen} 字左右，2~3 段自然纯文字，直接输出日记正文即可。` +
    moodBlock +
    earlierBlock +
    prevBlock +
    aliasBlock +
    `\n\n【${day} 全天分时段聊天节选（全天共 ${totalCount} 条，均衡节选 ${rows.length} 条）】\n${sections.join('\n')}`
  );
}

/**
 * 为指定日期生成并落盘自动日记（默认用当前主模型，失败回退共用小模型 helperLlm）
 */
export async function generateDailyDiary({
  day = formatLocalDay(),
  isBackfill = false,
  diaryConfig = {},
  diaryDir = DEFAULT_DIARY_DIR,
  diaryStatePath = DEFAULT_DIARY_STATE_PATH,
  memoryDbPath = DEFAULT_MEMORY_DB_PATH,
  ownerId = 0,
  trustedGroups = [],
  botName = '我',
  ownerTitle = '主人',
  identity = null,
  personaPrompt = '',
  emotionHint = '',
  llm = null,
  helperLlm = null,
  saveDiaryToDb = async () => {},
  log = () => {},
  force = false,
} = {}) {
  const cleanDay = String(day || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDay)) {
    return { ok: false, skipped: true, reason: 'invalid_day' };
  }
  if (inFlightDays.has(cleanDay)) {
    return { ok: false, skipped: true, reason: 'in_flight' };
  }
  if (!force && hasAutoDiaryForDay(cleanDay, diaryDir, diaryStatePath)) {
    return { ok: false, skipped: true, reason: 'already_exists' };
  }

  const minMessages = Math.max(1, Number(diaryConfig?.minMessages ?? 4));
  const maxSourceMessages = Math.max(15, Math.min(160, Number(diaryConfig?.maxSourceMessages ?? 90)));
  const maxChars = Math.max(150, Math.min(800, Number(diaryConfig?.maxChars ?? 340)));

  const { total, rows, slotStats } = readDayDiaryMessages(cleanDay, {
    ownerId,
    trustedGroups,
    maxSourceMessages,
    memoryDbPath,
  });

  if (!force && total < minMessages) {
    return { ok: false, skipped: true, reason: `too_few_messages(${total}<${minMessages})`, total };
  }
  if (rows.length === 0) {
    return { ok: false, skipped: true, reason: 'no_messages', total: 0 };
  }

  inFlightDays.add(cleanDay);
  try {
    const targetDate = isBackfill ? new Date(`${cleanDay}T23:30:00`) : new Date();
    const weekday = formatNow(targetDate).slice(11, 13);
    const recentDiaries = readDiary(2, diaryDir).filter((d) => !String(d.time || '').startsWith(cleanDay));
    const earlierTodayNote = readDayExistingNotes(cleanDay, diaryDir);
    const prompt = buildDiaryPrompt({
      day: cleanDay,
      weekday,
      isBackfill,
      botName,
      ownerId,
      ownerTitle,
      identity,
      rows,
      slotStats,
      totalCount: total,
      emotionHint: isBackfill ? '' : emotionHint,
      recentDiaries,
      earlierTodayNote,
      maxChars,
    });

    const preferHelper = diaryConfig?.useHelperLlm === true;
    const tryMainLlm = async () => {
      if (!llm || typeof llm.chat !== 'function') return '';
      const internalKey = 'internal:diary';
      try {
        const raw = await llm.chat(internalKey, {
          text: prompt,
          noSave: true,
          maxContextTurns: 1,
          toolContext: { disableTools: true },
        });
        return cleanDiaryOutput(raw, Math.max(450, maxChars + 220));
      } finally {
        try {
          llm.resetSession?.(internalKey);
        } catch {}
      }
    };

    const tryHelperLlm = async () => {
      if (!helperLlm?.enabled || !helperLlm?.client?.quickText) return '';
      const helperPrompt = personaPrompt
        ? `【角色人设】\n${String(personaPrompt).slice(0, 1200)}\n\n${prompt}`
        : prompt;
      const raw = await helperLlm.client.quickText(helperPrompt, {
        preferredModel: helperLlm.model || '',
        maxTokens: Math.max(450, Math.round(maxChars * 2)),
        timeoutMs: 30000,
      });
      return cleanDiaryOutput(raw, Math.max(450, maxChars + 220));
    };

    let diaryText = '';
    let usedBackend = '';
    const order = preferHelper
      ? [
          { name: 'helperLlm', fn: tryHelperLlm },
          { name: 'mainLlm', fn: tryMainLlm },
        ]
      : [
          { name: 'mainLlm', fn: tryMainLlm },
          { name: 'helperLlm', fn: tryHelperLlm },
        ];

    for (const step of order) {
      try {
        const text = await step.fn();
        if (text && text.length >= 20) {
          diaryText = text;
          usedBackend = step.name;
          break;
        }
      } catch (err) {
        log(`[diary] ${step.name} 生成 ${cleanDay} 日记失败:`, err?.message || err);
      }
    }

    if (!diaryText || diaryText.length < 20) {
      return { ok: false, skipped: false, reason: 'empty_generation' };
    }

    const entry = writeDiary(diaryText, diaryDir, targetDate);
    try {
      markAutoDiaryWritten(cleanDay, diaryStatePath);
    } catch {}
    try {
      await saveDiaryToDb({ content: entry.content, day: cleanDay });
    } catch (err) {
      log(`[diary] 日记写入 memory.db 失败（文件已保存 ${entry.file}）:`, err?.message || err);
    }

    const slotDesc = slotStats.map((s) => `${s.label.split(' ')[0]}${s.sampled}`).join('/');
    log(
      `[diary] 已自动写好 ${cleanDay} 全天日记（${usedBackend === 'mainLlm' ? '主模型' : '小模型'}，全天 ${total} 条 -> 分段节选 ${rows.length} 条[${slotDesc}]，${entry.content.length} 字）-> ${entry.file}`
    );
    return { ok: true, entry, backend: usedBackend, total, slotStats };
  } finally {
    inFlightDays.delete(cleanDay);
  }
}

export function computeNextDiaryDelayMs(hour = 22, minute = 40, now = new Date()) {
  const h = Math.max(0, Math.min(23, Number(hour) || 0));
  const m = Math.max(0, Math.min(59, Number(minute) || 0));
  const next = new Date(now.getTime());
  next.setHours(h, m, 0, 0);
  if (next.getTime() <= now.getTime()) {
    next.setDate(next.getDate() + 1);
  }
  return Math.max(1000, next.getTime() - now.getTime());
}

/**
 * 启动每日睡前自动写日记调度器（单定时器 + 启动后延迟检查漏写补记）
 */
export function startDailyDiaryScheduler({
  diaryConfig = {},
  getContext = () => ({}),
  onAfterDiary = null,
  log = () => {},
} = {}) {
  if (diaryConfig?.enabled === false) {
    log('每日自动写日记未启用（可在 config.json 将 diary.enabled 设为 true 开启）');
    return { stop: () => {} };
  }

  const hour = Math.max(0, Math.min(23, Number(diaryConfig?.hour ?? 22)));
  const minute = Math.max(0, Math.min(59, Number(diaryConfig?.minute ?? 40)));
  const hhmm = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  let dailyTimer = null;
  let startupTimer = null;
  let stopped = false;

  const runForDay = async (day, isBackfill = false) => {
    if (stopped) return;
    try {
      const ctx = getContext() || {};
      const res = await generateDailyDiary({
        ...ctx,
        day,
        isBackfill,
        diaryConfig,
        log,
      });
      if (res?.skipped && !String(res.reason || '').startsWith('already_exists')) {
        log(`[diary] 跳过 ${day} 自动日记 (${res.reason})`);
      }
      if (typeof onAfterDiary === 'function') {
        try {
          await onAfterDiary(day, res);
        } catch (err) {
          log(`[diary] 后置任务异常 (${day}):`, err?.message || err);
        }
      }
    } catch (err) {
      log(`[diary] 执行 ${day} 自动日记异常:`, err?.message || err);
    }
  };

  const scheduleNext = () => {
    if (stopped) return;
    const delayMs = computeNextDiaryDelayMs(hour, minute);
    dailyTimer = setTimeout(async () => {
      dailyTimer = null;
      await runForDay(formatLocalDay(), false);
      scheduleNext();
    }, delayMs);
    dailyTimer.unref?.();
  };

  scheduleNext();

  startupTimer = setTimeout(async () => {
    startupTimer = null;
    if (stopped) return;
    const now = new Date();
    if (diaryConfig?.catchupYesterday !== false) {
      const yesterday = getYesterdayDay(now);
      await runForDay(yesterday, true);
    }
    const passedTodayTarget =
      now.getHours() > hour || (now.getHours() === hour && now.getMinutes() >= minute);
    if (passedTodayTarget) {
      await runForDay(formatLocalDay(now), false);
    }
  }, 25000);
  startupTimer.unref?.();

  log(
    `每日自动写日记已开启: 每晚 ${hhmm} 定时写全天日记（${diaryConfig?.useHelperLlm === true ? '优先共用小模型' : '当前主模型'} | 最少 ${Number(diaryConfig?.minMessages ?? 4)} 条消息 | 次日漏写补记 ${diaryConfig?.catchupYesterday !== false ? '开' : '关'}）`
  );

  return {
    stop() {
      stopped = true;
      if (dailyTimer) clearTimeout(dailyTimer);
      if (startupTimer) clearTimeout(startupTimer);
    },
  };
}
