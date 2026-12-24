/**
 * 语音合成与自主情绪语音引擎（src/tts.js）
 *
 * 设计原则（零额外工具轮次、主动权完全交给模型、双保险静音控制）：
 *   1. 场景开关 + 双保险静音（不做概率强控，发不发语音完全由模型自主决定）：
 *      - 私聊与群聊（白名单小群）可分别开关；
 *      - 仅主人（ownerId）的口语静音/解封指令与模型自身 [voice:mute]/[voice:unmute] 可控制静音，群里其他人喊闭嘴绝不生效；
 *      - 未启用 / 场景不允许 / 处于静音 / 超过每日上限 / 冷却中 / 严肃报错时 0 字节不注入。
 *   2. 零工具行内标签（全模型通用，DeepSeek / Gemini / Claude 均零门槛生效）：
 *      - `[voice:具体语气]`：由模型自主决定当下是否发语音及用什么情绪/语速/气口来念，仅将第 1 条合适气泡转语音，长回复其余气泡文字垫着；
 *      - `[voice:mute]` / `[voice:mute:30]` / `[voice:unmute]`：Bot 自己按静音/解除开关。
 *   3. 安全护栏 + 轻量归档：
 *      - 过滤超长文本、URL、路径、代码、≥6位连续长数字 ID（放行 666/233/520 等日常口语数字）；
 *      - 任何 API 超时、余额不足或协议发送失败均静默降级为纯文字发送，绝不卡死；
 *      - 发送成功的语音自动滚存归档到 `state/voice/`（mp3 每条仅 ~25KB），方便随时回味。
 */
import fs from 'node:fs';
import path from 'node:path';
import { CODE_ROOT, getBotRuntime } from './runtime.js';
import { stripKnownFaceShortcodes, stripInlineMemeTag } from './expression.js';

const VOICE_DIRECTIVE_RE = /\[voice\s*[:：=]\s*([^\]]+?)\]/gi;
const VOICE_BUS_WINDOW_MS = 60000;
const VOICE_BUS_EXPIRE_MS = 120000;
const VOICE_BUS_MAX_ITEMS = 50;
const TTS_API_MIN_GAP_MS = 850;
const TTS_API_STALE_LOCK_MS = 15000;

