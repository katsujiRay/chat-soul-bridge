/**
 * QQ 语音条免费听写引擎（src/voice-asr.js）
 *
 * 专用于人类发送的 QQ 语音条（同机 Bot 语音已由 tts.js 的 0ms 台词总线优先还原；已知 AI Bot 超窗回落也跳过 ASR）：
 *   1. 取音频：OneBot `get_record(file, out_format='mp3')` → 本地路径 → HTTP URL → `get_file`；
 *   2. 统一转码：复用 video.js 的 `resolveFfmpegBin()` 转为 16kHz 单声道 MP3；
 *   3. 免费听写：调用硅基流动 `FunAudioLLM/SenseVoiceSmall`（复用 `SILICONFLOW_API_KEY`，0 费用），
 *      按真实词表白名单解析情绪/事件标签（如 `<|HAPPY|><|Laughter|><|Cry|>`），未知 `<|...|>` 一律剥离；
 *   4. 长语音分段与非矛盾超时预算：超 60s 按 60s 切段（最多 120s），单段上限 12s、总预算 min(24s, 段数×12s)（默认封顶 20s）；
 *      若第 2 段超时保留第 1 段已转写结果并附注未听完，绝不阻塞消息流；
 *   5. 同机双 Bot 共享原子缓存：复用 `writeJsonAtomic`（tmp + rename），群里同一条语音两只 Bot 只转写一次。
 */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeJsonAtomic } from './memory.js';
import { probeVideoMeta, resolveFfmpegBin } from './video.js';

const DEFAULT_CACHE_DIR = path.join(os.tmpdir(), 'chat-soul-bridge-voice-asr-cache');
const DEFAULT_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_BYTES = 15 * 1024 * 1024;

// SenseVoiceSmall 官方真实标签白名单（未知 <|...|> 一律丢弃，绝不编造不存在的标签）
const SENSEVOICE_EMOTION_MAP = {
  HAPPY: '开心',
  SAD: '难过',
  ANGRY: '生气',
  FEARFUL: '害怕',
  DISGUSTED: '嫌弃',
  SURPRISED: '惊讶',
};

const SENSEVOICE_EVENT_MAP = {
  Laughter: '笑声',
  Cry: '哭泣',
  Applause: '掌声',
  BGM: '背景音乐',
  Sneeze: '打喷嚏',
  Breath: '喘气',
  Cough: '咳嗽',
};

function expandEnvString(val) {
  if (typeof val !== 'string') return '';
  return val.replace(/\$\{([A-Za-z0-9_]+)\}/g, (_, name) => process.env[name] || '').trim();
}

function execFileAsync(bin, args, { timeoutMs = 12000 } = {}) {
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      { timeout: Math.max(1000, timeoutMs), windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          code: err?.code ?? 0,
          error: err ? err.message : '',
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
        });
      }
    );
  });
}

function sha1Hex(input) {
  return crypto.createHash('sha1').update(input).digest('hex');
}

/**
 * 解析 SenseVoiceSmall 原始输出，提取白名单情绪与事件标签，丢弃中性/语言/未知 `<|...|>` 标签。
 * 返回 { text, tags, formatted }。
 */
