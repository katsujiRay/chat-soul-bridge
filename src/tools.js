/**
 * 模型内置工具定义与执行分发器
 *
 * 包含六大类工具：
 *   1. 免费联网搜索与网页抓取（web_search / web_fetch，带内网 SSRF 拦截）
 *   2. 历史记忆库检索与近期记录（chat_recall / get_recent_messages / get_current_time）
 *   3. 角色形象参考图（get_self_image / send_self_image）
 *   4. 本地表情包百宝箱（meme_list / meme_send / meme_save）
 *   5. Chat 原生互动与跨聊传话（chat_dm_owner / chat_send_to_group / chat_send_poke / chat_get_forward_msg / chat_forward_messages / chat_*_stickers）
 *   6. 长期小本本与日记（memory_* / diary_*）
 *
 * 安全设计：
 *   - 陌生外部群（不在 memoryPrivacy.trustedGroups 中）在代码层强制隔离私聊、日记与小本本；
 *   - 跨群传话（chat_send_to_group）在代码层强制校验仅限主人私聊触发。
 */
import fs from 'node:fs';
import path from 'node:path';
import { recallFromDb, saveChatMessageToDb, saveDiaryToDb } from './db.js';
import { adjustAffection, adjustMood } from './emotion.js';
import { recordMemeSent } from './expression.js';
import { resolveForwardMessage, sendForwardMessages } from './forward.js';
import { detectImageMime } from './gif.js';
import { generateImage } from './image-gen.js';
import { watchVideo, buildWebFetchMediaRedirectGuard } from './watch-video.js';
import {
  clearUserImpression,
  findUserImpressionByQuery,
  readImpressionsForTool,
  resolveImpressionScope,
  updateUserImpression,
} from './impressions.js';
import {
  archiveImagesForMessage,
  canReadArchivedMeta,
  getArchivedMeta,
  hasArchivedImages,
  readArchivedImages,
} from './media-archive.js';
import { listLocalMemes, readMemeBase64, resolveCachedImageUrl, saveMemeFromUrl } from './meme.js';
import {
  deleteMemory,
  formatNow,
  getRecentMessages,
  loadMemories,
  readDiary,
  recordRecentMessage,
  saveMemory,
  writeDiary,
} from './memory.js';
import { listPersonaReferenceImages } from './persona.js';
import {
  deleteSlangEntry,
  listSlangEntries,
  resolveSlangScope,
  upsertSlangEntry,
} from './slang.js';
import { addTodo, completeTodo, listTodos } from './todos.js';
import { readSummariesForTool } from './summary.js';

/** 粗略剥离 HTML 标签与常见实体，用于网页搜索摘要和正文提取 */
function stripHtml(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&ensp;|&emsp;/gi, ' ')
    .replace(/&#0*183;|&middot;/gi, '·')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

const SEARCH_STYLE_HINT =
  '查懂后若是闲聊接梗，请直接钻进梗里接下一拍（接下半句/顺着演/反客为主吐槽），严禁站在戏外点评“哈哈你在玩梗/经典老梗”，也严禁像百科一样报出处、歌名、番名或分点科普。';
const SEARCH_MEME_HINT_RE = /(?:是什么梗|什么梗|空耳|萌娘百科|网络流行语|网络热词|网络用语|弹幕|B站|bilibili|出自.*(?:歌|曲|番|动漫|动画|游戏)|梗出处|梗百科)/i;
const SEARCH_FACTUAL_RE = /(?:天气|价格|多少钱|攻略|教程|新闻|怎么|如何|几点|星期几|官网|下载|安装|报错|bug|翻译|计算|地图|股价|汇率)/i;

function unwrapDdgUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  const m = s.match(/[?&]uddg=([^&]+)/i);
  if (m) {
    try {
      return decodeURIComponent(m[1]);
    } catch {}
  }
  return s.startsWith('//') ? `https:${s}` : s;
}

/** 校验搜索结果是否与主词相关，拦截 Bing 无头抓取把中文词截断成单字/跑偏成外语词条的假结果 */
function isSearchResultsRelevant(query, results) {
  if (!Array.isArray(results) || results.length === 0) return false;
  const cleaned = String(query || '')
    .replace(/(?:是什么梗|什么梗|空耳|萌娘百科|出处|网络流行语|热梗)/gi, ' ')
    .trim()
    .toLowerCase();
  const tokens = (cleaned.match(/[\u4e00-\u9fa5]{2,}|[a-z0-9]{2,}/gi) || []).filter(Boolean);
  if (tokens.length === 0) return true;

  const combined = results
    .slice(0, 3)
    .map((r) => `${r.title || ''} ${r.snippet || ''}`.toLowerCase())
    .join('\n');

  for (const tok of tokens) {
    if (combined.includes(tok)) return true;
    // 长中文短语拆 2-gram 兜底匹配（如“虎纹鲨鱼”至少命中“虎纹”或“鲨鱼”）
    if (/^[\u4e00-\u9fa5]{3,}$/.test(tok)) {
      for (let i = 0; i + 2 <= tok.length; i++) {
        if (combined.includes(tok.slice(i, i + 2))) return true;
      }
    }
  }
  return false;
}

/** 从萌娘百科正文中定向截取命中原词（如 === 虎纹鲨鱼 ===）附近的玩梗弹药段落，避免只剩百科头 */
function extractMoegirlMemeWindow(fullText, term, maxChars = 280) {
  const raw = String(fullText || '').replace(/\r/g, '');
  if (!raw.trim()) return '';
  const cleanTerm = String(term || '').trim();
  const norm = (s) => s.replace(/={2,}\s*[^=\n]+?\s*={2,}/g, ' ').replace(/\s+/g, ' ').trim();

  if (cleanTerm) {
    // 优先命中专门的小节标题（如 === 虎纹鲨鱼 ===）
    const secRe = new RegExp(`={2,}\\s*[^=\\n]*${cleanTerm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^=\\n]*={2,}`, 'i');
    const secMatch = secRe.exec(raw);
    if (secMatch) {
      const afterHeading = raw.slice(secMatch.index + secMatch[0].length);
      const nextSec = afterHeading.search(/\n==[^=]/);
      const sectionBody = nextSec >= 0 ? afterHeading.slice(0, nextSec) : afterHeading;
      const cleaned = norm(sectionBody);
      if (cleaned.length >= 16) return cleaned.slice(0, maxChars);
    }

    // 其次在全文中定位首次出现原词的位置（避开开头的唱片/曲目表）
    const idx = raw.toLowerCase().indexOf(cleanTerm.toLowerCase());
    if (idx >= 80) {
      const start = Math.max(0, raw.lastIndexOf('\n', idx) + 1);
      const cleaned = norm(raw.slice(start, idx + maxChars + 80));
      if (cleaned.length >= 16) return cleaned.slice(0, maxChars);
    }
  }

  return norm(raw).slice(0, maxChars);
}

async function searchMoegirl(query, limit = 3) {
  const cleanTerm = String(query || '')
    .replace(/(?:是什么梗|什么梗|空耳|萌娘百科|出处|网络流行语|热梗|黑话)/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleanTerm.length < 2 || cleanTerm.length > 24) return null;

  const ua = { 'User-Agent': 'chat-soul-bridge/1.0' };
  // 精确词条/重定向请求拉前 1200 字纯文本（不限 exintro），确保能挖出正文里的「相关的梗 / 空耳下半句」弹药
  const exactUrl =
    `https://zh.moegirl.org.cn/api.php?action=query&titles=${encodeURIComponent(cleanTerm)}&redirects=1` +
    `&prop=extracts|info&explaintext=1&exchars=1200&inprop=url&format=json`;
  const genUrl =
    `https://zh.moegirl.org.cn/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(cleanTerm)}&gsrlimit=${limit}` +
    `&prop=extracts|info&exintro=1&explaintext=1&exchars=240&inprop=url&redirects=1&format=json`;

  const [exactRes, genRes] = await Promise.all([
    fetch(exactUrl, { headers: ua, signal: AbortSignal.timeout(4500) })
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null),
    fetch(genUrl, { headers: ua, signal: AbortSignal.timeout(4500) })
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null),
  ]);

  const results = [];
  const seen = new Set();
  const redirects = exactRes?.query?.redirects || [];

  for (const p of Object.values(exactRes?.query?.pages || {})) {
    if (p.missing !== undefined || !p.title) continue;
    const redir = redirects.find((r) => r.to === p.title);
    const bodySnippet = extractMoegirlMemeWindow(p.extract, redir?.from || cleanTerm, 260);
    const snippet = redir
      ? `「${redir.from}」是萌娘百科关联梗/重定向词条「${p.title}」：${bodySnippet}`
      : bodySnippet;
    seen.add(p.title);
    results.push({
      title: `${p.title} - 萌娘百科`,
      url: p.fullurl || `https://zh.moegirl.org.cn/${encodeURIComponent(p.title)}`,
      snippet: snippet.slice(0, 280),
      exactMatch: true,
    });
  }

  const genPages = Object.values(genRes?.query?.pages || {}).sort((a, b) => (a.index || 99) - (b.index || 99));
  for (const p of genPages) {
    if (results.length >= limit) break;
    if (!p.title || seen.has(p.title)) continue;
    seen.add(p.title);
    results.push({
      title: `${p.title} - 萌娘百科`,
      url: p.fullurl || `https://zh.moegirl.org.cn/${encodeURIComponent(p.title)}`,
      snippet: String(p.extract || '').replace(/\s+/g, ' ').trim().slice(0, 220),
    });
  }

  if (results.length > 0) {
    return { ok: true, engine: 'moegirl', results, reply_style_hint: SEARCH_STYLE_HINT };
  }
  return null;
}

