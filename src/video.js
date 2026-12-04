/**
 * 聊天短视频理解引擎（src/video.js）
 *
 * 工作流（全多模态模型通用，兼容 DeepSeek / Gemini / Claude / GPT / Antigravity）：
 *   1. 下载或读取 OneBot v11 `video` 消息段（支持本地路径 / HTTP URL / OneBot get_file 回退，体积上限默认 30MB）；
 *   2. 自动探测 ffmpeg（支持 config.video.ffmpegPath / FFMPEG_BIN / 系统 PATH / winget / Python imageio-ffmpeg）；
 *   3. 用 ffmpeg 解析视频时长与音轨，均匀抽取关键帧并拼成一张高清分镜网格图（2×2 或 3×3 JPEG），同时标注每格时间戳；
 *   4. 若视频含音轨且开启 ASR，用 ffmpeg 抽取轻量 16kHz 单声道 MP3 音轨，调用硅基流动免费语音识别模型
 *      `FunAudioLLM/SenseVoiceSmall`（复用 SILICONFLOW_API_KEY，0 成本）转写人声字幕；
 *   5. 返回 { images: [storyboardImage], note: '【收到一条短视频...】', transcript, durationSec }，
 *      由上层直接随消息送给大模型，让角色既看得见画面又听得清台词。
 */
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let cachedFfmpegBin = null;

function expandEnvString(val) {
  if (typeof val !== 'string') return '';
  return val.replace(/\$\{([A-Za-z0-9_]+)\}/g, (_, name) => process.env[name] || '').trim();
}

