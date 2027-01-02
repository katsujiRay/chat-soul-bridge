/**
 * 同步看视频/听歌赏析工具核心引擎（src/watch-video.js）
 *
 * 复用阿里百炼 `qwen3.8-omni-flash`（DASHSCOPE_API_KEY），让双 Bot（猫猫 & 大肥鱼）同步看清画面并听清人声/旋律：
 *   1. 严格遵守 4 条硬红线：单段原始媒体 <= 5.5MB、PIL 全局绝对时间码 [MM:SS] + 升序映射表、
 *      64kbps MP3 保高频、Prompt 约束“稀疏截图仅作场景参考，别脑补”；
 *   2. 单次精看上限 16 分钟（最多 2 段 × 8 分钟并发；不写走不到的 >=4 段死分支）；
 *   3. 严格三级超时：下载/抽帧 25s、单次 Omni 40s、工具总硬超时 90s；
 *   4. 部分成功语义：2 段并发若 1 段超时 1 段成功，返回成功段笔记 + truncated=true + next_start_sec 指向失败段起点；
 *   5. 同机双 Bot 共享原子缓存（复用 writeJsonAtomic），群里同一链接只花一份钱（仅缓存完整非 partial 结果）。
 */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeJsonAtomic } from './memory.js';
import { CODE_ROOT } from './runtime.js';

const DEFAULT_SCRIPT_PATH = path.join(CODE_ROOT, 'scripts', 'watch_video.py');
const DEFAULT_CACHE_DIR = path.join(os.tmpdir(), 'chat-soul-bridge-watch-video-cache');
const DEFAULT_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DASHSCOPE_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
const DEFAULT_OMNI_MODEL = 'qwen3.8-omni-flash';

export const WATCH_VIDEO_LIMITS = {
  maxDurationSec: 960, // 单次最多精看 16 分钟（2 段 × 8 分钟）
  chunkSec: 480, // 单段上限 8 分钟
  maxRawChunkBytes: Math.floor(5.5 * 1024 * 1024), // 5.5MB 原始媒体红线
  downloadTimeoutMs: 35000, // 下载/分片子步硬超时（实测 B站 20m 360p 约 20~27s，35s 留足余量且 35+40=75s<90s）
  omniTimeoutMs: 40000, // 单次 Omni 请求硬超时
  totalTimeoutMs: 90000, // executeTool 总硬超时
};

export const MEDIA_URL_INLINE_RE =
  /https?:\/\/(?:(?:www\.|m\.)?(?:bilibili\.com\/(?:video|bangumi|audio)|b23\.tv\/|youtube\.com\/(?:watch|shorts)|youtu\.be\/|music\.youtube\.com\/|v\.douyin\.com\/|douyin\.com\/video\/)\S*|[^\s]+\.(?:mp4|webm|mkv|mov|mp3|m4a|wav|flac|ogg)(?:\?[^\s]*)?)/i;

const MEDIA_URL_RE = new RegExp(`^${MEDIA_URL_INLINE_RE.source}$`, 'i');

export function hasSupportedMediaUrl(text) {
  return MEDIA_URL_INLINE_RE.test(String(text || ''));
}

function expandEnvString(val) {
  if (typeof val !== 'string') return '';
  return val.replace(/\$\{([A-Za-z0-9_]+)\}/g, (_, name) => process.env[name] || '').trim();
}

function sha1Hex(str) {
  return crypto.createHash('sha1').update(String(str || '')).digest('hex');
}