async function searchDuckDuckGo(q, limit = 5) {
  try {
    const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}&kl=cn-zh`;
    const res = await fetch(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
      signal: AbortSignal.timeout(8000),
    });
    if (res.status !== 200) return null;
    const html = await res.text();
    const results = [];
    const blocks = html.split(/<div[^>]*class="[^"]*result__body[^"]*"[^>]*>/i).slice(1);
    for (const block of blocks) {
      if (results.length >= limit) break;
      const linkMatch = block.match(/<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
      if (!linkMatch) continue;
      const snipMatch =
        block.match(/<a[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>/i) ||
        block.match(/<div[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/div>/i);
      results.push({
        title: stripHtml(linkMatch[2]),
        url: unwrapDdgUrl(linkMatch[1]),
        snippet: stripHtml(snipMatch ? snipMatch[1] : '').slice(0, 220),
      });
    }
    if (results.length > 0) {
      return { ok: true, engine: 'duckduckgo', results, reply_style_hint: SEARCH_STYLE_HINT };
    }
  } catch {}
  return null;
}

async function searchBing(q, limit = 5) {
  try {
    const url = `https://www.bing.com/search?q=${encodeURIComponent(q)}&count=${limit}`;
    const res = await fetch(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const html = await res.text();
    const results = [];
    const blocks = html.split(/<li class="b_algo"[^>]*>/i).slice(1);
    for (const block of blocks) {
      if (results.length >= limit) break;
      const linkMatch = block.match(/<h2[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
      if (!linkMatch) continue;
      const snippetMatch =
        block.match(/<p[^>]*>([\s\S]*?)<\/p>/i) || block.match(/<div class="b_caption"[^>]*>([\s\S]*?)<\/div>/i);
      results.push({
        title: stripHtml(linkMatch[2]),
        url: linkMatch[1],
        snippet: stripHtml(snippetMatch ? snippetMatch[1] : '').slice(0, 220),
      });
    }
    if (results.length > 0) {
      return { ok: true, engine: 'bing', results, reply_style_hint: SEARCH_STYLE_HINT };
    }
  } catch {}
  return null;
}

async function rawFreeWebSearch(q, limit = 5, { preferMeme = false } = {}) {
  if (preferMeme) {
    // 查梗/空耳时并行查官方萌娘百科 JSON API + 限时 DuckDuckGo（限时 1800ms，绝不因单边慢/被墙拖垮整体超时）
    const ddgCapped = Promise.race([
      searchDuckDuckGo(q, limit),
      new Promise((resolve) => setTimeout(() => resolve(null), 1800)),
    ]);
    const [moegirl, ddg] = await Promise.all([
      searchMoegirl(q, Math.min(3, limit)),
      ddgCapped,
    ]);
    const merged = [];
    const seen = new Set();
    const addRows = (rows) => {
      for (const r of rows || []) {
        if (merged.length >= limit) break;
        if (!r?.url || seen.has(r.url)) continue;
        seen.add(r.url);
        merged.push(r);
      }
    };
    // 优先放入 DDG 命中或萌娘精确重定向命中
    if (moegirl?.results?.some((r) => r.exactMatch)) {
      addRows(moegirl.results.filter((r) => r.exactMatch));
    }
    if (ddg && isSearchResultsRelevant(q, ddg.results)) {
      addRows(ddg.results);
    }
    if (moegirl && isSearchResultsRelevant(q, moegirl.results)) {
      addRows(moegirl.results);
    }
    if (merged.length > 0) {
      return {
        ok: true,
        engine: ddg && moegirl ? 'moegirl+duckduckgo' : moegirl ? 'moegirl' : 'duckduckgo',
        results: merged,
        reply_style_hint: SEARCH_STYLE_HINT,
      };
    }
    const bing = await searchBing(q, limit);
    if (bing && isSearchResultsRelevant(q, bing.results)) return bing;
    if (moegirl) return moegirl;
    if (ddg) return ddg;
    if (bing) return bing;
    return { ok: false, error: '暂时没搜到结果，稍后再试试吧' };
  }

  // 常规查询优先 Bing；若 Bing 返回跑偏/截断的反爬假结果，自动切 DuckDuckGo 兜底
  const bing = await searchBing(q, limit);
  if (bing && isSearchResultsRelevant(q, bing.results)) return bing;
  const ddg = await searchDuckDuckGo(q, limit);
  if (ddg && isSearchResultsRelevant(q, ddg.results)) return ddg;
  if (ddg) return ddg;
  if (bing) return bing;
  return { ok: false, error: '暂时没搜到结果，稍后再试试吧' };
}

export async function freeWebSearch(query, limit = 5, { intent = '' } = {}) {
  const q = String(query || '').trim();
  if (!q) return { ok: false, error: '搜索词不能为空' };

  const wantsMeme = String(intent || '').toLowerCase() === 'meme';
  const hasMemeKw = /(?:梗|空耳|萌娘|出处|热词|黑话)/i.test(q);
  const firstQuery = wantsMeme && !hasMemeKw ? `${q} 是什么梗 空耳 萌娘百科` : q;
  const primary = await rawFreeWebSearch(firstQuery, limit, { preferMeme: wantsMeme || hasMemeKw });

  // 短词防直男搜偏兜底：模型只传了 2~8 字名词且首搜全是百科/直播等非梗结果时，顺手补搜一次「是什么梗 空耳」+ 萌娘百科
  if (
    !wantsMeme &&
    !hasMemeKw &&
    q.length >= 2 &&
    q.length <= 8 &&
    !SEARCH_FACTUAL_RE.test(q) &&
    (!primary.ok || !primary.results.some((r) => SEARCH_MEME_HINT_RE.test(`${r.title} ${r.snippet}`)))
  ) {
    const memeRes = await rawFreeWebSearch(`${q} 是什么梗 空耳`, 3, { preferMeme: true });
    if (memeRes.ok) {
      const memeHits = memeRes.results.filter(
        (r) => r.exactMatch || SEARCH_MEME_HINT_RE.test(`${r.title} ${r.snippet}`)
      );
      if (memeHits.length > 0) {
        const seen = new Set(memeHits.map((r) => r.url));
        const baseResults = primary.ok && isSearchResultsRelevant(q, primary.results) ? primary.results : [];
        const merged = [
          ...memeHits.slice(0, 2),
          ...baseResults.filter((r) => !seen.has(r.url)),
        ].slice(0, limit);
        return {
          ok: true,
          engine: memeRes.engine,
          results: merged,
          reply_style_hint: SEARCH_STYLE_HINT,
          meme_fallback_used: true,
        };
      }
    }
  }

  return primary;
}

async function fetchWebPage(url) {
  const target = String(url || '').trim();
  if (!/^https?:\/\//i.test(target)) {
    return { ok: false, error: '只支持 http/https 链接' };
  }
  const parsed = new URL(target);
  if (/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.0\.0\.0|\[::1\])/i.test(parsed.hostname)) {
    return { ok: false, error: '安全限制：禁止抓取内网/本机地址' };
  }
  const res = await fetch(target, {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    },
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
  const text = stripHtml(await res.text());
  return { ok: true, url: target, content: text.slice(0, 3000) };
}

export function buildTools({ enableGoogleSearch = false, enableWebSearch = true } = {}) {
  const tools = [];
  if (enableGoogleSearch) {
    tools.push({ type: 'google_search' });
  }

  if (enableWebSearch) {
    tools.push(
      {
        type: 'function',
        name: 'web_search',
        description:
          '【联网搜索】查实时新闻、天气、价格、攻略、百科事实或陌生网络热梗/空耳。什么时候用：需要查公开互联网信息或不懂的梗（查梗请传 intent="meme"）；查完后闲聊接梗直接吐槽玩梗，勿背百科报出处。什么时候不用：查双方以前的聊天记录用 chat_recall；点歌翻唱绝不用本工具，有唱歌权限时用行内 [sing:歌名]。',
        parameters: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              description: '搜索关键词（查梗/空耳时请附带“是什么梗”或传 intent="meme"）。',
            },
            intent: {
              type: 'string',
              enum: ['general', 'meme'],
              description: '可选：查网络热梗/空耳/弹幕黑话时填 "meme"，会自动补全查梗词并优先检索萌娘百科。',
            },
          },
          required: ['query'],
        },
      },
      {
        type: 'function',
        name: 'web_fetch',
        description:
          '【读网页正文】抓取并读取单个公开 http/https 图文网页的正文。什么时候用：对方发了文章/文档/GitHub 链接，或需深读 web_search 返回的某条链接正文。什么时候不用：没有具体 URL 时用 web_search；严禁用来抓 B站/YouTube/抖音 视频或听歌链接（抓网页看不到画面也听不到音频，必须改调 watch_video）；点歌翻唱用行内 [sing:] 绝不要抓取网页。',
        parameters: {
          type: 'object',
          properties: {
            url: {
              type: 'string',
              description: '以 http:// 或 https:// 开头的公开网页地址。',
            },
          },
          required: ['url'],
        },
      },
      {
        type: 'function',
        name: 'watch_video',
        description:
          '【看视频/听歌赏析】同步观看 B站/YouTube/抖音 等音视频链接的画面并听清人声、旋律与BGM（单次最多精看16分钟，超长支持传 start_sec 续看）。什么时候用：用户直接发来 B站/YouTube/抖音 等具体视频/歌曲链接分享给你（哪怕只甩了裸链接没附文字），或明确让你看视频内容、听歌评价、总结/吐槽画面与旋律时调用。什么时候不用：用户让你翻唱/点歌/唱这首（哪怕附带了视频或歌曲链接！）绝不调用本工具，必须直接用行内 [sing:歌名或链接]；普通图文/文章/GitHub 网页链接用 web_fetch；仅闲聊提起“昨天看了个视频/听了首歌”没有具体链接时绝不调用。',
        parameters: {
          type: 'object',
          properties: {
            url: {
              type: 'string',
              description: '以 http:// 或 https:// 开头的视频或音频链接（如 B站、b23.tv、YouTube 链接）。',
            },
            start_sec: {
              type: 'integer',
              description: '可选：起始观看秒数（默认 0；续看超长视频时传入上次返回的 next_start_sec，如 960）。',
            },
            focus: {
              type: 'string',
              description: '可选：用户特别关注的点（例如“听听副歌高音”“看看开头演示了什么”）。',
            },
          },
          required: ['url'],
        },
      }
    );
  }

  tools.push(
    {
      type: 'function',
      name: 'get_current_time',
      description:
        '【校准精确时间】获取精确到秒的当前日期、星期与时间。什么时候用：仅当需要精确到秒、跨午夜核对日期或长工具链中途校准时间时调用。什么时候不用：每轮上下文已自带 [当前时间：...]，普通聊天、记待办或问现在几点绝不要多余调用。',
      parameters: { type: 'object', properties: {} },
    },
    {
      type: 'function',
      name: 'chat_recall',
      description:
        '【搜历史原话】按关键词、发言者或日期跨天检索过往聊天原话（回忆6入口之一）。什么时候用：对方提到“上次/前几天/还记得吗/答应过”或需核实过去某句具体聊天内容。什么时候不用：看刚才几分钟漏掉的连续消息用 get_recent_messages；看今天某群/私聊整体脉络用 chat_summary_read；按时间翻最近完整日记用 diary_read（仅跨多天按关键词搜日记内容才传 source="diary"）；查某人性格档案用 chat_impression_read；看搜出记录里的原图用 chat_view_memory_image。',
      parameters: {
        type: 'object',
        properties: {
          keyword: {
            type: 'string',
            description: '要搜索的关键词或短句（例如 "小鱼干"、"答应过"、"4090"）。',
          },
          scope: {
            type: 'string',
            description: '可选：只搜私聊填 "private"，只搜群聊填 "group"，留空按当前隐私权限全搜。',
          },
          who: {
            type: 'string',
            description: '可选：限定某位发言者的用户 ID。',
          },
          since: {
            type: 'string',
            description: '可选：限定起始日期，格式 YYYY-MM-DD。',
          },
          source: {
            type: 'string',
            description: '可选："chat"（默认，聊天原话）、"diary"（仅按关键词跨日记检索）或 "all"。',
          },
          limit: {
            type: 'integer',
            description: '最多返回条数，默认 6。',
          },
        },
      },
    },
    {
      type: 'function',
      name: 'chat_summary_read',
      description:
        '【读今日脉络总览】查阅今天各群或私聊的阶段性聊天总结（回忆6入口之一）。什么时候用：对方提起某个安静一段时间的群（看到归档路标）或想快速掌握今天某会话的大致脉络。什么时候不用：查具体某句原话或跨天旧账用 chat_recall；看刚才几分钟逐条消息用 get_recent_messages。',
      parameters: {
        type: 'object',
        properties: {
          group_id: {
            type: 'string',
            description: '可选：指定群号；留空返回当前有权查阅的全部今日总结列表。',
          },
          scope: {
            type: 'string',
            description: '可选："all"（默认）、"group"（仅群聊）或 "private"（仅私聊）。',
          },
        },
      },
    },
    {
      type: 'function',
      name: 'get_recent_messages',
      description:
        '【看刚才近况】拉取当前会话最近收到的连续消息（含 message_id、发送者与内容，回忆6入口之一）。什么时候用：仅当用户明确让你“看看刚才大家发了什么/刚才刷屏说了啥”、需要找某条上下文里看不到的 message_id 用于引用/转发，或你刚被 @ 唤醒、上下文被截断确实看不到前文而需要补看刚刷屏的几分钟原话时调用。什么时候不用：普通闲聊、互怼、接茬、玩梗、吐槽时，绝不要为了“补背景/确认前几句说了什么”去翻最近消息，直接顺着当前这句自然回复即可；跨天或按关键词搜旧记录用 chat_recall；看今日归档总结用 chat_summary_read；上下文里已能直接看到所需消息和 msg_id 时不要重复调。',
      parameters: {
        type: 'object',
        properties: {
          limit: {
            type: 'integer',
            description: '获取条数，默认 15，最多 30。',
          },
        },
      },
    },
    {
      type: 'function',
      name: 'chat_dm_owner',
      description:
        '【私聊主人新说一句】在群聊中偷偷给主人发一条你自己组织的新私聊消息。什么时候用：群里发生特别好玩的事、想打小报告或有要事单独告诉主人（普通水聊勿打扰）。什么时候不用：要把群里已有消息原样转发或打包给主人时用 chat_forward_messages(target_type="private")；已经在主人私聊窗口时不用。',
      parameters: {
        type: 'object',
        properties: {
          text: {
            type: 'string',
            description: '要私聊发给主人的纯文本消息（勿带 Markdown 或动作描写）。',
          },
        },
        required: ['text'],
      },
    },
    {
      type: 'function',
      name: 'chat_send_to_group',
      description:
        '【仅限主人私聊：替主人带话到群】帮主人把一段你自己组织的新话转达到指定群里（留空 group_id 默认发到信任亲密小群）。什么时候用：主人在私聊明确让你去群里通知事情或替他传话。什么时候不用：要把已有聊天消息原样转发或打包发到群里时用 chat_forward_messages(target_type="group")。',
      parameters: {
        type: 'object',
        properties: {
          text: {
            type: 'string',
            description: '要发到群里的纯文本消息（勿带 Markdown 或动作描写）。',
          },
          group_id: {
            type: 'string',
            description: '可选：目标群号；留空默认发到信任亲密小群。',
          },
        },
        required: ['text'],
      },
    },
    {
      type: 'function',
      name: 'chat_send_poke',
      description:
        '【拍一拍/戳一戳】给当前会话对象或指定群友发一次戳一戳互动。什么时候用：对方刚戳你、轻松互怼撒娇或对方让你戳一下时。什么时候不用：严肃/低落场景或连续刷屏时勿用。',
      parameters: {
        type: 'object',
        properties: {
          user_id: {
            type: 'string',
            description: '要戳的用户 ID；私聊可不填（默认戳当前对象），群聊请填对方用户 ID。',
          },
        },
      },
    },
    {
      type: 'function',
      name: 'chat_get_forward_msg',
      description:
        '【展开旧合并转发】读取一条未展开的历史合并转发消息内的文字与图片。什么时候用：翻旧记录遇到未展开的 [合并转发 id=...] 占位符时。什么时候不用：刚收到的新合并转发系统已自动展开，无需再调。',
      parameters: {
        type: 'object',
        properties: {
          forward_id: {
            type: 'string',
            description: '合并转发消息的 id。',
          },
        },
        required: ['forward_id'],
      },
    },
    {
      type: 'function',
      name: 'chat_forward_messages',
      description:
        '【转发/打包已有消息】原样转发单条消息、按 message_id 打包多条聊天记录成合并转发卡片，或把整理好的多段内容打包成转发卡片。什么时候用：需要把已有原话转给当前会话、单向搬运群名场面给主人私聊（target_type="private"），或在主人私聊中跨群转发（target_type="group"）。什么时候不用：只是自己组织一句新话发给主人用 chat_dm_owner，替主人带一句新话到群用 chat_send_to_group；只想精准引用回复某条消息直接在回复开头写 [reply:消息ID]。',
      parameters: {
        type: 'object',
        properties: {
          message_ids: {
            type: 'array',
            items: { type: 'string' },
            description:
              '可选：已有消息的 message_id 列表（1 条默认直接转发，2 条及以上自动打包合并转发）。',
          },
          nodes: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                sender_name: { type: 'string', description: '可选：节点显示昵称（默认角色自己名字）。' },
                sender_id: { type: 'string', description: '可选：节点头像用户 ID（默认机器人自身 ID）。' },
                content: { type: 'string', description: '必填：该条转发节点的文本内容。' },
              },
              required: ['content'],
            },
            description: '可选：自定义合并转发内容节点（适合打包多段摘录或长总结）。',
          },
          target_type: {
            type: 'string',
            enum: ['current', 'group', 'private'],
            description: '可选：目标位置，默认 "current"；搬运给主人填 "private"，跨群填 "group"。',
          },
          target_id: {
            type: 'string',
            description:
              '可选：跨聊目标群号或用户 ID（target_type="group" 留空默认亲密小群；"private" 留空默认主人）。',
          },
          as_bundle: {
            type: 'boolean',
            description: '可选：仅 1 条 message_id 时是否也强制包成合并转发卡片，默认 false。',
          },
        },
      },
    },
    {
      type: 'function',
      name: 'get_self_image',
      description:
        '【仅自己查看人设图】让模型自己看一遍角色三视图/参考图以确认发色、服装等外貌细节（不会发到聊天窗口）。什么时候用：需要描述自己长相或画含自己的新图前核对外貌。什么时候不用：要把自己的人设图直接发给对方看时用 send_self_image。',
      parameters: { type: 'object', properties: {} },
    },
    {
      type: 'function',
      name: 'send_self_image',
      description:
        '【发自己的人设参考图】把已有角色立绘/三视图直接发到当前聊天（发图4源之一）。什么时候用：对方说“看看你长什么样/发张自拍/发你的人设图/立绘”。什么时候不用：对方要求按新场景、新动作或新画风现场创作一张图时用 chat_draw_image；发表情包用 [meme:名字] 或 meme_send。',
      parameters: {
        type: 'object',
        properties: {
          index: {
            type: 'integer',
            description: '可选：发第几张参考图（从 1 开始，默认 1）。',
          },
        },
      },
    },
    {
      type: 'function',
      name: 'meme_list',
      description:
        '【查本地表情包库】按情绪/标签检索本地语义表情包并返回文件名，供 meme_send 使用。什么时候用：仅当对方明确要求你找/发本地表情包，且本轮上下文未给出 [meme:名字] 推荐列表时调用。什么时候不用：上下文已直接给出推荐的 [meme:名字] 时直接行内使用，无需多跑一轮；对方只是闲聊中顺嘴提到“表情包”这个词、并未让你发或查库时绝不调用；对方明确只要收藏表情才用 chat_list_stickers。',
      parameters: {
        type: 'object',
        properties: {
          keyword: {
            type: 'string',
            description: '可选：按情绪、场景或标签筛选（例如 "笑"、"委屈"、"无语"），留空列全部。',
          },
          limit: {
            type: 'integer',
            description: '最多返回多少条，默认 30。',
          },
        },
      },
    },
    {
      type: 'function',
      name: 'meme_send',
      description:
        '【发本地表情包】按准确文件名发送本地语义表情包（发图4源之一，需先从 meme_list 拿到 filename）。什么时候用：已查到合适文件名且适合配图接梗/吐槽时（别连发刷屏）。什么时候不用：上下文已提示推荐名字时优先直接回复末尾写 [meme:名字]（零额外轮次）；画新图用 chat_draw_image；发自己立绘用 send_self_image。',
      parameters: {
        type: 'object',
        properties: {
          filename: {
            type: 'string',
            description: '表情包文件名（须从 meme_list 获取，例如 "委屈.gif"）。',
          },
        },
        required: ['filename'],
      },
    },
    {
      type: 'function',
      name: 'meme_save',
      description:
        '【收藏别人的图进本地表情库】把群友或主人刚发的好玩图片存进本地表情包库并打上名字与标签。什么时候用：对方刚发了搞笑/实用、以后想复用的表情包图片。什么时候不用：普通风景/截图/不想复用的照片不用存；要查看旧记忆原图用 chat_view_memory_image。',
      parameters: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: '简短好记的中文文件名（不含后缀，例如 "嚣张得意"、"无语翻白眼"）。',
          },
          desc: {
            type: 'string',
            description: '简短描述画面内容与适用场景。',
          },
          tags: {
            type: 'array',
            items: { type: 'string' },
            description: '可选：2~4 个情绪/场景标签，例如 ["得意", "嘲笑", "吐槽"]。',
          },
          message_id: {
            type: 'string',
            description: '可选：目标图片所在消息的 message_id；留空默认保存当前会话最新收到的一张图。',
          },
        },
        required: ['name', 'desc'],
      },
    },
    {
      type: 'function',
      name: 'chat_list_stickers',
      description:
        '【低优先级：查平台收藏表情 URL】查看账号收藏的表情图片 URL 列表（无文字语义描述）。什么时候用：仅当对方明确要求发账号收藏表情，或本地 meme_list 找不到合适图时兜底。什么时候不用：日常斗图/配表情优先用 [meme:名字] 或 meme_list -> meme_send。',
      parameters: {
        type: 'object',
        properties: {
          limit: {
            type: 'integer',
            description: '最多返回多少个，默认 15。',
          },
        },
      },
    },
    {
      type: 'function',
      name: 'chat_send_sticker',
      description:
        '【低优先级：发平台收藏表情】按 URL 发送一张账号收藏表情（发图4源中的兜底项，须先调 chat_list_stickers 拿 URL）。什么时候用：仅当对方明确要发收藏表情或本地表情库无合适图时使用。什么时候不用：优先用 [meme:名字] 或 meme_send；画新图用 chat_draw_image；发自己立绘用 send_self_image。',
      parameters: {
        type: 'object',
        properties: {
          url: {
            type: 'string',
            description: '从 chat_list_stickers 获取的表情图片 URL。',
          },
        },
        required: ['url'],
      },
    },
    {
      type: 'function',
      name: 'memory_save',
      description:
        '【记长期小本本】记录主人或自身长期稳定不变的偏好、忌口、生活习惯、纪念日或核心设定（记事4分法之一）。什么时候用：对方透露了值得跨月长期记住的稳定偏好/习惯/长期设定。什么时候不用：记录某个具体人的性格/关系/外号/雷区用 chat_impression_update；一次性待办/定时提醒/答应办的事用 chat_todo；网络热梗或群黑话用 chat_slang_learn；当天心情故事用 diary_write。',
      parameters: {
        type: 'object',
        properties: {
          key: {
            type: 'string',
            description: '简短唯一的记忆标题，例如 "主人忌口" 或 "主人作息习惯"。',
          },
          value: {
            type: 'string',
            description: '精炼的一句话长期事实。',
          },
        },
        required: ['key', 'value'],
      },
    },
    {
      type: 'function',
      name: 'memory_list',
      description:
        '【查长期小本本】列出长期小本本里的全部条目。什么时候用：需要核对或整理已记住的长期偏好条目时。什么时候不用：当前上下文通常已注入小本本摘要，已有信息时勿重复调用；查某个人的人物档案用 chat_impression_read。',
      parameters: { type: 'object', properties: {} },
    },
    {
      type: 'function',
      name: 'memory_delete',
      description:
        '【删长期小本本】删除一条过时或已失效的长期小本本记录。什么时候用：某条长期偏好/设定已过时或主人明确让你忘掉时。什么时候不用：划掉完成的待办用 chat_todo(action="done")；清空某人印象用 chat_impression_update(clear=true)；删梗用 chat_slang_learn(action="delete")。',
      parameters: {
        type: 'object',
        properties: {
          key: {
            type: 'string',
            description: '要删除的长期记忆标题。',
          },
        },
        required: ['key'],
      },
    },
    {
      type: 'function',
      name: 'chat_affection_adjust',
      description:
        '【调长期好感度（仅主人私聊）】调整对主人的长期关系好感（1h 冷却，绝不报分数；情绪2分法之一）。什么时候用：仅在发生明显走心(+1)、难忘(+2)、里程碑(+3~+5，每周限一次)或明显冷落(-2)/越界(-5)/严重失望(-8)时调用。什么时候不用：普通日常闲聊、一般开心或小委屈绝不要调本工具，只调 chat_mood_adjust（切忌日常开心时把两个工具一起调）。',
      parameters: {
        type: 'object',
        properties: {
          delta: {
            type: 'number',
            description: '变化幅度：走心 +1、难忘 +2、里程碑 +3~+5；冷落 -2、越界 -5、严重失望 -8（范围 -10~+10）。',
          },
          reason: {
            type: 'string',
            description: '必填：真实具体的原因（为什么长期关系好感变了）。',
          },
        },
        required: ['delta', 'reason'],
      },
    },
    {
      type: 'function',
      name: 'chat_mood_adjust',
      description:
        '【调当下即时心情】调整此刻的短期情绪值（-100~+100，5分钟冷却，会随时间自然回归；情绪2分法之一）。什么时候用：此刻因聊天内容产生明显开心/被哄好(+10~+40)或委屈/低落/生气(-10~-40)时调用。什么时候不用：平淡无情绪波动的日常寒暄无需调用；涉及长期关系里程碑变动再额外评估 chat_affection_adjust。',
      parameters: {
        type: 'object',
        properties: {
          delta: {
            type: 'number',
            description: '心情变化幅度：正数 +5 ~ +40，负数 -5 ~ -40。',
          },
          reason: {
            type: 'string',
            description: '必填：真实具体的原因（为什么此刻变成这个心情）。',
          },
        },
        required: ['delta', 'reason'],
      },
    },
    {
      type: 'function',
      name: 'diary_write',
      description:
        '【写个人日记】用第一人称口吻写一笔当天值得纪念的心情/经历日记（一天最多 1~2 次，睡前系统也会自动总结）。什么时候用：白天遇到特别开心、感动、委屈的大事，或主人明确说“写进日记”。什么时候不用：普通水聊别写；记长期偏好用 memory_save，记一次性待办用 chat_todo，记人物特点用 chat_impression_update。',
      parameters: {
        type: 'object',
        properties: {
          content: {
            type: 'string',
            description: '用角色自己口吻写的简短日记内容。',
          },
        },
        required: ['content'],
      },
    },
    {
      type: 'function',
      name: 'diary_read',
      description:
        '【按时间翻最近日记】按倒序翻看最近写过的几篇完整个人日记（回忆6入口之一）。什么时候用：对方问你最近写了什么日记，或想回顾近期写过的心情。什么时候不用：查以前聊过的具体对话原话用 chat_recall；跨很久按关键词搜某条历史记录用 chat_recall。',
      parameters: {
        type: 'object',
        properties: {
          limit: {
            type: 'integer',
            description: '查看最近几篇日记，默认 5。',
          },
        },
      },
    },
    {
      type: 'function',
      name: 'chat_impression_read',
      description:
        '【查某人完整人物档案】查阅某位熟人/群友的完整性格、关系定位、外号、雷区与近期印象演变（回忆6入口之一）。什么时候用：上下文的 [相关人物印象] 提示被截断，或需要确认某人的完整档案与熟人名单。什么时候不用：上下文注入的简短印象已够用时勿重复调；查某人以前说过哪句原话用 chat_recall。',
      parameters: {
        type: 'object',
        properties: {
          user_id: {
            type: 'string',
            description: '可选：目标人物的用户 ID（可从消息前缀获取）。',
          },
          query: {
            type: 'string',
            description: '可选：目标人物的昵称、外号或简称。',
          },
          log_limit: {
            type: 'integer',
            description: '可选：附带最近几条印象演变日志，默认 5，最多 10。',
          },
        },
      },
    },
    {
      type: 'function',
      name: 'chat_impression_update',
      description:
        '【记/改具体某人的人物印象】按用户 ID 维护熟人或群友的性格、关系定位、外号、喜好与雷区（记事4分法之一）。什么时候用：发现某人有明显新特点/外号/关系变化，或主人明确交代“XX是我朋友/熟人”，或传 clear=true 移除熟人。什么时候不用：上下文已有相同印象或普通水聊时不要重复更新；记录主人自身跨话题生活习惯/长期设定用 memory_save；记群梗用 chat_slang_learn。',
      parameters: {
        type: 'object',
        properties: {
          user_id: {
            type: 'string',
            description: '目标人物的用户 ID（可从消息前缀括号内获取；留空默认当前发言人）。',
          },
          impression: {
            type: 'string',
            description: '新增/更新时填写：精炼总印象（日常控制在 80~150 字以内，严禁凑字数写传记）。',
          },
          relation: {
            type: 'string',
            description: '可选：简短关系定位（如 发小 / 熟人 / 损友 / 夜猫子群友）。',
          },
          tags: {
            type: 'array',
            items: { type: 'string' },
            description: '可选：2~4 个简短性格或兴趣标签。',
          },
          reason: {
            type: 'string',
            description: '可选：本次更新或移除的原因。',
          },
          clear: {
            type: 'boolean',
            description: '可选：传 true 移除该用户的熟人关系与印象。',
          },
        },
      },
    },
    {
      type: 'function',
      name: 'chat_draw_image',
      description:
        '【AI 现场画新图】按文本描述现场创作一张新图片并直接发到当前会话（发图4源之一）。什么时候用：对方明确让你画一张新画面、新造型、新场景或创作配图（画面含自己时传 use_self_reference=true）。什么时候不用：对方只是要看你已有的人设图/立绘用 send_self_image；发表情包用 [meme:名字] 或 meme_send；绝对禁止打字假装“（发送图片）”。',
      parameters: {
        type: 'object',
        properties: {
          prompt: {
            type: 'string',
            description: '详细的画面描述（建议英文或清晰中文，写明主体、动作、场景、画风与光线）。',
          },
          aspect_ratio: {
            type: 'string',
            description: '可选画面比例：1:1、16:9、9:16、4:3、3:4，默认 1:1。',
          },
          use_self_reference: {
            type: 'boolean',
            description: '如果画面里包含角色自己且已配置参考图，传 true 以保持外貌一致。',
          },
          caption: {
            type: 'string',
            description: '可选：随图片一起发出的简短配文。',
          },
        },
        required: ['prompt'],
      },
    },
    {
      type: 'function',
      name: 'chat_view_memory_image',
      description:
        '【看历史记录里的原图】读取某条旧聊天消息中附带的真实图片内容（回忆6入口之一）。什么时候用：仅当 chat_recall 返回的旧记录带有 [图片] 或 hasImage=true，且你想亲眼看清图里细节时调用。什么时候不用：当前轮对方刚发的图已直接可见，无需调用；想收藏对方的表情包用 meme_save。',
      parameters: {
        type: 'object',
        properties: {
          message_id: {
            type: 'string',
            description: '目标图片消息的 message_id（从 chat_recall 返回项获取）。',
          },
        },
        required: ['message_id'],
      },
    },
    {
      type: 'function',
      name: 'chat_todo',
      description:
        '【管一次性待办与定时提醒】新增、查询或划掉答应主人要办的事与定时提醒（记事4分法之一）。什么时候用：仅当用户明确托付你“提醒我/记个待办/晚点喊我”、明确让你查看待办清单，或办完/取消具体事项时用 action="done" 划掉。什么时候不用：对方只是吐槽否定待办功能、随口自嘲立 flag 开玩笑或纯口嗨计划而未真正托付提醒/查询时，绝不要调用本工具；记录主人长期不变的偏好习惯用 memory_save；记人物性格用 chat_impression_update；写心情故事用 diary_write。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['add', 'done', 'list'],
            description: 'add=新增待办；done=完成/取消并删除；list=查看全部待办。',
          },
          content: {
            type: 'string',
            description: 'add 时必填（精炼待办内容，如“提醒老大明天10点开会”）；done 时可作关键词辅助匹配。',
          },
          id: {
            type: 'integer',
            description: 'done 时优先传入待办编号（例如 1）。',
          },
          due_at: {
            type: 'string',
            description:
              '可选（仅 add 时）：明确提醒时间，如 "2026-11-24 10:00"、"明天 09:00"、"今天 22:30" 或 "+30m"；不填则为普通随手待办。',
          },
        },
        required: ['action'],
      },
    },
    {
      type: 'function',
      name: 'chat_slang_learn',
      description:
        '【管热梗与群黑话库】保存、查看或删除“梗词 -> 大白话含义 + 口语接法”（记事4分法之一）。什么时候用：刚通过 web_search 搞懂陌生网络热梗/空耳，或学到群里常玩的自造黑话时用 action="save" 记下。什么时候不用：绝不要把热梗记进 memory_save；记个人偏好用 memory_save，记某人外号性格用 chat_impression_update。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['save', 'list', 'delete'],
            description: 'save=保存或更新一条梗；list=翻查本地梗库；delete=删除过时/记错的梗。',
          },
          term: {
            type: 'string',
            description: '梗的核心触发词（2~20字，save/delete 时必填，如 "虎纹鲨鱼"）。',
          },
          meaning: {
            type: 'string',
            description: 'save 时必填：一句极简大白话说明这是什么梗（别写长篇百科）。',
          },
          reply_guide: {
            type: 'string',
            description: 'save 时建议填：听到这个梗怎么用人设口语自然接茬或吐槽。',
          },
          aliases: {
            type: 'array',
            items: { type: 'string' },
            description: '可选：常见别名、缩写或同义变体。',
          },
          is_public: {
            type: 'boolean',
            description: 'save 时区分范围：网络公开热梗填 true（全局共享）；本群自造私密梗填 false（按群隔离，绝不跨外群泄露）。',
          },
          query: {
            type: 'string',
            description: 'list 时可选：按关键词筛选本地梗库。',
          },
        },
        required: ['action'],
      },
    }
  );

  return tools;
}