function execFileAsync(bin, args, { timeoutMs = 45000 } = {}) {
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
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

function testExecutable(bin) {
  if (!bin) return false;
  try {
    execFileSync(bin, ['-version'], { stdio: 'ignore', timeout: 4000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

/** 自动探测可用的 ffmpeg 可执行文件路径（结果内存缓存） */
export function resolveFfmpegBin(customPath = '') {
  const custom = expandEnvString(customPath || '');
  if (custom && testExecutable(custom)) return custom;
  if (cachedFfmpegBin && testExecutable(cachedFfmpegBin)) return cachedFfmpegBin;

  const candidates = [
    process.env.FFMPEG_BIN,
    process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg',
  ].filter(Boolean);

  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || '';
    if (localApp) {
      candidates.push(path.join(localApp, 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe'));
    }
    candidates.push(
      'C:\\ffmpeg\\bin\\ffmpeg.exe',
      'C:\\ProgramData\\chocolatey\\bin\\ffmpeg.exe'
    );
  }

  for (const cand of candidates) {
    if (testExecutable(cand)) {
      cachedFfmpegBin = cand;
      return cand;
    }
  }

  // 回退探测 Python imageio-ffmpeg 自带的便携静态 ffmpeg（跨平台免配 PATH）
  for (const pyBin of process.platform === 'win32' ? ['python', 'py', 'python3'] : ['python3', 'python']) {
    try {
      const out = execFileSync(pyBin, ['-c', 'import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())'], {
        encoding: 'utf8',
        timeout: 4000,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      }).trim();
      if (out && fs.existsSync(out) && testExecutable(out)) {
        cachedFfmpegBin = out;
        return out;
      }
    } catch {}
  }

  return '';
}

function formatSecClock(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

/** 用 ffmpeg -i 解析视频时长、分辨率与是否包含音轨（零依赖 ffprobe） */
export async function probeVideoMeta(ffmpegBin, filePath) {
  const res = await execFileAsync(ffmpegBin, ['-hide_banner', '-i', filePath], { timeoutMs: 12000 });
  const info = `${res.stderr}\n${res.stdout}`;

  let durationSec = 0;
  const durMatch = info.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/i);
  if (durMatch) {
    durationSec =
      Number(durMatch[1]) * 3600 + Number(durMatch[2]) * 60 + Number(durMatch[3]);
  }

  let width = 0;
  let height = 0;
  const dimMatch = info.match(/Stream\s+#\d+:\d+[^\n]*Video:[^\n]*?(\d{2,5})x(\d{2,5})/i);
  if (dimMatch) {
    width = Number(dimMatch[1]) || 0;
    height = Number(dimMatch[2]) || 0;
  }

  const hasAudio = /Stream\s+#\d+:\d+[^\n]*Audio:/i.test(info);
  return { durationSec, width, height, hasAudio };
}

/** 清理 SenseVoice 返回文本里的语言/情绪元标签（如 <|zh|><|NEUTRAL|><|Speech|>） */
export function cleanAsrTranscript(raw, maxChars = 600) {
  let s = String(raw || '')
    .replace(/<\|[^|<>]+\|>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const cap = Math.max(100, Math.min(1500, Number(maxChars) || 600));
  if (s.length > cap) {
    s = `${s.slice(0, cap - 1).trim()}…`;
  }
  return s;
}

/** 调用 OpenAI 兼容 /audio/transcriptions（默认硅基流动免费 FunAudioLLM/SenseVoiceSmall）转写音轨 */
async function transcribeAudioFile(audioPath, asrConfig = {}, log = () => {}) {
  if (asrConfig?.enabled === false) return '';
  const apiKey =
    expandEnvString(asrConfig.apiKey || '') ||
    process.env.SILICONFLOW_API_KEY ||
    '';
  if (!apiKey) return '';

  const baseUrl = (expandEnvString(asrConfig.baseUrl || '') || 'https://api.siliconflow.cn/v1').replace(/\/$/, '');
  const endpoint = baseUrl.endsWith('/audio/transcriptions') ? baseUrl : `${baseUrl}/audio/transcriptions`;
  const model = String(asrConfig.model || 'FunAudioLLM/SenseVoiceSmall').trim();
  const timeoutMs = Math.max(8000, Number(asrConfig.timeoutMs ?? 30000));

  try {
    const buf = fs.readFileSync(audioPath);
    if (buf.length < 512) return '';
    const form = new FormData();
    form.append('model', model);
    form.append('file', new Blob([buf], { type: 'audio/mpeg' }), 'audio.mp3');

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      log(`[video] 语音转写失败 HTTP ${res.status}: ${(await res.text()).slice(0, 180)}`);
      return '';
    }
    const json = await res.json();
    return cleanAsrTranscript(json?.text || '');
  } catch (err) {
    log('[video] 语音转写异常（已跳过字幕仅保留分镜画面）:', err?.message || err);
    return '';
  }
}

/** 获取视频二进制并落盘到临时目录（依次尝试本地路径 -> HTTP URL -> OneBot get_file） */
async function materializeVideoFile(videoItem, tmpDir, { sendOneBot = null, maxBytes = 31457280, log = () => {} } = {}) {
  const outPath = path.join(tmpDir, 'input.mp4');

  for (const cand of [videoItem?.path, videoItem?.file]) {
    if (typeof cand === 'string' && cand.trim() && !/^https?:\/\//i.test(cand)) {
      const cleanPath = cand.replace(/^file:\/\/\//i, '').trim();
      if (fs.existsSync(cleanPath)) {
        const stat = fs.statSync(cleanPath);
        if (stat.isFile() && stat.size > 0 && stat.size <= maxBytes) {
          return cleanPath;
        }
      }
    }
  }

  let downloadUrl = String(videoItem?.url || '').trim();
  if (!downloadUrl && typeof videoItem?.file === 'string' && /^https?:\/\//i.test(videoItem.file)) {
    downloadUrl = videoItem.file.trim();
  }

  if (!downloadUrl && typeof sendOneBot === 'function' && videoItem?.file) {
    try {
      const res = await sendOneBot('get_file', { file: videoItem.file });
      const d = res?.data || {};
      if (d.file && fs.existsSync(d.file)) {
        const stat = fs.statSync(d.file);
        if (stat.isFile() && stat.size > 0 && stat.size <= maxBytes) return d.file;
      }
      if (d.url && /^https?:\/\//i.test(d.url)) {
        downloadUrl = d.url;
      } else if (d.base64) {
        const buf = Buffer.from(d.base64, 'base64');
        if (buf.length > 0 && buf.length <= maxBytes) {
          fs.writeFileSync(outPath, buf);
          return outPath;
        }
      }
    } catch (err) {
      log('[video] get_file 获取视频路径失败:', err?.message || err);
    }
  }

  if (!downloadUrl || !/^https?:\/\//i.test(downloadUrl)) {
    return '';
  }

  try {
    const res = await fetch(downloadUrl, { signal: AbortSignal.timeout(30000) });
    if (!res.ok) {
      log(`[video] 下载视频失败 HTTP ${res.status}`);
      return '';
    }
    const lenHdr = Number(res.headers.get('content-length') || 0);
    if (lenHdr > maxBytes) {
      log(`[video] 视频体积 ${(lenHdr / 1048576).toFixed(1)}MB 超出上限 ${(maxBytes / 1048576).toFixed(0)}MB，已跳过`);
      return '';
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0 || buf.length > maxBytes) {
      log(`[video] 视频体积异常 (${buf.length} bytes)，已跳过`);
      return '';
    }
    fs.writeFileSync(outPath, buf);
    return outPath;
  } catch (err) {
    log('[video] 下载视频异常:', err?.message || err);
    return '';
  }
}

/**
 * 核心处理入口：把单条聊天短视频转成「高清关键帧分镜图 + 人声转写字幕」
 */
export async function analyzeVideoFile(
  videoPath,
  { videoConfig = {}, log = () => {} } = {}
) {
  const ffmpegBin = resolveFfmpegBin(videoConfig?.ffmpegPath || '');
  if (!ffmpegBin) {
    return {
      ok: false,
      error: '未找到 ffmpeg（请安装 ffmpeg 或运行 pip install imageio-ffmpeg）',
    };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soul-video-work-'));
  try {
    const meta = await probeVideoMeta(ffmpegBin, videoPath);
    const maxDurationSec = Math.max(15, Number(videoConfig?.maxDurationSec ?? 180));
    const effDur = meta.durationSec > 0 ? Math.min(meta.durationSec, maxDurationSec) : 10;

    const cols = effDur <= 6 ? 2 : Math.max(2, Math.min(4, Number(videoConfig?.gridCols ?? 3)));
    const rows = effDur <= 6 ? 2 : Math.max(2, Math.min(4, Number(videoConfig?.gridRows ?? 3)));
    const totalFrames = cols * rows;
    const frameWidth = Math.max(240, Math.min(640, Number(videoConfig?.frameWidth ?? 420)));

    let cellHeight = Math.round(frameWidth * 0.75);
    if (meta.width > 0 && meta.height > 0) {
      const ratio = Math.max(0.56, Math.min(1.78, meta.height / meta.width));
      cellHeight = Math.round((frameWidth * ratio) / 2) * 2;
    }

    const fpsVal = (totalFrames / Math.max(0.8, effDur)).toFixed(4);
    const storyboardPath = path.join(tmpDir, 'storyboard.jpg');
    const vf = `fps=${fpsVal},scale=${frameWidth}:${cellHeight}:force_original_aspect_ratio=decrease,pad=${frameWidth}:${cellHeight}:(ow-iw)/2:(oh-ih)/2:color=0x18181c,tile=${cols}x${rows}:padding=6:margin=6:color=0x18181c`;

    const storyboardTask = execFileAsync(
      ffmpegBin,
      ['-y', '-hide_banner', '-loglevel', 'error', '-t', String(effDur), '-i', videoPath, '-vf', vf, '-frames:v', '1', '-q:v', '3', storyboardPath],
      { timeoutMs: 45000 }
    );

    const audioPath = path.join(tmpDir, 'audio.mp3');
    const maxAudioSec = Math.max(10, Math.min(180, Number(videoConfig?.asr?.maxAudioSec ?? 120)));
    const wantAsr = meta.hasAudio && videoConfig?.asr?.enabled !== false;
    const audioTask = wantAsr
      ? execFileAsync(
          ffmpegBin,
          ['-y', '-hide_banner', '-loglevel', 'error', '-i', videoPath, '-t', String(Math.min(effDur, maxAudioSec)), '-vn', '-ac', '1', '-ar', '16000', '-b:a', '32k', audioPath],
          { timeoutMs: 30000 }
        )
      : Promise.resolve({ ok: false });

    const [sbRes, audRes] = await Promise.all([storyboardTask, audioTask]);
    if (!sbRes.ok || !fs.existsSync(storyboardPath) || fs.statSync(storyboardPath).size === 0) {
      return { ok: false, error: `ffmpeg 抽帧分镜失败: ${sbRes.error || sbRes.stderr.slice(0, 160)}` };
    }

    const sbBase64 = fs.readFileSync(storyboardPath).toString('base64');
    let transcript = '';
    if (audRes.ok && fs.existsSync(audioPath) && fs.statSync(audioPath).size > 512) {
      transcript = await transcribeAudioFile(audioPath, videoConfig?.asr, log);
    }

    const stamps = [];
    for (let i = 0; i < totalFrames; i++) {
      const t = ((i + 0.5) * effDur) / totalFrames;
      stamps.push(formatSecClock(t));
    }
    const durText = meta.durationSec > 0 ? `${meta.durationSec.toFixed(1)} 秒` : '未知时长';
    const truncateHint =
      meta.durationSec > maxDurationSec ? `（视频较长，已截取前 ${maxDurationSec} 秒关键帧）` : '';
    const asrText = transcript
      ? `\n视频语音转写字幕：「${transcript}」`
      : meta.hasAudio
        ? '\n（视频无明显人声对白或仅有背景音乐）'
        : '\n（视频无音轨）';

    const note =
      `【短视频解析（时长 ${durText}${truncateHint}）：附图为 ${cols}×${rows} 均匀关键帧分镜图，按从左到右、从上到下顺序分别对应 ${stamps.join(' / ')}】${asrText}`;

    return {
      ok: true,
      image: { data: sbBase64, mimeType: 'image/jpeg' },
      note,
      transcript,
      durationSec: meta.durationSec,
      grid: `${cols}x${rows}`,
    };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
}

/**
 * 处理消息里的全部短视频段（单条消息最多处理 1 条视频防超时），返回合并后的分镜图数组与说明文字
 */
export async function processIncomingVideos(
  videoItems = [],
  { videoConfig = {}, sendOneBot = null, log = () => {} } = {}
) {
  if (!Array.isArray(videoItems) || videoItems.length === 0) {
    return { images: [], notes: [], transcripts: [] };
  }
  if (videoConfig?.enabled === false) {
    return { images: [], notes: ['（收到了一条短视频，当前未启用视频解析功能）'], transcripts: [] };
  }

  const maxBytes = Math.max(1048576, Number(videoConfig?.maxVideoBytes ?? 31457280));
  const images = [];
  const notes = [];
  const transcripts = [];

  for (const item of videoItems.slice(0, 1)) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soul-video-dl-'));
    try {
      const localPath = await materializeVideoFile(item, tmpDir, { sendOneBot, maxBytes, log });
      if (!localPath) {
        notes.push('（收到一条短视频，但未能获取到可下载的视频文件）');
        continue;
      }
      const res = await analyzeVideoFile(localPath, { videoConfig, log });
      if (res.ok && res.image) {
        images.push(res.image);
        notes.push(res.note);
        if (res.transcript) transcripts.push(res.transcript);
        log(
          `[video] 解析短视频成功: 时长 ${res.durationSec ? res.durationSec.toFixed(1) : '?'}s | 分镜 ${res.grid} | 字幕 ${res.transcript ? `${res.transcript.length}字` : '无'}`
        );
      } else {
        log('[video] 短视频解析失败:', res.error);
        notes.push(`（收到一条短视频，但解析失败：${res.error || '未知错误'}）`);
      }
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {}
    }
  }

  return { images, notes, transcripts };
}