export function parseSenseVoiceResult(raw, maxChars = 600) {
  const src = String(raw || '');
  const matchedTags = [];
  const seen = new Set();

  for (const m of src.matchAll(/<\|([^|<>]+)\|>/g)) {
    const token = String(m[1] || '').trim();
    const label = SENSEVOICE_EMOTION_MAP[token] || SENSEVOICE_EVENT_MAP[token] || '';
    if (label && !seen.has(label)) {
      seen.add(label);
      matchedTags.push(label);
    }
  }

  let text = src
    .replace(/<\|[^|<>]+\|>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const cap = Math.max(80, Math.min(1500, Number(maxChars) || 600));
  if (text.length > cap) {
    text = `${text.slice(0, cap - 1).trim()}…`;
  }

  if (!text) {
    return { text: '', tags: matchedTags, formatted: '' };
  }
  const formatted =
    matchedTags.length > 0 ? `[语音(语气: ${matchedTags.join('/')})] ${text}` : `[语音] ${text}`;
  return { text, tags: matchedTags, formatted };
}

/** 判断该发送者是否为已知 AI Bot（含自己），若是则跳过语音条 ASR 避免给同机过期 TTS 跑转写 */
export function shouldSkipVoiceAsrForSender({ senderId = '', selfId = '', speaker = null } = {}) {
  const sid = String(senderId || '').trim();
  const me = String(selfId || '').trim();
  if (sid && me && sid === me) return true;
  if (speaker?.isAiBot === true) return true;
  if (speaker?.role === 'known' && /(ai|bot|机器人)/i.test(String(speaker.tag || ''))) return true;
  return false;
}

function getCacheFilePath(cacheDir, key) {
  const safe = sha1Hex(String(key || ''));
  return path.join(cacheDir, `${safe}.json`);
}

function readVoiceCache(cacheDir, key, ttlMs = DEFAULT_CACHE_TTL_MS) {
  if (!cacheDir || !key) return null;
  const file = getCacheFilePath(cacheDir, key);
  try {
    if (!fs.existsSync(file)) return null;
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data || typeof data !== 'object' || !data.text) return null;
    const age = Date.now() - Number(data.cachedAt || 0);
    if (ttlMs > 0 && age > ttlMs) return null;
    return data;
  } catch {
    return null;
  }
}

function writeVoiceCache(cacheDir, keys, record) {
  if (!cacheDir || !record || !record.text) return;
  const payload = { ...record, cachedAt: Date.now() };
  for (const k of keys) {
    if (!k) continue;
    try {
      writeJsonAtomic(getCacheFilePath(cacheDir, k), payload);
    } catch {}
  }
}

/** 获取 QQ 语音条二进制并落盘到临时目录（OneBot get_record(mp3) → 本地路径 → HTTP URL → get_file） */
async function materializeVoiceFile(
  recordItem,
  tmpDir,
  { sendOneBot = null, maxBytes = DEFAULT_MAX_BYTES, timeoutMs = 8000, fetchImpl = fetch, log = () => {} } = {}
) {
  const outPath = path.join(tmpDir, 'input_voice.bin');
  const dlTimeout = Math.max(1500, Math.min(10000, Number(timeoutMs) || 8000));

  // 1. 优先通过 OneBot get_record(out_format='mp3') 原生解 silk/amr 为 mp3
  if (typeof sendOneBot === 'function' && recordItem?.file) {
    try {
      const res = await Promise.race([
        sendOneBot('get_record', { file: recordItem.file, out_format: 'mp3' }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('get_record timeout')), dlTimeout)),
      ]);
      const d = res?.data || res || {};
      const candPath = String(d.file || d.path || '').replace(/^file:\/\/\//i, '').trim();
      if (candPath && !/^https?:\/\//i.test(candPath) && fs.existsSync(candPath)) {
        const st = fs.statSync(candPath);
        if (st.isFile() && st.size > 0 && st.size <= maxBytes) return candPath;
      }
      if (d.base64) {
        const buf = Buffer.from(String(d.base64), 'base64');
        if (buf.length > 0 && buf.length <= maxBytes) {
          fs.writeFileSync(outPath, buf);
          return outPath;
        }
      }
      if (d.url && /^https?:\/\//i.test(d.url)) {
        const dl = await fetchImpl(d.url, { signal: AbortSignal.timeout(dlTimeout) });
        if (dl.ok) {
          const buf = Buffer.from(await dl.arrayBuffer());
          if (buf.length > 0 && buf.length <= maxBytes) {
            fs.writeFileSync(outPath, buf);
            return outPath;
          }
        }
      }
    } catch (err) {
      log('[voice-asr] get_record 失败，尝试回退路径/URL:', err?.message || err);
    }
  }

  // 2. 本地路径直接读取
  for (const cand of [recordItem?.path, recordItem?.file]) {
    if (typeof cand === 'string' && cand.trim() && !/^https?:\/\//i.test(cand)) {
      const cleanPath = cand.replace(/^file:\/\/\//i, '').trim();
      if (fs.existsSync(cleanPath)) {
        const st = fs.statSync(cleanPath);
        if (st.isFile() && st.size > 0 && st.size <= maxBytes) return cleanPath;
      }
    }
  }

  // 3. HTTP URL 或 get_file 回退
  let downloadUrl = String(recordItem?.url || '').trim();
  if (!downloadUrl && typeof recordItem?.file === 'string' && /^https?:\/\//i.test(recordItem.file)) {
    downloadUrl = recordItem.file.trim();
  }
  if (!downloadUrl && typeof sendOneBot === 'function' && recordItem?.file) {
    try {
      const res = await Promise.race([
        sendOneBot('get_file', { file: recordItem.file }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('get_file timeout')), dlTimeout)),
      ]);
      const d = res?.data || res || {};
      const f = String(d.file || '').replace(/^file:\/\/\//i, '').trim();
      if (f && fs.existsSync(f)) {
        const st = fs.statSync(f);
        if (st.isFile() && st.size > 0 && st.size <= maxBytes) return f;
      }
      if (d.url && /^https?:\/\//i.test(d.url)) downloadUrl = d.url;
      else if (d.base64) {
        const buf = Buffer.from(String(d.base64), 'base64');
        if (buf.length > 0 && buf.length <= maxBytes) {
          fs.writeFileSync(outPath, buf);
          return outPath;
        }
      }
    } catch {}
  }

  if (!downloadUrl || !/^https?:\/\//i.test(downloadUrl)) return '';
  try {
    const res = await fetchImpl(downloadUrl, { signal: AbortSignal.timeout(dlTimeout) });
    if (!res.ok) return '';
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0 || buf.length > maxBytes) return '';
    fs.writeFileSync(outPath, buf);
    return outPath;
  } catch (err) {
    log('[voice-asr] 下载语音失败:', err?.message || err);
    return '';
  }
}