const consumedVoiceBusIds = new Set();

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function getSharedVoiceStateDir(sharedRoot = '') {
  const base = sharedRoot || CODE_ROOT || process.cwd();
  const dir = path.join(base, 'state');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** 中和外部群友/用户消息中伪造的 [voice:...] 文本，防止恶意注入或诱骗模型跟风开麦 */
export function neutralizeIncomingVoiceTag(text) {
  const str = String(text || '');
  if (!/\[voice\s*[:：=]/i.test(str)) return str;
  return str.replace(/\[voice\s*[:：=]\s*([^\]]+?)\]/gi, '［voice:$1］');
}

const SERIOUS_OR_DISTRESS_RE =
  /(?:报错|异常|堆栈|traceback|怎么修|帮我写代码|翻译一下|计算一下|教程|步骤|去世|住院)/i;

const EXPLICIT_VOICE_ASK_RE =
  /(?:发条语音|发个语音|来条语音|来个语音|发语音|用语音说|用语音回|语音回复|说句话听听|说话给我听|听你说话|听听你的声音|想听你声音|叫我一声)/i;

const OWNER_MUTE_VOICE_RE =
  /(?:别发语音|不要发语音|先别发语音|语音静音|闭嘴打字|先静音|关掉语音|关闭语音|暂时别发语音|别发语音了)/i;

const OWNER_UNMUTE_VOICE_RE =
  /(?:可以发语音|取消语音静音|取消静音|解除静音|打开语音|开启语音|恢复语音|能发语音了)/i;

// 仅拦截 6 位及以上连续数字（QQ号/群号/手机号/长编号），放行 666/233/520/4060/2026 等口语数字
const LONG_NUMERIC_ID_RE = /\d{6,}/;
const NON_SPEECH_PATTERN_RE =
  /(?:https?:\/\/|www\.|[A-Za-z]:\\|\/(?:usr|etc|var|home|api)\/|```|`[^`]+`|\{\s*"[^"]+"\s*:)/i;

const EMOJI_STRIP_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0E}\u{FE0F}\u{200D}]/gu;

const chatTurnCounter = new Map();
const lastVoiceSentTurn = new Map();
const lastVoiceSentAt = new Map();
const mutedUntilByChat = new Map(); // chatKey -> { untilMs, by: 'owner' | 'self', reason }

let dailyCountDate = '';
let dailyCount = 0;

function todayKey(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getDailyUsedCount() {
  const tk = todayKey();
  if (dailyCountDate !== tk) {
    dailyCountDate = tk;
    dailyCount = 0;
  }
  return dailyCount;
}

export function recordVoiceSent(chatKey) {
  const key = String(chatKey || '');
  if (key) {
    lastVoiceSentTurn.set(key, chatTurnCounter.get(key) || 0);
    lastVoiceSentAt.set(key, Date.now());
  }
  const tk = todayKey();
  if (dailyCountDate !== tk) {
    dailyCountDate = tk;
    dailyCount = 0;
  }
  dailyCount += 1;
}

export function muteVoiceForChat(chatKey, { minutes = 30, by = 'self', reason = '' } = {}) {
  const key = String(chatKey || '');
  if (!key) return null;
  const mins = Math.max(1, Math.min(1440, Number(minutes) || 30));
  const info = { untilMs: Date.now() + mins * 60000, by, reason: String(reason || '').slice(0, 60) };
  mutedUntilByChat.set(key, info);
  return info;
}

export function unmuteVoiceForChat(chatKey) {
  const key = String(chatKey || '');
  if (!key) return false;
  return mutedUntilByChat.delete(key);
}

export function getVoiceMuteInfo(chatKey) {
  const key = String(chatKey || '');
  const info = mutedUntilByChat.get(key);
  if (!info) return null;
  if (Date.now() >= info.untilMs) {
    mutedUntilByChat.delete(key);
    return null;
  }
  return info;
}

/** 仅允许主人（isOwner=true）通过口语指令硬控当前会话的语音静音/解除，群里其他人喊闭嘴一律忽略 */
export function handleOwnerVoiceMuteCommand(chatKey, rawText, { isOwner = false, defaultMuteMinutes = 30 } = {}) {
  if (!isOwner || !chatKey) return null;
  const text = String(rawText || '').trim();
  if (!text || text.length > 60) return null;
  if (OWNER_UNMUTE_VOICE_RE.test(text)) {
    const wasMuted = unmuteVoiceForChat(chatKey);
    return { action: 'unmute', changed: wasMuted };
  }
  if (OWNER_MUTE_VOICE_RE.test(text)) {
    const m = text.match(/(\d{1,3})\s*(?:分钟|分|min)/i);
    const h = text.match(/(\d{1,2})\s*(?:小时|钟头|h)/i);
    const minutes = h ? Number(h[1]) * 60 : m ? Number(m[1]) : defaultMuteMinutes;
    const info = muteVoiceForChat(chatKey, { minutes, by: 'owner', reason: '主人要求静音' });
    return { action: 'mute', changed: true, minutes, untilMs: info.untilMs };
  }
  return null;
}

/**
 * 解析回复文本中的 `[voice:...]` 行内指令：
 *   - `[voice:mute]` / `[voice:mute:30]` / `[voice:静音]` -> action: 'mute'
 *   - `[voice:unmute]` / `[voice:解除静音]` -> action: 'unmute'
 *   - `[voice:轻快带笑略撒娇]` -> action: 'speak', instruction: '轻快带笑略撒娇'
 * 同时返回剥离所有 `[voice:...]` 标签后的纯净正文（绝不漏进 QQ 或污染 context.db）。
 */
export function extractInlineVoiceDirective(raw) {
  const str = String(raw || '');
  if (!/\[voice\s*[:：=]/i.test(str)) {
    return { action: '', instruction: '', muteMinutes: 0, text: str.trim() };
  }

  let action = '';
  let instruction = '';
  let muteMinutes = 0;

  const cleaned = str
    .replace(VOICE_DIRECTIVE_RE, (_, payload) => {
      const p = String(payload || '').trim();
      if (!p) return '';
      const muteMatch = p.match(/^(?:mute|off|静音|闭嘴)(?:\s*[:：=]\s*(\d+))?$/i);
      if (muteMatch) {
        action = 'mute';
        muteMinutes = muteMatch[1] ? Number(muteMatch[1]) : 0;
        return '';
      }
      if (/^(?:unmute|on|解除静音|开启语音|取消静音)$/i.test(p)) {
        action = 'unmute';
        return '';
      }
      if (/^(?:skip|text|none|文字)$/i.test(p)) {
        if (!action) action = 'skip';
        return '';
      }
      if (!action) {
        action = 'speak';
        instruction = p.slice(0, 120);
      }
      return '';
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { action, instruction, muteMinutes, text: cleaned };
}

/** 仅用于剥离落盘文本中的 `[voice:...]` 标签，避免污染 state/context.db */
export function stripInlineVoiceTag(text) {
  return extractInlineVoiceDirective(text).text;
}

/** 检查当前会话（私聊/群聊）是否允许触发语音 */
export function isVoiceAllowedInScene(chatKey, ttsConfig = {}) {
  if (!ttsConfig || ttsConfig.enabled !== true) return false;
  if (!String(ttsConfig.voiceId || '').trim()) return false;
  const key = String(chatKey || '');
  if (key.startsWith('private:')) {
    return ttsConfig.privateEnabled !== false;
  }
  if (key.startsWith('group:')) {
    if (ttsConfig.groupEnabled !== true) return false;
    const gid = key.slice('group:'.length);
    const allowed = Array.isArray(ttsConfig.allowedGroups) ? ttsConfig.allowedGroups.map(String).filter(Boolean) : [];
    // 群聊安全守卫：必须明确配置 allowedGroups（如亲密小群），避免在大群吵一屋子人
    return allowed.length > 0 && allowed.includes(gid);
  }
  return false;
}

/** 清洗待合成文本（剥离 emoji / 小黄脸 / meme 标签 / Markdown），并判断是否适合念出来 */
export function prepareSpeechText(rawText, ttsConfig = {}) {
  const minChars = Math.max(1, Number(ttsConfig?.minChars ?? 4));
  const maxChars = Math.max(10, Number(ttsConfig?.maxChars ?? 60));

  const raw = String(rawText || '').trim();
  if (!raw) return { ok: false, reason: '空文本', text: '' };
  if (NON_SPEECH_PATTERN_RE.test(raw)) {
    return { ok: false, reason: '包含网址/路径/代码', text: '' };
  }
  if (LONG_NUMERIC_ID_RE.test(raw)) {
    return { ok: false, reason: '包含长串数字或账号ID', text: '' };
  }

  let clean = stripInlineVoiceTag(stripInlineMemeTag(stripKnownFaceShortcodes(raw)));
  clean = clean
    .replace(EMOJI_STRIP_RE, '')
    .replace(/[*_#`>]/g, '')
    .replace(/\[[^\]]{1,12}\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  // 统计有效中英文/数字字数
  const meaningful = clean.replace(/[\s，。！？、,.!?:;；：~～…—\-（）()《》“”"']/g, '');
  if (meaningful.length < minChars) {
    return { ok: false, reason: `有效字数不足(${meaningful.length}<${minChars})`, text: clean };
  }
  if (clean.length > maxChars) {
    return { ok: false, reason: `超出单条语音字数上限(${clean.length}>${maxChars})`, text: clean };
  }
  return { ok: true, reason: '', text: clean };
}

/**
 * 判断本轮是否注入「语音能力可用（自主决定）」轻提示（无概率强控，主动权完全交给模型）：
 *   - 未启用 / 场景不允许 / 处于静音 / 超过每日上限 / 冷却中 / 严肃报错 -> 返回空字符串（0 字节不占 token）；
 *   - 点名要语音（EXPLICIT_VOICE_ASK_RE）-> 跳过冷却直接提示；
 *   - 其他正常轮次 -> 仅告知语音能力可用，由模型结合当下心情与气氛自主决定是否写 `[voice:具体语气]` 或正常打字。
 */
export function decideVoiceHint({
  chatKey = '',
  rawText = '',
  ttsConfig = {},
  isProactive = false,
} = {}) {
  if (!isVoiceAllowedInScene(chatKey, ttsConfig)) return '';

  const key = String(chatKey || '');
  const turn = (chatTurnCounter.get(key) || 0) + 1;
  chatTurnCounter.set(key, turn);

  const text = String(rawText || '').trim();
  const explicitAsk = !isProactive && EXPLICIT_VOICE_ASK_RE.test(text);

  // 静音期间严格闭嘴（0 字节不注入），除非主人或角色自己解除静音
  if (getVoiceMuteInfo(key)) return '';

  const dailyMax = Math.max(0, Number(ttsConfig?.dailyMaxCalls ?? 60));
  if (dailyMax > 0 && getDailyUsedCount() >= dailyMax) return '';

  if (!explicitAsk && !isProactive && SERIOUS_OR_DISTRESS_RE.test(text)) {
    return '';
  }

  const maxChars = Math.max(10, Number(ttsConfig?.maxChars ?? 60));
  if (explicitAsk) {
    return `【对方点名想听你发语音】请在回复最开头写 [voice:符合当下心情的具体语气]（如 [voice:开心雀跃带笑意]、[voice:傲娇嘴欠语速轻快]、[voice:温柔轻声慢悠悠说]），后接简短自然口语（尽量≤${maxChars}字，别带网址或长串账号）。`;
  }

  const cooldownTurns = Math.max(0, Number(ttsConfig?.cooldownTurns ?? 2));
  const cooldownMs = Math.max(0, Number(ttsConfig?.cooldownMs ?? 30000));
  const prevTurn = lastVoiceSentTurn.get(key) ?? -999;
  const prevAt = lastVoiceSentAt.get(key) || 0;
  const coolReady = isProactive || (turn - prevTurn >= cooldownTurns && Date.now() - prevAt >= cooldownMs);
  if (!coolReady) return '';

  return `【语音能力可用（由你自主决定）】觉得这句用语音说更有感觉时，可在回复最开头加 [voice:具体语气]（如 [voice:轻快带笑略撒娇]、[voice:傲娇嘴欠得意地哼一声]、[voice:压低声音小声嘀咕]），系统会把头一句简短口语（≤${maxChars}字）转成语音条、其余继续文字垫着；平时不想出声直接正常打字即可，切勿每轮都发语音；想自己暂关语音可写 [voice:mute]。`;
}

/**
 * 跨进程 TTS API 礼让排队锁（多只同机 Bot 共用同一个百炼 Key 时错峰放行，避免并发撞 Throttling.RateQuota）
 * 严格受 deadlineMs 总预算约束，锁超时 15 秒自动自愈，绝不死锁。
 */
async function acquireTtsApiSlot({ sharedRoot = '', minGapMs = TTS_API_MIN_GAP_MS, deadlineMs = Date.now() + 12000 } = {}) {
  const dir = getSharedVoiceStateDir(sharedRoot);
  const lockPath = path.join(dir, 'tts-api.lock');
  const lastPath = path.join(dir, 'tts-api-last.txt');

  let acquired = false;
  while (Date.now() < deadlineMs - 1000) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeSync(fd, `${process.pid}:${Date.now()}`);
      fs.closeSync(fd);
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') break;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > TTS_API_STALE_LOCK_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {}
      await sleepMs(120 + Math.floor(Math.random() * 80));
    }
  }

  if (!acquired) {
    return { ok: false, release: () => {} };
  }

  try {
    if (fs.existsSync(lastPath)) {
      const lastTs = Number(fs.readFileSync(lastPath, 'utf8').trim()) || 0;
      const waitMs = minGapMs - (Date.now() - lastTs);
      if (waitMs > 0) {
        if (Date.now() + waitMs >= deadlineMs - 1000) {
          try { fs.unlinkSync(lockPath); } catch {}
          return { ok: false, release: () => {} };
        }
        await sleepMs(waitMs);
      }
    }
    try {
      fs.writeFileSync(lastPath, String(Date.now()), 'utf8');
    } catch {}
  } catch {}

  const release = () => {
    try {
      fs.writeFileSync(lastPath, String(Date.now()), 'utf8');
    } catch {}
    try {
      fs.unlinkSync(lockPath);
    } catch {}
  };
  return { ok: true, release };
}

/** 调用阿里云百炼 DashScope 语音合成（带跨 Bot 排队礼让 + 429 自动退避重试 + 硬总超时兜底退回文字） */
export async function synthesizeVoiceBuffer({
  text,
  instruction = '',
  ttsConfig = {},
  apiKey = '',
  sharedRoot = '',
  fetchImpl = fetch,
  log = () => {},
} = {}) {
  const resolvedKey = String(apiKey || '').trim();
  const voiceId = String(ttsConfig?.voiceId || '').trim();
  const model = String(ttsConfig?.model || 'qwen-audio-3.1-tts-plus').trim();
  const baseUrl = String(
    ttsConfig?.baseUrl || 'https://dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer'
  ).trim();
  const format = String(ttsConfig?.format || 'mp3').trim().toLowerCase() || 'mp3';
  const sampleRate = Math.max(8000, Number(ttsConfig?.sampleRate ?? 24000));
  const speechRate = Number(ttsConfig?.speechRate ?? 1.0);
  const totalTimeoutMs = Math.max(3000, Number(ttsConfig?.timeoutMs ?? 12000));
  const deadlineMs = Date.now() + totalTimeoutMs;

  if (!resolvedKey) {
    return { ok: false, error: '未配置百炼 DASHSCOPE_API_KEY' };
  }
  if (!voiceId) {
    return { ok: false, error: '未配置 tts.voiceId' };
  }

  const parameters = {
    voice: voiceId,
    format,
    sample_rate: sampleRate,
  };
  if (Number.isFinite(speechRate) && speechRate >= 0.5 && speechRate <= 2.0 && speechRate !== 1.0) {
    parameters.speech_rate = speechRate;
  }
  const cleanInst = String(instruction || '').trim().slice(0, 200);
  if (cleanInst) {
    parameters.instruction = cleanInst;
  }

  const input = { text: String(text || '').trim() };
  if (cleanInst) {
    input.instructions = cleanInst;
  }

  const maxAttempts = 3;
  let lastError = '合成失败';

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const remainBeforeSlot = deadlineMs - Date.now();
    if (remainBeforeSlot < 1200) {
      lastError = '语音合成超出总超时上限，已退回纯文字';
      break;
    }

    const slot = await acquireTtsApiSlot({ sharedRoot, deadlineMs });
    if (!slot.ok) {
      lastError = '语音队列排队超时，已退回纯文字';
      break;
    }

    let rateLimited = false;
    try {
      const reqBudget = Math.max(1500, deadlineMs - Date.now());
      const res = await fetchImpl(baseUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resolvedKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model, input, parameters }),
        signal: AbortSignal.timeout(reqBudget),
      });
      const raw = await res.text();
      let json = null;
      try {
        json = JSON.parse(raw);
      } catch {}

      if (!res.ok) {
        const errCode = String(json?.code || '');
        const errMsg = json?.message || errCode || `HTTP ${res.status}`;
        lastError = errMsg;
        rateLimited =
          res.status === 429 ||
          /Throttling|RateQuota|rate.?limit/i.test(`${errCode} ${errMsg}`);
        if (rateLimited && attempt < maxAttempts) {
          log(`[tts] 命中限流 (${errMsg})，歇 ~1s 后重试第 ${attempt}/${maxAttempts - 1} 次...`);
        } else {
          log(`[tts] 合成失败 (${model}): ${errMsg}`);
          return { ok: false, error: errMsg };
        }
      } else {
        const audioObj = json?.output?.audio || {};
        let audioBuf = null;
        if (audioObj.url) {
          const dlBudget = Math.max(1500, deadlineMs - Date.now());
          const aRes = await fetchImpl(audioObj.url, { signal: AbortSignal.timeout(dlBudget) });
          if (!aRes.ok) {
            return { ok: false, error: `下载合成音频失败 HTTP ${aRes.status}` };
          }
          audioBuf = Buffer.from(await aRes.arrayBuffer());
        } else if (audioObj.data) {
          audioBuf = Buffer.from(audioObj.data, 'base64');
        }

        if (!audioBuf || audioBuf.length < 128) {
          return { ok: false, error: '合成返回的音频数据为空' };
        }
        return { ok: true, buffer: audioBuf, format, ext: format === 'wav' ? 'wav' : 'mp3' };
      }
    } catch (err) {
      lastError = err?.message || String(err);
      log(`[tts] 合成异常 (${model}): ${lastError}`);
      return { ok: false, error: lastError };
    } finally {
      slot.release();
    }

    if (rateLimited && attempt < maxAttempts) {
      const backoffMs = 950 + Math.floor(Math.random() * 450);
      if (Date.now() + backoffMs >= deadlineMs - 1500) {
        lastError = '限流重试时间不足，已退回纯文字';
        break;
      }
      await sleepMs(backoffMs);
    }
  }

  return { ok: false, error: lastError };
}

function readVoiceBusEntries(busPath, now = Date.now()) {
  if (!fs.existsSync(busPath)) return [];
  const entries = [];
  try {
    const raw = fs.readFileSync(busPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed);
        if (!obj || typeof obj !== 'object') continue;
        // 过期残片直接忽略不读
        if (now - Number(obj.ts || 0) > VOICE_BUS_EXPIRE_MS) continue;
        entries.push(obj);
      } catch {}
    }
  } catch {}
  return entries;
}

function writeVoiceBusEntries(busPath, entries, now = Date.now()) {
  const fresh = entries
    .filter((e) => e && now - Number(e.ts || 0) <= VOICE_BUS_EXPIRE_MS)
    .slice(-VOICE_BUS_MAX_ITEMS);
  const content = fresh.map((e) => JSON.stringify(e)).join('\n') + (fresh.length ? '\n' : '');
  const tmpPath = `${busPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  try {
    fs.renameSync(tmpPath, busPath);
  } catch {
    fs.writeFileSync(busPath, content, 'utf8');
    try { fs.unlinkSync(tmpPath); } catch {}
  }
}

/**
 * 发送语音条前 1ms 写入同机共用台词总线（带时间戳、发言人、语气、纯台词，自动清理过期残片）。
 * 仅允许由本 Bot 自己的语音发送路径调用，绝不接受外部文本写入。
 */
export function publishVoiceBusEntry({
  chatKey = '',
  senderId = '',
  senderName = '',
  text = '',
  instruction = '',
  sharedRoot = '',
} = {}) {
  const cleanText = stripInlineVoiceTag(stripInlineMemeTag(text)).trim();
  if (!chatKey || !senderId || !cleanText) return '';
  try {
    const dir = getSharedVoiceStateDir(sharedRoot);
    const busPath = path.join(dir, 'shared-voice-bus.jsonl');
    const now = Date.now();
    const entries = readVoiceBusEntries(busPath, now);
    const id = `vb_${now}_${Math.random().toString(36).slice(2, 8)}`;
    entries.push({
      id,
      ts: now,
      chatKey: String(chatKey),
      senderId: String(senderId),
      senderName: String(senderName || '').slice(0, 40),
      messageId: '',
      instruction: String(instruction || '').trim().slice(0, 120),
      text: cleanText,
      status: 'pending',
    });
    writeVoiceBusEntries(busPath, entries, now);
    return id;
  } catch {
    return '';
  }
}

/** 发送完成后回填真实 message_id 或在发包失败时标作废（failed） */
export function finalizeVoiceBusEntry(busId, { messageId = '', status = 'sent', sharedRoot = '' } = {}) {
  if (!busId) return;
  try {
    const dir = getSharedVoiceStateDir(sharedRoot);
    const busPath = path.join(dir, 'shared-voice-bus.jsonl');
    const now = Date.now();
    const entries = readVoiceBusEntries(busPath, now);
    let touched = false;
    for (const e of entries) {
      if (e.id === busId) {
        if (messageId) e.messageId = String(messageId);
        e.status = status;
        touched = true;
        break;
      }
    }
    if (touched) writeVoiceBusEntries(busPath, entries, now);
  } catch {}
}

/**
 * 收到真实的 QQ `record` 语音段时，从同机共用台词总线 0ms 精确 1 对 1 还原原文与语气：
 *   - 60 秒回溯有效窗（过期自动作废，不堆积残片）；
 *   - 优先按真实 messageId 精确匹配，其次按 (chatKey, senderId) 先进先出匹配最早未认领项；
 *   - 每条总线记录对同一接收 Bot 仅消费 1 次，绝不重复念；
 *   - 绝不匹配自己发出的记录；偶发时序差仅复查 1 次 300ms，绝不阻塞等待 60 秒。
 */
export async function resolveIncomingVoiceFromBus({
  chatKey = '',
  senderId = '',
  messageId = '',
  receiverBotId = '',
  windowMs = VOICE_BUS_WINDOW_MS,
  retryDelayMs = 300,
  sharedRoot = '',
} = {}) {
  const cKey = String(chatKey || '');
  const sId = String(senderId || '');
  const mId = String(messageId || '');
  const rId = String(receiverBotId || '');
  if (!cKey || !sId) return { ok: false };
  if (rId && sId === rId) return { ok: false };

  const dir = getSharedVoiceStateDir(sharedRoot);
  const busPath = path.join(dir, 'shared-voice-bus.jsonl');
  const effWindow = Math.max(5000, Number(windowMs) || VOICE_BUS_WINDOW_MS);

  const tryMatch = () => {
    const now = Date.now();
    const entries = readVoiceBusEntries(busPath, now);
    const candidates = entries.filter((e) => {
      if (!e || e.status === 'failed') return false;
      if (consumedVoiceBusIds.has(e.id)) return false;
      if (String(e.chatKey) !== cKey || String(e.senderId) !== sId) return false;
      const age = now - Number(e.ts || 0);
      return age >= -5000 && age <= effWindow;
    });
    if (candidates.length === 0) return null;

    // 优先按真实 messageId 1 对 1 精确匹配；否则 FIFO 取最早未认领的一条
    let hit = mId ? candidates.find((e) => e.messageId && String(e.messageId) === mId) : null;
    if (!hit) {
      candidates.sort((a, b) => Number(a.ts || 0) - Number(b.ts || 0));
      hit = candidates[0];
    }
    if (!hit) return null;

    consumedVoiceBusIds.add(hit.id);
    if (consumedVoiceBusIds.size > 500) {
      const oldest = consumedVoiceBusIds.values().next().value;
      if (oldest) consumedVoiceBusIds.delete(oldest);
    }
    return {
      ok: true,
      id: hit.id,
      text: stripInlineVoiceTag(hit.text),
      instruction: String(hit.instruction || '').trim(),
      senderName: String(hit.senderName || ''),
    };
  };

  const first = tryMatch();
  if (first) return first;
  if (retryDelayMs > 0) {
    await sleepMs(retryDelayMs);
    const second = tryMatch();
    if (second) return second;
  }
  return { ok: false };
}

/** 轻量滚存归档发出去的语音到 state/voice/（供以后回味与收藏，自动按文件数/总容量清理最旧文件） */
export function archiveSentVoice({
  buffer,
  ext = 'mp3',
  chatKey = '',
  messageId = '',
  text = '',
  instruction = '',
  ttsConfig = {},
  dataRoot = '',
} = {}) {
  if (!buffer || buffer.length === 0 || ttsConfig?.archiveEnabled === false) return '';
  try {
    const baseRoot = dataRoot || getBotRuntime().dataRoot || process.cwd();
    const voiceDir = path.join(baseRoot, 'state', 'voice');
    fs.mkdirSync(voiceDir, { recursive: true });
    const now = new Date();
    const stamp =
      `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}_` +
      `${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}`;
    const safeScope = String(chatKey || 'chat').replace(/[^a-zA-Z0-9_-]/g, '_');
    const safeId = String(messageId || Math.floor(Math.random() * 1e6)).replace(/[^a-zA-Z0-9_-]/g, '');
    const filename = `${stamp}_${safeScope}_${safeId}.${ext}`;
    const fp = path.join(voiceDir, filename);
    fs.writeFileSync(fp, buffer);

    // 同步追加轻量索引 state/voice/index.jsonl，方便回味查找哪句话对应哪个音频文件
    const metaLine = JSON.stringify({
      file: filename,
      at: now.toISOString(),
      chatKey,
      messageId: String(messageId || ''),
      instruction: String(instruction || ''),
      text: String(text || ''),
      bytes: buffer.length,
    });
    fs.appendFileSync(path.join(voiceDir, 'index.jsonl'), `${metaLine}\n`, 'utf8');

    // 按上限滚动清理旧音频
    const maxFiles = Math.max(20, Number(ttsConfig?.archiveMaxFiles ?? 300));
    const maxBytes = Math.max(5, Number(ttsConfig?.archiveMaxTotalMB ?? 50)) * 1024 * 1024;
    const files = fs
      .readdirSync(voiceDir)
      .filter((f) => /\.(?:mp3|wav|ogg|amr|silk)$/i.test(f))
      .map((f) => {
        const full = path.join(voiceDir, f);
        const st = fs.statSync(full);
        return { full, size: st.size, mtimeMs: st.mtimeMs };
      })
      .sort((a, b) => a.mtimeMs - b.mtimeMs);

    let totalBytes = files.reduce((s, f) => s + f.size, 0);
    while (files.length > maxFiles || totalBytes > maxBytes) {
      const oldest = files.shift();
      if (!oldest) break;
      try {
        fs.unlinkSync(oldest.full);
        totalBytes -= oldest.size;
      } catch {}
    }
    return fp;
  } catch {
    return '';
  }
}

export function _resetVoiceStateForTests() {
  chatTurnCounter.clear();
  lastVoiceSentTurn.clear();
  lastVoiceSentAt.clear();
  mutedUntilByChat.clear();
  consumedVoiceBusIds.clear();
  dailyCountDate = '';
  dailyCount = 0;
}