export function formatClock(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

export function isSupportedMediaUrl(url) {
  const s = String(url || '').trim();
  return /^https?:\/\//i.test(s) && MEDIA_URL_RE.test(s);
}

/**
 * web_fetch 硬守卫：若模型把 B站/YouTube/抖音 等音视频链接误传给 web_fetch，
 * 0ms 拦截并引导改调 watch_video，避免只抓到网页标题却看不到画面和音频。
 */
export function buildWebFetchMediaRedirectGuard(url, { enableWatchVideo = true } = {}) {
  if (!enableWatchVideo || !isSupportedMediaUrl(url)) return null;
  return {
    ok: false,
    error:
      'web_fetch 只能抓图文网页，无法看到 B站/YouTube/抖音 等音视频的画面也听不到音频。请立即改调 watch_video({ url }) 同步看画面听音频（若是对方让你翻唱/点歌，则直接回复行内 [sing:歌名或链接]）。',
    suggestedTool: 'watch_video',
    url: String(url || '').trim(),
  };
}

/** 归一化缓存用 URL（去掉常见跟踪参数，让同链接双 Bot 命中同一缓存） */
export function normalizeMediaUrlForCache(rawUrl) {
  const s = String(rawUrl || '').trim();
  try {
    const u = new URL(s);
    for (const k of ['vd_source', 'spm_id_from', 'from_spmid', 'share_source', 'share_medium', 'si', 'feature']) {
      u.searchParams.delete(k);
    }
    return u.toString();
  } catch {
    return s;
  }
}

/** 纯函数：计算单次最多 2 段（16 分钟）的分片计划与续看起点 */
export function planVideoChunks({
  totalDurationSec,
  startSec = 0,
  maxDurationSec = WATCH_VIDEO_LIMITS.maxDurationSec,
  chunkSec = WATCH_VIDEO_LIMITS.chunkSec,
} = {}) {
  const total = Math.max(0, Number(totalDurationSec) || 0);
  const start = Math.max(0, Number(startSec) || 0);
  const cap = Math.max(60, Number(maxDurationSec) || WATCH_VIDEO_LIMITS.maxDurationSec);
  const step = Math.max(60, Math.min(480, Number(chunkSec) || WATCH_VIDEO_LIMITS.chunkSec));
  if (total <= 0 || start >= total) {
    return { chunks: [], windowEndSec: start, hasMore: false, nextStartSec: null };
  }
  const winEnd = Math.min(total, start + cap);
  const chunks = [];
  let cursor = start;
  let idx = 0;
  while (cursor < winEnd - 0.5 && idx < 2) {
    const end = Math.min(winEnd, cursor + step);
    chunks.push({
      chunkIndex: idx,
      startSec: Number(cursor.toFixed(1)),
      endSec: Number(end.toFixed(1)),
      startClock: formatClock(cursor),
      endClock: formatClock(end),
    });
    cursor = end;
    idx += 1;
  }
  const hasMore = total - winEnd > 3;
  return {
    chunks,
    windowEndSec: Number(winEnd.toFixed(1)),
    hasMore,
    nextStartSec: hasMore ? Math.round(winEnd) : null,
  };
}

function normalizeCharacterHints(raw) {
  if (!raw) return [];
  const arr = Array.isArray(raw) ? raw : [raw];
  return arr
    .map((x) => String(x || '').replace(/\s+/g, ' ').trim())
    .filter((s) => s.length >= 2)
    .slice(0, 6);
}

/** 构造发往 qwen3.8-omni-flash 的单段多模态消息（含音频 64kbps MP3 + 升序时间码关键帧 + 反脑补与角色外观细则） */
export function buildChunkOmniMessages({
  title = '',
  chunk,
  totalDurationSec = 0,
  focus = '',
  characterHints = [],
}) {
  const frames = Array.isArray(chunk?.frames) ? chunk.frames : [];
  const frameMapLines = frames.map((f, i) => `图${i + 1} = [${f.clock}]`).join('，');
  const rangeStr = `[${chunk.startClock} ~ ${chunk.endClock}]`;
  const totalStr = totalDurationSec > 0 ? formatClock(totalDurationSec) : '未知';
  const hints = normalizeCharacterHints(characterHints);
  const hintsBlock =
    hints.length > 0
      ? `\n已知角色外观参考（中性第三人称；仅当画面中的二次元/Q版/玩偶/Cosplay 角色与多条特征高度吻合时，在客观外貌描述后顺带标注「外貌疑似对应XX」；不吻合或普通真人/真动物时绝不强行认人）：\n` +
        hints.map((h) => `- ${h}`).join('\n') +
        '\n'
      : '';

  const promptText =
    `你正在帮助聊天角色观看/聆听一段媒体内容，请结合完整音轨与稀疏关键帧输出紧凑、准确的时间线观察笔记。\n` +
    `- 标题：${title || '未命名媒体'}（总时长 ${totalStr}，本段区间 ${rangeStr}）\n` +
    (frames.length > 0 ? `- 附图时间码映射（严格升序，画面左上角已烧录全局时间码）：${frameMapLines}\n` : '- 本段为纯音频，无视频画面。\n') +
    (focus ? `- 用户重点关注：${String(focus).slice(0, 120)}\n` : '') +
    `硬性要求：\n` +
    `1. 所有时间戳必须严格使用本段全局绝对时间码（即 ${rangeStr} 内的 [MM:SS]），禁止从 00:00 重新计时。\n` +
    `2. 稀疏截图仅作场景参考，别脑补未在画面或声音里出现的情节、字幕或歌词；若画面出现二次元/Q版/玩偶/Cosplay角色，客观写清发色、耳朵（猫耳/人耳）、发饰（如四角星）、瞳色、尾巴（毛绒猫尾/鲸鱼或鱼尾）与显著道具。\n` +
    `3. 如果是歌曲/音乐，重点听清唱腔、情绪、编曲配器、高潮点与听感亮点；如果是解说/吐槽/剧情视频，按时间线提炼核心观点、名场面与画面亮点。\n` +
    `4. 控制在 280~450 字内，直接输出分时间段的清晰笔记。` +
    hintsBlock;

  const content = [];
  if (chunk?.audioBase64) {
    content.push({
      type: 'input_audio',
      input_audio: {
        data: `data:audio/mp3;base64,${chunk.audioBase64}`,
        format: 'mp3',
      },
    });
  }
  for (const f of frames) {
    if (f.base64) {
      content.push({
        type: 'image_url',
        image_url: { url: `data:image/jpeg;base64,${f.base64}` },
      });
    }
  }
  content.push({ type: 'text', text: promptText });

  return [{ role: 'user', content }];
}

/**
 * 合并 1~2 段并发 Omni 结果（明确定义部分成功语义）：
 * - 全部成功：按时间顺序拼接；若总时长超出本轮窗口，标 truncated=true 与 next_start_sec=windowNextStartSec；
 * - 1 段成功 + 1 段失败/超时：返回成功段笔记 + 失败段说明 + truncated=true + next_start_sec 指向失败段起点；
 * - 全部失败：返回 { ok: false, error }。
 */
export function mergeChunkResults({
  chunks = [],
  results = [],
  totalDurationSec = 0,
  hasMoreAfterWindow = false,
  windowNextStartSec = null,
} = {}) {
  const succeeded = [];
  const failed = [];
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    const r = results[i] || { ok: false, error: 'missing result' };
    if (r.ok && String(r.notes || '').trim()) {
      succeeded.push({ chunk: c, notes: String(r.notes).trim(), latencyMs: r.latencyMs || 0 });
    } else {
      failed.push({ chunk: c, error: String(r.error || 'chunk failed') });
    }
  }

  if (succeeded.length === 0) {
    return {
      ok: false,
      partial: false,
      error: failed.map((f) => `[${f.chunk.startClock}~${f.chunk.endClock}] ${f.error}`).join('; ') || 'omni failed',
    };
  }

  const sections = succeeded.map(
    (s) => `【片段 ${s.chunk.startClock} ~ ${s.chunk.endClock}】\n${s.notes}`
  );

  if (failed.length > 0) {
    const firstFailed = failed[0].chunk;
    sections.push(
      `【片段 ${firstFailed.startClock} ~ ${firstFailed.endClock} 未完成】分析超时或失败（${failed[0].error}），可传 start_sec=${Math.round(firstFailed.startSec)} 接着看这一段。`
    );
    return {
      ok: true,
      partial: true,
      truncated: true,
      next_start_sec: Math.round(firstFailed.startSec),
      summary: sections.join('\n\n'),
      completedChunks: succeeded.length,
      failedChunks: failed.length,
      totalDurationSec,
    };
  }

  const truncated = Boolean(hasMoreAfterWindow && windowNextStartSec !== null);
  return {
    ok: true,
    partial: false,
    truncated,
    next_start_sec: truncated ? Math.round(Number(windowNextStartSec)) : null,
    summary: sections.join('\n\n'),
    completedChunks: succeeded.length,
    failedChunks: 0,
    totalDurationSec,
  };
}

