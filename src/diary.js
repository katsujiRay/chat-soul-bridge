/**
 * 每日自动写日记引擎（src/diary.js）
 *
 * 设计目标：
 *   1. 零轮询单一预约定时器：每晚固定时间（默认 22:40）自动汇总当日主人私聊与亲密小群（trustedGroups）的聊天记录、近期摘要与心情，
 *      严格遵守 memoryPrivacy 隐私隔离（普通外群与非主人私聊绝不混入私密日记）；
 *   2. 幂等防重复：若当日 tools/Diary/YYYY-MM-DD.md 已有内容（含白天主动调用 diary_write 写的），自动跳过；若当日有效消息不足 minMessages 条，不水流水账；
 *   3. 漏写自动补记：次日启动或晚于设定时间启动时，如昨天/今天聊过天但还没写，自动补写对应日期的日记；
 *   4. 默认调用当前主模型（internal:diary 独立无工具会话，不污染对话上下文，agy-cli 用完即释放），保证日记文风 100% 贴合角色人设；主模型异常时自动回退共用小模型 helperLlm。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getBotRuntime } from './runtime.js';
import { formatNow, readDiary, writeDiary } from './memory.js';

const ROOT = getBotRuntime().dataRoot;
const DEFAULT_MEMORY_DB_PATH = path.join(ROOT, 'state', 'memory.db');
const DEFAULT_DIARY_DIR = path.join(ROOT, 'tools', 'Diary');

const inFlightDays = new Set();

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

function formatClock(tsSec) {
  const d = new Date(Number(tsSec || 0) * 1000);
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * 直接用 Node 22 原生只读 SQLite 读取某一天（本地时区 00:00~24:00）主人私聊 + 亲密小群（trustedGroups）的聊天消息
 */
