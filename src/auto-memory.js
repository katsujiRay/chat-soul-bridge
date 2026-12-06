/**
 * 后台自动记小本本引擎（src/auto-memory.js）
 *
 * 设计目标：
 *   1. 解决轻量无状态 HTTP 模型（如 deepseek-flash）很少主动调用 memory_save 的痛点，让长期记忆自动越养越厚；
 *   2. 按会话形态分流（默认 mode="http_only" 仅对无状态 HTTP 模型生效；长连接模型通常自己会主动记，默认不干扰）；
 *   3. 严格只读【主人私聊 + 亲密小群（trustedGroups）】中【主人本人发言】（绝不把机器人互怼/外群水话写进小本本）；
 *   4. 由免费 helperLlm 后台提炼真正值得长期记住的偏好、忌口、习惯、重要人物/纪念日/长期约定，自动与现有 state/memory.json 去重合并；
 *   5. 每次最多新增/更新 maxNewPerRun 条（默认 2），总量封顶 maxTotalEntries（默认 30），防止小本本膨胀污染系统提示词。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { formatNow } from './memory.js';
import { getBotRuntime } from './runtime.js';

const ROOT = getBotRuntime().dataRoot;
const DEFAULT_MEMORY_DB_PATH = path.join(ROOT, 'state', 'memory.db');
const DEFAULT_MEMORY_JSON_PATH = path.join(ROOT, 'state', 'memory.json');
const DEFAULT_STATE_PATH = path.join(ROOT, 'state', 'auto-memory-state.json');

let inFlight = false;
let pendingOwnerMsgs = 0;

export function shouldRunAutoMemory(autoMemoryConfig = {}, sessionMode = 'other') {
  if (autoMemoryConfig?.enabled === false) return false;
  const mode = String(autoMemoryConfig?.mode || 'http_only').trim().toLowerCase();
  if (mode === 'off' || mode === 'none' || mode === 'false') return false;
  if (mode === 'always' || mode === 'all') return true;
  if (mode === 'http_only' || mode === 'http') return sessionMode === 'http';
  if (mode === 'persistent_only' || mode === 'persistent') return sessionMode === 'persistent';
  return sessionMode === 'http';
}

function readJson(filePath, fallback) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
  } catch {}
  return fallback;
}

function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function formatShortDateTime(tsSec) {
  const d = new Date(Number(tsSec || 0) * 1000);
  if (Number.isNaN(d.getTime())) return '';
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${m}-${day} ${hh}:${mm}`;
}

/** 读取指定范围（按 day 或 sinceId）内主人在私聊与亲密小群的实质发言 */
function readOwnerMemoryCandidates({
  sinceId = 0,
  day = '',
  lookbackDays = 3,
  ownerId = 0,
  trustedGroups = [],
  memoryDbPath = DEFAULT_MEMORY_DB_PATH,
} = {}) {
  const ownerNum = Number(ownerId || 0);
  if (!ownerNum || !fs.existsSync(memoryDbPath)) return { rows: [], maxId: sinceId };

  const tNums = (trustedGroups || []).map(Number).filter((n) => Number.isFinite(n) && n > 0);
  const scopes = [`scope = 'private'`];
  const params = [];
  if (tNums.length > 0) {
    scopes.push(`(scope = 'group' AND group_id IN (${tNums.map(() => '?').join(',')}))`);
    params.push(...tNums);
  }

  let minTs = Math.floor(Date.now() / 1000) - Math.max(1, Number(lookbackDays) || 3) * 86400;
  let maxTs = Math.floor(Date.now() / 1000) + 60;
  if (day && /^\d{4}-\d{2}-\d{2}$/.test(day)) {
    const start = new Date(`${day}T00:00:00`).getTime();
    if (!Number.isNaN(start)) {
      minTs = Math.floor(start / 1000);
      maxTs = minTs + 86400;
    }
  }

  let db;
  try {
    db = new DatabaseSync(memoryDbPath, { readOnly: true });
    const rows = db
      .prepare(
        `SELECT id, scope, group_id, text, ts
         FROM msg
         WHERE kind = 'message'
           AND who = ? AND is_self = 0
           AND id > ?
           AND ts >= ? AND ts < ?
           AND (${scopes.join(' OR ')})
         ORDER BY ts DESC, id DESC
         LIMIT 90`
      )
      .all(ownerNum, sinceId, minTs, maxTs, ...params)
      .reverse();

    const filtered = rows.filter((r) => {
      const clean = String(r.text || '')
        .replace(/\[(?:图片|动画表情|表情|语音|视频|戳一戳|合并转发|回复|引用)[^\]]*\]/g, '')
        .replace(/https?:\/\/\S+/gi, '')
        .trim();
      return clean.length >= 8;
    });
    const maxId = rows.reduce((acc, r) => Math.max(acc, Number(r.id || 0)), sinceId);
    return { rows: filtered, maxId };
  } catch {
    return { rows: [], maxId: sinceId };
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

function parseExtractedMemories(raw, maxItems = 2) {
  const cleaned = String(raw || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/```(?:json)?\s*/gi, '')
    .replace(/```/g, '')
    .trim();
  if (!cleaned || /^(none|null|\[\]|无)$/i.test(cleaned)) return [];

  const arrMatch = cleaned.match(/\[[\s\S]*\]/);
  if (!arrMatch) return [];
  try {
    const parsed = JSON.parse(arrMatch[0]);
    if (!Array.isArray(parsed)) return [];
    const out = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const key = String(item.key || '').replace(/\s+/g, ' ').trim().slice(0, 24);
      const value = String(item.value || '').replace(/\s+/g, ' ').trim().slice(0, 110);
      if (key.length < 2 || value.length < 4) continue;
      // 过滤明显的临时流水账（“今天吃了什么/刚到家/十点睡觉”）
      if (/^(今天|今晚|刚才|刚刚|昨天).{0,6}(吃|喝|到家|睡|发了|看)/.test(value) && !/最爱|喜欢|不吃|忌口|习惯|平时|生日|过敏|讨厌|约定/.test(value)) {
        continue;
      }
      out.push({ key, value });
      if (out.length >= maxItems) break;
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * 后台执行一次自动长期记忆沉淀（免费 helperLlm，0 主模型费用）
 */
export async function runAutoMemoryExtract({
  helperClient,
  preferredModel = '',
  autoMemoryConfig = {},
  sessionMode = 'other',
  botName = '我',
  ownerId = 0,
  ownerTitle = '主人',
  trustedGroups = [],
  day = '',
  lookbackDays = 3,
  force = false,
  memoryDbPath = DEFAULT_MEMORY_DB_PATH,
  memoryJsonPath = DEFAULT_MEMORY_JSON_PATH,
  stateFilePath = DEFAULT_STATE_PATH,
  log = () => {},
} = {}) {
  if (!shouldRunAutoMemory(autoMemoryConfig, sessionMode) && !force) {
    return { ok: false, skipped: true, reason: 'disabled_or_mode' };
  }
  if (!helperClient?.quickText) {
    return { ok: false, skipped: true, reason: 'no_helper_llm' };
  }
  if (inFlight) {
    return { ok: false, skipped: true, reason: 'in_flight' };
  }

  const state = readJson(stateFilePath, { lastMsgId: 0, lastRunAt: 0, lastDay: '' });
  const minIntervalMs = Math.max(300000, Number(autoMemoryConfig?.intervalHours ?? 6) * 3600 * 1000);
  if (!force && !day && Date.now() - Number(state.lastRunAt || 0) < minIntervalMs) {
    return { ok: true, skipped: true, reason: 'cooldown' };
  }
  if (!force && day && state.lastDay === day) {
    return { ok: true, skipped: true, reason: 'day_already_done' };
  }

  const sinceId = day ? 0 : Number(state.lastMsgId || 0);
  const { rows, maxId } = readOwnerMemoryCandidates({
    sinceId,
    day,
    lookbackDays,
    ownerId,
    trustedGroups,
    memoryDbPath,
  });
  const minOwnerMsgs = Math.max(2, Number(autoMemoryConfig?.minOwnerMessages ?? 6));
  if (rows.length === 0 || (!force && rows.length < minOwnerMsgs)) {
    if (maxId > Number(state.lastMsgId || 0)) {
      writeJsonAtomic(stateFilePath, { ...state, lastMsgId: maxId });
    }
    return { ok: true, updated: false, reason: 'too_few_owner_msgs', count: rows.length };
  }

  inFlight = true;
  try {
    const existingMemories = readJson(memoryJsonPath, {});
    const existingEntries = Object.entries(existingMemories);
    const maxNew = Math.max(1, Math.min(4, Number(autoMemoryConfig?.maxNewPerRun ?? 2)));
    const maxTotal = Math.max(15, Math.min(40, Number(autoMemoryConfig?.maxTotalEntries ?? 30)));

    const existingBlock =
      existingEntries.length > 0
        ? existingEntries.map(([k, v]) => `- ${k}: ${String(v?.value || v)}`).join('\n')
        : '（目前为空）';

    const transcript = rows
      .map((r) => `${formatShortDateTime(r.ts)} [${r.scope === 'private' ? '私聊' : '亲密群'}] ${ownerTitle}: ${String(r.text || '').replace(/\s+/g, ' ').slice(0, 120)}`)
      .join('\n');

    const prompt =
      `你是「${botName}」的长期小本本整理助手。请从下面${ownerTitle}本人的近期发言里，极其克制地挑出**具体、明确、真正值得跨月长期记住**的稳定事实，帮助${botName}越来越懂${ownerTitle}。\n` +
      `严格筛选标准（宁缺毋滥，没有就必须返回 []）：\n` +
      `1. **只记具体可验证的长期事实**：必须包含具体名词或具体偏好——如具体爱吃的菜名/口味、明确不吃的忌口食材、喜欢的具体歌名/游戏/动漫/车型、明确提到的生日或纪念日、明确交代的长期规矩；\n` +
      `2. **严禁记录以下四类垃圾信息**：(a) 一次性流水账（今天吃了啥/几点睡/刚到家）；(b) 空泛废话（如“按时吃饭睡觉”“快下班要坚持一下”）；(c) 调侃/双关/比喻玩笑（如把AI额度戏称口粮、角色扮演整活台词）；(d) 无法确定真假的随口闲聊；\n` +
      `3. 对照【已有小本本】：已记录过的绝对不重复；若是对已有某条（例如饮食偏好/忌口）的新补充，请**复用原来的 key**并输出合并后的完整 value；\n` +
      `4. 最多输出 ${maxNew} 条，严格输出纯 JSON 数组：[{"key":"简洁主题名(<=16字)","value":"具体精炼的长期事实(<=90字)"}]，不要输出任何额外解释。\n\n` +
      `【已有小本本（共 ${existingEntries.length} 条）】\n${existingBlock}\n\n` +
      `【${ownerTitle}近期发言（共 ${rows.length} 条）】\n${transcript}`;

    const raw = await helperClient.quickText(prompt, {
      preferredModel: preferredModel || '',
      maxTokens: 450,
      timeoutMs: Math.max(10000, Number(autoMemoryConfig?.timeoutMs ?? 25000)),
    });

    const extracted = parseExtractedMemories(raw, maxNew);
    const saved = [];
    if (extracted.length > 0) {
      const latestMemories = readJson(memoryJsonPath, {});
      for (const item of extracted) {
        const isUpdate = Object.prototype.hasOwnProperty.call(latestMemories, item.key);
        if (!isUpdate && Object.keys(latestMemories).length >= maxTotal) {
          continue;
        }
        const prevVal = String(latestMemories[item.key]?.value || '').trim();
        if (prevVal === item.value) continue;
        latestMemories[item.key] = {
          value: item.value,
          updatedAt: formatNow(),
        };
        saved.push({ ...item, isUpdate });
      }
      if (saved.length > 0) {
        writeJsonAtomic(memoryJsonPath, latestMemories);
        log(
          `[auto-memory] 自动沉淀 ${saved.length} 条长期小本本: ${saved.map((s) => `${s.isUpdate ? '更新' : '新增'}「${s.key}」`).join('、')}`
        );
      }
    }

    writeJsonAtomic(stateFilePath, {
      lastMsgId: Math.max(Number(state.lastMsgId || 0), maxId),
      lastRunAt: Date.now(),
      lastDay: day || state.lastDay || '',
    });
    pendingOwnerMsgs = 0;
    return { ok: true, updated: saved.length > 0, saved, scanned: rows.length };
  } catch (err) {
    log('[auto-memory] 自动沉淀长期小本本失败:', err?.message || err);
    return { ok: false, updated: false, error: err?.message || String(err) };
  } finally {
    inFlight = false;
  }
}

/** 收到主人私聊/亲密群消息时 0ms 记录，满阈值且过冷却后后台触发自动记小本本 */
export function noteOwnerMessageForAutoMemory({
  chatKey = '',
  isOwnerSender = false,
  ownerId = 0,
  trustedGroups = [],
  sessionMode = 'other',
  autoMemoryConfig = {},
  helperClient,
  preferredModel = '',
  botName = '我',
  ownerTitle = '主人',
  log = () => {},
} = {}) {
  if (!isOwnerSender || inFlight) return;
  if (!shouldRunAutoMemory(autoMemoryConfig, sessionMode)) return;
  if (!helperClient?.quickText) return;

  const key = String(chatKey || '');
  const ownerKey = ownerId ? `private:${ownerId}` : '';
  const trustedSet = new Set((trustedGroups || []).map((g) => `group:${g}`));
  if (key !== ownerKey && !trustedSet.has(key)) return;

  pendingOwnerMsgs += 1;
  const minOwnerMsgs = Math.max(4, Number(autoMemoryConfig?.minOwnerMessages ?? 8));
  if (pendingOwnerMsgs < minOwnerMsgs) return;

  void runAutoMemoryExtract({
    helperClient,
    preferredModel,
    autoMemoryConfig,
    sessionMode,
    botName,
    ownerId,
    ownerTitle,
    trustedGroups,
    log,
  });
}
