/**
 * 自主点歌翻唱引擎（src/sing.js）
 *
 * 设计原则（不卡聊、护显卡、防伪造、多 Bot 共享曲库缓存）：
 *   1. 零工具行内标签 `[sing:歌名或BV号]`（可选参数 `|start=0:42|dur=35|pitch=+12`）：
 *      - 模型先正常发送文字回复（如「等我半分钟开个嗓~」），后台异步执行拉曲/拆轨/RVC换声/混音并发送 QQ 语音条；
 *      - 仅在用户主动点歌/提到唱歌或甩 B 站链接时按需注入 1 行轻提示，平时日常聊天 0 字节不占 token。
 *   2. 跨 Bot 全局显卡单队列锁（`state/sing-gpu.lock`）：
 *      - 同机多只 Bot 严格排队共用本地显卡（如 GTX 1060），绝不并发 OOM 或长时间满载烤卡；
 *      - 默认 `ownerOnly: true` + 会话冷却 + 每日上限，防群友刷屏点歌。
 *   3. 共享曲库与干声/伴奏缓存（`state/songs/`）：
 *      - 同一首歌拆过一次人声与伴奏后自动缓存，同机任意 Bot 再次点唱直接跳过下载与 UVR，十几秒出声。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CODE_ROOT, getBotRuntime } from './runtime.js';

const SING_DIRECTIVE_RE = /\[sing\s*[:：=]\s*([^\]]+?)\]/gi;
const SING_INTENT_RE =
  /(?:唱一首|唱首歌|唱段|唱一段|给我唱|来一首|来首歌|点歌|翻唱|唱这个|唱这首|唱歌给我|听你唱|唱一下|开嗓|再来一首|换一首|重唱|开唱|唱吧|接着唱|继续唱|BV[0-9A-Za-z]{10}|bilibili\.com\/video|b23\.tv\/|youtube\.com\/watch|youtu\.be\/|music\.youtube\.com\/)/i;

const SING_GPU_STALE_LOCK_MS = 300000; // 5 分钟死锁自动自愈
const OWNER_SING_WINDOW_MS = 300000; // 主人在群里点歌后 5 分钟内授权同群多只 Bot 接力开唱

const lastSingAtByChat = new Map();
const lastOwnerSingAuthAt = new Map();
let dailySingDate = '';
let dailySingCount = 0;

export function hasSingIntentText(text) {
  return SING_INTENT_RE.test(String(text || '').trim());
}

/** 记录主人在该会话发起点歌/甩链的时间，给予 5 分钟接力开唱授权窗（解决两只 Bot 斗嘴抢麦时触发者非主人被误拦的问题） */
export function markOwnerSingAuthorized(chatKey, nowMs = Date.now()) {
  const key = String(chatKey || '');
  if (key) lastOwnerSingAuthAt.set(key, nowMs);
}

export function isOwnerSingWindowActive(chatKey, nowMs = Date.now()) {
  const key = String(chatKey || '');
  const ts = lastOwnerSingAuthAt.get(key) || 0;
  return ts > 0 && nowMs - ts <= OWNER_SING_WINDOW_MS;
}

