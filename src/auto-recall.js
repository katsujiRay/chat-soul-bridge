/**
 * 代码层毫秒级自动联想召回引擎（src/auto-recall.js）
 *
 * 设计目标：
 *   1. 解决轻量无状态 HTTP 模型（如 deepseek-flash）偏“快答直出”、很少主动调用 chat_recall 翻老记忆/跨群进展的痛点；
 *   2. 按模型会话类型（sessionMode: 'persistent' | 'http' | 'other'）精准分流：
 *      - 默认 mode="http_only"，仅对无状态 HTTP 模型生效（用完即丢，绝不写入 state/context.db，0 上下文堆积）；
 *      - 对长连接型（persistent，如 agy-cli）与 other 默认关闭，零干扰、零污染长连接历史；
 *   3. 直读 state/memory.db（msg + diary_chunk），耗时 < 15ms、0 额外 API 费用；
 *   4. 严格遵守 memoryPrivacy 三级隐私边界（普通外群绝不混入私聊或日记）；
 *   5. 精准跨聊联动与强降噪：
 *      - 同会话继续排除最近 minAgeMinutes 内刚聊过的重复片段；
 *      - 跨会话（私聊 ↔ 亲密小群）取消 90 分钟屏蔽，刚在群里改口/说过的事切到私聊立刻能闪回；
 *      - 支持「今晚吃的什么 / 今天买了啥 / 刚才群里说了啥」等时间+日常事件问句，且优先命中主人本人发言（不被群里刷屏调侃淹没）；
 *      - 支持结合上一条私聊上下文反查跨群最新进展（避免主动冒泡或被反问时死盯已过时的旧约定）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getBotRuntime } from './runtime.js';
import { resolveSemanticConfig, searchSemanticVectors } from './semantic-recall.js';

const ROOT = getBotRuntime().dataRoot;
const DEFAULT_MEMORY_DB_PATH = path.join(ROOT, 'state', 'memory.db');

const RECALL_CUE_RE =
  /上次|之前|以前|前几天|前阵子|那次|那天|还记得|忘了吗|忘了没|答应|说过|约好|约定|买过|吃过|提过|聊过|发过|写过|日记|回忆|老早|当初|从前|不是说了|群里说|群里聊|还好意思问/;

const FOLLOWUP_CHALLENGE_RE =
  /还好意思|忘了|忘啦|不记得|不是说|刚说|说过|提过|群里|刚才|刚刚|没看|失忆|记性|到底|后来呢|最后呢/;

const STOPWORDS = new Set([
  '什么', '怎么', '为什么', '为啥', '可以', '不能', '不是', '没有', '已经', '现在', '今天', '明天', '昨天', '今晚', '早上', '晚上',
  '这个', '那个', '这些', '那些', '一下', '一点', '一些', '感觉', '觉得', '应该', '可能', '好像', '其实', '就是', '还是', '或者',
  '因为', '所以', '但是', '不过', '然后', '如果', '虽然', '而且', '我们', '你们', '他们', '她们', '自己', '大家', '别人',
  '哈哈', '哈哈哈', '哈哈哈哈', '呵呵', '嘿嘿', '呜呜', '好的', '好吧', '行吧', '可以的', '知道', '不知道', '看看', '看一下',
  '是不是', '有没有', '能不能', '要不要', '老大', '主人', '群主',
  '记得', '时候', '时间', '说话', '告诉', '东西', '事情', '刚才', '刚刚', '以后', '回来', '出来', '起来', '一直', '真的', '比较',
  '好笑', '死了', '笑死', '开心', '难受', '无语', '离谱', '厉害', '不错', '提到', '确实', '非常', '超级', '有点', '完全', '感觉',
  '图片', '表情', '语音', '视频', '转发', '引用', '消息', '合并转发', '到底', '最后', '怎么了', '干嘛', '干啥',
]);

const DAILY_INTENT_RULES = [
  {
    name: 'food',
    trigger: /(?:晚饭|晚餐|午饭|午餐|早饭|早餐|夜宵|外卖|点餐|吃的啥|吃什么|吃的什么|吃了啥|吃了什么|吃啥|喝的啥|喝什么|喝了啥)/,
    sqlTerms: ['点了', '外卖', '麻辣烫', '火锅', '炸鸡', '晚饭', '晚餐', '午饭', '早饭', '夜宵', '烧烤', '烤肉', '奶茶', '汉堡', '米线', '拉面', '吃'],
    boostTerms: ['计划有变', '改吃', '别吃', '点了', '外卖', '晚饭', '晚餐', '午饭', '麻辣烫', '火锅', '炸鸡', '烧烤', '烤肉', '汉堡', '米线', '拉面', '面', '双人餐'],
    preferOwner: true,
    defaultTodayWindow: true,
  },
  {
    name: 'shopping',
    trigger: /(?:买了啥|买什么|买的什么|买了什么|下单|快递|提车|订了啥|订了什么)/,
    sqlTerms: ['买了', '下单', '快递', '提车', '订了', '到手', '买'],
    boostTerms: ['买了', '下单', '快递', '提车', '订了', '到手'],
    preferOwner: true,
    defaultTodayWindow: false,
    // 无显式时间词时默认回溯 60 天，避免在 5 万+ 行历史库上触发无界全表 18-OR LIKE 冷扫（944ms 毛刺）
    defaultLookbackDays: 60,
  },
  {
    name: 'activity',
    trigger: /(?:去哪|去了哪|去干嘛|干嘛去|干了啥|做了啥|看了啥|看的啥|玩了啥|玩的啥|群里聊|群里说|刚聊|刚说)/,
    sqlTerms: ['去了', '看了', '玩了', '买了', '点了', '打算', '计划', '准备', '刚才'],
    boostTerms: ['计划有变', '去了', '看了', '玩了', '打算', '准备'],
    preferOwner: true,
    defaultTodayWindow: true,
    allowRecentOwnerFallback: true,
  },
];

export function shouldRunAutoRecall(autoRecallConfig = {}, sessionMode = 'other') {
  if (autoRecallConfig?.enabled === false) return false;
  const mode = String(autoRecallConfig?.mode || 'http_only').trim().toLowerCase();
  if (mode === 'off' || mode === 'none' || mode === 'false') return false;
  if (mode === 'always' || mode === 'all') return true;
  if (mode === 'http_only' || mode === 'http') return sessionMode === 'http';
  if (mode === 'persistent_only' || mode === 'persistent') return sessionMode === 'persistent';
  return sessionMode === 'http';
}

function sanitizeIncomingForQuery(rawText) {
  return String(rawText || '')
    .replace(/\[(?:图片|动画表情|表情|语音|视频|戳一戳|合并转发|回复|引用|@[^\]]*)[^\]]*\]/g, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/[^\u4e00-\u9fa5A-Za-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function resolveTimeWindowSec(rawText, defaultTodayWindow = false, defaultLookbackDays = 0) {
  const txt = String(rawText || '');
  const now = new Date();
  const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0).getTime() / 1000;
  const today0 = startOfDay(now);
  const nowSec = Math.floor(now.getTime() / 1000);

  if (/今晚|今天晚上|晚饭|晚餐|夜宵/.test(txt)) {
    const today16 = today0 + 16 * 3600;
    return {
      minTs: nowSec >= today16 ? today16 - 1800 : today0 - 8 * 3600,
      maxTs: nowSec,
      label: 'evening',
    };
  }
  if (/中午|午饭|午餐/.test(txt)) {
    return { minTs: today0 + 10 * 3600, maxTs: today0 + 16 * 3600, label: 'noon' };
  }
  if (/早饭|早餐|今早|今天早上/.test(txt)) {
    return { minTs: today0 + 5 * 3600, maxTs: today0 + 12 * 3600, label: 'morning' };
  }
  if (/昨晚|昨天晚上/.test(txt)) {
    return { minTs: today0 - 8 * 3600, maxTs: today0 + 4 * 3600, label: 'last_evening' };
  }
  if (/昨天|昨日/.test(txt)) {
    return { minTs: today0 - 24 * 3600, maxTs: today0, label: 'yesterday' };
  }
  if (/刚才|刚刚/.test(txt)) {
    return { minTs: nowSec - 4 * 3600, maxTs: nowSec, label: 'just_now' };
  }
  if (/今天|今日/.test(txt) || defaultTodayWindow) {
    return { minTs: today0, maxTs: nowSec, label: 'today' };
  }
  if (Number(defaultLookbackDays) > 0) {
    return {
      minTs: nowSec - Math.round(Number(defaultLookbackDays)) * 86400,
      maxTs: nowSec,
      label: `last_${Math.round(Number(defaultLookbackDays))}d`,
    };
  }
  return { minTs: 0, maxTs: nowSec, label: '' };
}

export function detectDailyEventIntent(rawText) {
  const clean = sanitizeIncomingForQuery(rawText);
  if (!clean) return null;
  for (const rule of DAILY_INTENT_RULES) {
    if (rule.trigger.test(clean)) {
      return {
        ...rule,
        window: resolveTimeWindowSec(clean, rule.defaultTodayWindow, rule.defaultLookbackDays || 0),
      };
    }
  }
  return null;
}

export function extractRecallTerms(rawText, extraStopwords = [], { relaxed = false, maxTerms = 3 } = {}) {
  const clean = sanitizeIncomingForQuery(rawText);
  if (!clean) return { hasCue: false, terms: [] };

  const hasCue = RECALL_CUE_RE.test(clean);
  if (!relaxed && !hasCue && clean.length < 5) {
    return { hasCue: false, terms: [] };
  }

  const stop = new Set(STOPWORDS);
  for (const w of extraStopwords || []) {
    const s = String(w || '').trim().toLowerCase();
    if (s) stop.add(s);
  }

  const candidates = [];
  const asciiMatches = clean.match(/[A-Za-z0-9]{2,16}/g) || [];
  for (const m of asciiMatches) {
    const low = m.toLowerCase();
    if (!stop.has(low) && !/^\d{1,2}$/.test(m)) {
      candidates.push({ term: m, weight: 4 });
    }
  }

  const SINGLE_FILLER_RE = /^[你我他她它的是了在有就也都还要去来看说聊问给跟和把被着过这那吗呢啊呀吧嘛哇哦嗯哈哟啥哪谁怎为但可太很真好不]/;

  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    const seg = new Intl.Segmenter('zh-CN', { granularity: 'word' });
    const parts = [...seg.segment(clean)].filter((p) => p.isWordLike).map((p) => p.segment.trim());
    let singleRun = '';
    const flushSingleRun = () => {
      if (singleRun.length >= 2) {
        if (singleRun.length <= 4 && !stop.has(singleRun) && !RECALL_CUE_RE.test(singleRun)) {
          candidates.push({ term: singleRun, weight: 3 });
        } else {
          for (let i = 0; i <= singleRun.length - 2; i++) {
            const bi = singleRun.slice(i, i + 2);
            if (!stop.has(bi) && !RECALL_CUE_RE.test(bi)) {
              candidates.push({ term: bi, weight: 2 });
            }
          }
        }
      }
      singleRun = '';
    };
    for (const w of parts) {
      if (/^[\u4e00-\u9fa5]$/.test(w) && !SINGLE_FILLER_RE.test(w)) {
        singleRun += w;
        continue;
      }
      flushSingleRun();
      if (w.length < 2 || w.length > 8) continue;
      if (/^[A-Za-z0-9]+$/.test(w)) continue;
      if (stop.has(w) || RECALL_CUE_RE.test(w)) continue;
      candidates.push({ term: w, weight: w.length >= 3 ? 5 : 3 });
    }
    flushSingleRun();
  } else {
    const cjkRuns = clean.match(/[\u4e00-\u9fa5]{2,8}/g) || [];
    for (const run of cjkRuns) {
      if (!stop.has(run) && !RECALL_CUE_RE.test(run)) {
        candidates.push({ term: run, weight: run.length >= 3 ? 4 : 2 });
      }
    }
  }

  const byKey = new Map();
  for (const c of candidates) {
    const key = c.term.toLowerCase();
    const prev = byKey.get(key);
    if (prev) {
      prev.freq += 1;
      prev.weight = Math.max(prev.weight, c.weight);
    } else {
      byKey.set(key, { term: c.term, weight: c.weight, freq: 1 });
    }
  }
  const limit = Math.max(1, Math.min(8, Number(maxTerms) || 3));
  const deduped = [...byKey.values()]
    .sort((a, b) => b.weight + (b.freq - 1) * 2 - (a.weight + (a.freq - 1) * 2) || b.term.length - a.term.length)
    .slice(0, limit)
    .map((c) => c.term);

  if (!relaxed && !hasCue) {
    const hasStrong = deduped.some((t) => t.length >= 3 || /[A-Za-z]{2,}/.test(t));
    if (!hasStrong && deduped.length < 2) {
      return { hasCue: false, terms: [] };
    }
  }

  return { hasCue, terms: deduped };
}

function escapeLike(str) {
  return String(str || '').replace(/[\\%_]/g, '\\$&');
}

function buildLikeClauses(col, terms, { minLen = 2, maxTerms = 3 } = {}) {
  const safe = (terms || [])
    .map((t) => String(t || '').trim())
    .filter((t) => t.length >= minLen)
    .slice(0, maxTerms);
  if (safe.length === 0) return null;
  return {
    sql: `(${safe.map(() => `${col} LIKE ? ESCAPE '\\'`).join(' OR ')})`,
    params: safe.map((t) => `%${escapeLike(t)}%`),
  };
}

function extractCenteredSnippet(text, terms, maxChars) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  const low = clean.toLowerCase();
  let hitPos = -1;
  for (const t of terms || []) {
    const idx = low.indexOf(String(t || '').toLowerCase());
    if (idx !== -1 && (hitPos === -1 || idx < hitPos)) hitPos = idx;
  }
  if (hitPos === -1 || hitPos < Math.floor(maxChars * 0.4)) {
    return `${clean.slice(0, maxChars)}…`;
  }
  const start = Math.max(0, hitPos - Math.floor(maxChars * 0.35));
  const end = Math.min(clean.length, start + maxChars);
  return `${start > 0 ? '…' : ''}${clean.slice(start, end)}${end < clean.length ? '…' : ''}`;
}

/**
 * 格式化本地自然日 YYYY-MM-DD（杜绝 toISOString() 在 UTC+8 凌晨 00:00~08:00 退回昨天的时区 Bug）。
 * 可传 tzOffsetMinutes（如东八区 +480）供无时区依赖的单测验证。
 */