export function readDayDiaryMessages(
  day,
  {
    ownerId = 0,
    trustedGroups = [],
    maxSourceMessages = 60,
    memoryDbPath = DEFAULT_MEMORY_DB_PATH,
  } = {}
) {
  const cleanDay = String(day || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDay) || !fs.existsSync(memoryDbPath)) {
    return { total: 0, rows: [] };
  }

  const startDate = new Date(`${cleanDay}T00:00:00`);
  if (Number.isNaN(startDate.getTime())) return { total: 0, rows: [] };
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
    return { total: 0, rows: [] };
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
    const cap = Math.max(10, Math.min(120, Number(maxSourceMessages) || 60));
    if (total <= cap) {
      return { total, rows: allRows };
    }
    const headCount = Math.min(15, Math.floor(cap / 3));
    const tailCount = cap - headCount;
    return {
      total,
      rows: [...allRows.slice(0, headCount), ...allRows.slice(-tailCount)],
    };
  } catch {
    return { total: 0, rows: [] };
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

export function cleanDiaryOutput(raw, maxChars = 600) {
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

  const cap = Math.max(120, Math.min(1200, Number(maxChars) || 600));
  if (s.length > cap) {
    s = `${s.slice(0, cap - 1).trim()}…`;
  }
  return s;
}

function buildDiaryPrompt({
  day,
  weekday,
  isBackfill = false,
  botName = '我',
  ownerTitle = '主人',
  rows = [],
  totalCount = 0,
  emotionHint = '',
  recentDiaries = [],
  maxChars = 280,
}) {
  const lines = rows.map((r) => {
    const t = formatClock(r.ts);
    const place = r.scope === 'private' ? '私聊' : '亲密小群';
    const speaker = r.is_self ? botName : String(r.who_name || r.who || '对方').trim();
    const content = String(r.text || '').replace(/\s+/g, ' ').trim().slice(0, 140);
    return `[${t} ${place}] ${speaker}: ${content}`;
  });

  const prevBlock =
    recentDiaries.length > 0
      ? `\n\n【之前写过的最近日记（仅供保持连贯感，别重复开头套话）】\n${recentDiaries
          .map((d) => `- (${d.time}) ${String(d.content || '').replace(/\s+/g, ' ').slice(0, 100)}`)
          .join('\n')}`
      : '';

  const moodBlock = emotionHint ? `\n\n【今日心情参考（自然流露，不要写阿拉伯数字分数）】\n${emotionHint}` : '';
  const timeNote = isBackfill ? `补记昨天（${day} ${weekday}）` : `今天（${day} ${weekday}）`;
  const targetLen = Math.max(120, Math.min(500, Number(maxChars) || 280));

  return (
    `（系统内部写日记任务：这不是发给任何人的聊天消息，不要打招呼，不要调用任何工具，也不要写日期标题或 Markdown 符号。）\n` +
    `请完全用你自己的人设和第一人称口吻，为${timeNote}写一篇属于自己的私密小日记。\n` +
    `写作要求：\n` +
    `1. 从下面和${ownerTitle}及亲密小群的聊天记录里，挑 1~3 件今天最让你开心、好笑、在意、嘴硬或有点小委屈的真实片段来写，带点小情绪和内心OS，别写成干巴巴的流水账汇报；\n` +
    `2. 严格基于实际发生的聊天内容，绝不编造没聊过的事件；\n` +
    `3. 字数控制在 100~${targetLen} 字左右，1~3 段自然纯文字，直接输出日记正文即可。` +
    moodBlock +
    prevBlock +
    `\n\n【${day} 当日聊天片段（共 ${totalCount} 条，展示 ${rows.length} 条）】\n${lines.join('\n')}`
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
  memoryDbPath = DEFAULT_MEMORY_DB_PATH,
  ownerId = 0,
  trustedGroups = [],
  botName = '我',
  ownerTitle = '主人',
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
  if (!force && hasDiaryForDay(cleanDay, diaryDir)) {
    return { ok: false, skipped: true, reason: 'already_exists' };
  }

  const minMessages = Math.max(1, Number(diaryConfig?.minMessages ?? 4));
  const maxSourceMessages = Math.max(10, Math.min(120, Number(diaryConfig?.maxSourceMessages ?? 60)));
  const maxChars = Math.max(120, Math.min(800, Number(diaryConfig?.maxChars ?? 280)));

  const { total, rows } = readDayDiaryMessages(cleanDay, {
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
    const prompt = buildDiaryPrompt({
      day: cleanDay,
      weekday,
      isBackfill,
      botName,
      ownerTitle,
      rows,
      totalCount: total,
      emotionHint: isBackfill ? '' : emotionHint,
      recentDiaries,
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
        return cleanDiaryOutput(raw, Math.max(400, maxChars + 180));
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
        maxTokens: Math.max(380, Math.round(maxChars * 2)),
        timeoutMs: 25000,
      });
      return cleanDiaryOutput(raw, Math.max(400, maxChars + 180));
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
      await saveDiaryToDb({ content: entry.content, day: cleanDay });
    } catch (err) {
      log(`[diary] 日记写入 memory.db 失败（文件已保存 ${entry.file}）:`, err?.message || err);
    }

    log(
      `[diary] 已自动写好 ${cleanDay} 日记（${usedBackend === 'mainLlm' ? '主模型' : '小模型'}，取材 ${total} 条消息，${entry.content.length} 字）-> ${entry.file}`
    );
    return { ok: true, entry, backend: usedBackend, total };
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
    `每日自动写日记已开启: 每晚 ${hhmm} 定时写（${diaryConfig?.useHelperLlm === true ? '优先共用小模型' : '当前主模型'} | 最少 ${Number(diaryConfig?.minMessages ?? 4)} 条消息 | 次日漏写补记 ${diaryConfig?.catchupYesterday !== false ? '开' : '关'}）`
  );

  return {
    stop() {
      stopped = true;
      if (dailyTimer) clearTimeout(dailyTimer);
      if (startupTimer) clearTimeout(startupTimer);
    },
  };
}