/** 调用 OpenAI 兼容 /audio/transcriptions（默认硅基流动免费 FunAudioLLM/SenseVoiceSmall） */
async function callSenseVoiceApi(
  audioBuf,
  { asrConfig = {}, timeoutMs = 12000, fetchImpl = fetch } = {}
) {
  const apiKey = expandEnvString(asrConfig.apiKey || '') || process.env.SILICONFLOW_API_KEY || '';
  if (!apiKey) return { ok: false, error: 'missing_api_key' };
  const baseUrl = (expandEnvString(asrConfig.baseUrl || '') || 'https://api.siliconflow.cn/v1').replace(/\/$/, '');
  const endpoint = baseUrl.endsWith('/audio/transcriptions') ? baseUrl : `${baseUrl}/audio/transcriptions`;
  const model = String(asrConfig.model || 'FunAudioLLM/SenseVoiceSmall').trim();

  const form = new FormData();
  form.append('model', model);
  form.append('file', new Blob([audioBuf], { type: 'audio/mpeg' }), 'voice.mp3');

  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
    signal: AbortSignal.timeout(Math.max(1000, timeoutMs)),
  });
  if (!res.ok) {
    const body = (await res.text()).slice(0, 180);
    return { ok: false, error: `HTTP ${res.status}: ${body}` };
  }
  const json = await res.json();
  return { ok: true, rawText: String(json?.text || '') };
}

/**
 * 语音条听写主入口：
 * - 命中双 Bot 共享缓存直接 0ms 返回；
 * - 支持 <=60s 单段与 >60s 两段切分（最多 120s），单段超时 12s、总预算 min(24s, 段数×12s)（可配置，默认 20s）；
 * - 第 2 段超时时保留第 1 段结果并标注未听完；全失败返回 { ok: false }，上层平滑回退 `[语音消息]`。
 */
