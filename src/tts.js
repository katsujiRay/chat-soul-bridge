/**
 * 语音合成与动态情绪语音触发引擎（src/tts.js）
 *
 * 设计对齐 src/expression.js（零额外工具轮次、按需轻提示、主动权交给模型）：
 *   1. 心情联动动态概率：
 *      - 私聊与群聊（白名单小群）可分别开关与配置；
 *      - 基础概率默认 30%，随当前心情 (-100 ~ +100) 在 [10%, 70%] 间线性浮动；
 *      - 仅在命中概率（或明确点名要语音）时临时注入 1 行轻提示，其余轮次 0 字节不占 token。
 *   2. 零工具行内标签（全模型通用，DeepSeek / Gemini / Claude 均零门槛生效）：
 *      - `[voice:具体语气]`：由模型自主决定当下用什么情绪/语速/气口来念，仅将第 1 条合适气泡转语音，长回复其余气泡文字垫着；
 *      - `[voice:mute]` / `[voice:mute:30]` / `[voice:unmute]`：Bot 自己按静音/解除开关；
 *      - 仅主人（ownerId）的静音/解封指令可硬控静音状态，群里其他杂鱼喊闭嘴绝不生效。
 *   3. 安全护栏 + 轻量归档：
 *      - 过滤超长文本、URL、路径、代码、≥6位连续长数字 ID（放行 666/233/520 等日常口语数字）；
 *      - 任何 API 超时、余额不足或协议发送失败均静默降级为纯文字发送，绝不卡死；
 *      - 发送成功的语音自动滚存归档到 `state/voice/`（mp3 每条仅 ~25KB），方便随时回味。
 */
import fs from 'node:fs';
import path from 'node:path';
import { getBotRuntime } from './runtime.js';
import { stripKnownFaceShortcodes, stripInlineMemeTag } from './expression.js';

const VOICE_DIRECTIVE_RE = /\[voice\s*[:：=]\s*([^\]]+?)\]/gi;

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

/** 计算当前心情 (-100 ~ +100) 对应的语音触发概率，严格落在 [minChance, maxChance] 区间 */
export function computeMoodVoiceChance(mood = 0, ttsConfig = {}, isGroup = false) {
  const defaultBase = isGroup
    ? Number(ttsConfig?.groupBaseChance ?? ttsConfig?.baseChance ?? 0.3)
    : Number(ttsConfig?.privateBaseChance ?? ttsConfig?.baseChance ?? 0.3);
  const minChance = Math.max(0, Math.min(1, Number(ttsConfig?.minChance ?? 0.1)));
  const maxChance = Math.max(minChance, Math.min(1, Number(ttsConfig?.maxChance ?? 0.7)));
  const base = Math.max(minChance, Math.min(maxChance, Number.isFinite(defaultBase) ? defaultBase : 0.3));
  const clampedMood = Math.max(-100, Math.min(100, Number(mood) || 0));

  if (clampedMood >= 0) {
    return base + (clampedMood / 100) * (maxChance - base);
  }
  return base + (clampedMood / 100) * (base - minChance);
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
 * 动态判断本轮是否注入「语音机会（可选）」轻提示（对齐 expression.js 逻辑）：
 *   - 未启用 / 场景不允许 / 处于静音 / 超过每日上限 / 冷却中 / 严肃报错 -> 返回空字符串（0 字节不占 token）；
 *   - 点名要语音（EXPLICIT_VOICE_ASK_RE）-> 跳过概率和冷却直接提示；
 *   - 普通轮次 -> 按当前心情浮动概率（默认 30%，10%~70%）掷骰子，命中才注入 1 行轻提示，把是否发语音与选何种语气的主动权交给模型自己。
 */
export function decideVoiceHint({
  chatKey = '',
  rawText = '',
  mood = 0,
  ttsConfig = {},
  isProactive = false,
} = {}) {
  if (!isVoiceAllowedInScene(chatKey, ttsConfig)) return '';

  const key = String(chatKey || '');
  const turn = (chatTurnCounter.get(key) || 0) + 1;
  chatTurnCounter.set(key, turn);

  const text = String(rawText || '').trim();
  const explicitAsk = !isProactive && EXPLICIT_VOICE_ASK_RE.test(text);

  // 静音期间严格闭嘴（0 字节不注入），除非主人明确解除了静音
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

  const isGroup = key.startsWith('group:');
  const chance = computeMoodVoiceChance(mood, ttsConfig, isGroup);
  if (chance <= 0 || Math.random() >= chance) return '';

  return `【本轮适合顺手发条语音（可选）】如果你觉得这句用语音说更有感觉，直接在回复最开头写 [voice:具体语气]（如 [voice:轻快带笑略撒娇]、[voice:傲娇嘴欠得意地哼一声]、[voice:压低声音小声嘀咕]），系统会把头一句简短口语（≤${maxChars}字）转成语音条，剩下继续文字垫着；不合适或不想出声就不写该标签；想自己暂关语音可写 [voice:mute]。`;
}

/** 调用阿里云百炼 DashScope 语音合成（默认 qwen-audio-3.1-tts-plus + 复刻音色 + 自然语言情绪指令） */
export async function synthesizeVoiceBuffer({
  text,
  instruction = '',
  ttsConfig = {},
  apiKey = '',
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
  const timeoutMs = Math.max(3000, Number(ttsConfig?.timeoutMs ?? 12000));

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

  try {
    const res = await fetch(baseUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${resolvedKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ model, input, parameters }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const raw = await res.text();
    let json = null;
    try {
      json = JSON.parse(raw);
    } catch {}
    if (!res.ok) {
      const errMsg = json?.message || json?.code || `HTTP ${res.status}`;
      log(`[tts] 合成失败 (${model}): ${errMsg}`);
      return { ok: false, error: errMsg };
    }

    const audioObj = json?.output?.audio || {};
    let audioBuf = null;
    if (audioObj.url) {
      const aRes = await fetch(audioObj.url, { signal: AbortSignal.timeout(timeoutMs) });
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
  } catch (err) {
    log(`[tts] 合成异常 (${model}): ${err?.message || err}`);
    return { ok: false, error: err?.message || String(err) };
  }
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
  dailyCountDate = '';
  dailyCount = 0;
}