function resolvePythonBin(customBin = '') {
  if (customBin && fs.existsSync(customBin)) return customBin;
  if (process.env.PYTHON_BIN && fs.existsSync(process.env.PYTHON_BIN)) return process.env.PYTHON_BIN;
  if (process.platform === 'win32' && fs.existsSync('D:\\Applio\\env\\Scripts\\python.exe')) {
    return 'D:\\Applio\\env\\Scripts\\python.exe';
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

function runPrepareScript({
  pythonBin,
  scriptPath,
  url,
  localFile,
  outDir,
  startSec,
  maxDurationSec,
  chunkSec,
  downloadTimeoutMs,
}) {
  return new Promise((resolve) => {
    const args = [
      scriptPath,
      '--out-dir',
      outDir,
      '--start-sec',
      String(Math.max(0, Number(startSec) || 0)),
      '--max-duration-sec',
      String(maxDurationSec),
      '--chunk-sec',
      String(chunkSec),
      '--download-timeout-sec',
      String(Math.max(5, Math.round(downloadTimeoutMs / 1000))),
    ];
    if (localFile) args.push('--local-file', localFile);
    else args.push('--url', url);

    execFile(
      pythonBin,
      args,
      {
        encoding: 'utf8',
        timeout: Math.max(5000, downloadTimeoutMs + 8000),
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      },
      (err, stdout, stderr) => {
        const lines = String(stdout || '')
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        for (let i = lines.length - 1; i >= 0; i--) {
          if (lines[i].startsWith('{') && lines[i].endsWith('}')) {
            try {
              resolve(JSON.parse(lines[i]));
              return;
            } catch {}
          }
        }
        resolve({
          ok: false,
          error: err?.killed
            ? `下载/抽帧超时 (${Math.round(downloadTimeoutMs / 1000)}s)`
            : err?.message || String(stderr || lines.slice(-2).join(' | ') || 'watch_video.py failed').slice(0, 280),
        });
      }
    );
  });
}

async function callDashScopeOmni({
  baseUrl,
  apiKey,
  model,
  messages,
  timeoutMs = WATCH_VIDEO_LIMITS.omniTimeoutMs,
  enableThinking = false,
  fetchImpl = fetch,
}) {
  const endpoint = `${String(baseUrl || DEFAULT_DASHSCOPE_BASE_URL).replace(/\/+$/, '')}/chat/completions`;
  const t0 = Date.now();
  const body = {
    model: model || DEFAULT_OMNI_MODEL,
    stream: false,
    modalities: ['text'],
    enable_thinking: Boolean(enableThinking),
    messages,
  };
  try {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Math.max(3000, timeoutMs)),
    });
    if (!res.ok) {
      const errTxt = (await res.text()).slice(0, 240);
      return { ok: false, error: `HTTP ${res.status}: ${errTxt}`, latencyMs: Date.now() - t0 };
    }
    const json = await res.json();
    const content = String(json?.choices?.[0]?.message?.content || '').trim();
    if (!content) {
      return { ok: false, error: 'empty omni response', latencyMs: Date.now() - t0 };
    }
    return {
      ok: true,
      notes: content,
      usage: json?.usage || null,
      latencyMs: Date.now() - t0,
    };
  } catch (err) {
    return {
      ok: false,
      error: err?.name === 'TimeoutError' ? `Omni 推理超时 (${Math.round(timeoutMs / 1000)}s)` : err?.message || String(err),
      latencyMs: Date.now() - t0,
    };
  }
}