export async function transcribeIncomingVoice(
  recordItem,
  {
    videoConfig = {},
    voiceAsrConfig = {},
    sendOneBot = null,
    fetchImpl = fetch,
    ffmpegBin: customFfmpeg = '',
    transcribeChunkFn = null,
    log = () => {},
  } = {}
) {
  const asrConfig = { ...(videoConfig?.asr || {}), ...(voiceAsrConfig || {}) };
  if (asrConfig.enabled === false || voiceAsrConfig?.enabled === false) {
    return { ok: false, skipped: true, reason: 'disabled' };
  }
  if (!transcribeChunkFn) {
    const apiKey = expandEnvString(asrConfig.apiKey || '') || process.env.SILICONFLOW_API_KEY || '';
    if (!apiKey) return { ok: false, skipped: true, reason: 'missing_api_key' };
  }

  const cacheDir = String(voiceAsrConfig?.cacheDir || DEFAULT_CACHE_DIR);
  const cacheTtlMs = Number(voiceAsrConfig?.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS);
  const itemKey = recordItem?.file
    ? `file:${String(recordItem.file).trim()}`
    : recordItem?.url
      ? `url:${String(recordItem.url).trim()}`
      : '';

  // 1. 先按 file/url 查双 Bot 共享缓存（0ms）
  if (itemKey) {
    const hit = readVoiceCache(cacheDir, itemKey, cacheTtlMs);
    if (hit) {
      return { ok: true, fromCache: true, ...hit };
    }
  }

  const segmentSec = Math.max(15, Math.min(60, Number(voiceAsrConfig?.segmentSec ?? 60)));
  const maxAudioSec = Math.max(segmentSec, Math.min(180, Number(voiceAsrConfig?.maxAudioSec ?? asrConfig.maxAudioSec ?? 120)));
  const perSegTimeoutMs = Math.max(1500, Number(voiceAsrConfig?.perSegmentTimeoutMs ?? 12000));
  const maxTotalBudgetMs = Math.max(perSegTimeoutMs, Number(voiceAsrConfig?.totalTimeoutMs ?? 20000));
  const startedAt = Date.now();
  const remainingMs = (cap = maxTotalBudgetMs) => Math.max(0, cap - (Date.now() - startedAt));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soul-voice-asr-'));
  try {
    const dlRem = remainingMs(perSegTimeoutMs);
    if (dlRem < 500) return { ok: false, error: 'timeout_before_download' };
    const localPath = await materializeVoiceFile(recordItem, tmpDir, {
      sendOneBot,
      maxBytes: DEFAULT_MAX_BYTES,
      timeoutMs: Math.min(8000, dlRem),
      fetchImpl,
      log,
    });
    if (!localPath) return { ok: false, error: 'materialize_failed' };

    // 按内容 SHA-1 再查一次双 Bot 共享缓存（不同群/不同 file 名但同一语音字节）
    const rawBytes = fs.readFileSync(localPath);
    const hashKey = `sha1:${sha1Hex(rawBytes)}`;
    const hashHit = readVoiceCache(cacheDir, hashKey, cacheTtlMs);
    if (hashHit) {
      if (itemKey) writeVoiceCache(cacheDir, [itemKey], hashHit);
      return { ok: true, fromCache: true, ...hashHit };
    }

    const ffmpegBin =
      customFfmpeg === null ? '' : customFfmpeg || resolveFfmpegBin(videoConfig?.ffmpegPath || '');
    let durationSec = 0;
    if (ffmpegBin) {
      try {
        const meta = await probeVideoMeta(ffmpegBin, localPath);
        durationSec = Number(meta?.durationSec || 0);
      } catch {}
    }

    const truncatedByCap = durationSec > maxAudioSec + 0.5;
    const effDuration = durationSec > 0 ? Math.min(durationSec, maxAudioSec) : segmentSec;
    const numChunks = durationSec > segmentSec + 0.5 ? Math.ceil(effDuration / segmentSec) : 1;
    const effectiveTotalBudget = Math.min(maxTotalBudgetMs, numChunks * perSegTimeoutMs);

    const chunkTexts = [];
    const mergedTags = [];
    const seenTags = new Set();
    let partialTimeout = false;

    for (let idx = 0; idx < numChunks; idx++) {
      const rem = remainingMs(effectiveTotalBudget);
      if (rem < 800) {
        if (chunkTexts.length > 0) partialTimeout = true;
        break;
      }

      let chunkBuf = rawBytes;
      if (ffmpegBin) {
        const segOut = path.join(tmpDir, `seg_${idx}.mp3`);
        const segStart = idx * segmentSec;
        const segLen = Math.min(segmentSec, Math.max(1, effDuration - segStart));
        const ffArgs = [
          '-y',
          '-hide_banner',
          '-loglevel',
          'error',
          ...(idx > 0 ? ['-ss', String(segStart)] : []),
          '-i',
          localPath,
          '-t',
          String(segLen),
          '-vn',
          '-ac',
          '1',
          '-ar',
          '16000',
          '-b:a',
          '32k',
          segOut,
        ];
        const tr = await execFileAsync(ffmpegBin, ffArgs, { timeoutMs: Math.min(perSegTimeoutMs, rem) });
        if (tr.ok && fs.existsSync(segOut) && fs.statSync(segOut).size > 128) {
          chunkBuf = fs.readFileSync(segOut);
        } else if (idx > 0) {
          if (chunkTexts.length > 0) partialTimeout = true;
          break;
        }
      }

      const apiRem = remainingMs(effectiveTotalBudget);
      if (apiRem < 600) {
        if (chunkTexts.length > 0) partialTimeout = true;
        break;
      }
      const segTimeout = Math.min(perSegTimeoutMs, apiRem);
      let apiRes;
      try {
        apiRes = transcribeChunkFn
          ? await transcribeChunkFn({ chunkIndex: idx, totalChunks: numChunks, buffer: chunkBuf, timeoutMs: segTimeout })
          : await callSenseVoiceApi(chunkBuf, { asrConfig, timeoutMs: segTimeout, fetchImpl });
      } catch (err) {
        apiRes = { ok: false, error: err?.message || String(err) };
      }

      if (!apiRes?.ok) {
        log(`[voice-asr] 第 ${idx + 1}/${numChunks} 段转写失败:`, apiRes?.error || 'unknown');
        if (chunkTexts.length > 0) {
          partialTimeout = true;
          break;
        }
        return { ok: false, error: apiRes?.error || 'asr_failed' };
      }

      const parsed = parseSenseVoiceResult(apiRes.rawText || '');
      if (parsed.text) chunkTexts.push(parsed.text);
      for (const t of parsed.tags) {
        if (!seenTags.has(t)) {
          seenTags.add(t);
          mergedTags.push(t);
        }
      }
    }

    let combined = chunkTexts.join(' ').trim();
    if (!combined) {
      return { ok: false, error: 'empty_transcript' };
    }

    const suffixNotes = [];
    if (partialTimeout) suffixNotes.push('语音较长，后半段转写超时未听完');
    else if (truncatedByCap) suffixNotes.push(`语音较长，仅听取前 ${maxAudioSec} 秒`);
    if (suffixNotes.length > 0) {
      combined = `${combined}（${suffixNotes.join('；')}）`;
    }

    const formatted =
      mergedTags.length > 0 ? `[语音(语气: ${mergedTags.join('/')})] ${combined}` : `[语音] ${combined}`;

    const result = {
      text: combined,
      tags: mergedTags,
      formatted,
      durationSec: Number(durationSec.toFixed(1)),
      chunks: numChunks,
      partial: partialTimeout,
      truncated: truncatedByCap,
    };

    // 仅完整结果写共享原子缓存（partial 超时不固化为完整缓存，避免污染后续重试）
    if (!partialTimeout) {
      writeVoiceCache(cacheDir, [itemKey, hashKey].filter(Boolean), result);
    }

    return { ok: true, fromCache: false, ...result };
  } catch (err) {
    log('[voice-asr] 语音条听写异常（已降级）:', err?.message || err);
    return { ok: false, error: err?.message || String(err) };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
}