/** 将翻唱全链路关键事件与失败原因持久化写入当前 Bot 的 state/sing.log，方便随时排障 */
export function appendSingDebugLog(line) {
  try {
    const rt = getBotRuntime();
    const baseRoot = rt?.dataRoot || CODE_ROOT || process.cwd();
    const dir = path.join(baseRoot, 'state');
    fs.mkdirSync(dir, { recursive: true });
    const ts = new Date().toISOString();
    fs.appendFileSync(path.join(dir, 'sing.log'), `[${ts}] ${String(line || '').trim()}\n`, 'utf8');
  } catch {}
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function todayKey(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getDailySingCount() {
  const tk = todayKey();
  if (dailySingDate !== tk) {
    dailySingDate = tk;
    dailySingCount = 0;
  }
  return dailySingCount;
}

export function recordSingSent(chatKey) {
  const key = String(chatKey || '');
  if (key) {
    lastSingAtByChat.set(key, Date.now());
  }
  const tk = todayKey();
  if (dailySingDate !== tk) {
    dailySingDate = tk;
    dailySingCount = 0;
  }
  dailySingCount += 1;
}

/** 中和外部消息里伪造的 [sing:...] 文本，防止恶意注入或诱导 Bot 误唱 */
export function neutralizeIncomingSingTag(text) {
  const str = String(text || '');
  if (!/\[sing\s*[:：=]/i.test(str)) return str;
  return str.replace(/\[sing\s*[:：=]\s*([^\]]+?)\]/gi, '［sing:$1］');
}

/** 解析时间字符串：支持 `0:42`、`1:21.5`、`42`、`42s` */
export function parseTimeSeconds(raw) {
  const s = String(raw || '').trim().replace(/s$/i, '');
  if (!s) return -1;
  const mmss = s.match(/^(\d{1,2})\s*[:：]\s*(\d{1,2}(?:\.\d+)?)$/);
  if (mmss) {
    return Number(mmss[1]) * 60 + Number(mmss[2]);
  }
  const num = Number(s);
  return Number.isFinite(num) && num >= 0 ? num : -1;
}

/**
 * 解析回复文本中的 `[sing:...]` 行内指令：
 *   - `[sing:予你无言的心跳]`
 *   - `[sing:BV1prUUzJEig|start=0:42|dur=35|pitch=0]`
 *   - `[sing:打上花火|pitch=+12]`
 * 同时返回剥离所有 `[sing:...]` 后的纯净正文（绝不漏进 QQ 或 context.db）。
 */
export function extractInlineSingDirective(raw) {
  const str = String(raw || '');
  if (!/\[sing\s*[:：=]/i.test(str)) {
    return { active: false, query: '', startSec: -1, durationSec: 0, pitch: 'auto', genre: '', text: str.trim() };
  }

  let active = false;
  let query = '';
  let startSec = -1;
  let durationSec = 0;
  let pitch = 'auto';
  let genre = '';

  const cleaned = str
    .replace(SING_DIRECTIVE_RE, (_, payload) => {
      const p = String(payload || '').trim();
      if (!p || active) return '';
      const segments = p.split(/[|｜;；]/).map((x) => x.trim()).filter(Boolean);
      if (segments.length === 0) return '';

      let songPart = '';
      for (const seg of segments) {
        const kv = seg.match(/^(start|from|at|dur|duration|len|pitch|key|genre|style)\s*[:：=]\s*(.+)$/i);
        if (kv) {
          const k = kv[1].toLowerCase();
          const v = kv[2].trim();
          if (k === 'start' || k === 'from' || k === 'at') {
            const sec = parseTimeSeconds(v);
            if (sec >= 0) startSec = sec;
          } else if (k === 'dur' || k === 'duration' || k === 'len') {
            const d = Number(v.replace(/s$/i, ''));
            if (Number.isFinite(d) && d > 0) durationSec = Math.max(15, Math.min(55, d));
          } else if (k === 'pitch' || k === 'key') {
            if (/^auto$/i.test(v)) {
              pitch = 'auto';
            } else {
              const pv = Number(v);
              if (Number.isFinite(pv)) pitch = String(Math.max(-12, Math.min(12, Math.round(pv))));
            }
          } else if (k === 'genre' || k === 'style') {
            const gv = v.toLowerCase();
            if (['auto', 'fast', 'ballad'].includes(gv)) genre = gv;
          }
          continue;
        }
        // 支持 `BV1xxx@0:42` 或 `歌名@0:42-1:20` 简写
        const atMatch = seg.match(/^(.+?)@(\d{1,2}[:：]\d{1,2}(?:\.\d+)?|\d+(?:\.\d+)?)(?:\s*-\s*(\d{1,2}[:：]\d{1,2}(?:\.\d+)?|\d+(?:\.\d+)?))?$/);
        if (!songPart && atMatch && !/^https?:/i.test(atMatch[1])) {
          songPart = atMatch[1].trim();
          const s0 = parseTimeSeconds(atMatch[2]);
          if (s0 >= 0) startSec = s0;
          if (atMatch[3]) {
            const s1 = parseTimeSeconds(atMatch[3]);
            if (s1 > s0 && s1 - s0 >= 10) {
              durationSec = Math.max(15, Math.min(55, s1 - s0));
            }
          }
        } else if (!songPart) {
          songPart = seg;
        }
      }

      if (songPart) {
        active = true;
        query = songPart.slice(0, 180);
      }
      return '';
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { active, query, startSec, durationSec, pitch, genre, text: cleaned };
}

/** 剥离文本中的 `[sing:...]` 标签（避免污染 context.db 或漏到 QQ） */
export function stripInlineSingTag(raw) {
  return extractInlineSingDirective(raw).text;
}

/** 检查当前会话与发送者是否允许使用唱歌功能 */
export function isSingAllowedInScene(chatKey, singConfig = {}, { isOwner = false } = {}) {
  if (!singConfig || singConfig.enabled !== true) return false;
  if (!String(singConfig.pthPath || '').trim()) return false;
  if (singConfig.ownerOnly !== false && !isOwner) return false;

  const key = String(chatKey || '');
  if (key.startsWith('private:')) {
    return singConfig.privateEnabled !== false;
  }
  if (key.startsWith('group:')) {
    if (singConfig.groupEnabled !== true) return false;
    const gid = key.slice('group:'.length);
    const allowed = Array.isArray(singConfig.allowedGroups) ? singConfig.allowedGroups.map(String).filter(Boolean) : [];
    return allowed.length > 0 && allowed.includes(gid);
  }
  return false;
}

/**
 * 仅在检测到点歌/唱歌意图且满足场景、权限、冷却与每日上限时注入 1 行轻提示；
 * 平时日常聊天严格返回空字符串（0 字节不占 token）。
 */
export function decideSingHint({
  chatKey = '',
  rawText = '',
  singConfig = {},
  isOwner = false,
  isProactive = false,
} = {}) {
  if (isProactive) return '';
  if (!isSingAllowedInScene(chatKey, singConfig, { isOwner })) return '';

  const text = String(rawText || '').trim();
  if (!text || !SING_INTENT_RE.test(text)) return '';

  const dailyMax = Math.max(0, Number(singConfig?.dailyMaxSongs ?? 12));
  if (dailyMax > 0 && getDailySingCount() >= dailyMax) return '';

  const key = String(chatKey || '');
  const cooldownMs = Math.max(0, Number(singConfig?.cooldownMs ?? 120000));
  const prevAt = lastSingAtByChat.get(key) || 0;
  if (cooldownMs > 0 && Date.now() - prevAt < cooldownMs) return '';

  const defaultDur = Math.max(15, Math.min(55, Number(singConfig?.defaultDurationSec ?? 35)));
  return (
    `【唱歌能力可用】你真的能用自己的声线翻唱带伴奏的高潮片段（约${defaultDur}秒，支持中/日/英等外语歌）！` +
    `如果愿意唱，先用自然口语回一句（比如“稍等半分钟我开个嗓~”），并在回复末尾加上 [sing:歌名或YouTube/B站链接]` +
    `（如对方指定了起点或升降调，可写成 [sing:歌名或链接|start=0:42|pitch=+12]；默认自动找副歌与判调）。` +
    `系统会立刻先发你的文字，后台约半分钟唱完自动发出语音条；切勿只用纯文字假装唱歌或瞎写歌词凑数。`
  );
}

function getSharedSingStateDir(sharedRoot = '') {
  const base = sharedRoot || CODE_ROOT || process.cwd();
  const dir = path.join(base, 'state');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** 跨 Bot 全局显卡单队列锁（严防多只 Bot 并发推理把 1060 显存打爆或烤卡） */
export async function acquireSingGpuLock({ sharedRoot = '', waitTimeoutMs = 120000 } = {}) {
  const dir = getSharedSingStateDir(sharedRoot);
  const lockPath = path.join(dir, 'sing-gpu.lock');
  const deadline = Date.now() + Math.max(5000, waitTimeoutMs);

  while (Date.now() < deadline) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeSync(fd, `${process.pid}:${Date.now()}`);
      fs.closeSync(fd);
      return {
        ok: true,
        release: () => {
          try {
            fs.unlinkSync(lockPath);
          } catch {}
        },
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') return { ok: false, error: err?.message || String(err), release: () => {} };
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > SING_GPU_STALE_LOCK_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {}
      await sleepMs(600);
    }
  }
  return { ok: false, error: '显卡点歌队列正忙，等待超时', release: () => {} };
}

/** 归档已唱完的 MP3 到当前 Bot 的 state/sing/（自动滚存控容量） */
export function archiveSentSong({
  buffer,
  ext = 'mp3',
  chatKey = '',
  messageId = '',
  title = '',
  query = '',
  singConfig = {},
} = {}) {
  if (!buffer || singConfig?.archiveEnabled === false) return null;
  try {
    const rt = getBotRuntime();
    const dir = path.join(rt?.dataRoot || CODE_ROOT || process.cwd(), 'state', 'sing');
    fs.mkdirSync(dir, { recursive: true });

    const safeChat = String(chatKey || 'chat').replace(/[^a-zA-Z0-9_-]/g, '_');
    const ts = Date.now();
    const baseName = `${ts}_${safeChat}_${String(messageId || 'song').replace(/[^a-zA-Z0-9_-]/g, '')}`;
    const audioPath = path.join(dir, `${baseName}.${ext}`);
    fs.writeFileSync(audioPath, buffer);
    fs.writeFileSync(
      path.join(dir, `${baseName}.json`),
      JSON.stringify({ ts, chatKey, messageId, title, query, bytes: buffer.length }, null, 2),
      'utf8'
    );

    const maxFiles = Math.max(5, Number(singConfig?.archiveMaxFiles ?? 60));
    const maxBytes = Math.max(5, Number(singConfig?.archiveMaxTotalMB ?? 80)) * 1024 * 1024;
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.mp3') || f.endsWith('.wav'))
      .map((f) => {
        const full = path.join(dir, f);
        const st = fs.statSync(full);
        return { f, full, mtime: st.mtimeMs, size: st.size };
      })
      .sort((a, b) => a.mtime - b.mtime);

    let totalSize = files.reduce((acc, x) => acc + x.size, 0);
    while (files.length > maxFiles || totalSize > maxBytes) {
      const oldest = files.shift();
      if (!oldest) break;
      totalSize -= oldest.size;
      try { fs.unlinkSync(oldest.full); } catch {}
      try { fs.unlinkSync(oldest.full.replace(/\.(mp3|wav)$/i, '.json')); } catch {}
    }
    return audioPath;
  } catch {
    return null;
  }
}

/**
 * 调用本地 Python 翻唱流水线（scripts/sing_pipeline.py）在显卡队列锁保护下生成成品 MP3 Buffer。
 */
export async function runSingCover({
  query,
  startSec = -1,
  durationSec = 0,
  pitch = 'auto',
  genre = '',
  singConfig = {},
  sharedRoot = '',
  log = () => {},
} = {}) {
  const cleanQuery = String(query || '').trim();
  if (!cleanQuery) {
    return { ok: false, error: '未指定歌名或链接' };
  }

  const applioDir = String(singConfig.applioDir || 'D:\\Applio').trim();
  const pythonBin =
    String(singConfig.pythonBin || '').trim() ||
    path.join(applioDir, 'env', 'Scripts', process.platform === 'win32' ? 'python.exe' : 'python');
  const pthPath = String(singConfig.pthPath || '').trim();
  const indexPath = String(singConfig.indexPath || '').trim();
  if (!pthPath) {
    return { ok: false, error: '未配置 sing.pthPath' };
  }

  const scriptPath = path.join(CODE_ROOT || process.cwd(), 'scripts', 'sing_pipeline.py');
  if (!fs.existsSync(scriptPath)) {
    return { ok: false, error: `缺少翻唱脚本: ${scriptPath}` };
  }

  const sharedDir = getSharedSingStateDir(sharedRoot);
  const cacheDir = String(singConfig.cacheDir || '').trim() || path.join(sharedDir, 'songs');
  const configuredCookies = String(singConfig.cookiesFile || '').trim();
  const defaultCookies = path.join(sharedDir, 'bilibili_cookies.txt');
  const cookiesFile = configuredCookies || (fs.existsSync(defaultCookies) ? defaultCookies : '');
  const effDur = Math.max(15, Math.min(55, Number(durationSec || singConfig.defaultDurationSec || 35)));
  const indexRate = Number.isFinite(Number(singConfig.indexRate)) ? Number(singConfig.indexRate) : 0.35;
  const volumeEnvelope = Number.isFinite(Number(singConfig.volumeEnvelope)) ? Number(singConfig.volumeEnvelope) : 0.25;
  const protect = Number.isFinite(Number(singConfig.protect)) ? Number(singConfig.protect) : 0.33;
  const uvrModel = String(singConfig.uvrModel || 'UVR-MDX-NET-Voc_FT.onnx').trim();
  const karaokeModel =
    singConfig.karaokeModel === undefined ? 'UVR_MDXNET_KARA_2.onnx' : String(singConfig.karaokeModel || '').trim();
  const deReverbModel = String(singConfig.deReverbModel || '').trim();
  const backingGain = Number.isFinite(Number(singConfig.backingGain)) ? Number(singConfig.backingGain) : 0.82;
  const targetF0Hz = Number.isFinite(Number(singConfig.targetF0Hz)) && Number(singConfig.targetF0Hz) > 80
    ? Number(singConfig.targetF0Hz)
    : 355;
  const polishEnabled = singConfig.polishEnabled !== false;
  const rawGenre = String(genre || singConfig.polishGenre || 'auto').trim().toLowerCase();
  const polishGenre = ['auto', 'fast', 'ballad'].includes(rawGenre) ? rawGenre : 'auto';
  const polishLowShelfDb = Number.isFinite(Number(singConfig.polishLowShelfDb))
    ? Number(singConfig.polishLowShelfDb)
    : 0.0;
  const polishReverbWet = Number.isFinite(Number(singConfig.polishReverbWet))
    ? Number(singConfig.polishReverbWet)
    : -1;
  const sourcePriority = ['youtube_first', 'bilibili_first', 'local_first'].includes(String(singConfig.sourcePriority || '').trim())
    ? String(singConfig.sourcePriority).trim()
    : 'youtube_first';
  const baseTimeoutMs = Math.max(60000, Number(singConfig.timeoutMs ?? 300000));
  const dynamicTimeoutMs = /roformer/i.test(karaokeModel)
    ? Math.max(baseTimeoutMs, Math.round((150 + effDur * 4.0) * 1000))
    : Math.max(baseTimeoutMs, Math.round((120 + effDur * 2.5) * 1000));
  const timeoutMs = dynamicTimeoutMs;

  const lock = await acquireSingGpuLock({ sharedRoot, waitTimeoutMs: Math.min(timeoutMs, 120000) });
  if (!lock.ok) {
    return { ok: false, error: lock.error || '显卡队列忙' };
  }

  const tmpOut = path.join(os.tmpdir(), `qq_sing_${process.pid}_${Date.now()}.mp3`);
  try {
    const args = [
      '-u',
      scriptPath,
      '--query', cleanQuery,
      '--applio-dir', applioDir,
      '--pth-path', pthPath,
      '--index-path', indexPath,
      '--cache-dir', cacheDir,
      '--out-mp3', tmpOut,
      '--start', String(Number.isFinite(Number(startSec)) ? Number(startSec) : -1),
      '--dur', String(effDur),
      '--pitch', String(pitch || 'auto'),
      '--index-rate', String(indexRate),
      '--volume-envelope', String(volumeEnvelope),
      '--protect', String(protect),
      '--uvr-model', uvrModel,
      '--karaoke-model', karaokeModel,
      '--dereverb-model', deReverbModel,
      '--backing-gain', String(backingGain),
      '--target-f0-hz', String(targetF0Hz),
      '--polish-enabled', polishEnabled ? 'true' : 'false',
      '--polish-genre', polishGenre,
      '--polish-low-shelf-db', String(polishLowShelfDb),
      '--polish-reverb-wet', String(polishReverbWet),
      '--source-priority', sourcePriority,
      ...(cookiesFile ? ['--cookies-file', cookiesFile] : []),
    ];

    const res = await new Promise((resolve) => {
      const child = spawn(pythonBin, args, {
        cwd: applioDir,
        windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      });

      let stdout = '';
      let stderr = '';
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill('SIGKILL'); } catch {}
        resolve({ ok: false, error: `翻唱超时 (${Math.round(timeoutMs / 1000)}s)` });
      }, timeoutMs);

      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
      });
      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok: false, error: `启动翻唱进程失败: ${err?.message || err}` });
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);

        const lines = stdout.split(/\r?\n/).filter(Boolean);
        let parsed = null;
        for (let i = lines.length - 1; i >= 0; i--) {
          const idx = lines[i].indexOf('SING_RESULT_JSON:');
          if (idx >= 0) {
            try {
              parsed = JSON.parse(lines[i].slice(idx + 'SING_RESULT_JSON:'.length));
              break;
            } catch {}
          }
        }
        if (code === 0 && parsed?.ok && fs.existsSync(tmpOut)) {
          resolve({ ok: true, meta: parsed });
        } else {
          const errMsg =
            parsed?.error ||
            stderr.split(/\r?\n/).filter(Boolean).slice(-3).join(' | ') ||
            `翻唱进程退出码 ${code}`;
          resolve({ ok: false, error: errMsg.slice(0, 260) });
        }
      });
    });

    if (!res.ok) {
      log(`[sing] 翻唱失败 (${cleanQuery}): ${res.error}`);
      appendSingDebugLog(`FAIL query="${cleanQuery}" err=${res.error}`);
      return { ok: false, error: res.error };
    }

    const buffer = fs.readFileSync(tmpOut);
    if (!buffer || buffer.length < 2000) {
      appendSingDebugLog(`FAIL query="${cleanQuery}" err=empty_mp3`);
      return { ok: false, error: '生成的翻唱音频为空' };
    }

    const meta = res.meta || {};
    const warnings = Array.isArray(meta.warnings) ? meta.warnings.filter(Boolean) : [];
    if (warnings.length > 0) {
      log(`[sing] 翻唱告警 (${cleanQuery}): ${warnings.join(' | ')}`);
    }
    const polishInfo = meta.polish || {};
    appendSingDebugLog(
      `OK query="${cleanQuery}" title="${meta.title || cleanQuery}" dur=${meta.duration_sec}s pitch=${meta.pitch_used} align=${meta.align_ms}ms cache=${meta.cache_hit} polish=${polishInfo.engine || 'off'}(${polishInfo.effective_genre || '-'},wet=${polishInfo.reverb_wet ?? '-'},ls=${polishInfo.low_shelf_db ?? '-'}) rvc=${meta.rvc_sec}s total=${meta.elapsed_sec}s bytes=${buffer.length}${warnings.length ? ` warn="${warnings.join('; ')}"` : ''}`
    );
    return {
      ok: true,
      buffer,
      ext: 'mp3',
      title: String(meta.title || cleanQuery),
      sourceId: String(meta.source_id || ''),
      durationSec: Number(meta.duration_sec || effDur),
      pitchUsed: Number(meta.pitch_used || 0),
      detectedF0Hz: Number(meta.detected_f0_hz || 0),
      alignMs: Number(meta.align_ms || 0),
      cacheHit: Boolean(meta.cache_hit),
      polish: polishInfo,
      warnings,
      rvcSec: Number(meta.rvc_sec || 0),
      elapsedSec: Number(meta.elapsed_sec || 0),
    };
  } finally {
    try {
      if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
    } catch {}
    lock.release();
  }
}