/**
 * 按当前会话场景动态裁剪暴露给模型的工具列表，减少无关 Schema 占用的注意力与 token：
 *   - 没配置/没放角色参考图时隐藏 get_self_image / send_self_image；
 *   - 未启用 imageGen 生图功能时隐藏 chat_draw_image；
 *   - 主人私聊隐藏 chat_dm_owner（本来就在私聊）；
 *   - 信任亲密小群隐藏仅限主人私聊的好感度与跨群带话工具；
 *   - 外部普通群与非主人私聊隐藏全部私密记忆/日记/情感/跨群带话工具（与 executeTool 内守卫双保险）。
 */
export function selectToolsForContext(
  allTools,
  {
    chatKey = '',
    ownerId = null,
    trustedGroups = [],
    hasReferenceImages = false,
    hasImageGen = false,
    enableEmotion = true,
    enableTodos = true,
    enableSlang = true,
    enableWatchVideo = true,
    allowedToolNames = null,
  } = {}
) {
  const trustedSet = new Set((trustedGroups || []).map(String));
  const isGroup = String(chatKey).startsWith('group:');
  const groupId = isGroup ? String(chatKey).slice('group:'.length) : '';
  const userId = String(chatKey).startsWith('private:') ? String(chatKey).slice('private:'.length) : '';
  const isOwnerPrivate = !isGroup && Boolean(ownerId) && userId === String(ownerId);
  const isOtherPrivate = !isGroup && !isOwnerPrivate;
  const isTrustedGroup = isGroup && trustedSet.has(groupId);
  const isUntrustedGroup = isGroup && !isTrustedGroup;

  const hidden = new Set();
  if (!hasReferenceImages) {
    hidden.add('get_self_image');
    hidden.add('send_self_image');
  }
  if (!hasImageGen) {
    hidden.add('chat_draw_image');
  }
  if (!enableEmotion) {
    hidden.add('chat_affection_adjust');
    hidden.add('chat_mood_adjust');
  }
  if (!enableTodos) {
    hidden.add('chat_todo');
  }
  if (!enableSlang) {
    hidden.add('chat_slang_learn');
  }
  if (!enableWatchVideo) {
    hidden.add('watch_video');
  }
  if (!ownerId) {
    hidden.add('chat_dm_owner');
    hidden.add('chat_affection_adjust');
  }

  if (isOwnerPrivate) {
    hidden.add('chat_dm_owner');
  } else if (isTrustedGroup) {
    hidden.add('chat_affection_adjust');
    hidden.add('chat_send_to_group');
  } else if (isUntrustedGroup || isOtherPrivate) {
    hidden.add('chat_affection_adjust');
    hidden.add('chat_mood_adjust');
    hidden.add('chat_send_to_group');
    hidden.add('memory_save');
    hidden.add('memory_list');
    hidden.add('memory_delete');
    hidden.add('diary_read');
    hidden.add('diary_write');
    hidden.add('chat_todo');
  }

  const baseList = allTools.filter((t) => !t?.name || !hidden.has(t.name));
  if (allowedToolNames instanceof Set && allowedToolNames.size > 0) {
    return baseList.filter((t) => !t?.name || allowedToolNames.has(t.name));
  }
  return baseList;
}

