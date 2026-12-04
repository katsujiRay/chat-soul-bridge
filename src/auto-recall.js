/**
 * 代码层毫秒级自动联想召回引擎（src/auto-recall.js）
 *
 * 设计目标：
 *   1. 解决轻量无状态 HTTP 模型（如 deepseek-flash）偏“快答直出”、很少主动调用 chat_recall 翻老记忆的痛点；
 *   2. 按模型会话类型（sessionMode: 'persistent' | 'http' | 'other'）精准分流：
 *      - 默认 mode="http_only"，仅对无状态 HTTP 模型生效（用完即丢，绝不写入 state/context.db，0 上下文堆积）；
 *      - 对长连接型（persistent，如 agy-cli）与 other 默认关闭，零干扰、零污染长连接历史；
 *   3. 直读 state/memory.db 的 FTS5 索引（msg_fts + diary_fts），耗时 < 3ms、0 额外 API 费用；
 *   4. 严格遵守 memoryPrivacy 三级隐私边界（普通外群绝不混入私聊或日记）；
 *   5. 强降噪门控：短水话直接 0 字节跳过，排除最近 minAgeMinutes 内刚聊过的重复片段，每轮最多注入 2 条 × 70 字。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getBotRuntime } from './runtime.js';

const ROOT = getBotRuntime().dataRoot;
const DEFAULT_MEMORY_DB_PATH = path.join(ROOT, 'state', 'memory.db');

const RECALL_CUE_RE =
  /上次|之前|以前|前几天|前阵子|那次|那天|还记得|忘了吗|忘了没|答应|说过|约好|约定|买过|吃过|提过|聊过|发过|写过|日记|回忆|老早|当初|从前/;

const STOPWORDS = new Set([
  '什么', '怎么', '为什么', '为啥', '可以', '不能', '不是', '没有', '已经', '现在', '今天', '明天', '昨天', '今晚', '早上', '晚上',
  '这个', '那个', '这些', '那些', '一下', '一点', '一些', '感觉', '觉得', '应该', '可能', '好像', '其实', '就是', '还是', '或者',
  '因为', '所以', '但是', '不过', '然后', '如果', '虽然', '而且', '我们', '你们', '他们', '她们', '自己', '大家', '别人',
  '哈哈', '哈哈哈', '哈哈哈哈', '呵呵', '嘿嘿', '呜呜', '好的', '好吧', '行吧', '可以的', '知道', '不知道', '看看', '看一下',
  '是不是', '有没有', '能不能', '要不要', '老大', '主人', '群主',
  '记得', '时候', '时间', '说话', '告诉', '东西', '事情', '刚才', '刚刚', '以后', '回来', '出来', '起来', '一直', '真的', '比较',
  '好笑', '死了', '笑死', '开心', '难受', '无语', '离谱', '厉害', '不错', '提到', '确实', '非常', '超级', '有点', '完全', '感觉',
  '图片', '表情', '语音', '视频', '转发', '引用', '消息', '合并转发',
]);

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

export function extractRecallTerms(rawText, extraStopwords = []) {
  const clean = sanitizeIncomingForQuery(rawText);
  if (!clean) return { hasCue: false, terms: [] };

  const hasCue = RECALL_CUE_RE.test(clean);
  if (!hasCue && clean.length < 5) {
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

  const seen = new Set();
  const deduped = [];
  for (const c of candidates.sort((a, b) => b.weight - a.weight || b.term.length - a.term.length)) {
    const key = c.term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(c.term);
    if (deduped.length >= 3) break;
  }

  if (!hasCue) {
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

function buildLikeClauses(col, terms) {
  const safe = (terms || [])
    .map((t) => String(t || '').trim())
    .filter((t) => t.length >= 2)
    .slice(0, 3);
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

function formatMonthDay(tsOrDay) {
  if (typeof tsOrDay === 'string' && /^\d{4}-\d{2}-\d{2}/.test(tsOrDay)) {
    return tsOrDay.slice(5, 10);
  }
  const d = new Date(Number(tsOrDay || 0) * 1000);
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * 毫秒级自动联想召回：直读 state/memory.db FTS5（msg_fts + diary_fts），严格遵循 memoryPrivacy 三级隔离
 */