export function formatLocalDay(date = new Date(), tzOffsetMinutes = null) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return '';
  if (tzOffsetMinutes !== null && tzOffsetMinutes !== undefined && Number.isFinite(Number(tzOffsetMinutes))) {
    const shifted = new Date(d.getTime() + Number(tzOffsetMinutes) * 60000);
    const y = shifted.getUTCFullYear();
    const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
    const day = String(shifted.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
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

function buildScopeSpecs({ isOwnerPrivate, isTrustedGroup, isPrivateMemoryGroup, isGroup, groupId, userId, ownerNum, trustedSet }) {
  const sameChat = { clauses: [], params: [] };
  const crossChat = { clauses: [], params: [] };

  if (isOwnerPrivate) {
    sameChat.clauses.push(`m.scope = 'private'`);
    const tNums = [...trustedSet].map(Number).filter((n) => Number.isFinite(n) && n > 0);
    if (tNums.length > 0) {
      crossChat.clauses.push(`(m.scope = 'group' AND m.group_id IN (${tNums.map(() => '?').join(',')}))`);
      crossChat.params.push(...tNums);
    }
  } else if (isTrustedGroup || isPrivateMemoryGroup) {
    sameChat.clauses.push(`(m.scope = 'group' AND m.group_id = ?)`);
    sameChat.params.push(groupId);
    if (ownerNum > 0) {
      crossChat.clauses.push(`(m.scope = 'private' AND (m.who = ? OR m.is_self = 1))`);
      crossChat.params.push(ownerNum);
    }
  } else if (isGroup && groupId > 0) {
    sameChat.clauses.push(`(m.scope = 'group' AND m.group_id = ?)`);
    sameChat.params.push(groupId);
  } else if (userId > 0) {
    sameChat.clauses.push(`(m.scope = 'private' AND m.who = ?)`);
    sameChat.params.push(userId);
  }

  return { sameChat, crossChat };
}

/**
 * 毫秒级自动联想召回：直读 state/memory.db（msg + diary_chunk），严格遵循 memoryPrivacy 三级隔离
 */
function buildAutoRecallStructured({
  rawText = '',
  fallbackContextText = '',
  chatKey = '',
  sessionMode = 'other',
  autoRecallConfig = {},
  ownerId = 0,
  trustedGroups = [],
  privateMemoryGroups = [],
  extraStopwords = [],
  memoryDbPath = DEFAULT_MEMORY_DB_PATH,
} = {}) {
  const emptyRes = { block: '', items: [] };
  if (!shouldRunAutoRecall(autoRecallConfig, sessionMode)) return emptyRes;
  if (!fs.existsSync(memoryDbPath)) return emptyRes;

  const key = String(chatKey || '');
  const isGroup = key.startsWith('group:');
  const groupId = isGroup ? Number(key.slice('group:'.length)) : 0;
  const userId = key.startsWith('private:') ? Number(key.slice('private:'.length)) : 0;
  const ownerNum = Number(ownerId || 0);
  const trustedSet = new Set((trustedGroups || []).map(String));
  const privMemSet = new Set((privateMemoryGroups || []).map(String));

  const isOwnerPrivate = !isGroup && ownerNum > 0 && userId === ownerNum;
  const isTrustedGroup = isGroup && trustedSet.has(String(groupId));
  const isPrivateMemoryGroup = isGroup && !isTrustedGroup && privMemSet.has(String(groupId));

  const dailyIntent = detectDailyEventIntent(rawText);
  const extracted = extractRecallTerms(rawText, extraStopwords);
  let { hasCue, terms } = extracted;

  // 短句反问/追问（如“你还好意思问”“不是说过了吗”）：自动借用本会话上一句的核心词去跨聊反查最新进展
  let contextCrossOnlyTerms = [];
  const shouldBorrowContext =
    Boolean(fallbackContextText) &&
    (isOwnerPrivate || isTrustedGroup) &&
    (Boolean(dailyIntent) || FOLLOWUP_CHALLENGE_RE.test(rawText) || (terms.length === 0 && hasCue));
  if (shouldBorrowContext) {
    const fb = extractRecallTerms(fallbackContextText, extraStopwords, { relaxed: true });
    contextCrossOnlyTerms = fb.terms.filter((t) => !terms.includes(t)).slice(0, 2);
  }

  if (!dailyIntent && terms.length === 0 && contextCrossOnlyTerms.length === 0) return emptyRes;

  const maxHits = Math.max(1, Math.min(4, Number(autoRecallConfig?.maxHits ?? 2)));
  const maxChars = Math.max(40, Math.min(120, Number(autoRecallConfig?.maxCharsPerHit ?? 70)));
  const minAgeMin = Math.max(15, Number(autoRecallConfig?.minAgeMinutes ?? 90));
  const includeDiary = autoRecallConfig?.includeDiary !== false && (isOwnerPrivate || isTrustedGroup);
  const nowSec = Math.floor(Date.now() / 1000);
  const sameChatCutoffTs = nowSec - minAgeMin * 60;
  const crossChatCutoffTs = nowSec + 120; // 跨聊允许±2分钟时钟容差，刚在亲密群说过的事切私聊立刻能命中
  const todayStr = formatLocalDay(new Date());

  const { sameChat, crossChat } = buildScopeSpecs({
    isOwnerPrivate,
    isTrustedGroup,
    isPrivateMemoryGroup,
    isGroup,
    groupId,
    userId,
    ownerNum,
    trustedSet,
  });

  let db;
  try {
    db = new DatabaseSync(memoryDbPath, { readOnly: true });
    const hits = [];

    const pushRowHit = (r, { score, snippetTerms, isCross }) => {
      const cleanBody = String(r.text || '').replace(/\s+/g, ' ').trim();
      if (cleanBody.length < 6) return;
      const sourceTag =
        r.scope === 'private'
          ? isPrivateMemoryGroup
            ? '私聊参考·勿外泄'
            : '私聊'
          : '群聊';
      const who = r.is_self ? '我' : String(r.who_name || '对方').slice(0, 10);
      hits.push({
        score,
        isCross: Boolean(isCross),
        ts: Number(r.ts || 0),
        msgId: Number(r.id || 0),
        line: `- [${formatMonthDayTime(r.ts)} ${sourceTag}] ${who}: ${extractCenteredSnippet(cleanBody, snippetTerms, maxChars)}`,
        dedupKey: cleanBody.slice(0, 24),
      });
    };

    // A. 日常时间/事件意图召回（如“今晚吃的什么”“今天买了啥”“刚才群里聊了啥”）：优先主人本人发言 + 跨聊最新进展
    if (dailyIntent && (sameChat.clauses.length > 0 || crossChat.clauses.length > 0)) {
      const intentLike = buildLikeClauses('m.text', dailyIntent.sqlTerms, { minLen: 1, maxTerms: 18 });
      const win = dailyIntent.window || { minTs: 0, maxTs: nowSec };
      const runIntentQuery = (scopeSpec, isCross, ownerOnly) => {
        if (scopeSpec.clauses.length === 0 || !intentLike) return;
        const maxTs = isCross ? Math.min(win.maxTs, crossChatCutoffTs) : Math.min(win.maxTs, sameChatCutoffTs);
        if (win.minTs > 0 && maxTs < win.minTs) return;
        const ownerClause = ownerOnly && ownerNum > 0 ? 'AND m.who = ? AND m.is_self = 0' : '';
        const ownerParams = ownerOnly && ownerNum > 0 ? [ownerNum] : [];
        const sql = `
          SELECT m.id, m.scope, m.group_id, m.who, m.who_name, m.is_self, m.text, m.ts
          FROM msg m
          WHERE m.kind = 'message'
            AND m.ts >= ?
            AND m.ts <= ?
            ${ownerClause}
            AND (${scopeSpec.clauses.join(' OR ')})
            AND ${intentLike.sql}
          ORDER BY m.id DESC
          LIMIT 16
        `;
        const rows = db.prepare(sql).all(win.minTs || 0, maxTs, ...ownerParams, ...scopeSpec.params, ...intentLike.params);
        for (const r of rows) {
          const cleanBody = String(r.text || '').replace(/\s+/g, ' ').trim();
          if (cleanBody.length < 6) continue;
          const boostHits = (dailyIntent.boostTerms || []).filter((t) => cleanBody.includes(t)).length;
          const isOwnerMsg = ownerNum > 0 && Number(r.who) === ownerNum && !r.is_self;
          // 跳过单纯起哄或无实质信息的短句，高优先保留主人亲口说出的计划变更/具体食物/决定
          let score = 12 + boostHits * 8 + (isOwnerMsg ? 14 : 0) + (isCross ? 6 : 0) + (cleanBody.length >= 14 ? 3 : 0);
          if (r.is_self) score -= 6;
          if (/视频字幕|鸡骨头|干饭魂|压迫感/.test(cleanBody)) score -= 12;
          pushRowHit(r, { score, snippetTerms: dailyIntent.boostTerms || dailyIntent.sqlTerms, isCross });
        }
      };

      // 先跨聊查主人本人，再同聊查主人本人，最后补全员（防止群内机器人水聊挤掉主人发言）
      if (dailyIntent.preferOwner && ownerNum > 0) {
        runIntentQuery(crossChat, true, true);
        runIntentQuery(sameChat, false, true);
      }
      if (hits.length < maxHits) {
        runIntentQuery(crossChat, true, false);
        runIntentQuery(sameChat, false, false);
      }
      // “刚才群里说了啥”类泛问句若无词命中，直接捞取跨聊最近主人发言
      if (hits.length === 0 && dailyIntent.allowRecentOwnerFallback && crossChat.clauses.length > 0 && ownerNum > 0) {
        const sql = `
          SELECT m.id, m.scope, m.group_id, m.who, m.who_name, m.is_self, m.text, m.ts
          FROM msg m
          WHERE m.kind = 'message'
            AND m.ts >= ?
            AND m.ts <= ?
            AND m.who = ? AND m.is_self = 0
            AND (${crossChat.clauses.join(' OR ')})
          ORDER BY m.id DESC
          LIMIT 6
        `;
        const rows = db.prepare(sql).all(win.minTs || nowSec - 6 * 3600, crossChatCutoffTs, ownerNum, ...crossChat.params);
        for (const r of rows) {
          if (String(r.text || '').trim().length < 6) continue;
          pushRowHit(r, { score: 16, snippetTerms: [], isCross: true });
        }
      }
    }

    // B. 常规实词关键词召回（同会话卡 minAgeMinutes；跨会话放开近期消息；无怀旧线索时限定近 3 天，防止 10 天前的无关旧消息串台）
    if (terms.length > 0) {
      const msgLike = buildLikeClauses('m.text', terms);
      if (msgLike) {
        const minKeywordTs = hasCue ? 0 : nowSec - 72 * 3600;
        const runKeywordQuery = (scopeSpec, isCross) => {
          if (scopeSpec.clauses.length === 0) return;
          const cutoff = isCross ? crossChatCutoffTs : sameChatCutoffTs;
          const sql = `
            SELECT m.id, m.scope, m.group_id, m.who, m.who_name, m.is_self, m.text, m.ts
            FROM msg m
            WHERE m.kind = 'message'
              AND m.ts >= ?
              AND m.ts <= ?
              AND (${scopeSpec.clauses.join(' OR ')})
              AND ${msgLike.sql}
            ORDER BY m.id DESC
            LIMIT 12
          `;
          const rows = db.prepare(sql).all(minKeywordTs, cutoff, ...scopeSpec.params, ...msgLike.params);
          for (const r of rows) {
            const cleanBody = String(r.text || '').replace(/\s+/g, ' ').trim();
            if (cleanBody.length < 6) continue;
            const matchCount = terms.filter((t) => cleanBody.toLowerCase().includes(t.toLowerCase())).length;
            if (matchCount === 0) continue;
            if (!hasCue && terms.length >= 2 && matchCount < 2 && cleanBody.length < 15) continue;
            const isOwnerMsg = ownerNum > 0 && Number(r.who) === ownerNum && !r.is_self;
            const ageHours = Math.max(0, (nowSec - Number(r.ts || 0)) / 3600);
            const recencyBonus = ageHours <= 24 ? 8 : ageHours <= 72 ? 3 : -4;
            const score =
              matchCount * 10 +
              recencyBonus +
              (isOwnerMsg ? 6 : 0) +
              (isCross ? 4 : 0) +
              (cleanBody.length >= 16 ? 2 : 0);
            pushRowHit(r, { score, snippetTerms: terms, isCross });
          }
        };
        runKeywordQuery(crossChat, true);
        runKeywordQuery(sameChat, false);
      }
    }

    // C. 借用上一轮私聊/对话核心词反查跨聊最新进展（如上一句在问“炸鸡”，跨群秒抓“别吃炸鸡了，吃麻辣烫”）
    if (contextCrossOnlyTerms.length > 0 && crossChat.clauses.length > 0) {
      const ctxLike = buildLikeClauses('m.text', contextCrossOnlyTerms, { minLen: 2, maxTerms: 2 });
      if (ctxLike) {
        const sql = `
          SELECT m.id, m.scope, m.group_id, m.who, m.who_name, m.is_self, m.text, m.ts
          FROM msg m
          WHERE m.kind = 'message'
            AND m.ts >= ?
            AND m.ts <= ?
            AND (${crossChat.clauses.join(' OR ')})
            AND ${ctxLike.sql}
          ORDER BY m.id DESC
          LIMIT 8
        `;
        const rows = db.prepare(sql).all(nowSec - 24 * 3600, crossChatCutoffTs, ...crossChat.params, ...ctxLike.params);
        for (const r of rows) {
          const cleanBody = String(r.text || '').replace(/\s+/g, ' ').trim();
          if (cleanBody.length < 6) continue;
          const isOwnerMsg = ownerNum > 0 && Number(r.who) === ownerNum && !r.is_self;
          const score = 15 + (isOwnerMsg ? 12 : 0) + (cleanBody.length >= 12 ? 3 : 0) - (r.is_self ? 5 : 0);
          pushRowHit(r, { score, snippetTerms: contextCrossOnlyTerms, isCross: true });
        }
      }
    }

    // D. 历史日记召回（仅主人私聊与亲密小群；无怀旧线索时只查近 3 天日记，防止陈年日记乱入当天）
    if (includeDiary && terms.length > 0) {
      const diaryLike = buildLikeClauses('d.text', terms);
      if (diaryLike) {
        try {
          const minDiaryDay = hasCue
            ? '1970-01-01'
            : formatLocalDay(new Date(Date.now() - 3 * 86400 * 1000));
          const diarySql = `
            SELECT d.id, d.day, d.text
            FROM diary_chunk d
            WHERE d.day >= ?
              AND d.day <= ?
              AND ${diaryLike.sql}
            ORDER BY d.day DESC, d.id DESC
            LIMIT 6
          `;
          const drows = db.prepare(diarySql).all(minDiaryDay, todayStr, ...diaryLike.params);
          for (const d of drows) {
            const cleanBody = String(d.text || '').replace(/\s+/g, ' ').trim();
            if (cleanBody.length < 10) continue;
            const matchCount = terms.filter((t) => cleanBody.toLowerCase().includes(t.toLowerCase())).length;
            if (matchCount === 0) continue;
            if (!hasCue && terms.length >= 2 && matchCount < 2) continue;
            const dTs = new Date(`${d.day}T22:00:00`).getTime() / 1000 || 0;
            const ageHours = Math.max(0, (nowSec - dTs) / 3600);
            const recencyBonus = ageHours <= 36 ? 4 : ageHours <= 72 ? 1 : -4;
            hits.push({
              score: matchCount * 10 + recencyBonus + 2,
              isCross: false,
              ts: dTs,
              msgId: 0,
              line: `- [${formatMonthDayTime(d.day)} 日记] ${extractCenteredSnippet(cleanBody, terms, maxChars)}`,
              dedupKey: cleanBody.slice(0, 24),
            });
          }
        } catch {}
      }
    }

    if (hits.length === 0) return emptyRes;

    const seen = new Set();
    const pickedItems = [];
    for (const h of hits.sort((a, b) => b.score - a.score || b.ts - a.ts)) {
      if (seen.has(h.dedupKey)) continue;
      seen.add(h.dedupKey);
      pickedItems.push(h);
      if (pickedItems.length >= maxHits) break;
    }

    if (pickedItems.length === 0) return emptyRes;
    // 严格按时间从早到晚重排（相近时间戳内优先按自增 msgId 升序，彻底杜绝机器与服务器时钟偏差导致的对话倒置）
    pickedItems.sort(compareRecallChronological);
    const privacyNote = isPrivateMemoryGroup
      ? '（含私聊记忆仅供心里有数，严禁在群里外泄隐私）'
      : '（跨聊与历史联想，已按时间从早到晚排列，以较新进展为准）';
    return {
      block: `\n【脑海闪回${privacyNote}】\n${pickedItems.map((it) => it.line).join('\n')}`,
      items: pickedItems.map((it) => ({ ts: it.ts, msgId: it.msgId, line: it.line })),
    };
  } catch {
    return emptyRes;
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

export function buildAutoRecallBlock(opts = {}) {
  return buildAutoRecallStructured(opts).block;
}

function compareRecallChronological(a, b) {
  const ta = Number(a?.ts || 0);
  const tb = Number(b?.ts || 0);
  const ida = Number(a?.msgId || 0);
  const idb = Number(b?.msgId || 0);
  // 同一记忆库消息在 120 秒窗口内优先信任数据库写入顺序 msgId，抗本机与聊天服务器时钟偏差
  if (ida > 0 && idb > 0 && Math.abs(ta - tb) <= 120) {
    return ida - idb;
  }
  return ta - tb || ida - idb;
}

function parseRecallLineTs(line) {
  const m = String(line || '').match(/^- \[(\d{2})-(\d{2})(?:\s+(\d{2}):(\d{2}))?/);
  if (!m) return 0;
  const now = new Date();
  let year = now.getFullYear();
  const mon = Number(m[1]);
  const day = Number(m[2]);
  const hh = m[3] ? Number(m[3]) : 22;
  const mm = m[4] ? Number(m[4]) : 0;
  if (mon > now.getMonth() + 2) year -= 1;
  return Math.floor(new Date(year, mon - 1, day, hh, mm, 0).getTime() / 1000);
}

/**
 * 关键词 + 免费向量语义混合召回（仅在关键词未满额时补一次 BAAI/bge-m3 语义 Top-K，2500ms 硬超时静默降级）
 */
export async function buildAutoRecallBlockAsync(opts = {}) {
  const {
    rawText = '',
    chatKey = '',
    sessionMode = 'other',
    autoRecallConfig = {},
    ownerId = 0,
    trustedGroups = [],
    privateMemoryGroups = [],
    vectorsDbPath,
  } = opts;
  if (!shouldRunAutoRecall(autoRecallConfig, sessionMode)) return '';

  const kwRes = buildAutoRecallStructured(opts);
  const kwBlock = kwRes.block;
  const kwItems = kwRes.items;
  const maxHits = Math.max(1, Math.min(4, Number(autoRecallConfig?.maxHits ?? 2)));

  const semCfg = resolveSemanticConfig(autoRecallConfig);
  if (!semCfg.enabled || kwItems.length >= maxHits) {
    return kwBlock;
  }

  const remain = maxHits - kwItems.length;
  const maxChars = Math.max(40, Math.min(120, Number(autoRecallConfig?.maxCharsPerHit ?? 70)));
  const minAgeMinutes = Math.max(15, Number(autoRecallConfig?.minAgeMinutes ?? 90));
  const hasCue = RECALL_CUE_RE.test(String(rawText || ''));
  const semHits = await searchSemanticVectors({
    queryText: rawText,
    chatKey,
    autoRecallConfig,
    ownerId,
    trustedGroups,
    privateMemoryGroups,
    hasCue,
    maxHits: remain + 2,
    maxChars,
    minAgeMinutes,
    ...(vectorsDbPath ? { vectorsDbPath } : {}),
  });
  if (!semHits || semHits.length === 0) return kwBlock;

  const existingBodySet = new Set(kwItems.map((it) => it.line.replace(/^- \[[^\]]+\]\s*/, '').slice(0, 20)));
  const mergedItems = kwItems.map((it, idx) => ({
    ts: Number(it.ts || 0) || parseRecallLineTs(it.line),
    msgId: Number(it.msgId || 0),
    order: idx,
    line: it.line,
  }));
  for (const h of semHits) {
    const sig = h.line.replace(/^- \[[^\]]+\]\s*/, '').slice(0, 20);
    if (existingBodySet.has(sig)) continue;
    existingBodySet.add(sig);
    mergedItems.push({
      ts: Number(h.ts || 0) || parseRecallLineTs(h.line),
      msgId: Number(h.msgId || 0),
      order: mergedItems.length,
      line: h.line,
    });
    if (mergedItems.length >= maxHits) break;
  }
  if (mergedItems.length === 0) return '';
  mergedItems.sort((a, b) => compareRecallChronological(a, b) || a.order - b.order);

  const key = String(chatKey || '');
  const isGroup = key.startsWith('group:');
  const groupId = isGroup ? String(key.slice('group:'.length)) : '';
  const trustedSet = new Set((trustedGroups || []).map(String));
  const privMemSet = new Set((privateMemoryGroups || []).map(String));
  const isPrivateMemoryGroup = isGroup && !trustedSet.has(groupId) && privMemSet.has(groupId);
  const privacyNote = isPrivateMemoryGroup
    ? '（含私聊记忆仅供心里有数，严禁在群里外泄隐私）'
    : '（跨聊与历史联想，已按时间从早到晚排列，以较新进展为准）';
  return `\n【脑海闪回${privacyNote}】\n${mergedItems.map((it) => it.line).join('\n')}`;
}

/**
 * 私聊主动冒泡前的跨群进展防过时核查（仅 http 会话，耗时 < 5ms）：
 * 若私聊最后停留在某旧话题（如“炸鸡”），而亲密群里在之后已有主人更新进展（如“别吃炸鸡了，吃麻辣烫”），自动提醒，避免冒泡傻问旧约定。
 */
export function buildProactiveCrossChatCheckBlock({
  recentPrivateText = '',
  lastPrivateMsgTsSec = 0,
  chatKey = '',
  sessionMode = 'other',
  autoRecallConfig = {},
  ownerId = 0,
  trustedGroups = [],
  extraStopwords = [],
  memoryDbPath = DEFAULT_MEMORY_DB_PATH,
} = {}) {
  if (!shouldRunAutoRecall(autoRecallConfig, sessionMode)) return '';
  if (!fs.existsSync(memoryDbPath)) return '';
  const key = String(chatKey || '');
  const ownerNum = Number(ownerId || 0);
  if (!ownerNum || key !== `private:${ownerNum}`) return '';
  const tNums = (trustedGroups || []).map(Number).filter((n) => Number.isFinite(n) && n > 0);
  if (tNums.length === 0) return '';

  const { terms } = extractRecallTerms(recentPrivateText, extraStopwords, { relaxed: true, maxTerms: 6 });
  if (terms.length === 0) return '';
  const like = buildLikeClauses('m.text', terms, { minLen: 2, maxTerms: 6 });
  if (!like) return '';

  const nowSec = Math.floor(Date.now() / 1000);
  const sinceTs = lastPrivateMsgTsSec > 0 ? Math.max(nowSec - 24 * 3600, lastPrivateMsgTsSec) : nowSec - 12 * 3600;
  const maxChars = Math.max(50, Math.min(100, Number(autoRecallConfig?.maxCharsPerHit ?? 75)));

  let db;
  try {
    db = new DatabaseSync(memoryDbPath, { readOnly: true });
    const sql = `
      SELECT m.id, m.who, m.who_name, m.is_self, m.text, m.ts
      FROM msg m
      WHERE m.kind = 'message'
        AND m.scope = 'group'
        AND m.group_id IN (${tNums.map(() => '?').join(',')})
        AND m.ts >= ?
        AND m.ts <= ?
        AND m.who = ? AND m.is_self = 0
        AND ${like.sql}
      ORDER BY m.id DESC
      LIMIT 4
    `;
    const rows = db.prepare(sql).all(...tNums, sinceTs, nowSec + 120, ownerNum, ...like.params);
    const picked = [];
    const seen = new Set();
    for (const r of rows) {
      const body = String(r.text || '').replace(/\s+/g, ' ').trim();
      if (body.length < 6 || seen.has(body.slice(0, 24))) continue;
      seen.add(body.slice(0, 24));
      picked.push(`- [${formatMonthDayTime(r.ts)} 亲密群] ${String(r.who_name || '主人').slice(0, 10)}: ${extractCenteredSnippet(body, terms, maxChars)}`);
      if (picked.length >= 2) break;
    }
    if (picked.length === 0) return '';
    picked.reverse();
    return `\n【跨聊最新进展提醒（亲密群里在私聊之后已有新说明，切勿再追问已变更的旧约定）】\n${picked.join('\n')}`;
  } catch {
    return '';
  } finally {
    try {
      db?.close();
    } catch {}
  }
}