export function createToolExecutor({
  sendOneBot,
  log,
  ownerId = null,
  ownerTitle = '主人',
  identity = null,
  botId = null,
  allowGroups = [],
  trustedGroups = [],
  privateMemoryGroups = [],
  denyGroups = [],
  denyPrivate = [],
  summaryConfig = {},
  memeDir = path.resolve(process.cwd(), 'tools', 'meme'),
  diaryDir = path.resolve(process.cwd(), 'tools', 'Diary'),
  imageGenConfig = { enabled: false },
  enableEmotion = true,
  enableTodos = true,
  enableSlang = true,
  forwardConfig = {},
  watchVideoConfig = {},
  pythonBin = '',
  getBotName = () => 'Bot',
  getReferencePath = () => '',
  onMessageSent = null,
  onOwnerShareSent = null,
  sendReply = null,
}) {
  const trustedSet = new Set(trustedGroups.map(String));
  const privateMemSet = new Set(privateMemoryGroups.map(String));
  const denyGroupSet = new Set(denyGroups.map(String));
  const denyPrivateSet = new Set(denyPrivate.map(String));
  const defaultTrustedGroupId = trustedGroups.length > 0 ? Number(trustedGroups[0]) : null;
  let lastDmOwnerAt = 0;
  let lastDrawAt = 0;

  return async function executeTool(name, args = {}, ctx = {}) {
    const { chatKey, event, markDirectSent } = ctx;
    const isGroup = event?.message_type === 'group';
    const isTrustedGroup = isGroup && trustedSet.has(String(event?.group_id));
    const isPrivateMemoryGroup = isGroup && !isTrustedGroup && privateMemSet.has(String(event?.group_id));
    const isUntrustedGroup = isGroup && !isTrustedGroup;

    log(`调用工具 ${name}(${JSON.stringify(args).slice(0, 120)})`);

    try {
      switch (name) {
        case 'web_search':
          return await freeWebSearch(args.query, 5, { intent: args.intent });

        case 'web_fetch': {
          const mediaGuard = buildWebFetchMediaRedirectGuard(args.url, {
            enableWatchVideo: watchVideoConfig?.enabled !== false,
          });
          if (mediaGuard) return mediaGuard;
          return await fetchWebPage(args.url);
        }

        case 'watch_video':
          return await watchVideo({
            url: args.url,
            startSec: args.start_sec,
            focus: args.focus,
            watchConfig: watchVideoConfig,
            pythonBin,
            log,
          });

        case 'get_current_time':
          return { now: formatNow() };

        case 'chat_recall': {
          // 隐私隔离边界（代码层硬约束）：
          // 1) 陌生外人群：强制只查当前群聊记录，屏蔽私聊、其他群和日记；
          // 2) 熟人互通群（privateMemoryGroups）：允许查私聊聊天记录 + 当前群（硬禁日记与其他群），并附带隐私禁令警示；
          // 3) 信任亲密小群（trustedGroups）：允许私聊 + 当前群 + 日记互通（屏蔽无关外人群）；
          // 4) 私聊：全库互通。
          let recallRes;
          if (isPrivateMemoryGroup) {
            const wantPrivateOnly = args.scope === 'private';
            const wantGroupOnly = args.scope === 'group';
            recallRes = await recallFromDb({
              keyword: args.keyword || '',
              scope: wantPrivateOnly ? 'private' : wantGroupOnly ? 'group' : undefined,
              groupId: wantGroupOnly ? event.group_id : undefined,
              allowPrivateAndGroup: !wantPrivateOnly && !wantGroupOnly ? event.group_id : undefined,
              who: args.who,
              since: args.since,
              source: 'chat', // 硬禁日记，只通聊天记忆
              limit: args.limit || 6,
            });
          } else if (isUntrustedGroup) {
            recallRes = await recallFromDb({
              keyword: args.keyword || '',
              scope: 'group',
              groupId: event.group_id,
              who: args.who,
              since: args.since,
              source: 'chat',
              limit: args.limit || 6,
            });
          } else if (isTrustedGroup) {
            const wantPrivateOnly = args.scope === 'private';
            const wantGroupOnly = args.scope === 'group';
            recallRes = await recallFromDb({
              keyword: args.keyword || '',
              scope: wantPrivateOnly ? 'private' : wantGroupOnly ? 'group' : undefined,
              groupId: wantGroupOnly ? event.group_id : undefined,
              allowPrivateAndGroup: !wantPrivateOnly && !wantGroupOnly ? event.group_id : undefined,
              who: args.who,
              since: args.since,
              source: args.source || 'chat',
              limit: args.limit || 6,
            });
          } else {
            recallRes = await recallFromDb({
              keyword: args.keyword || '',
              scope: args.scope,
              who: args.who,
              since: args.since,
              source: args.source || 'chat',
              limit: args.limit || 6,
            });
          }

          // 给带图的历史记录标注可看图标记（熟人互通群严禁标注/调看私聊原图）
          let hasPrivateRecallHit = false;
          if (recallRes && Array.isArray(recallRes.items)) {
            recallRes.items = recallRes.items.map((item) => {
              if (item.scope === 'private') hasPrivateRecallHit = true;
              if (isPrivateMemoryGroup && item.scope === 'private') {
                return item;
              }
              const mid = String(item.messageId || '').trim();
              const archived = mid ? hasArchivedImages(mid) : false;
              const looksLikeImg = /\[图片|\[画了一张图/.test(String(item.text || ''));
              if (archived || (looksLikeImg && mid)) {
                return { ...item, hasImage: true, archivedLocally: archived };
              }
              return item;
            });
          }

          if (isPrivateMemoryGroup && hasPrivateRecallHit && recallRes && typeof recallRes === 'object') {
            recallRes.privacyGuard =
              '以下结果包含来自主人私聊的记忆，仅供你心里有数。当前群里有外人，绝对禁止在群里泄露主人的隐私、私密心事、真实身份/住址/联系方式、账密或私聊中未公开的敏感内容，只可自然运用无害的日常记忆。';
          }

          // 顺手搭车附带人物印象详档与演变日志（遵循同一隐私分区，无需额外读工具）
          try {
            const impScope = resolveImpressionScope(event, { ownerId, trustedGroups, privateMemoryGroups });
            const targetQuery = args.who || args.keyword || '';
            const profileDetail = findUserImpressionByQuery({
              query: targetQuery,
              fallbackUserId: args.who ? '' : event?.user_id,
              readScopes: impScope.readScopes,
              logLimit: 3,
            });
            if (profileDetail && recallRes && typeof recallRes === 'object') {
              return { ...recallRes, person_impression: profileDetail };
            }
          } catch {}

          return recallRes;
        }

        case 'chat_summary_read': {
          return readSummariesForTool({
            chatKey,
            groupId: args.group_id || '',
            scope: args.scope || 'all',
            ownerId,
            ownerTitle,
            botName: getBotName(),
            identity,
            allowGroups,
            trustedGroups,
            privateMemoryGroups,
            summaryConfig,
          });
        }

        case 'get_recent_messages': {
          const rows = getRecentMessages(chatKey, args.limit || 15);
          return { count: rows.length, messages: rows };
        }

        case 'chat_dm_owner': {
          const text = String(args.text || '').trim();
          if (!text) return { ok: false, error: '消息内容不能为空' };
          if (!ownerId) return { ok: false, error: '未配置 ownerId' };
          if (event?.message_type === 'private' && String(event?.user_id) === String(ownerId)) {
            return { ok: false, error: '你现在本来就在和主人私聊，直接回复就行，不用调 chat_dm_owner' };
          }
          // 防止群里聊天时疯狂给主人发私聊（60 秒冷却）
          if (Date.now() - lastDmOwnerAt < 60000) {
            return { ok: false, error: '刚才已经给主人发过小报告啦，歇一分钟再发吧' };
          }
          lastDmOwnerAt = Date.now();
          const res = await sendOneBot('send_private_msg', { user_id: Number(ownerId), message: text });
          onMessageSent?.(res);
          onOwnerShareSent?.();
          const privKey = `private:${ownerId}`;
          const selfUid = event?.self_id || botId || 0;
          recordRecentMessage(privKey, {
            message_id: String(res?.data?.message_id || 'self'),
            time: formatNow().slice(11, 16),
            user_id: String(selfUid || ''),
            sender: `${getBotName()}(我)`,
            text: text.slice(0, 120),
          });
          await saveChatMessageToDb({
            scope: 'private',
            groupId: null,
            messageId: String(res?.data?.message_id || ''),
            who: selfUid,
            whoName: getBotName(),
            isSelf: true,
            isOwner: false,
            isTriggered: true,
            text,
          });
          return { ok: true, sentToOwner: Number(ownerId), text };
        }

        case 'chat_send_to_group': {
          const text = String(args.text || '').trim();
          if (!text) return { ok: false, error: '消息内容不能为空' };
          // 安全硬约束：只有主人在私聊里下达指令时才允许跨群传话
          const isOwnerPrivate =
            event?.message_type === 'private' &&
            ownerId &&
            String(event?.user_id) === String(ownerId);
          if (!isOwnerPrivate) {
            return { ok: false, error: '安全限制：只有主人在私聊里才能让我往群里转达消息哦' };
          }
          const targetGroup = Number(args.group_id || defaultTrustedGroupId);
          if (!targetGroup) return { ok: false, error: '未指定群号且没有默认信任群' };
          if (denyGroupSet.has(String(targetGroup))) {
            return { ok: false, error: `群 ${targetGroup} 在黑名单里，拒绝发送` };
          }
          const res = await sendOneBot('send_group_msg', { group_id: targetGroup, message: text });
          onMessageSent?.(res);
          const grpKey = `group:${targetGroup}`;
          const selfUid = event?.self_id || botId || 0;
          recordRecentMessage(grpKey, {
            message_id: String(res?.data?.message_id || 'self'),
            time: formatNow().slice(11, 16),
            user_id: String(selfUid || ''),
            sender: `${getBotName()}(我)`,
            text: text.slice(0, 120),
          });
          await saveChatMessageToDb({
            scope: 'group',
            groupId: targetGroup,
            messageId: String(res?.data?.message_id || ''),
            who: selfUid,
            whoName: getBotName(),
            isSelf: true,
            isOwner: false,
            isTriggered: true,
            text,
          });
          return { ok: true, sentToGroup: targetGroup, text };
        }

        case 'chat_send_poke': {
          const targetUid = Number(args.user_id || event.user_id);
          if (!targetUid) return { ok: false, error: '缺少有效的 user_id' };
          if (event.message_type === 'group') {
            try {
              await sendOneBot('group_poke', { group_id: event.group_id, user_id: targetUid });
            } catch {
              await sendOneBot('send_poke', { group_id: event.group_id, user_id: targetUid });
            }
          } else {
            try {
              await sendOneBot('friend_poke', { user_id: targetUid });
            } catch {
              await sendOneBot('send_poke', { user_id: targetUid });
            }
          }
          return { ok: true, poked: targetUid };
        }

        case 'chat_get_forward_msg': {
          const id = String(args.forward_id || '').trim();
          if (!id) return { ok: false, error: '缺少 forward_id' };
          const resolved = await resolveForwardMessage(sendOneBot, id, {
            maxItems: Number(forwardConfig?.maxExpandItems ?? 60),
            maxDepth: Number(forwardConfig?.maxExpandDepth ?? 5),
            maxImages: Math.min(3, Number(forwardConfig?.maxExpandImages ?? 4)),
            maxChars: Number(forwardConfig?.maxExpandChars ?? 5000),
          });
          if (!resolved.ok) return resolved;

          if (resolved.imageUrls.length > 0) {
            const parts = [
              {
                type: 'text',
                text: `合并转发内容（外层 ${resolved.totalCount} 条，共展开 ${resolved.shownCount} 条）：\n${resolved.lines.join('\n')}`,
              },
            ];
            for (const url of resolved.imageUrls.slice(0, 3)) {
              try {
                const r = await fetch(url, {
                  headers: { 'User-Agent': 'Mozilla/5.0' },
                  signal: AbortSignal.timeout(10000),
                });
                if (!r.ok) continue;
                const ct = (r.headers.get('content-type') || '').split(';')[0].trim();
                const buf = Buffer.from(await r.arrayBuffer());
                if (buf.length > 0 && buf.length <= 5 * 1024 * 1024) {
                  const mimeType = detectImageMime(buf, ct) || 'image/jpeg';
                  parts.push({ type: 'image', data: buf.toString('base64'), mime_type: mimeType });
                }
              } catch {}
            }
            if (parts.length > 1) {
              return {
                __multimodalResult: parts,
                ok: true,
                count: resolved.totalCount,
                shown: resolved.shownCount,
                messages: resolved.lines,
              };
            }
          }
          return { ok: true, count: resolved.totalCount, shown: resolved.shownCount, messages: resolved.lines };
        }

        case 'chat_forward_messages': {
          const isOwnerPrivate =
            event?.message_type === 'private' &&
            ownerId &&
            String(event?.user_id) === String(ownerId);
          const isOtherPrivate =
            event?.message_type === 'private' &&
            ownerId &&
            String(event?.user_id) !== String(ownerId);

          const curType = event?.message_type === 'group' ? 'group' : 'private';
          const curId = curType === 'group' ? String(event?.group_id || '') : String(event?.user_id || '');
          const reqType = String(args.target_type || 'current').trim().toLowerCase();

          let targetType = curType;
          let targetId = curId;
          if (reqType === 'group') {
            targetType = 'group';
            targetId = String(args.target_id || (curType === 'group' ? curId : defaultTrustedGroupId || '')).trim();
          } else if (reqType === 'private') {
            targetType = 'private';
            targetId = String(args.target_id || (ownerId || curId)).trim();
          } else if (args.target_id && String(args.target_id).trim() !== curId) {
            targetId = String(args.target_id).trim();
          }

          if (!targetId) {
            return { ok: false, error: '未指定有效的转发目标群号或 账号' };
          }

          const isCrossChat = targetType !== curType || String(targetId) !== String(curId);
          if (isCrossChat) {
            if (isOtherPrivate) {
              return { ok: false, error: '安全限制：非主人私聊中只能在当前窗口内转发，不能跨聊转发' };
            }
            if (event?.message_type === 'group') {
              // 允许任意非黑名单群单向转发群内好玩/重要消息给主人私聊（不外泄私聊），严禁转给其他群或陌生人
              const toOwner = targetType === 'private' && ownerId && String(targetId) === String(ownerId);
              if (!toOwner) {
                return { ok: false, error: '安全限制：在群里跨聊转发仅允许单向转给主人私聊，不能转到其他群或陌生人' };
              }
            } else if (!isOwnerPrivate) {
              return { ok: false, error: '安全限制：仅限主人私聊可跨群转发消息' };
            }
          }

          if (targetType === 'group' && denyGroupSet.has(String(targetId))) {
            return { ok: false, error: `群 ${targetId} 在黑名单里，拒绝转发` };
          }
          if (targetType === 'private' && denyPrivateSet.has(String(targetId))) {
            return { ok: false, error: `用户 ${targetId} 在黑名单里，拒绝转发` };
          }

          const res = await sendForwardMessages(sendOneBot, {
            targetType,
            targetId,
            messageIds: args.message_ids || [],
            nodes: args.nodes || [],
            asBundle: args.as_bundle === true,
            botId: String(botId || event?.self_id || ''),
            botName: getBotName(),
          });
          if (!res.ok) return res;

          const destKey = targetType === 'group' ? `group:${targetId}` : `private:${targetId}`;
          const previewText = `[已转发 ${res.forwardedCount} 条消息]`;
          recordRecentMessage(destKey, {
            message_id: res.messageId || 'self',
            time: formatNow().slice(11, 16),
            user_id: String(botId || event?.self_id || ''),
            sender: `我·${getBotName()}`,
            text: previewText,
          });
          await saveChatMessageToDb({
            scope: targetType,
            groupId: targetType === 'group' ? Number(targetId) : null,
            messageId: res.messageId || '',
            who: Number(botId || event?.self_id || 0),
            whoName: getBotName(),
            isSelf: true,
            isOwner: false,
            isTriggered: true,
            text: previewText,
          });
          if (event?.message_type === 'group' && targetType === 'private' && ownerId && String(targetId) === String(ownerId)) {
            onOwnerShareSent?.();
          }
          return res;
        }

        case 'get_self_image': {
          const files = listPersonaReferenceImages(getReferencePath(), process.cwd(), 2);
          if (files.length === 0) {
            return { ok: false, message: '当前没有放置人设参考图，按文字设定自由描述即可' };
          }
          const mimeMap = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
          const parts = [
            {
              type: 'text',
              text: `这是你自己的形象参考图（共 ${files.length} 张：${files.map((f) => path.basename(f)).join('、')}），请记住自己的外貌细节。`,
            },
          ];
          for (const f of files) {
            const buf = fs.readFileSync(f);
            if (buf.length > 5 * 1024 * 1024) continue;
            const ext = path.extname(f).toLowerCase();
            parts.push({
              type: 'image',
              data: buf.toString('base64'),
              mime_type: mimeMap[ext] || 'image/png',
            });
          }
          return { __multimodalResult: parts, ok: true, files: files.map((f) => path.basename(f)) };
        }

        case 'send_self_image': {
          const files = listPersonaReferenceImages(getReferencePath(), process.cwd(), 5);
          if (files.length === 0) {
            return { ok: false, message: '当前没有配置形象参考图，先用文字形容自己吧' };
          }
          const idx = Math.max(0, Math.min(files.length - 1, (Number(args.index) || 1) - 1));
          const target = files[idx];
          const buf = fs.readFileSync(target);
          const segments = [{ type: 'image', data: { file: `base64://${buf.toString('base64')}` } }];
          if (event.message_type === 'group') {
            await sendOneBot('send_group_msg', { group_id: event.group_id, message: segments });
          } else {
            await sendOneBot('send_private_msg', { user_id: event.user_id, message: segments });
          }
          return { ok: true, sent: path.basename(target), total: files.length };
        }

        case 'meme_list':
          return listLocalMemes(memeDir, { keyword: args.keyword || '', limit: args.limit || 30 });

        case 'meme_send': {
          const read = readMemeBase64(memeDir, args.filename);
          if (!read.ok) return read;
          const segments = [{ type: 'image', data: { file: read.base64 } }];
          if (event.message_type === 'group') {
            await sendOneBot('send_group_msg', { group_id: event.group_id, message: segments });
          } else {
            await sendOneBot('send_private_msg', { user_id: event.user_id, message: segments });
          }
          recordMemeSent(chatKey);
          recordRecentMessage(chatKey, {
            message_id: 'self',
            time: formatNow().slice(11, 16),
            user_id: String(event.self_id || ''),
            sender: `${getBotName()}(我)`,
            text: `[表情包: ${read.filename}]`,
          });
          return { ok: true, sent: read.filename };
        }

        case 'meme_save': {
          const url = resolveCachedImageUrl(chatKey, args.message_id, 0);
          if (!url) {
            return { ok: false, error: '最近消息里没找到可保存的图片，让对方再发一次或者确认消息带图哦' };
          }
          return await saveMemeFromUrl(memeDir, {
            url,
            name: args.name,
            desc: args.desc,
            tags: args.tags || [],
          });
        }

        case 'chat_list_stickers': {
          const limit = Math.max(1, Math.min(30, Number(args.limit) || 15));
          const res = await sendOneBot('fetch_custom_face', { count: limit });
          const items = Array.isArray(res?.data) ? res.data.slice(0, limit) : [];
          return { ok: true, count: items.length, stickers: items };
        }

        case 'chat_send_sticker': {
          const url = String(args.url || '').trim();
          if (!url) return { ok: false, error: '缺少表情包 url' };
          const segments = [{ type: 'image', data: { file: url, subType: 1 } }];
          if (event.message_type === 'group') {
            await sendOneBot('send_group_msg', { group_id: event.group_id, message: segments });
          } else {
            await sendOneBot('send_private_msg', { user_id: event.user_id, message: segments });
          }
          return { ok: true, sent: true };
        }

        case 'memory_save': {
          if (!args.key || !args.value) return { ok: false, error: 'key 和 value 不能为空' };
          saveMemory(args.key, args.value);
          return { ok: true, saved: { key: args.key, value: args.value } };
        }

        case 'memory_list':
          if (isUntrustedGroup) {
            return { ok: false, error: '当前是外部群聊，为保护隐私不读取私密小本本' };
          }
          return { memories: loadMemories() };

        case 'memory_delete': {
          if (isUntrustedGroup) {
            return { ok: false, error: '当前是外部群聊，不允许修改私密小本本' };
          }
          const existed = deleteMemory(String(args.key || ''));
          return { ok: true, deleted: existed };
        }

        case 'chat_affection_adjust': {
          if (!enableEmotion) {
            return { ok: false, error: '情感系统已在 config.json -> emotion.enabled 中关闭' };
          }
          const isOwnerPrivate =
            event?.message_type === 'private' &&
            ownerId &&
            String(event?.user_id) === String(ownerId);
          if (!isOwnerPrivate) {
            return { ok: false, error: '好感度只对主人本人在私聊中生效，群聊或他人私聊不可调用' };
          }
          return adjustAffection(args.delta, args.reason);
        }

        case 'chat_mood_adjust': {
          if (!enableEmotion) {
            return { ok: false, error: '情感系统已在 config.json -> emotion.enabled 中关闭' };
          }
          const isOtherPrivate =
            event?.message_type === 'private' &&
            ownerId &&
            String(event?.user_id) !== String(ownerId);
          if (isUntrustedGroup || isOtherPrivate) {
            return { ok: false, error: '当前是外部群聊或非主人私聊，不修改与主人关联的个人心情状态' };
          }
          return adjustMood(args.delta, args.reason);
        }

        case 'diary_write': {
          const isOtherPrivate =
            event?.message_type === 'private' &&
            ownerId &&
            String(event?.user_id) !== String(ownerId);
          if (isUntrustedGroup || isOtherPrivate) {
            return { ok: false, error: '当前是外部群聊或非主人私聊，不写入个人私密日记' };
          }
          if (!args.content) return { ok: false, error: '日记内容不能为空' };
          const entry = writeDiary(args.content, diaryDir);
          await saveDiaryToDb({ content: entry.content, day: entry.time.slice(0, 10) });
          return { ok: true, entry };
        }

        case 'diary_read': {
          const isOtherPrivate =
            event?.message_type === 'private' &&
            ownerId &&
            String(event?.user_id) !== String(ownerId);
          if (isUntrustedGroup || isOtherPrivate) {
            return { ok: false, error: '当前是外部群聊或非主人私聊，为保护隐私不翻看个人日记' };
          }
          return { entries: readDiary(args.limit || 5, diaryDir) };
        }

        case 'chat_impression_read': {
          const impScope = resolveImpressionScope(event, { ownerId, trustedGroups, privateMemoryGroups });
          return readImpressionsForTool({
            userId: args.user_id || '',
            query: args.query || '',
            fallbackUserId: String(event?.user_id || ''),
            readScopes: impScope.readScopes,
            logLimit: Number(args.log_limit || 5),
          });
        }

        case 'chat_impression_update': {
          const targetId = String(args.user_id || event?.user_id || '').trim();
          if (!targetId) return { ok: false, error: '缺少目标用户 账号' };
          const impScope = resolveImpressionScope(event, { ownerId, trustedGroups, privateMemoryGroups });
          if (args.clear === true) {
            return clearUserImpression({
              userId: targetId,
              scopeKey: impScope.writeScope,
              reason: args.reason || '',
            });
          }
          const defaultNick =
            String(targetId) === String(event?.user_id || '')
              ? event?.sender?.card || event?.sender?.nickname || ''
              : '';
          return updateUserImpression({
            userId: targetId,
            scopeKey: impScope.writeScope,
            nickname: defaultNick,
            relation: args.relation || '',
            impression: args.impression || '',
            tags: args.tags || [],
            reason: args.reason || '',
          });
        }

        case 'chat_draw_image': {
          if (!imageGenConfig?.enabled) {
            return {
              ok: false,
              error: imageGenConfig?.error || '当前未启用 imageGen 画图配置，请先在 config.json 中启用并填写生图模型与 API Key',
            };
          }
          const prompt = String(args.prompt || '').trim();
          if (!prompt) return { ok: false, error: '画面描述 prompt 不能为空' };

          const cooldownMs = Math.max(0, Number(imageGenConfig.cooldownMs ?? 30000));
          if (cooldownMs > 0 && lastDrawAt && Date.now() - lastDrawAt < cooldownMs) {
            const waitSec = Math.ceil((cooldownMs - (Date.now() - lastDrawAt)) / 1000);
            return { ok: false, error: `画图冷却中，请稍等 ${waitSec} 秒再画下一张` };
          }

          // 如画面包含角色自己且 assets/ 有参考图，自动附带最多 2 张参考图保持外貌一致
          const referenceImages = [];
          if (args.use_self_reference) {
            const refFiles = listPersonaReferenceImages(getReferencePath(), process.cwd(), 2);
            for (const f of refFiles) {
              try {
                const ext = path.extname(f).toLowerCase();
                const mimeType =
                  ext === '.jpg' || ext === '.jpeg'
                    ? 'image/jpeg'
                    : ext === '.webp'
                      ? 'image/webp'
                      : 'image/png';
                referenceImages.push({ data: fs.readFileSync(f).toString('base64'), mimeType });
              } catch {}
            }
          }

          const genRes = await generateImage(imageGenConfig, {
            prompt,
            aspectRatio: args.aspect_ratio || '',
            referenceImages,
          });
          if (!genRes.ok || !genRes.data) {
            return { ok: false, error: `生图失败: ${genRes.error || '未知错误'}` };
          }

          lastDrawAt = Date.now();
          const segments = [{ type: 'image', data: { file: `base64://${genRes.data}` } }];
          const caption = String(args.caption || '').trim();
          if (caption) segments.push({ type: 'text', data: { text: caption } });

          let sentRes;
          if (event?.message_type === 'group') {
            sentRes = await sendOneBot('send_group_msg', { group_id: event.group_id, message: segments });
          } else {
            sentRes = await sendOneBot('send_private_msg', { user_id: event?.user_id, message: segments });
          }

          const sentId = sentRes?.data?.message_id != null ? String(sentRes.data.message_id) : 'self';
          const shortPrompt = prompt.replace(/\s+/g, ' ').slice(0, 60);
          const dbText = caption ? `[画了一张图：${shortPrompt}] ${caption}` : `[画了一张图：${shortPrompt}]`;
          if (sentId !== 'self') {
            try {
              archiveImagesForMessage({
                messageId: sentId,
                images: [{ data: genRes.data, mimeType: genRes.mimeType || 'image/png' }],
                scope: event?.message_type === 'group' ? 'group' : 'private',
                groupId: event?.message_type === 'group' ? event.group_id : null,
                userId: event?.message_type === 'private' ? event.user_id : event?.self_id,
              });
            } catch {}
          }
          recordRecentMessage(chatKey, {
            message_id: sentId,
            time: formatNow().slice(11, 16),
            user_id: String(event?.self_id || ''),
            sender: `我·${getBotName()}`,
            text: dbText.slice(0, 120),
          });
          await saveChatMessageToDb({
            scope: event?.message_type === 'group' ? 'group' : 'private',
            groupId: event?.message_type === 'group' ? event.group_id : null,
            messageId: sentId === 'self' ? '' : sentId,
            who: event?.self_id || 0,
            whoName: getBotName(),
            isSelf: true,
            isOwner: false,
            isTriggered: true,
            text: dbText,
          });
          return {
            ok: true,
            sent: true,
            model: genRes.model,
            message_id: sentId,
            __multimodalResult: [
              {
                type: 'text',
                text: `已成功画好并发送图片到聊天窗口（模型：${genRes.model}，message_id=${sentId}）。下方附上刚画好的成品图，你可以亲眼看看成品效果并自然回应。`,
              },
              {
                type: 'image',
                data: genRes.data,
                mime_type: genRes.mimeType || 'image/png',
              },
            ],
          };
        }

        case 'chat_view_memory_image': {
          const msgId = String(args.message_id || '').trim();
          if (!msgId) return { ok: false, error: 'message_id 不能为空' };

          const isOtherPrivate =
            event?.message_type === 'private' &&
            ownerId &&
            String(event?.user_id) !== String(ownerId);
          const privacyCtx = {
            isUntrustedGroup,
            groupId: event?.group_id,
            isOtherPrivate,
            userId: event?.user_id,
          };

          // 1. 优先从本地 state/media/ 永久归档读取
          const meta = getArchivedMeta(msgId);
          if (meta) {
            if (!canReadArchivedMeta(meta, privacyCtx)) {
              return { ok: false, error: '出于隐私隔离保护，当前会话不可查看其他私聊或外部群的历史图片' };
            }
            const archived = readArchivedImages(msgId, 2);
            if (archived.length > 0) {
              return {
                ok: true,
                source: 'local_archive',
                count: archived.length,
                __multimodalResult: [
                  { type: 'text', text: `已从本地归档调出历史消息(id=${msgId})中的 ${archived.length} 张原图：` },
                  ...archived.map((img) => ({
                    type: 'image',
                    data: img.data,
                    mime_type: img.mimeType,
                  })),
                ],
              };
            }
          }

          // 2. 本地未归档的旧记录：尝试通过 OneBot get_msg 现场追回原图并自动归档
          try {
            const numId = /^-?\d+$/.test(msgId) ? Number(msgId) : msgId;
            const res = await sendOneBot('get_msg', { message_id: numId });
            const data = res?.data;
            if (!data) {
              return { ok: false, error: '该历史图片本地未归档，且 OneBot 无法找到原消息（可能已过期或撤回）' };
            }
            const msgScope = data.message_type === 'group' ? 'group' : 'private';
            const msgGroupId = data.group_id != null ? String(data.group_id) : null;
            const msgUserId = data.user_id != null ? String(data.user_id) : null;
            if (!canReadArchivedMeta({ scope: msgScope, groupId: msgGroupId, userId: msgUserId }, privacyCtx)) {
              return { ok: false, error: '出于隐私隔离保护，当前会话不可查看其他私聊或外部群的历史图片' };
            }

            const segs = Array.isArray(data.message) ? data.message : [];
            const urls = segs
              .filter((s) => (s?.type === 'image' || s?.type === 'mface') && s.data?.url)
              .map((s) => s.data.url);
            if (urls.length === 0) {
              return { ok: false, error: '原消息中未找到图片链接（可能已过期或不含图片）' };
            }

            const downloaded = [];
            for (const url of urls.slice(0, 2)) {
              try {
                const r = await fetch(url, { signal: AbortSignal.timeout(12000) });
                if (!r.ok) continue;
                const ct = (r.headers.get('content-type') || '').split(';')[0].trim();
                const buf = Buffer.from(await r.arrayBuffer());
                if (buf.length === 0 || buf.length > 8 * 1024 * 1024) continue;
                const mimeType = detectImageMime(buf, ct);
                if (mimeType) {
                  downloaded.push({ data: buf.toString('base64'), mimeType });
                }
              } catch {}
            }
            if (downloaded.length === 0) {
              return { ok: false, error: '该历史图片的 原图链接已过期，无法再下载原图' };
            }

            archiveImagesForMessage({
              messageId: msgId,
              images: downloaded,
              scope: msgScope,
              groupId: msgGroupId,
              userId: msgUserId,
            });

            return {
              ok: true,
              source: 'recovered_from_gateway',
              count: downloaded.length,
              __multimodalResult: [
                { type: 'text', text: `已成功从协议端追回历史消息(id=${msgId})中的 ${downloaded.length} 张原图并自动归档：` },
                ...downloaded.map((img) => ({
                  type: 'image',
                  data: img.data,
                  mime_type: img.mimeType,
                })),
              ],
            };
          } catch (err) {
            return { ok: false, error: `追回历史图片失败: ${err?.message || err}` };
          }
        }

        case 'chat_todo': {
          if (!enableTodos) {
            return { ok: false, error: '待办清单已在 config.json -> todos.enabled 中关闭' };
          }
          const isOtherPrivate =
            event?.message_type === 'private' &&
            ownerId &&
            String(event?.user_id) !== String(ownerId);
          if (isUntrustedGroup || isOtherPrivate) {
            return { ok: false, error: '待办清单仅在管理员私聊与亲密小群中可用，外部群聊不可读写' };
          }
          const action = String(args.action || '').trim().toLowerCase();
          if (action === 'add') {
            return addTodo({ content: args.content, dueAt: args.due_at || '' });
          }
          if (action === 'done') {
            return completeTodo({ id: args.id, content: args.content || '' });
          }
          if (action === 'list') {
            const items = listTodos();
            return { ok: true, count: items.length, items };
          }
          return { ok: false, error: `不支持的 action="${action}"，可选 add / done / list` };
        }

        case 'chat_slang_learn': {
          if (!enableSlang) {
            return { ok: false, error: '本地梗库已在 config.json -> slang.enabled 中关闭' };
          }
          const slangScope = resolveSlangScope(event, {
            ownerId,
            trustedGroups,
            privateMemoryGroups,
          });
          const action = String(args.action || '').trim().toLowerCase();
          if (action === 'save') {
            const isPublic = args.is_public === true;
            const scopeKey = isPublic ? 'global' : slangScope.writeScope;
            return upsertSlangEntry({
              term: args.term,
              aliases: args.aliases || [],
              meaning: args.meaning || '',
              replyGuide: args.reply_guide || '',
              source: isPublic ? 'web' : 'group',
              scopeKey,
            });
          }
          if (action === 'list') {
            const items = listSlangEntries({
              readScopes: slangScope.readScopes,
              query: args.query || '',
              limit: 20,
            });
            return { ok: true, count: items.length, items };
          }
          if (action === 'delete') {
            return deleteSlangEntry(args.term, slangScope.readScopes);
          }
          return { ok: false, error: `不支持的 action="${action}"，可选 save / list / delete` };
        }

        default:
          return { ok: false, error: `未知工具: ${name}` };
      }
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  };
}