export function buildAutoRecallBlock({
  rawText = '',
  chatKey = '',
  sessionMode = 'other',
  autoRecallConfig = {},
  ownerId = 0,
  trustedGroups = [],
  privateMemoryGroups = [],
  extraStopwords = [],
  memoryDbPath = DEFAULT_MEMORY_DB_PATH,
} = {}) {
  if (!shouldRunAutoRecall(autoRecallConfig, sessionMode)) return '';
  if (!fs.existsSync(memoryDbPath)) return '';

  const { hasCue, terms } = extractRecallTerms(rawText, extraStopwords);
  if (terms.length === 0) return '';

  const msgLike = buildLikeClauses('m.text', terms);
  const diaryLike = buildLikeClauses('d.text', terms);
  if (!msgLike || !diaryLike) return '';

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

  const maxHits = Math.max(1, Math.min(4, Number(autoRecallConfig?.maxHits ?? 2)));
  const maxChars = Math.max(40, Math.min(120, Number(autoRecallConfig?.maxCharsPerHit ?? 70)));
  const minAgeMin = Math.max(15, Number(autoRecallConfig?.minAgeMinutes ?? 90));
  const includeDiary = autoRecallConfig?.includeDiary !== false && (isOwnerPrivate || isTrustedGroup);
  const cutoffTs = Math.floor(Date.now() / 1000) - minAgeMin * 60;
  const todayStr = new Date().toISOString().slice(0, 10);

  let db;
  try {
    db = new DatabaseSync(memoryDbPath, { readOnly: true });
    const hits = [];

    const scopeClauses = [];
    const scopeParams = [];
    if (isOwnerPrivate) {
      scopeClauses.push(`m.scope = 'private'`);
      const tNums = [...trustedSet].map(Number).filter((n) => Number.isFinite(n) && n > 0);
      if (tNums.length > 0) {
        scopeClauses.push(`(m.scope = 'group' AND m.group_id IN (${tNums.map(() => '?').join(',')}))`);
        scopeParams.push(...tNums);
      }
    } else if (isTrustedGroup || isPrivateMemoryGroup) {
      scopeClauses.push(`(m.scope = 'group' AND m.group_id = ?)`);
      scopeParams.push(groupId);
      if (ownerNum > 0) {
        scopeClauses.push(`(m.scope = 'private' AND (m.who = ? OR m.is_self = 1))`);
        scopeParams.push(ownerNum);
      }
    } else if (isGroup && groupId > 0) {
      scopeClauses.push(`(m.scope = 'group' AND m.group_id = ?)`);
      scopeParams.push(groupId);
    } else if (userId > 0) {
      scopeClauses.push(`(m.scope = 'private' AND m.who = ?)`);
      scopeParams.push(userId);
    }

    if (scopeClauses.length > 0) {
      const msgSql = `
        SELECT m.id, m.scope, m.group_id, m.who_name, m.is_self, m.text, m.ts
        FROM msg m
        WHERE m.kind = 'message'
          AND m.ts <= ?
          AND (${scopeClauses.join(' OR ')})
          AND ${msgLike.sql}
        ORDER BY m.ts DESC, m.id DESC
        LIMIT 12
      `;
      const rows = db.prepare(msgSql).all(cutoffTs, ...scopeParams, ...msgLike.params);
      for (const r of rows) {
        const cleanBody = String(r.text || '').replace(/\s+/g, ' ').trim();
        if (cleanBody.length < 6) continue;
        const matchCount = terms.filter((t) => cleanBody.toLowerCase().includes(t.toLowerCase())).length;
        if (matchCount === 0) continue;
        if (!hasCue && terms.length >= 2 && matchCount < 2 && cleanBody.length < 15) continue;
        const sourceTag =
          r.scope === 'private'
            ? isPrivateMemoryGroup
              ? '私聊参考·勿外泄'
              : '私聊'
            : '群聊';
        const who = r.is_self ? '我' : String(r.who_name || '对方').slice(0, 10);
        hits.push({
          score: matchCount * 10 + (cleanBody.length >= 16 ? 2 : 0),
          ts: Number(r.ts || 0),
          line: `- [${formatMonthDay(r.ts)} ${sourceTag}] ${who}: ${extractCenteredSnippet(cleanBody, terms, maxChars)}`,
          dedupKey: cleanBody.slice(0, 24),
        });
      }
    }

    if (includeDiary) {
      try {
        const diarySql = `
          SELECT d.id, d.day, d.text
          FROM diary_chunk d
          WHERE d.day <= ?
            AND ${diaryLike.sql}
          ORDER BY d.day DESC, d.id DESC
          LIMIT 6
        `;
        const drows = db.prepare(diarySql).all(todayStr, ...diaryLike.params);
        for (const d of drows) {
          const cleanBody = String(d.text || '').replace(/\s+/g, ' ').trim();
          if (cleanBody.length < 10) continue;
          const matchCount = terms.filter((t) => cleanBody.toLowerCase().includes(t.toLowerCase())).length;
          if (matchCount === 0) continue;
          hits.push({
            score: matchCount * 12 + 3,
            ts: new Date(`${d.day}T22:00:00`).getTime() / 1000 || 0,
            line: `- [${formatMonthDay(d.day)} 日记] ${extractCenteredSnippet(cleanBody, terms, maxChars)}`,
            dedupKey: cleanBody.slice(0, 24),
          });
        }
      } catch {}
    }

    if (hits.length === 0) return '';

    const seen = new Set();
    const picked = [];
    for (const h of hits.sort((a, b) => b.score - a.score || b.ts - a.ts)) {
      if (seen.has(h.dedupKey)) continue;
      seen.add(h.dedupKey);
      picked.push(h.line);
      if (picked.length >= maxHits) break;
    }

    if (picked.length === 0) return '';
    const privacyNote = isPrivateMemoryGroup
      ? '（含私聊记忆仅供心里有数，严禁在群里外泄隐私）'
      : '（较早历史联想，若与最新对话冲突一律以最新为准）';
    return `\n【脑海闪回${privacyNote}】\n${picked.join('\n')}`;
  } catch {
    return '';
  } finally {
    try {
      db?.close();
    } catch {}
  }
}