function getCacheFile(cacheDir, key) {
  return path.join(cacheDir, `${sha1Hex(key)}.json`);
}

function readSharedCache(cacheDir, key, ttlMs) {
  const file = getCacheFile(cacheDir, key);
  try {
    if (!fs.existsSync(file)) return null;
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data || !data.ok || !data.summary) return null;
    if (ttlMs > 0 && Date.now() - Number(data.cachedAt || 0) > ttlMs) return null;
    return data;
  } catch {
    return null;
  }
}

function writeSharedCache(cacheDir, key, data) {
  try {
    writeJsonAtomic(getCacheFile(cacheDir, key), { ...data, cachedAt: Date.now() });
  } catch {}
}

/**
 * 同步看视频 / 听歌工具执行入口（供 tools.js case 'watch_video' 调用）
 */
export async function watchVideo({
  url = '',
  localFile = '',
  startSec = 0,
  focus = '',
  watchConfig = {},
  pythonBin = '',
  scriptPath = DEFAULT_SCRIPT_PATH,
  prepareFn = null,
  omniCallFn = null,
  fetchImpl = fetch,
  log = () => {},
} = {}) {
  const cleanUrl = String(url || '').trim();
  const cleanLocal = String(localFile || '').trim();
  if (!cleanUrl && !cleanLocal) {
    return { ok: false, error: '请提供有效的视频/音频链接（如 B站、YouTube 链接）。' };
  }
  if (cleanUrl && !/^https?:\/\//i.test(cleanUrl)) {
    return { ok: false, error: '链接必须以 http:// 或 https:// 开头。' };
  }

  const apiKey =
    expandEnvString(watchConfig.apiKey || '') ||
    process.env.DASHSCOPE_API_KEY ||
    '';
  if (!apiKey && !omniCallFn) {
    return { ok: false, error: '未配置 DASHSCOPE_API_KEY，无法调用 qwen3.8-omni-flash 观看视频。' };
  }

  const start = Math.max(0, Math.round(Number(startSec) || 0));
  const maxDurationSec = Math.max(60, Math.min(960, Number(watchConfig.maxDurationSec ?? WATCH_VIDEO_LIMITS.maxDurationSec)));
  const chunkSec = Math.max(60, Math.min(480, Number(watchConfig.chunkSec ?? WATCH_VIDEO_LIMITS.chunkSec)));
  const downloadTimeoutMs = Math.max(5000, Number(watchConfig.downloadTimeoutMs ?? WATCH_VIDEO_LIMITS.downloadTimeoutMs));
  const omniTimeoutMs = Math.max(5000, Number(watchConfig.omniTimeoutMs ?? WATCH_VIDEO_LIMITS.omniTimeoutMs));
  const totalTimeoutMs = Math.max(15000, Number(watchConfig.totalTimeoutMs ?? WATCH_VIDEO_LIMITS.totalTimeoutMs));
  const cacheDir = String(watchConfig.cacheDir || DEFAULT_CACHE_DIR);
  const cacheTtlMs = Number(watchConfig.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS);
  const baseUrl = expandEnvString(watchConfig.baseUrl || '') || DEFAULT_DASHSCOPE_BASE_URL;
  const model = String(watchConfig.model || DEFAULT_OMNI_MODEL).trim();

  const characterHints = normalizeCharacterHints(watchConfig.characterHints);
  const hintsSig = characterHints.length > 0 ? `|hints=${sha1Hex(characterHints.join('\n')).slice(0, 8)}` : '';
  const normKeyUrl = cleanLocal ? `local:${path.resolve(cleanLocal)}` : normalizeMediaUrlForCache(cleanUrl);
  const cacheKey = `${normKeyUrl}|start=${start}|max=${maxDurationSec}|focus=${String(focus || '').trim().slice(0, 60)}${hintsSig}`;
  const cached = readSharedCache(cacheDir, cacheKey, cacheTtlMs);
  if (cached) {
    log(`[watch_video] 命中双 Bot 共享缓存: ${cached.title || normKeyUrl} (start=${start}s)`);
    return { ...cached, fromCache: true };
  }

  const startedAt = Date.now();
  const remainingMs = () => Math.max(0, totalTimeoutMs - (Date.now() - startedAt));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soul-watch-vid-'));

  try {
    const dlBudget = Math.min(downloadTimeoutMs, remainingMs());
    if (dlBudget < 3000) return { ok: false, error: '工具总超时预算耗尽' };

    const prep = prepareFn
      ? await prepareFn({ url: cleanUrl, localFile: cleanLocal, outDir: tmpDir, startSec: start, maxDurationSec, chunkSec, downloadTimeoutMs: dlBudget })
      : await runPrepareScript({
          pythonBin: resolvePythonBin(pythonBin),
          scriptPath,
          url: cleanUrl,
          localFile: cleanLocal,
          outDir: tmpDir,
          startSec: start,
          maxDurationSec,
          chunkSec,
          downloadTimeoutMs: dlBudget,
        });

    if (!prep?.ok || !Array.isArray(prep.chunks) || prep.chunks.length === 0) {
      return { ok: false, error: prep?.error || '媒体下载或分片失败' };
    }

    const omniRem = remainingMs();
    if (omniRem < 3000) {
      return { ok: false, error: `下载耗时过长，已超出总超时 (${Math.round(totalTimeoutMs / 1000)}s)` };
    }

    // 1~2 段并发调用 qwen3.8-omni-flash（每段独立 40s 与剩余总预算取小）
    const perChunkTimeout = Math.min(omniTimeoutMs, omniRem);
    const chunkJobs = prep.chunks.map((c) => {
      const audioBase64 =
        c.audioBase64 !== undefined
          ? c.audioBase64
          : c.audioPath && fs.existsSync(c.audioPath)
            ? fs.readFileSync(c.audioPath).toString('base64')
            : '';
      const frames = (c.frames || []).map((f) => ({
        ...f,
        base64:
          f.base64 !== undefined
            ? f.base64
            : f.path && fs.existsSync(f.path)
              ? fs.readFileSync(f.path).toString('base64')
              : '',
      }));
      const messages = buildChunkOmniMessages({
        title: prep.title || '',
        chunk: { ...c, audioBase64, frames },
        totalDurationSec: prep.totalDurationSec || 0,
        focus,
        characterHints,
      });
      return omniCallFn
        ? omniCallFn({ chunk: c, messages, timeoutMs: perChunkTimeout })
        : callDashScopeOmni({
            baseUrl,
            apiKey,
            model,
            messages,
            timeoutMs: perChunkTimeout,
            enableThinking: watchConfig.enableThinking === true,
            fetchImpl,
          });
    });

    const omniResults = await Promise.all(chunkJobs);
    const merged = mergeChunkResults({
      chunks: prep.chunks,
      results: omniResults,
      totalDurationSec: prep.totalDurationSec || 0,
      hasMoreAfterWindow: Boolean(prep.hasMore),
      windowNextStartSec: prep.nextStartSec ?? null,
    });

    if (!merged.ok) {
      return { ok: false, error: merged.error };
    }

    const finalRes = {
      ok: true,
      fromCache: false,
      title: prep.title || '',
      uploader: prep.uploader || '',
      url: prep.webpageUrl || cleanUrl,
      totalDurationSec: prep.totalDurationSec || 0,
      windowStartSec: prep.windowStartSec ?? start,
      windowEndSec: prep.windowEndSec ?? 0,
      truncated: merged.truncated,
      partial: merged.partial,
      next_start_sec: merged.next_start_sec,
      summary: merged.summary,
      guidance: merged.truncated
        ? `已看完本轮区间（后续起点 next_start_sec=${merged.next_start_sec}）；请在自然吐槽/评价末尾顺口自然带半句，比如“先看了前面这部分，想接着看后面再喊我”。`
        : '已完整看完/听完该内容，请用人设自然口语聊感受，不要复述工具名或 JSON 字段。',
      stats: {
        downloadMs: prep.downloadMs || 0,
        totalMs: Date.now() - startedAt,
        chunkRawBytes: prep.chunks.map((c) => c.totalRawBytes || 0),
        chunkLatencyMs: omniResults.map((r) => r?.latencyMs || 0),
      },
    };

    // 仅完整非 partial 结果写双 Bot 共享原子缓存
    if (!merged.partial) {
      writeSharedCache(cacheDir, cacheKey, finalRes);
    }

    log(
      `[watch_video] 完成: "${finalRes.title.slice(0, 32)}" | 时长=${finalRes.totalDurationSec}s | 截断=${finalRes.truncated} | 耗时=${finalRes.stats.totalMs}ms`
    );
    return finalRes;
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
}
