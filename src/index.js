/**
 * chat-soul-bridge 主入口（多模型通用 OneBot v11 桥接框架）
 *
 * 完整消息流：
 *   OneBot v11 WebSocket 收消息/拍一拍
 *     -> 白名单/黑名单校验 + 实时写入 state/memory.db 与内存缓存
 *     -> 群聊触发判定（@ / 引用 / 人设关键词 / 随机冒泡 + 防多 Bot 互刷护栏）
 *     -> 按 chatKey 串行排队 -> 拼装时间/上下文/图片 -> 调用统一多模型客户端（src/llm.js）
 *     -> 拟人化分条延迟发送到聊天窗口 + 落盘记忆库
 *
 * 同时运行定时冷场主动冒泡调度器（避开夜间免打扰时段，防连环刷屏）。
 */
import './bootstrap.js';
import fs from 'node:fs';
import path from 'node:path';
import { EnvHttpProxyAgent, setGlobalDispatcher } from 'undici';
import { loadConfig } from './config.js';
import { acquireSingleInstanceLock, getBotRuntime, resolveBotResourcePath } from './runtime.js';
import {
  noteOwnerMessageForAutoMemory,
  runAutoMemoryExtract,
  shouldRunAutoMemory,
} from './auto-memory.js';
import {
  buildAutoRecallBlockAsync,
  buildProactiveCrossChatCheckBlock,
  shouldRunAutoRecall,
} from './auto-recall.js';
import { createChatIntakeManager, createMediaTaskManager } from './intake.js';
import {
  ensureVectorsDb,
  getVectorsDbPath,
  noteMessageForSemanticIndex,
  resolveSemanticConfig,
  syncSemanticVectors,
} from './semantic-recall.js';
import { configureContextFade, getContextDbPath, getLastContextTsMs } from './context-db.js';
import {
  configureMemoryDb,
  flushMemoryMetricsNow,
  initMemoryDb,
  saveChatMessageToDb,
  saveDiaryToDb,
  startMemoryMetricsPersistence,
  updateChatMessageTextInDb,
} from './db.js';
import { startDailyDiaryScheduler } from './diary.js';
import {
  configureEmotion,
  ensureEmotionFile,
  formatEmotionForPrompt,
  formatMoodForPrompt,
  getEmotionSnapshot,
  recordDailyPassiveInteraction,
} from './emotion.js';
import { configureForward, resolveForwardMessage } from './forward.js';
import {
  buildOneBotMessageWithFaces,
  decideExpressionHint,
  decideGroupFunShareHint,
  extractInlineMemeDirectives,
  extractInlineReplyDirective,
  formatIncomingFace,
  recordMemeSent,
  recordOwnerShareSent,
  resolveLocalMemeFilename,
  stripInlineMemeTag,
  stripKnownFaceShortcodes,
} from './expression.js';
import { detectImageMime } from './gif.js';
import {
  formatKnownUsersNote,
  formatSceneTag,
  resolveSpeakerIdentity,
} from './identity.js';
import {
  ensureImpressionsDb,
  findRelevantImpressions,
  getDynamicSpeakerRelation,
  getImpressionsDbPath,
  resolveImpressionScope,
  seedImpressionsFromConfig,
  touchUserInteraction,
} from './impressions.js';
import { resolveImageGenConfig } from './image-gen.js';
import { createLlmClient } from './llm.js';
import { archiveImagesForMessage, ensureMediaArchiveDir } from './media-archive.js';
import { cacheMessageImages, matchLocalMeme, readMemeBase64 } from './meme.js';
import {
  dedupeCrossChatBlocks,
  ensureDiaryDir,
  findCrossChatRecentMatches,
  formatMemoriesForPrompt,
  formatMemoryPromptForChat,
  formatNow,
  getRecentMessages,
  recordRecentMessage,
} from './memory.js';
import { listPersonaReferenceImages, loadPersona } from './persona.js';
import { createSafetyGuard, ensureRateLimitFile } from './safety.js';
import {
  asyncLearnSlangWithLlm,
  ensureSlangDb,
  extractAbruptSlangCandidate,
  findMatchingSlang,
  formatSlangForPrompt,
  getSlangDbPath,
  observeAndSniffGroupRepeat,
  resolveSlangScope,
  seedDefaultSlang,
  sniffAndLearnSlang,
} from './slang.js';
import {
  buildSummaryContext,
  ensureSummaryFile,
  getSummaryFilePath,
  isGroupSummaryAllowed,
  normalizeGroupIdList,
  noteMessageForSummary,
  warmupSummaries,
} from './summary.js';
import { markSyncHandled, syncMemoryAndCatchup, waitForClientReady } from './sync.js';
import {
  buildCrossChatBridgeBlock,
  buildTodayTimelineBlock,
  ensureTimelineFile,
  getTimelineFilePath,
  noteMessageForTimeline,
  refreshTodayTimeline,
  shouldRunCrossChatBridge,
} from './timeline.js';
import {
  configureTodos,
  ensureTodosFile,
  formatTodosForPrompt,
  inspectTodoSchedule,
  markTodosStaleAsked,
  onTodosChanged,
  removeTodosByIds,
} from './todos.js';
import { buildTools, createToolExecutor, freeWebSearch, selectToolsForContext } from './tools.js';
import { routeToolsForTurn, validateToolBucketsRegistry } from './tool-router.js';
import {
  archiveSentVoice,
  decideVoiceHint,
  extractInlineVoiceDirective,
  finalizeVoiceBusEntry,
  getVoiceMuteInfo,
  handleOwnerVoiceMuteCommand,
  isVoiceAllowedInScene,
  muteVoiceForChat,
  neutralizeIncomingVoiceTag,
  prepareSpeechText,
  publishVoiceBusEntry,
  recordVoiceSent,
  resolveIncomingVoiceFromBus,
  stripInlineVoiceTag,
  synthesizeVoiceBuffer,
  unmuteVoiceForChat,
} from './tts.js';
import {
  appendSingDebugLog,
  archiveSentSong,
  decideSingHint,
  extractInlineSingDirective,
  hasSingIntentText,
  isOwnerSingWindowActive,
  isSingAllowedInScene,
  markOwnerSingAuthorized,
  neutralizeIncomingSingTag,
  recordSingSent,
  runSingCover,
  stripInlineSingTag,
} from './sing.js';
import { processIncomingVideos, resolveFfmpegBin } from './video.js';
import { shouldSkipVoiceAsrForSender, transcribeIncomingVoice } from './voice-asr.js';

const runtime = getBotRuntime();
const ROOT = runtime.dataRoot;
const config = loadConfig(ROOT);

const instanceLock = acquireSingleInstanceLock({
  dataRoot: ROOT,
  botId: config.snowluma?.botId || 0,
});
if (!instanceLock.ok) {
  const reason =
    instanceLock.kind === 'account'
      ? `同一个机器人账号（${config.snowluma?.botId}）已在运行中`
      : `当前 Bot 目录（${ROOT}）已在运行中`;
  console.error(`\n[单实例保护] ${reason}（PID: ${instanceLock.existingPid || '未知'}），已阻止重复启动！`);
  if (instanceLock.existingDataRoot) {
    console.error(`[单实例保护] 已有实例目录: ${instanceLock.existingDataRoot}`);
  }
  console.error('[单实例保护] 如需重启，请先关闭之前运行的窗口后再重新启动。\n');
  process.exit(1);
}
configureContextFade(config.contextFade);
configureEmotion(config.emotion);
configureTodos(config.todos);
configureForward(config.forward);
configureMemoryDb({ pythonBin: config.paths.pythonBin });

const personaPath = resolveBotResourcePath(config.paths.personaFile || 'roles/persona.txt', ROOT, runtime.codeRoot);
const toolsPromptPath = config.paths.toolsPromptFile
  ? resolveBotResourcePath(config.paths.toolsPromptFile, ROOT, runtime.codeRoot)
  : '';
const LOG_TAG = runtime.isSubBot ? `[chat-bridge:${runtime.botName}]` : '[chat-bridge]';

function log(...args) {
  const t = new Date().toTimeString().slice(0, 8);
  console.log(`${t} ${LOG_TAG}`, ...args);
}

const proxyUrl = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || config.proxyUrl || '';
if (proxyUrl) {
  setGlobalDispatcher(
    new EnvHttpProxyAgent({
      httpProxy: proxyUrl,
      httpsProxy: proxyUrl,
      noProxy: '127.0.0.1,localhost',
    })
  );
  log(`已启用代理: ${proxyUrl}（127.0.0.1/localhost 自动直连）`);
}

const trustedGroupSet = new Set((config.memoryPrivacy?.trustedGroups || []).map(String));
const privateMemoryGroupSet = new Set((config.memoryPrivacy?.privateMemoryGroups || []).map(String));

function getPersona() {
  return loadPersona(personaPath);
}

function getToolsPrompt() {
  if (!toolsPromptPath) return '';
  try {
    if (fs.existsSync(toolsPromptPath)) {
      const content = fs.readFileSync(toolsPromptPath, 'utf8').trim();
      return content ? `\n\n${content}` : '';
    }
  } catch {}
  return '';
}

function getSystemInstruction(chatKey = '') {
  const base = getPersona().prompt;
  if (chatKey === 'internal:diary') {
    return `${base}${formatMemoriesForPrompt()}`;
  }
  const toolsGuide = getToolsPrompt();
  // 隐私分级注入（严格校验 private:<ownerId>，非主人私聊与外部普通群 0 字注入）：
  const memories = formatMemoryPromptForChat(chatKey, {
    ownerId: config.ownerId,
    trustedGroups: config.memoryPrivacy?.trustedGroups || [],
    privateMemoryGroups: config.memoryPrivacy?.privateMemoryGroups || [],
  });
  return `${base}${toolsGuide}${memories}`;
}

function collectConfiguredSecrets(cfg) {
  const list = [];
  if (cfg?.snowluma?.accessToken) list.push(cfg.snowluma.accessToken);
  for (const p of Object.values(cfg?.llm?.providers || {})) {
    if (p && typeof p === 'object' && typeof p.apiKey === 'string' && p.apiKey.trim()) {
      list.push(p.apiKey.trim());
    }
  }
  for (const p of Object.values(cfg?.imageGen?.providers || {})) {
    if (p && typeof p === 'object' && typeof p.apiKey === 'string' && p.apiKey.trim()) {
      list.push(p.apiKey.trim());
    }
  }
  if (typeof cfg?.helperLlm?.apiKey === 'string' && cfg.helperLlm.apiKey.trim()) {
    const resolvedHelperKey = cfg.helperLlm.apiKey
      .replace(/\$\{([A-Za-z0-9_]+)\}/g, (_, k) => process.env[k] || '')
      .trim();
    if (resolvedHelperKey) list.push(resolvedHelperKey);
  }
  if (typeof cfg?.tts?.apiKey === 'string' && cfg.tts.apiKey.trim()) {
    const resolvedTtsKey = cfg.tts.apiKey
      .replace(/\$\{([A-Za-z0-9_]+)\}/g, (_, k) => process.env[k] || '')
      .trim();
    if (resolvedTtsKey) list.push(resolvedTtsKey);
  }
  return list;
}

const safetyGuard = createSafetyGuard(config.safety, {
  extraSecrets: collectConfiguredSecrets(config),
  log,
});

async function rawSendOneBot(action, payload) {
  const url = `${config.snowluma.httpUrl.replace(/\/$/, '')}/${action}`;
  const headers = { 'Content-Type': 'application/json' };
  if (config.snowluma.accessToken) {
    headers.Authorization = `Bearer ${config.snowluma.accessToken}`;
  }
  const hasRecord =
    Array.isArray(payload?.message) && payload.message.some((seg) => seg && seg.type === 'record');
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(hasRecord ? 45000 : 15000),
  });
  if (!res.ok) {
    throw new Error(`OneBot HTTP ${res.status}: ${await res.text()}`);
  }
  return res.json().catch(() => ({}));
}

const sendOneBot = safetyGuard.wrapSendOneBot(rawSendOneBot);

const tools = buildTools({
  enableGoogleSearch: config.tools?.googleSearch === true,
  enableWebSearch: config.tools?.webSearch !== false,
});
// 启动期 fail-fast 校验：对照 buildTools() 全量注册表核验 CORE_ALWAYS_TOOLS 与 TOOL_BUCKETS
validateToolBucketsRegistry(buildTools({ enableWebSearch: true }));
const memeDir = path.resolve(ROOT, config.paths.memeDir || 'tools/meme');
const diaryDir = path.resolve(ROOT, config.paths.diaryDir || 'tools/Diary');
const imageGenConfig = resolveImageGenConfig(config);
const executeTool = createToolExecutor({
  sendOneBot,
  log,
  ownerId: config.ownerId,
  ownerTitle: config.identity?.ownerTitle || '主人',
  identity: config.identity || null,
  botId: config.snowluma?.botId,
  allowGroups: config.allow?.groups || [],
  trustedGroups: config.memoryPrivacy?.trustedGroups || [],
  privateMemoryGroups: config.memoryPrivacy?.privateMemoryGroups || [],
  denyGroups: config.deny?.groups || [],
  denyPrivate: config.deny?.private || [],
  summaryConfig: config.summary,
  memeDir,
  diaryDir,
  imageGenConfig,
  enableEmotion: config.emotion?.enabled !== false,
  enableTodos: config.todos?.enabled !== false,
  enableSlang: config.slang?.enabled !== false,
  forwardConfig: config.forward,
  watchVideoConfig: config.video?.watchVideo || {},
  pythonBin: config.paths?.pythonBin || '',
  getBotName: () => getPersona().name,
  getReferencePath: () => getPersona().referencePath,
  onMessageSent: (res) => rememberMyMessageId(res),
  onOwnerShareSent: () => recordOwnerShareSent(),
  sendReply: (ev, txt, opts) => sendReply(ev, txt, opts),
});

// 解析 config.json 中的 "${ENV_VAR}" 占位符，同时支持直接明文填写和 .env 环境变量回退
function expandEnvString(val) {
  if (typeof val !== 'string') return '';
  return val.replace(/\$\{([A-Za-z0-9_]+)\}/g, (_, k) => process.env[k] || '').trim();
}

function resolveLlmConfig() {
  const llm = config.llm || {};
  // 新版统一格式：config.llm.active + config.llm.providers[active]
  if (llm.providers && typeof llm.providers === 'object') {
    const activeName = String(llm.active || '').trim();
    const entry = llm.providers[activeName];
    if (!entry) {
      throw new Error(
        `config.json 的 llm.active="${activeName}" 在 llm.providers 中不存在（可用：${Object.keys(llm.providers).filter((k) => !k.startsWith('_')).join(', ')}）`
      );
    }
    const protocol = entry.protocol || activeName;
    const envFallbackKey =
      process.env[`${activeName.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`] ||
      process.env.LLM_API_KEY ||
      (protocol === 'gemini' ? process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY : '') ||
      (protocol === 'anthropic' ? process.env.ANTHROPIC_API_KEY : '') ||
      (protocol === 'openai' ? process.env.OPENAI_API_KEY : '');

    return {
      providerName: activeName,
      protocol,
      sessionMode: String(entry.sessionMode || llm.sessionMode || '').trim(),
      apiKey: expandEnvString(entry.apiKey) || envFallbackKey || '',
      baseUrl: expandEnvString(entry.baseUrl) || process.env.LLM_BASE_URL || '',
      binPath: expandEnvString(entry.binPath) || '',
      model: String(entry.model || '').trim(),
      fallbackModels: Array.isArray(entry.fallbackModels) ? entry.fallbackModels.filter(Boolean) : [],
      temperature: entry.temperature ?? llm.temperature ?? 1.0,
      presencePenalty: entry.presencePenalty ?? llm.presencePenalty ?? null,
      frequencyPenalty: entry.frequencyPenalty ?? llm.frequencyPenalty ?? null,
      maxTokens: entry.maxTokens ?? llm.maxTokens ?? 1024,
      thinkingLevel: String(entry.thinkingLevel || '').trim() || String(llm.thinkingLevel || '').trim(),
      thinkingBudget: Number(entry.thinkingBudget || 0) || Number(llm.thinkingBudget || 0),
      maxContextTurns: entry.maxContextTurns ?? llm.maxContextTurns ?? 20,
    };
  }

  // 向后兼容旧版扁平 config.gemini / config.llm
  const legacy = config.llm || { protocol: 'gemini', ...(config.gemini || {}) };
  const protocol = legacy.protocol || legacy.provider || 'gemini';
  return {
    providerName: legacy.provider || protocol,
    protocol,
    apiKey:
      expandEnvString(legacy.apiKey) ||
      process.env.LLM_API_KEY ||
      process.env.GEMINI_API_KEY ||
      process.env.GOOGLE_API_KEY ||
      process.env.OPENAI_API_KEY ||
      process.env.ANTHROPIC_API_KEY ||
      '',
    baseUrl: expandEnvString(legacy.baseUrl) || process.env.LLM_BASE_URL || '',
    model: String(legacy.model || '').trim(),
    fallbackModels: Array.isArray(legacy.fallbackModels) ? legacy.fallbackModels.filter(Boolean) : [],
    temperature: legacy.temperature ?? 1.0,
    presencePenalty: legacy.presencePenalty ?? null,
    frequencyPenalty: legacy.frequencyPenalty ?? null,
    maxTokens: legacy.maxTokens ?? 1024,
    thinkingLevel: legacy.thinkingLevel ?? '',
    thinkingBudget: legacy.thinkingBudget ?? 0,
    maxContextTurns: legacy.maxContextTurns ?? 20,
  };
}

const activeLlm = resolveLlmConfig();
const llmProvider = activeLlm.providerName;
const llmModel = activeLlm.model;

function getToolsForChat(chatKey, toolContext = {}) {
  if (toolContext?.disableTools || String(chatKey || '').startsWith('internal:')) {
    return [];
  }
  const persona = getPersona();
  const hasReferenceImages =
    listPersonaReferenceImages(persona.referencePath, path.dirname(personaPath)).length > 0;
  return selectToolsForContext(tools, {
    chatKey,
    ownerId: config.ownerId,
    trustedGroups: config.memoryPrivacy?.trustedGroups || [],
    hasReferenceImages,
    hasImageGen: imageGenConfig.enabled === true,
    enableEmotion: config.emotion?.enabled !== false,
    enableTodos: config.todos?.enabled !== false,
    enableSlang: config.slang?.enabled !== false,
    enableWatchVideo: config.video?.watchVideo?.enabled !== false,
    allowedToolNames: toolContext?.routedToolNames || null,
  });
}

const llm = createLlmClient({
  ...activeLlm,
  tools,
  getTools: getToolsForChat,
  executeTool,
  getSystemInstruction,
});

/**
 * 解析共用免费小模型（config.helperLlm）：多 Bot 共用根目录 .env 一份 Key（如智谱 glm-4-flash），
 * 供滚动聊天摘要（summary）、群聊语义裁判（semanticJudge）与后台异步偷学新梗共同复用。
 */
function resolveHelperLlm() {
  const h = config.helperLlm || {};
  if (h.enabled === false) {
    return { enabled: false, client: null, model: '', label: '关' };
  }
  const proto = String(h.protocol || 'openai').trim().toLowerCase();
  if (proto === 'agy-cli' || proto === 'agy' || proto === 'antigravity') {
    return { enabled: false, client: null, model: '', label: '未启用(仅支持HTTP协议)' };
  }
  const baseUrl = expandEnvString(h.baseUrl || '');
  const envFallbackKey =
    (baseUrl.includes('bigmodel.cn') ? process.env.ZHIPU_API_KEY : '') ||
    (baseUrl.includes('siliconflow') ? process.env.SILICONFLOW_API_KEY : '') ||
    (proto === 'gemini' || proto === 'google' ? process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY : '') ||
    process.env.HELPER_LLM_API_KEY ||
    '';
  const apiKey = expandEnvString(h.apiKey || '') || envFallbackKey || '';
  const model = String(h.model || '').trim();
  const fallbacks = Array.isArray(h.fallbackModels) ? h.fallbackModels.filter(Boolean) : [];
  if (!apiKey || apiKey.startsWith('请替换') || apiKey.startsWith('your_') || !model) {
    return { enabled: false, client: null, model: '', label: '未配置Key(自动回退)' };
  }
  if ((proto === 'openai' || proto === 'deepseek' || proto === 'anthropic' || proto === 'claude') && !baseUrl) {
    return { enabled: false, client: null, model: '', label: '未配置baseUrl(自动回退)' };
  }
  try {
    const client = createLlmClient({
      providerName: 'helper-llm',
      protocol: proto,
      apiKey,
      baseUrl,
      model,
      fallbackModels: fallbacks,
      temperature: 0.2,
      maxTokens: 900,
      thinkingLevel: 'none',
      tools: [],
      getSystemInstruction: () => '',
    });
    if (client?.supportsQuickJudge && typeof client.quickText === 'function') {
      return { enabled: true, client, model, label: `共用小模型(${proto}/${model})` };
    }
  } catch (err) {
    log('初始化共用小模型失败（已自动回退）:', err?.message || err);
  }
  return { enabled: false, client: null, model: '', label: '初始化失败(自动回退)' };
}

const helperLlm = resolveHelperLlm();

/**
 * 解析群聊后续语义裁判客户端（零额外配置自动适配）：
 *   1. 若显式指定了 semanticJudge.provider -> 用该 HTTP 提供商；
 *   2. 若已配置共用免费小模型（helperLlm）-> 优先复用（省主模型额度、极速判定）；
 *   3. 若当前主模型是 HTTP 协议（DeepSeek/OpenAI/Gemini/Claude）-> 直接复用当前模型（关思考、0 工具、max_tokens=16）；
 *   4. 若当前主模型是 agy-cli：优先探测已配置有效 Key 的 HTTP 轻量模型，没有则自动降级为主模型 [SKIP] 静默权。
 */
function resolveSemanticJudge() {
  const sj = config.groupTrigger?.semanticJudge || {};
  if (sj.enabled === false) {
    return { mode: 'off', client: null, model: '', label: '关' };
  }
  const reqMode = String(sj.mode || 'auto').trim().toLowerCase();
  if (reqMode === 'off' || reqMode === 'none') {
    return { mode: 'off', client: null, model: '', label: '关' };
  }
  if (reqMode === 'skip') {
    return { mode: 'skip', client: null, model: '', label: '主模型[SKIP]静默权' };
  }

  const providers = config.llm?.providers && typeof config.llm.providers === 'object' ? config.llm.providers : {};
  const buildHttpJudge = (pName, modelOverride = '') => {
    const entry = providers[pName];
    if (!entry || typeof entry !== 'object') return null;
    const proto = String(entry.protocol || pName).trim().toLowerCase();
    if (proto === 'agy-cli' || proto === 'agy' || proto === 'antigravity') return null;
    const envFallbackKey =
      process.env[`${pName.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`] ||
      process.env.LLM_API_KEY ||
      (proto === 'gemini' || proto === 'google' ? process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY : '') ||
      (proto === 'anthropic' || proto === 'claude' ? process.env.ANTHROPIC_API_KEY : '') ||
      (proto === 'openai' || proto === 'deepseek' ? process.env.OPENAI_API_KEY : '');
    const apiKey = expandEnvString(entry.apiKey) || envFallbackKey || '';
    const baseUrl = expandEnvString(entry.baseUrl) || process.env.LLM_BASE_URL || '';
    const fallbacks = Array.isArray(entry.fallbackModels) ? entry.fallbackModels.filter(Boolean) : [];
    const targetModel =
      String(modelOverride || '').trim() ||
      (proto === 'gemini' || proto === 'google' ? String(config.mediaArchive?.captionModel || '').trim() : '') ||
      fallbacks[0] ||
      String(entry.model || '').trim();
    if (!apiKey || apiKey.startsWith('请替换') || !targetModel) return null;
    if ((proto === 'openai' || proto === 'deepseek' || proto === 'anthropic' || proto === 'claude') && !baseUrl) {
      return null;
    }
    try {
      const client = createLlmClient({
        providerName: `${pName}-judge`,
        protocol: proto,
        apiKey,
        baseUrl,
        model: targetModel,
        fallbackModels: fallbacks,
        temperature: 0,
        maxTokens: 16,
        thinkingLevel: 'none',
        tools: [],
        getSystemInstruction: () => '',
      });
      if (client?.supportsQuickJudge && typeof client.quickText === 'function') {
        return { mode: 'http', client, model: targetModel, label: `轻量HTTP裁判(${pName}/${targetModel})` };
      }
    } catch {}
    return null;
  };

  const explicitProvider = String(sj.provider || '').trim();
  const explicitModel = String(sj.model || '').trim();
  if (explicitProvider) {
    const ext = buildHttpJudge(explicitProvider, explicitModel);
    if (ext) return ext;
  }

  if (helperLlm.enabled && helperLlm.client) {
    return {
      mode: 'http',
      client: helperLlm.client,
      model: explicitModel || helperLlm.model,
      label: `共用小模型裁判(${explicitModel || helperLlm.model})`,
    };
  }

  if (llm?.supportsQuickJudge && typeof llm.quickText === 'function') {
    const targetModel = explicitModel || llmModel;
    return {
      mode: 'http',
      client: llm,
      model: explicitModel,
      label: `复用当前模型(${llmProvider}/${targetModel}, 关思考极速判定)`,
    };
  }

  // 主模型是 agy-cli 且未显式指定裁判：优先找已配好 Key 的轻量 HTTP 提供商，否则退回主模型 [SKIP]
  const preferredOrder = ['gemini', 'deepseek', 'openai', 'claude', ...Object.keys(providers)];
  const tried = new Set();
  for (const pName of preferredOrder) {
    if (!pName || pName.startsWith('_') || tried.has(pName)) continue;
    tried.add(pName);
    const ext = buildHttpJudge(pName, explicitModel);
    if (ext) return ext;
  }

  if (reqMode === 'http') {
    return { mode: 'off', client: null, model: '', label: '关(无可用HTTP裁判)' };
  }
  return { mode: 'skip', client: null, model: '', label: '主模型[SKIP]静默权' };
}

const semanticJudge = resolveSemanticJudge();

function getSummaryHelperClient() {
  if (helperLlm.enabled && helperLlm.client) {
    return { client: helperLlm.client, model: helperLlm.model };
  }
  if (semanticJudge?.mode === 'http' && semanticJudge.client) {
    return { client: semanticJudge.client, model: semanticJudge.model || '' };
  }
  return { client: null, model: '' };
}

/**
 * 解析后台图片图注客户端（优先走免费视觉小模型，如智谱免费 glm-4v-flash，不消耗 agy-cli 额度也兼容纯文本主模型）
 */
function getImageCaptionClient() {
  const explicitModel = String(config.mediaArchive?.captionModel || '').trim();
  const helperBaseUrl = expandEnvString(config.helperLlm?.baseUrl || '');
  if (helperLlm.enabled && helperLlm.client && typeof helperLlm.client.captionImages === 'function') {
    if (explicitModel) {
      return { client: helperLlm.client, model: explicitModel };
    }
    if (helperBaseUrl.includes('bigmodel.cn')) {
      return { client: helperLlm.client, model: 'glm-4v-flash' };
    }
  }
  if (llm?.sessionMode !== 'persistent' && typeof llm.captionImages === 'function') {
    return { client: llm, model: explicitModel };
  }
  return null;
}

function notifySummaryOnMessage(chatKey, { isProactive = false, isOwnerSender = false } = {}) {
  const { client, model } = getSummaryHelperClient();
  if (!client) return;
  const botName = getPersona().name;
  if (config.summary?.enabled !== false) {
    noteMessageForSummary({
      chatKey,
      helperClient: client,
      preferredModel: model,
      summaryConfig: config.summary,
      botName,
      ownerId: config.ownerId,
      ownerTitle: config.identity?.ownerTitle || '主人',
      identity: config.identity || null,
      isProactive,
      log,
    });
  }
  if (config.timeline?.enabled !== false) {
    noteMessageForTimeline({
      chatKey,
      isOwnerSender,
      isProactive,
      ownerId: config.ownerId,
      trustedGroups: config.memoryPrivacy?.trustedGroups || [],
      helperClient: client,
      preferredModel: model,
      timelineConfig: config.timeline,
      botName,
      ownerTitle: config.identity?.ownerTitle || '主人',
      log,
    });
  }
  if (isOwnerSender && shouldRunAutoMemory(config.autoMemory, llm.sessionMode)) {
    noteOwnerMessageForAutoMemory({
      chatKey,
      isOwnerSender,
      ownerId: config.ownerId,
      trustedGroups: config.memoryPrivacy?.trustedGroups || [],
      sessionMode: llm.sessionMode,
      autoMemoryConfig: config.autoMemory,
      helperClient: client,
      preferredModel: model,
      botName,
      ownerTitle: config.identity?.ownerTitle || '主人',
      log,
    });
  }
  if (shouldRunAutoRecall(config.autoRecall, llm.sessionMode)) {
    noteMessageForSemanticIndex({
      autoRecallConfig: config.autoRecall,
      ownerId: config.ownerId,
      trustedGroups: config.memoryPrivacy?.trustedGroups || [],
      log,
    });
  }
}

// 仅对 persistent（长连接型，如 agy-cli）去重未变化的摘要、待办与今日大事记，防止常驻会话历史重复堆积；
// http 与 other 型每轮无状态重建，必须完整注入绝不跳过。
const persistentInjectCache = new Map();
function filterBlocksForSessionMode(chatKey, { summaryBlock = '', todoBlock = '', timelineBlock = '' } = {}) {
  if (llm.sessionMode !== 'persistent') {
    return { summaryBlock, todoBlock, timelineBlock };
  }
  const prev = persistentInjectCache.get(chatKey) || { summarySig: '', todoSig: '', timelineSig: '' };
  const nextSummary = summaryBlock && summaryBlock === prev.summarySig ? '' : summaryBlock;
  const nextTodo = todoBlock && todoBlock === prev.todoSig ? '' : todoBlock;
  const nextTimeline = timelineBlock && timelineBlock === prev.timelineSig ? '' : timelineBlock;
  persistentInjectCache.set(chatKey, {
    summarySig: summaryBlock || prev.summarySig,
    todoSig: todoBlock || prev.todoSig,
    timelineSig: timelineBlock || prev.timelineSig,
  });
  return { summaryBlock: nextSummary, todoBlock: nextTodo, timelineBlock: nextTimeline };
}

function getActiveSummaryChatKeys() {
  const keys = [];
  if (config.ownerId) keys.push(`private:${config.ownerId}`);
  const configuredGroups = normalizeGroupIdList(config.summary?.groups);
  const candidateGroupIds =
    configuredGroups.length > 0
      ? configuredGroups
      : normalizeGroupIdList([
          ...(config.allow?.groups || []),
          ...(config.memoryPrivacy?.trustedGroups || []),
          ...(config.memoryPrivacy?.privateMemoryGroups || []),
        ]);
  for (const gid of candidateGroupIds) {
    if (gid && isGroupSummaryAllowed(gid, config.summary)) {
      keys.push(`group:${gid}`);
    }
  }
  return keys;
}

function triggerBackgroundSummaryWarmup() {
  const { client, model } = getSummaryHelperClient();
  if (!client) return;
  const botName = getPersona().name;
  if (config.summary?.enabled !== false) {
    void warmupSummaries({
      chatKeys: getActiveSummaryChatKeys(),
      helperClient: client,
      preferredModel: model,
      summaryConfig: config.summary,
      botName,
      ownerId: config.ownerId,
      ownerTitle: config.identity?.ownerTitle || '主人',
      identity: config.identity || null,
      log,
    });
  }
  if (config.timeline?.enabled !== false) {
    void refreshTodayTimeline({
      helperClient: client,
      preferredModel: model,
      timelineConfig: config.timeline,
      botName,
      ownerId: config.ownerId,
      ownerTitle: config.identity?.ownerTitle || '主人',
      trustedGroups: config.memoryPrivacy?.trustedGroups || [],
      force: true,
      log,
    });
  }
  if (shouldRunAutoRecall(config.autoRecall, llm.sessionMode)) {
    void syncSemanticVectors({
      autoRecallConfig: config.autoRecall,
      ownerId: config.ownerId,
      trustedGroups: config.memoryPrivacy?.trustedGroups || [],
      maxItemsPerSync: 96,
      log,
    });
  }
  if (shouldRunAutoMemory(config.autoMemory, llm.sessionMode)) {
    void runAutoMemoryExtract({
      helperClient: client,
      preferredModel: model,
      autoMemoryConfig: config.autoMemory,
      sessionMode: llm.sessionMode,
      botName,
      ownerId: config.ownerId,
      ownerTitle: config.identity?.ownerTitle || '主人',
      trustedGroups: config.memoryPrivacy?.trustedGroups || [],
      log,
    });
  }
}

// 每个会话串行排队，避免并发消息打乱 previous_interaction_id
const chatQueues = new Map();
function enqueue(chatKey, task) {
  const prev = chatQueues.get(chatKey) || Promise.resolve();
  const next = prev.then(task, task).finally(() => {
    if (chatQueues.get(chatKey) === next) chatQueues.delete(chatKey);
  });
  chatQueues.set(chatKey, next);
  return next;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 追踪各会话收到新消息的序号：用于群聊思考期间有新消息插队时自动带引用回复
const chatIncomingSeq = new Map();
// 追踪主人在各个群最近一次发言时间戳（供群聊乐子单向搬运判断主人是否在场）
const lastOwnerGroupSpeakAt = new Map();

// 记录机器人自己发出去的消息 ID（用来判断群友是否引用了机器人）
const myMessageIds = new Set();
function rememberMyMessageId(res) {
  const id = res?.data?.message_id;
  if (!id) return;
  myMessageIds.add(String(id));
  if (myMessageIds.size > 300) {
    const first = myMessageIds.values().next().value;
    myMessageIds.delete(first);
  }
}

/** 将超长单段按自然标点智能切分为 <= maxChars 的子段，避免超长被整条拒发 */
function splitLongSegment(seg, maxChars = 500) {
  const text = String(seg || '').trim();
  if (!text) return [];
  if (!maxChars || maxChars <= 0 || text.length <= maxChars) return [text];

  const chunks = [];
  let rest = text;
  const minCut = Math.max(20, Math.floor(maxChars * 0.45));
  while (rest.length > maxChars) {
    const slice = rest.slice(0, maxChars);
    let cut = -1;
    for (let i = slice.length - 1; i >= minCut; i--) {
      const ch = slice[i];
      if ('\n。！？!?；;'.includes(ch)) {
        cut = i + 1;
        break;
      }
    }
    if (cut < 0) {
      for (let i = slice.length - 1; i >= minCut; i--) {
        const ch = slice[i];
        if ('，,、 '.includes(ch)) {
          cut = i + 1;
          break;
        }
      }
    }
    if (cut < 0) cut = maxChars;
    const head = rest.slice(0, cut).trim();
    if (head) chunks.push(head);
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

/**
 * 将长回复按换行拆分为 1~maxParts 条聊天消息气泡短消息，剥离常见 Markdown 加粗符号，
 * 并对单条超过 maxChars（默认 500 字）的段落自动按标点二次切分。
 */
function splitBurstMessages(text, maxParts = 4, maxChars = 500) {
  const cleaned = text
    .replace(/\r\n/g, '\n')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .trim();
  if (!cleaned) return [];
  const lines = cleaned
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const grouped =
    lines.length <= maxParts
      ? lines
      : [...lines.slice(0, maxParts - 1), lines.slice(maxParts - 1).join('\n')];

  if (!maxChars || maxChars <= 0) return grouped;
  const result = [];
  for (const part of grouped) {
    result.push(...splitLongSegment(part, maxChars));
  }
  // 极端超长防刷屏上限：最多允许 maxParts + 2 条气泡
  const hardCap = Math.max(maxParts, maxParts + 2);
  if (result.length > hardCap) {
    const kept = result.slice(0, hardCap);
    const last = kept[kept.length - 1];
    kept[kept.length - 1] =
      last.length >= maxChars ? `${last.slice(0, Math.max(1, maxChars - 1))}…` : `${last}…`;
    return kept;
  }
  return result;
}

const BUILTIN_CLICHE_ENCYCLOPEDIA_RE =
  /(?:这个梗(?:出自|源于|来自)|原出处(?:是|为)|原曲(?:是|来自)|空耳(?:自|来自|源于)|科普一下|简单来说就是|综上所述|总而言之)/;
const BUILTIN_CLICHE_BULLET_RE = /(?:^|\n)\s*(?:1[.、]|一、)[\s\S]{4,}\n\s*(?:2[.、]|二、)/;
const ASKING_FOR_EXPLAIN_RE = /(?:科普|出处|啥意思|什么意思|怎么来的|原曲|原版|解释一下|来源|百科)/;
const ASKING_FOR_LIST_RE = /(?:怎么|如何|推荐|对比|区别|列出|步骤|教程|名单|有哪些|总结|分析|几个|哪些)/;

/** 轻量“防八股传染”检测：拦截百科科普腔、闲聊客服分点腔及用户自定义八股正则（正经问科普/攻略时自动放行） */
function detectReplyCliche(replyText, incomingText, filterCfg = {}) {
  if (filterCfg.enabled === false) return '';
  const clean = extractInlineReplyDirective(stripInlineSingTag(stripInlineVoiceTag(replyText))).text;
  if (!clean) return '';
  const userText = String(incomingText || '');

  if (!ASKING_FOR_EXPLAIN_RE.test(userText) && BUILTIN_CLICHE_ENCYCLOPEDIA_RE.test(clean)) {
    return '百科科普腔';
  }
  if (!ASKING_FOR_LIST_RE.test(userText) && BUILTIN_CLICHE_BULLET_RE.test(clean)) {
    return '客服分点腔';
  }
  const customPatterns = Array.isArray(filterCfg.patterns) ? filterCfg.patterns : [];
  for (const rawPat of customPatterns) {
    const patStr = String(rawPat || '').trim();
    if (!patStr) continue;
    try {
      if (new RegExp(patStr, 'i').test(clean)) {
        return `自定义八股(${patStr.slice(0, 20)})`;
      }
    } catch {}
  }
  return '';
}

/**
 * 拟人化分条发送回复（条间按字数停顿 + 可配概率长停顿 + 逐条 try/catch 容错）：
 *   逐条按真实 OneBot message_id 写入 state/memory.db 与内存 recentBuffers，
 *   确保与离线同步拉取的群/私聊历史 1 对 1 精准去重，且引用任意一条气泡都能秒命中缓存。
 */
function isFaceEnabled() {
  return config.expression?.enabled !== false && config.expression?.faceEnabled !== false;
}

function sanitizeReplyForHistory(text) {
  const clean = stripInlineMemeTag(stripInlineSingTag(stripInlineVoiceTag(text)));
  return isFaceEnabled() ? clean : stripKnownFaceShortcodes(clean);
}

/** 后台异步执行点歌翻唱并将成品 MP3 以 QQ 语音条发出（不阻塞主回复，带全局显卡单队列锁与同机台词总线通知） */
function dispatchAsyncSingCover(event, chatKey, singDirective, botName) {
  if (!singDirective?.active || !singDirective.query) return;
  const q = singDirective.query;
  const startMsg = `START chat=${chatKey} query="${q}" start=${singDirective.startSec >= 0 ? singDirective.startSec + 's' : 'auto'} dur=${singDirective.durationSec || config.sing?.defaultDurationSec || 35}s pitch=${singDirective.pitch}`;
  appendSingDebugLog(startMsg);
  log(
    `[sing] 接单异步翻唱 ${chatKey}: "${q}" (start=${singDirective.startSec >= 0 ? singDirective.startSec + 's' : 'auto'}, dur=${singDirective.durationSec || config.sing?.defaultDurationSec || 35}s, pitch=${singDirective.pitch})`
  );

  (async () => {
    try {
      const res = await runSingCover({
        query: q,
        startSec: singDirective.startSec,
        durationSec: singDirective.durationSec,
        pitch: singDirective.pitch,
        genre: singDirective.genre,
        singConfig: config.sing,
        log,
      });
      if (!res.ok || !res.buffer) {
        log(`[sing] 翻唱未发出 (${chatKey}, "${q}"): ${res.error || '未知错误'}`);
        return;
      }

      const songLabel = res.title || q;
      const recordSegs = [{ type: 'record', data: { file: `base64://${res.buffer.toString('base64')}` } }];
      const busId =
        event.message_type === 'group'
          ? publishVoiceBusEntry({
              chatKey,
              senderId: config.snowluma.botId,
              senderName: botName,
              text: `翻唱了一段《${songLabel}》（${Math.round(res.durationSec)}秒）`,
              instruction: '唱歌翻唱',
            })
          : '';

      let sRes = null;
      try {
        if (event.message_type === 'private') {
          sRes = await sendOneBot('send_private_msg', { user_id: event.user_id, message: recordSegs });
        } else if (event.message_type === 'group') {
          sRes = await sendOneBot('send_group_msg', { group_id: event.group_id, message: recordSegs });
        }
      } catch (sendErr) {
        if (busId) finalizeVoiceBusEntry(busId, { status: 'failed' });
        appendSingDebugLog(`SEND_ERR chat=${chatKey} song="${songLabel}" err=${sendErr?.message || sendErr}`);
        log(`[sing] 发送唱歌语音条失败 (${chatKey}, "${songLabel}"): ${sendErr?.message || sendErr}`);
        return;
      }

      if (!sRes) return;
      rememberMyMessageId(sRes);
      recordSingSent(chatKey);
      const sMsgId = sRes?.data?.message_id != null ? String(sRes.data.message_id) : '';
      if (busId) finalizeVoiceBusEntry(busId, { messageId: sMsgId, status: 'sent' });
      if (event.message_type === 'group') {
        const gKey = String(event.group_id);
        lastGroupBotReplyAt.set(gKey, Date.now());
        lastGroupBotReplyText.set(gKey, `[唱歌] ${songLabel}`.slice(0, 300));
      }

      archiveSentSong({
        buffer: res.buffer,
        ext: res.ext,
        chatKey,
        messageId: sMsgId,
        title: songLabel,
        query: q,
        singConfig: config.sing,
      });

      const singRecordText = `[唱歌] 翻唱了《${songLabel}》(${Math.round(res.durationSec)}s)`;
      recordRecentMessage(chatKey, {
        message_id: sMsgId || 'self',
        time: formatNow().slice(11, 16),
        user_id: String(config.snowluma.botId || ''),
        sender: `我·${botName}`,
        text: singRecordText.slice(0, 120),
      });
      saveChatMessageToDb({
        scope: event.message_type === 'group' ? 'group' : 'private',
        groupId: event.message_type === 'group' ? event.group_id : null,
        messageId: sMsgId,
        who: config.snowluma.botId,
        whoName: botName,
        isSelf: true,
        isOwner: false,
        isTriggered: true,
        text: singRecordText,
      }).catch(() => {});

      log(
        `[sing] 已发送翻唱 ${chatKey}: 《${songLabel}》 (${res.durationSec}s, pitch=${res.pitchUsed >= 0 ? '+' : ''}${res.pitchUsed}, align=${res.alignMs}ms, cache=${res.cacheHit ? 'HIT' : 'MISS'}, 耗时=${res.elapsedSec}s, ${Math.max(1, Math.round(res.buffer.length / 1024))}KB)`
      );
    } catch (err) {
      log(`[sing] 异步翻唱异常 (${chatKey}, "${q}"): ${err?.message || err}`);
    }
  })();
}

async function sendReply(event, text, { replyToMessageId = '', isProactive = false, isOwner = false } = {}) {
  const chatKey =
    event.message_type === 'group' ? `group:${event.group_id}` : `private:${event.user_id}`;
  const voiceParsed = extractInlineVoiceDirective(text);
  if (voiceParsed.action === 'mute') {
    const mins = voiceParsed.muteMinutes || Number(config.tts?.defaultMuteMinutes ?? 30);
    muteVoiceForChat(chatKey, { minutes: mins, by: 'self', reason: '角色主动静音' });
    log(`[tts] 角色主动开启语音静音 ${chatKey} (${mins} 分钟)`);
  } else if (voiceParsed.action === 'unmute') {
    unmuteVoiceForChat(chatKey);
    log(`[tts] 角色主动解除语音静音 ${chatKey}`);
  }

  const singParsed = extractInlineSingDirective(voiceParsed.text);
  const canRunSing =
    !isProactive &&
    singParsed.active &&
    isSingAllowedInScene(chatKey, config.sing, { isOwner });

  const parsed = extractInlineReplyDirective(singParsed.text);
  const memeParsed = extractInlineMemeDirectives(parsed.text);
  const enableFace = isFaceEnabled();
  const cleanReplyText = enableFace ? memeParsed.text : stripKnownFaceShortcodes(memeParsed.text);
  const maxBurst = Math.max(1, Math.min(8, Number(config.reply?.maxBurstParts ?? 4)));
  const maxChars = Math.max(0, Number(config.safety?.maxMessageChars ?? 500));
  const parts = splitBurstMessages(cleanReplyText, maxBurst, maxChars);
  const memeQueries = config.expression?.memeEnabled !== false ? memeParsed.memeQueries : [];
  if (parts.length === 0 && memeQueries.length === 0 && !canRunSing) return '';

  const rawReplyId = String(replyToMessageId || parsed.replyToMessageId || '').trim();
  const replyIdStr = /^-?\d+$/.test(rawReplyId) ? rawReplyId : '';
  const botName = getPersona().name;
  const useTypingDelay = config.reply?.typingDelay !== false;
  const burstBase = Math.max(0, Number(config.reply?.burstBaseMs ?? 1500));
  const burstPerChar = Math.max(0, Number(config.reply?.burstPerCharMs ?? 400));
  const burstMax = Math.max(burstBase, Number(config.reply?.burstMaxMs ?? 12000));
  const burstJitter = Math.max(0, Number(config.reply?.burstJitterMs ?? 600));
  const longGapProb = Math.max(0, Math.min(0.6, Number(config.reply?.longGapProbability ?? 0)));
  const longGapMin = Math.max(1000, Number(config.reply?.longGapMinMs ?? 3000));
  const longGapMax = Math.max(longGapMin, Number(config.reply?.longGapMaxMs ?? 5500));
  let lastMsgId = '';
  let sentAny = false;
  const canTryVoiceOnFirst =
    voiceParsed.action === 'speak' &&
    isVoiceAllowedInScene(chatKey, config.tts) &&
    !getVoiceMuteInfo(chatKey);

  for (let i = 0; i < parts.length; i++) {
    // 首条气泡 0ms 立即发出（收件防抖已自然缓冲，不叠首句等待）；后续拆分气泡按字数拟人打字停顿
    if (i > 0 && useTypingDelay) {
      const isLongGap = longGapProb > 0 && Math.random() < longGapProb;
      const rawBurst =
        burstBase + parts[i].length * burstPerChar + Math.floor(Math.random() * (burstJitter + 1));
      const delay = isLongGap
        ? longGapMin + Math.floor(Math.random() * Math.max(1, longGapMax - longGapMin))
        : Math.min(burstMax, rawBurst);
      if (delay > 0) {
        await sleep(delay);
      }
    }

    // 仅将首条合适的短口语气泡转成语音条（长回复其余气泡自动文字垫着；任何失败静默降级纯文字）
    if (i === 0 && canTryVoiceOnFirst) {
      const speechCheck = prepareSpeechText(parts[0], config.tts);
      if (speechCheck.ok) {
        const ttsApiKey = expandEnvString(config.tts?.apiKey || '') || process.env.DASHSCOPE_API_KEY || '';
        const synth = await synthesizeVoiceBuffer({
          text: speechCheck.text,
          instruction: voiceParsed.instruction,
          ttsConfig: config.tts,
          apiKey: ttsApiKey,
          log,
        });
        if (synth.ok && synth.buffer) {
          const recordSegs = [{ type: 'record', data: { file: `base64://${synth.buffer.toString('base64')}` } }];
          // 群聊发语音前 1ms 写入同机共用台词总线（避免接收方 WS 比发送方 HTTP 返回更快导致时序错位）
          const busId =
            event.message_type === 'group'
              ? publishVoiceBusEntry({
                  chatKey,
                  senderId: config.snowluma.botId,
                  senderName: botName,
                  text: speechCheck.text,
                  instruction: voiceParsed.instruction,
                })
              : '';
          let vRes = null;
          let voiceRateLimited = false;
          try {
            if (event.message_type === 'private') {
              vRes = await sendOneBot('send_private_msg', { user_id: event.user_id, message: recordSegs });
            } else if (event.message_type === 'group') {
              vRes = await sendOneBot('send_group_msg', { group_id: event.group_id, message: recordSegs });
            }
          } catch (vErr) {
            if (busId) finalizeVoiceBusEntry(busId, { status: 'failed' });
            const vCode = String(vErr?.code || '');
            log(`[tts] 发送语音条失败，静默降级为纯文字 (${chatKey}): ${vErr?.message || vErr}`);
            if (vCode === 'RISK_COOLDOWN' || vCode.startsWith('RATE_LIMIT_')) {
              voiceRateLimited = true;
            }
          }
          if (voiceRateLimited) {
            break;
          }
          if (vRes) {
            sentAny = true;
            rememberMyMessageId(vRes);
            recordVoiceSent(chatKey);
            const vMsgId = vRes?.data?.message_id != null ? String(vRes.data.message_id) : '';
            if (busId) finalizeVoiceBusEntry(busId, { messageId: vMsgId, status: 'sent' });
            if (vMsgId) lastMsgId = vMsgId;
            if (event.message_type === 'group') {
              const gKey = String(event.group_id);
              lastGroupBotReplyAt.set(gKey, Date.now());
              lastGroupBotReplyText.set(gKey, parts[0].slice(0, 300));
            }
            archiveSentVoice({
              buffer: synth.buffer,
              ext: synth.ext,
              chatKey,
              messageId: vMsgId,
              text: speechCheck.text,
              instruction: voiceParsed.instruction,
              ttsConfig: config.tts,
            });
            const voiceRecordText = `[语音] ${parts[0]}`;
            recordRecentMessage(chatKey, {
              message_id: vMsgId || 'self',
              time: formatNow().slice(11, 16),
              user_id: String(config.snowluma.botId || ''),
              sender: `我·${botName}`,
              text: voiceRecordText.slice(0, 120),
            });
            saveChatMessageToDb({
              scope: event.message_type === 'group' ? 'group' : 'private',
              groupId: event.message_type === 'group' ? event.group_id : null,
              messageId: vMsgId,
              who: config.snowluma.botId,
              whoName: botName,
              isSelf: true,
              isOwner: false,
              isTriggered: true,
              text: voiceRecordText,
            }).then((r) => {
              if (r && !r.ok && !r.skipped) log('写入记忆库失败(发/语音):', r.error || r);
              else if (i === parts.length - 1) notifySummaryOnMessage(chatKey, { isProactive });
            });
            log(
              `[tts] 已发语音 ${chatKey} (${voiceParsed.instruction || '默认语气'}, ${Math.max(1, Math.round(synth.buffer.length / 1024))}KB): ${speechCheck.text.slice(0, 48)}`
            );
            continue;
          }
        }
      } else {
        log(`[tts] 首句跳过语音转纯文字 (${chatKey}, ${speechCheck.reason}): ${parts[0].slice(0, 40)}`);
      }
    }

    const payloadMsg = buildOneBotMessageWithFaces(parts[i], {
      replyId: i === 0 ? replyIdStr : '',
      enableFace,
    });

    let res;
    try {
      if (event.message_type === 'private') {
        res = await sendOneBot('send_private_msg', { user_id: event.user_id, message: payloadMsg });
      } else if (event.message_type === 'group') {
        res = await sendOneBot('send_group_msg', { group_id: event.group_id, message: payloadMsg });
      }
    } catch (err) {
      const code = String(err?.code || '');
      log(`发送第 ${i + 1}/${parts.length} 条失败 (${chatKey}): ${err?.message || err}`);
      if (code === 'RISK_COOLDOWN' || code.startsWith('RATE_LIMIT_')) {
        break;
      }
      continue;
    }

    sentAny = true;
    rememberMyMessageId(res);
    const msgId = res?.data?.message_id != null ? String(res.data.message_id) : '';
    if (msgId) lastMsgId = msgId;
    if (event.message_type === 'group') {
      const gKey = String(event.group_id);
      lastGroupBotReplyAt.set(gKey, Date.now());
      lastGroupBotReplyText.set(gKey, parts.slice(0, i + 1).join('\n').slice(0, 300));
    }

    recordRecentMessage(chatKey, {
      message_id: msgId || 'self',
      time: formatNow().slice(11, 16),
      user_id: String(config.snowluma.botId || ''),
      sender: `我·${botName}`,
      text: parts[i].slice(0, 120),
    });

    saveChatMessageToDb({
      scope: event.message_type === 'group' ? 'group' : 'private',
      groupId: event.message_type === 'group' ? event.group_id : null,
      messageId: msgId,
      who: config.snowluma.botId,
      whoName: botName,
      isSelf: true,
      isOwner: false,
      isTriggered: true,
      text: parts[i],
    }).then((r) => {
      if (r && !r.ok && !r.skipped) log('写入记忆库失败(发):', r.error || r);
      else if (i === parts.length - 1) notifySummaryOnMessage(chatKey, { isProactive });
    });
  }

  // 若回复末尾带了零轮次内联表情包标签 [meme:名字]，紧跟文字气泡自动发出真图
  if (memeQueries.length > 0) {
    const resolvedFile = resolveLocalMemeFilename(memeDir, memeQueries[0]);
    if (resolvedFile) {
      const read = readMemeBase64(memeDir, resolvedFile);
      if (read.ok) {
        if (parts.length > 0 && useTypingDelay) {
          await sleep(650);
        }
        const imgSegs = [{ type: 'image', data: { file: read.base64 } }];
        try {
          const mRes =
            event.message_type === 'private'
              ? await sendOneBot('send_private_msg', { user_id: event.user_id, message: imgSegs })
              : await sendOneBot('send_group_msg', { group_id: event.group_id, message: imgSegs });
          sentAny = true;
          rememberMyMessageId(mRes);
          recordMemeSent(chatKey);
          const mId = mRes?.data?.message_id != null ? String(mRes.data.message_id) : '';
          if (mId) lastMsgId = mId;
          recordRecentMessage(chatKey, {
            message_id: mId || 'self',
            time: formatNow().slice(11, 16),
            user_id: String(config.snowluma.botId || ''),
            sender: `我·${botName}`,
            text: `[表情包: ${read.filename}]`,
          });
          saveChatMessageToDb({
            scope: event.message_type === 'group' ? 'group' : 'private',
            groupId: event.message_type === 'group' ? event.group_id : null,
            messageId: mId,
            who: config.snowluma.botId,
            whoName: botName,
            isSelf: true,
            isOwner: false,
            isTriggered: true,
            text: `[表情包: ${read.filename}]`,
          }).catch(() => {});
          log(`附带表情包 ${chatKey}: ${read.filename}`);
        } catch (err) {
          log(`发送内联表情包失败 (${chatKey}, ${read.filename}): ${err?.message || err}`);
        }
      }
    }
  }

  if (canRunSing) {
    dispatchAsyncSingCover(event, chatKey, singParsed, botName);
  }

  if (sentAny && typeof intakeManager !== 'undefined' && intakeManager && chatKey) {
    intakeManager.notifyReplied(chatKey, event.message_type === 'group');
  }

  return lastMsgId;
}

/** 下载聊天消息里的图片并编码为 base64（按魔数识别真实格式，兼容 GIF 与无标准 Content-Type 的 CDN） */
async function downloadImage(url, maxBytes) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(12000) });
    if (!res.ok) return null;
    const rawContentType = (res.headers.get('content-type') || '').split(';')[0].trim();
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0 || buf.length > maxBytes) return null;
    const mimeType = detectImageMime(buf, rawContentType);
    if (!mimeType) return null;
    return { data: buf.toString('base64'), mimeType };
  } catch {
    return null;
  }
}

/** 解析 OneBot v11 消息段数组（提取纯文本、图片/动图/商城表情 URL、短视频、合并转发 ID、引用 ID 与 @ 标记/列表） */
function parseMessage(event) {
  const selfId = String(event.self_id || config.snowluma.botId || '');
  const textParts = [];
  const imageUrls = [];
  const imageItems = [];
  const videoItems = [];
  const recordItems = [];
  const forwardIds = [];
  const mentionedUserIds = [];
  let replyId = null;
  let isAtMe = false;

  if (Array.isArray(event.message)) {
    for (const seg of event.message) {
      if (seg.type === 'text' && seg.data?.text) {
        textParts.push(seg.data.text);
      } else if (seg.type === 'face' && seg.data?.id != null) {
        const faceLabel = formatIncomingFace(seg.data.id);
        if (faceLabel) textParts.push(faceLabel);
      } else if (seg.type === 'at' && seg.data?.qq != null) {
        const atUid = String(seg.data.qq);
        if (atUid === selfId) {
          isAtMe = true;
        } else if (/^\d+$/.test(atUid)) {
          mentionedUserIds.push(atUid);
        }
      } else if (seg.type === 'image' && (seg.data?.url || seg.data?.file || seg.data?.path)) {
        const u = String(seg.data?.url || '');
        if (u) imageUrls.push(u);
        imageItems.push({
          url: u,
          file: String(seg.data?.file || ''),
          localPath: String(seg.data?.path || ''),
        });
      } else if (seg.type === 'mface') {
        if (seg.data?.url) {
          imageUrls.push(seg.data.url);
          imageItems.push({ url: String(seg.data.url), file: String(seg.data?.file || ''), localPath: '' });
        }
        if (seg.data?.summary) textParts.push(String(seg.data.summary));
      } else if (seg.type === 'video' && (seg.data?.url || seg.data?.file || seg.data?.path)) {
        videoItems.push({
          url: String(seg.data?.url || ''),
          file: String(seg.data?.file || ''),
          path: String(seg.data?.path || ''),
        });
      } else if (seg.type === 'record' && (seg.data?.url || seg.data?.file || seg.data?.path)) {
        recordItems.push({
          url: String(seg.data?.url || ''),
          file: String(seg.data?.file || ''),
          path: String(seg.data?.path || ''),
        });
      } else if (seg.type === 'forward' && seg.data?.id) {
        forwardIds.push(String(seg.data.id));
      } else if (seg.type === 'reply' && seg.data?.id) {
        replyId = String(seg.data.id);
      }
    }
  } else if (typeof event.raw_message === 'string') {
    textParts.push(event.raw_message);
    if (selfId && event.raw_message.includes(`[CQ:at,qq=${selfId}]`)) {
      isAtMe = true;
    }
    for (const m of event.raw_message.matchAll(/\[CQ:at,qq=(\d+)\]/g)) {
      if (m[1] !== selfId) mentionedUserIds.push(m[1]);
    }
    const cqReply = event.raw_message.match(/\[CQ:reply,id=([^\],\s]+)\]/);
    if (cqReply) replyId = String(cqReply[1]);
    for (const im of event.raw_message.matchAll(/\[CQ:image,([^\]]+)\]/g)) {
      const attrs = im[1];
      const urlM = attrs.match(/(?:^|,)url=([^,\]]+)/);
      const fileM = attrs.match(/(?:^|,)file=([^,\]]+)/);
      const u = urlM ? decodeURIComponent(urlM[1]).replace(/&amp;/g, '&') : '';
      const f = fileM ? fileM[1] : '';
      if (u) imageUrls.push(u);
      if (u || f) imageItems.push({ url: u, file: f, localPath: '' });
    }
    for (const vm of event.raw_message.matchAll(/\[CQ:video,([^\]]+)\]/g)) {
      const attrs = vm[1];
      const urlM = attrs.match(/(?:^|,)url=([^,\]]+)/);
      const fileM = attrs.match(/(?:^|,)file=([^,\]]+)/);
      if (urlM || fileM) {
        videoItems.push({
          url: urlM ? decodeURIComponent(urlM[1]).replace(/&amp;/g, '&') : '',
          file: fileM ? fileM[1] : '',
          path: '',
        });
      }
    }
    for (const rm of event.raw_message.matchAll(/\[CQ:record,([^\]]+)\]/g)) {
      const attrs = rm[1];
      const urlM = attrs.match(/(?:^|,)url=([^,\]]+)/);
      const fileM = attrs.match(/(?:^|,)file=([^,\]]+)/);
      if (urlM || fileM) {
        recordItems.push({
          url: urlM ? decodeURIComponent(urlM[1]).replace(/&amp;/g, '&') : '',
          file: fileM ? fileM[1] : '',
          path: '',
        });
      }
    }
  }

  // 中和外部消息里伪造的 [voice:...] / [sing:...] 文本，严防群友冒充或诱骗模型开麦/点歌
  let text = neutralizeIncomingSingTag(neutralizeIncomingVoiceTag(textParts.join('').trim()));
  for (const fid of forwardIds) {
    text = `${text} [合并转发 id=${fid}]`.trim();
  }
  return { text, imageUrls, imageItems, videoItems, recordItems, forwardIds, mentionedUserIds, replyId, isAtMe };
}

/**
 * 自动展开消息里的合并转发（调用 get_forward_msg），返回：
 *   - text       : 完整展开版（写入 state/memory.db 供 chat_recall 检索，同时直接送给模型阅读）
 *   - compactText: 精简预览版（写入内存 recentBuffers，避免群聊上下文窗口被长转发撑爆）
 *   - imageUrls  : 合并转发内附带的图片 URL（合并进图片列表，让模型直接看清转发里的图）
 */
async function expandForwardsInMessage(forwardIds = [], baseText = '', baseImageUrls = []) {
  let fullText = String(baseText || '');
  let compactText = String(baseText || '');
  const mergedImages = [...(Array.isArray(baseImageUrls) ? baseImageUrls : [])];
  if (config.forward?.autoExpand === false) {
    return { text: fullText, compactText, imageUrls: mergedImages, expandedCount: 0 };
  }
  const maxImgLimit = Math.max(0, Number(config.forward?.maxExpandImages ?? 4));
  let expandedCount = 0;

  for (const fid of (forwardIds || []).slice(0, 3)) {
    const resolved = await resolveForwardMessage(sendOneBot, fid, {
      maxItems: Number(config.forward?.maxExpandItems ?? 60),
      maxDepth: Number(config.forward?.maxExpandDepth ?? 5),
      maxImages: Math.max(0, maxImgLimit - mergedImages.length),
      maxChars: Number(config.forward?.maxExpandChars ?? 5000),
      formatIdentity: (uid, rawName) => resolveSpeakerIdentity(uid, rawName, config, getPersona().name).label,
    });
    if (!resolved.ok || !resolved.summaryText) {
      log(`自动展开合并转发失败 (id=${fid}): ${resolved.error || 'unknown'}`);
      continue;
    }
    expandedCount += 1;
    const token = `[合并转发 id=${fid}]`;
    fullText = fullText.includes(token)
      ? fullText.replace(token, resolved.summaryText)
      : `${fullText}\n${resolved.summaryText}`.trim();
    compactText = compactText.includes(token)
      ? compactText.replace(token, resolved.compactText)
      : `${compactText} ${resolved.compactText}`.trim();
    for (const url of resolved.imageUrls || []) {
      if (mergedImages.length < maxImgLimit && !mergedImages.includes(url)) {
        mergedImages.push(url);
      }
    }
  }

  return { text: fullText, compactText, imageUrls: mergedImages, expandedCount };
}

/**
 * 展开被引用消息的原话与图片：
 *   1. 优先命中当前会话的内存缓存（零网络开销）；
 *   2. 缓存未命中或仅存有“[图片]”占位时，调用 OneBot get_msg 拉取完整消息内容（含图片 URL）；
 *   3. 若原消息已被撤回或协议端不支持，静默降级返回缓存或 null，不影响正常对话。
 */
async function resolveQuotedMessage(chatKey, replyId) {
  if (!replyId) return null;
  const targetId = String(replyId);

  const recent = getRecentMessages(chatKey, 30);
  const hit = recent.find((m) => String(m.message_id) === targetId);
  const isIncompleteCache = !hit?.text || hit.text === '[图片]' || hit.text === '[视频]' || hit.text.includes('[合并转发');
  if (hit && !isIncompleteCache) {
    return {
      sender: hit.sender || String(hit.user_id || '未知'),
      userId: String(hit.user_id || ''),
      text: hit.text,
      imageUrls: [],
    };
  }

  try {
    const numId = /^-?\d+$/.test(targetId) ? Number(targetId) : targetId;
    const res = await sendOneBot('get_msg', { message_id: numId });
    const data = res?.data;
    if (data) {
      const rawSender =
        data.sender?.card ||
        data.sender?.nickname ||
        String(data.sender?.user_id || data.user_id || '未知');
      const userId = String(data.sender?.user_id || data.user_id || '');
      const speaker = resolveSpeakerIdentity(userId, rawSender, config, getPersona().name);
      const parsed = parseMessage(data);
      let qText =
        parsed.text ||
        (parsed.imageUrls.length > 0 ? '[图片]' : parsed.videoItems.length > 0 ? '[视频]' : '');
      let qImages = parsed.imageUrls;
      const qVideos = parsed.videoItems || [];
      let isForward = false;
      if (parsed.forwardIds.length > 0) {
        const exp = await expandForwardsInMessage(parsed.forwardIds, qText, qImages);
        if (exp.expandedCount > 0) {
          qText = exp.text;
          qImages = exp.imageUrls;
          isForward = true;
        }
      }
      if (qText || qImages.length > 0 || qVideos.length > 0) {
        return { sender: speaker.label, userId, text: qText, imageUrls: qImages, videoItems: qVideos, isForward };
      }
    }
  } catch (err) {
    log(`拉取被引用消息失败 (id=${targetId}):`, err?.message || err);
  }

  if (hit) {
    return {
      sender: hit.sender || String(hit.user_id || '未知'),
      userId: String(hit.user_id || ''),
      text: hit.text || '',
      imageUrls: [],
    };
  }
  return null;
}

/** 校验私聊/群聊是否在放行范围内（黑名单 deny 优先级最高） */
function isAllowedTarget(type, id) {
  if (type === 'private') {
    const deny = new Set((config.deny?.private || []).map(String));
    if (deny.has(String(id))) return false;
    if (config.allowAllPrivate) return true;
    const list = new Set([...(config.allow?.private || []), config.ownerId].filter(Boolean).map(String));
    return list.has(String(id));
  }
  if (type === 'group') {
    const deny = new Set((config.deny?.groups || []).map(String));
    if (deny.has(String(id))) return false;
    if (config.allowAllGroups) return true;
    const list = new Set((config.allow?.groups || []).map(String));
    return list.has(String(id));
  }
  return false;
}

// 活跃追踪 + 群聊冒泡冷却 + 管理员独立冷却/连聊窗口 + 上句回声缓存 + 语义裁判冷却 + 防 AI 互怼死循环计数
const bridgeStartedAt = Date.now();
const lastActivityAt = new Map();
const proactiveSentAt = new Map(); // chatKey -> 上次主动冒泡时间戳（收到对方消息立即清零，或超过 unansweredResetHours 自动解锁）
const lastRandomReplyAt = new Map();
const lastOwnerRandomReplyAt = new Map();
const lastGroupBotReplyAt = new Map();
const lastGroupBotReplyText = new Map();
const lastSemanticJudgeAt = new Map();
const nonOwnerStreak = new Map();
const lastNonOwnerTriggerAt = new Map();
const activeGroupReplyCount = new Map();

const ECHO_STOPWORDS = new Set([
  '什么', '怎么', '怎样', '还是', '就是', '不是', '已经', '因为', '所以', '但是', '不过', '其实',
  '如果', '可以', '一下', '这个', '那个', '这样', '那样', '我们', '你们', '他们', '自己', '大家',
  '哈哈', '呵呵', '嘻嘻', '嗯嗯', '好的', '好吧', '好呀', '知道', '觉得', '真的', '没有', '现在',
  '今天', '明天', '昨天', '刚才', '时候', '东西', '事情', '有点', '一点', '这么', '那么', '不会',
  '不要', '不能', '应该', '可能', '好像', '感觉', '出来', '起来', '进去', '回去', '过来', '过去',
  '老大', '主人', '群主', '管理员',
]);

/** 提取并匹配机器人上一条群回复与当前群消息的实词回声（0ms，过滤常见虚词防误触发） */
function findEchoOverlap(botLastText, incomingText) {
  const prev = String(botLastText || '').trim();
  const cur = String(incomingText || '').trim().toLowerCase();
  if (!prev || cur.length < 2) return '';
  const spans = prev.match(/[\u4e00-\u9fa5A-Za-z0-9]{2,}/g) || [];
  for (const rawSpan of spans) {
    const span = rawSpan.toLowerCase();
    for (let len = Math.min(4, span.length); len >= 2; len--) {
      for (let i = 0; i + len <= span.length; i++) {
        const sub = span.slice(i, i + len);
        if (/^\d+$/.test(sub)) continue;
        if (len === 2 && (ECHO_STOPWORDS.has(sub) || /^[a-z]{2}$/.test(sub))) continue;
        if (cur.includes(sub)) return rawSpan.slice(i, i + len);
      }
    }
  }
  return '';
}

/** 判断消息是否显式点名了同群其他 AI 伙伴（避免别人叫另一只 Bot 时抢答） */
function mentionsOtherAiBot(text) {
  const lower = String(text || '').toLowerCase();
  if (!lower) return false;
  const myKws = new Set(
    [getPersona().name, ...(getPersona().keywords || []), ...(config.groupTrigger?.keywords || [])]
      .map((s) => String(s || '').trim().toLowerCase())
      .filter(Boolean)
  );
  for (const info of Object.values(config.identity?.aiBots || {})) {
    const name = String(typeof info === 'string' ? info : info?.name || '').trim().toLowerCase();
    if (name.length >= 2 && !myKws.has(name) && lower.includes(name)) {
      return true;
    }
  }
  return false;
}

/**
 * 第一层零成本续聊强相关检测（仅在刚回完话的续聊窗口内运行，0ms / 0 Token）：
 *   1. 回声匹配：对方复述了机器人上一句里的 2~4 字实词（如复述关键词/刚聊到的梗）；
 *   2. 短时第二人称紧接：机器人刚说完话 25 秒内，对方没 @ 别人、没点名其他 Bot，直接用“你/您”搭话。
 */
function detectFollowupDirectSignal(gKey, text, mentionedUserIds, sinceBotReply, isOwner) {
  if (!text || text.length < 2) return null;
  if (Array.isArray(mentionedUserIds) && mentionedUserIds.length > 0) return null;
  if (mentionsOtherAiBot(text)) return null;

  if (config.groupTrigger?.followupEchoEnabled !== false) {
    const echo = findEchoOverlap(lastGroupBotReplyText.get(gKey), text);
    if (echo) {
      return { reason: 'followup_echo', detail: echo };
    }
  }

  const directWin = Number(config.groupTrigger?.followupDirectWindowMs ?? 25000);
  if (directWin > 0 && sinceBotReply <= directWin) {
    const talksToOwner = !isOwner && /(?:老大|主人|群主|管理员)\s*你/.test(text);
    if (!talksToOwner && /(?:你(?!们)|您)/.test(text)) {
      return { reason: 'followup_direct', detail: '第二人称紧接' };
    }
  }
  return null;
}

/** 第二层 HTTP 语义裁判（复用当前 HTTP 模型关思考极速判 YES/NO，或使用配置的轻量 HTTP 模型） */
async function runHttpSemanticJudge(chatKey, senderLabel, incomingText) {
  if (semanticJudge.mode !== 'http' || !semanticJudge.client?.quickText) return null;
  const sj = config.groupTrigger?.semanticJudge || {};
  const maxCtx = Math.max(2, Math.min(10, Number(sj.maxContextMessages ?? 6)));
  const recent = getRecentMessages(chatKey, maxCtx + 1).slice(0, -1);
  const historyLines = recent.map((m) => `${m.time} [${m.sender}]: ${m.text}`).join('\n');
  const persona = getPersona();
  const aliasList = [...new Set([persona.name, ...(persona.keywords || [])].filter(Boolean))].join(' / ');
  const prompt =
    `你是群聊相关性判断助手。当前角色叫「${persona.name}」（别名/唤醒词：${aliasList || persona.name}）。\n` +
    `请结合下面最近几条群聊记录，判断最新一条消息是不是在对「${persona.name}」说话、回应「${persona.name}」刚说的话，或者「${persona.name}」顺嘴接一句很自然。\n` +
    `如果明显是在和别人聊天、与「${persona.name}」无关，输出 NO；如果相关或适合接茬，输出 YES。\n` +
    `只输出 YES 或 NO，不要任何解释。\n\n` +
    `【最近群聊】\n${historyLines || '（无）'}\n` +
    `【最新消息】\n[${senderLabel}]: ${incomingText}`;
  const raw = await semanticJudge.client.quickText(prompt, {
    preferredModel: semanticJudge.model || '',
    maxTokens: 16,
    timeoutMs: Number(sj.timeoutMs ?? 8000),
  });
  if (!raw) return null;
  const upper = raw.toUpperCase();
  if (/\bYES\b/.test(upper) && !/\bNO\b/.test(upper)) return true;
  if (/\bNO\b/.test(upper) && !/\bYES\b/.test(upper)) return false;
  if (/^(是|相关|需要|回复)/.test(raw.trim())) return true;
  if (/^(否|不是|无关|不用|跳过)/.test(raw.trim())) return false;
  return null;
}

function touchActivity(chatKey) {
  lastActivityAt.set(chatKey, Date.now());
  proactiveSentAt.delete(chatKey);
}

/**
 * 计算群聊当前的话题相关度（0 API 消耗）：
 *   - 合并 roles/persona.txt 的 topics 与 config.groupTrigger.topicKeywords；
 *   - 当前消息每命中 1 个不同话题词 +1.0（单条上限 2.0）；
 *   - 群聊最近 5 条上下文中每条命中话题词的消息 +0.35（延续上下文热度，上限 1.4）；
 *   - 返回 { heat, matchedWords }，用于给随机搭话概率做平滑加成。
 */
function computeGroupTopicHeat(chatKey, currentText) {
  const rawTopics = [
    ...(getPersona().topics || []),
    ...(config.groupTrigger?.topicKeywords || []),
  ];
  const topics = [...new Set(rawTopics.map((w) => String(w || '').trim()).filter(Boolean))];
  if (topics.length === 0) return { heat: 0, matchedWords: [] };

  const matched = new Set();
  const curLower = String(currentText || '').toLowerCase();
  let curHits = 0;
  for (const kw of topics) {
    if (curLower.includes(kw.toLowerCase())) {
      matched.add(kw);
      curHits += 1;
    }
  }
  let heat = Math.min(2.0, curHits * 1.0);

  // 结合最近 5 条刚聊过的话：即便当前这句只是“我也想吃”，只要刚聊过相关话题也保持热度
  const recent = getRecentMessages(chatKey, 6).slice(0, -1);
  let ctxHits = 0;
  for (const m of recent) {
    const mLower = String(m.text || '').toLowerCase();
    let msgMatched = false;
    for (const kw of topics) {
      if (mLower.includes(kw.toLowerCase())) {
        matched.add(kw);
        msgMatched = true;
      }
    }
    if (msgMatched) ctxHits += 1;
  }
  heat += Math.min(1.4, ctxHits * 0.35);

  return { heat: Math.round(heat * 100) / 100, matchedWords: [...matched] };
}

/**
 * 群聊唤醒判定：依次检查防多 Bot 死循环护栏 -> @ -> 引用回复 -> 人设关键词 -> 续聊回声/第二人称直指 -> 管理员优先/短时续聊窗口/话题热度/普通群友概率。
 * 返回 { reason, matchedTopics, skipReason, directDetail, eligibleForSemanticJudge }（reason 为 null 表示暂未触发）。
 */
function checkGroupTrigger(
  groupId,
  senderId,
  text,
  isAtMe,
  replyId,
  hasImage = false,
  speaker = null,
  chatKey = '',
  mentionedUserIds = []
) {
  const gKey = String(groupId);
  const now = Date.now();
  const isOwner = Boolean(config.ownerId) && String(senderId) === String(config.ownerId);
  const isKnownBot =
    !isOwner &&
    (speaker?.isAiBot === true || (speaker?.role === 'known' && /(ai|bot|机器人)/i.test(String(speaker.tag || ''))));
  const maxStreak = Number(config.groupTrigger?.maxConsecutiveWithoutOwner ?? 2);
  const resetMs = Math.max(0, Number(config.groupTrigger?.nonOwnerStreakResetMs ?? 0));
  if (resetMs > 0 && (nonOwnerStreak.get(gKey) || 0) > 0) {
    const lastTrig = lastNonOwnerTriggerAt.get(gKey) || 0;
    if (lastTrig > 0 && now - lastTrig >= resetMs) {
      nonOwnerStreak.set(gKey, 0);
    }
  }
  const currentStreak = nonOwnerStreak.get(gKey) || 0;

  if (isOwner) {
    nonOwnerStreak.set(gKey, 0);
  }

  // 硬上限熔断：无主人参与时连续接话达上限，所有非主人消息（含引用回复与未登记的外部 Bot）一律暂停，绝不因他人引用/@清零计数
  if (!isOwner && currentStreak >= maxStreak) {
    return {
      reason: null,
      matchedTopics: [],
      skipReason: `${isKnownBot ? 'AI' : '无主人'}连聊达上限(${currentStreak}/${maxStreak})`,
    };
  }

  // 防群聊队列积压：本群已有回复正在思考或慢节奏发送中时，不再把后续非主人消息堆进队列（避免几十秒后吐出陈年引用回复）
  if (!isOwner && (activeGroupReplyCount.get(gKey) || 0) > 0) {
    return { reason: null, matchedTopics: [], skipReason: '群聊回复进行中，跳过排队积压' };
  }

  // 显式 @ 提及与引用回复：均计入无主人连聊轮数（仅主人发话可清零）
  if (config.groupTrigger?.atMention !== false && isAtMe) {
    if (!isOwner) {
      nonOwnerStreak.set(gKey, currentStreak + 1);
      lastNonOwnerTriggerAt.set(gKey, now);
    }
    return { reason: 'at', matchedTopics: [], skipReason: '' };
  }

  if (config.groupTrigger?.replyToMe !== false && replyId && myMessageIds.has(String(replyId))) {
    if (!isOwner) {
      nonOwnerStreak.set(gKey, currentStreak + 1);
      lastNonOwnerTriggerAt.set(gKey, now);
    }
    return { reason: 'reply', matchedTopics: [], skipReason: '' };
  }

  const keywords = [...new Set([...(getPersona().keywords || []), ...(config.groupTrigger?.keywords || [])])];
  const lower = text.toLowerCase();
  if (keywords.some((kw) => kw && lower.includes(String(kw).toLowerCase()))) {
    if (!isOwner) {
      nonOwnerStreak.set(gKey, currentStreak + 1);
      lastNonOwnerTriggerAt.set(gKey, now);
    }
    return { reason: 'keyword', matchedTopics: [], skipReason: '' };
  }

  const lastBotReply = lastGroupBotReplyAt.get(gKey) || 0;
  const sinceBotReply = lastBotReply > 0 ? now - lastBotReply : Infinity;
  const followupWindowMs = Number(config.groupTrigger?.followupWindowMs ?? 60000);
  const ownerFollowupWindowMs = Number(config.groupTrigger?.ownerFollowupWindowMs ?? 90000);
  const inFollowup = followupWindowMs > 0 && sinceBotReply <= followupWindowMs;
  const inOwnerFollowup = ownerFollowupWindowMs > 0 && sinceBotReply <= ownerFollowupWindowMs;

  // 第一层零成本本地强相关检测：刚回完话续聊窗口内，复述上句实词或短时第二人称直指 -> 直接接话（仍受无主人连聊上限兜底）
  if (inFollowup || (isOwner && inOwnerFollowup)) {
    const directSig = detectFollowupDirectSignal(gKey, text, mentionedUserIds, sinceBotReply, isOwner);
    if (directSig) {
      if (isOwner) {
        lastOwnerRandomReplyAt.set(gKey, now);
      } else {
        lastRandomReplyAt.set(gKey, now);
        nonOwnerStreak.set(gKey, currentStreak + 1);
        lastNonOwnerTriggerAt.set(gKey, now);
      }
      return { reason: directSig.reason, matchedTopics: [], skipReason: '', directDetail: directSig.detail };
    }
  }

  // 计算角色兴趣话题热度加成（0 延迟、0 API 消耗）
  const { heat, matchedWords } = computeGroupTopicHeat(chatKey || `group:${gKey}`, text);
  const topicBoostStep = Number(config.groupTrigger?.topicBoostStep ?? 0.25);
  const topicMaxBoost = Number(config.groupTrigger?.topicMaxBoost ?? 0.45);
  const topicBoost = heat > 0 ? Math.min(topicMaxBoost, heat * topicBoostStep) : 0;

  const canSemanticJudge =
    semanticJudge.mode !== 'off' &&
    (inFollowup || (isOwner && inOwnerFollowup)) &&
    text.length >= 2 &&
    (!Array.isArray(mentionedUserIds) || mentionedUserIds.length === 0) &&
    !mentionsOtherAiBot(text);

  // 管理员发言专属通道：更高唤醒概率 + 更短独立冷却 + 刚聊过天时的连聊窗口加成 + 话题热度加成
  if (isOwner) {
    const baseOwnerProb = Number(
      config.groupTrigger?.ownerRandomReplyProbability ??
        config.groupTrigger?.randomReplyProbability ??
        0.75
    );
    if (baseOwnerProb <= 0) {
      return { reason: null, matchedTopics: matchedWords, skipReason: '管理员随机回复已关闭', eligibleForSemanticJudge: canSemanticJudge };
    }
    if (text.length < 1 && !hasImage) {
      return { reason: null, matchedTopics: matchedWords, skipReason: '消息内容为空' };
    }
    const ownerCooldownMs = Number(config.groupTrigger?.ownerReplyCooldownMs ?? 10000);
    const prob = Math.min(0.95, baseOwnerProb + (inOwnerFollowup ? 0.2 : 0) + topicBoost);
    const last = lastOwnerRandomReplyAt.get(gKey) || 0;
    if (now - last < ownerCooldownMs) {
      const remainSec = Math.max(1, Math.ceil((ownerCooldownMs - (now - last)) / 1000));
      return { reason: null, matchedTopics: matchedWords, skipReason: `管理员冷却中(剩${remainSec}s)`, eligibleForSemanticJudge: canSemanticJudge };
    }
    if (Math.random() < prob) {
      lastOwnerRandomReplyAt.set(gKey, now);
      const reason = topicBoost > 0 ? 'owner_topic' : inOwnerFollowup ? 'owner_followup' : 'owner_random';
      return { reason, matchedTopics: matchedWords, skipReason: '' };
    }
    return {
      reason: null,
      matchedTopics: matchedWords,
      skipReason: `管理员${inOwnerFollowup ? '续聊' : '随机'}概率未中(${Math.round(prob * 100)}%)`,
      eligibleForSemanticJudge: canSemanticJudge,
    };
  }

  // 非管理员：区分“已知同群 AI 伙伴”与“普通人类群友”，并支持刚回完话的短时续聊窗口加成（仍受无主人连聊上限兜底）
  const baseProb = isKnownBot
    ? Number(config.groupTrigger?.botRandomReplyProbability ?? 0.15)
    : Number(config.groupTrigger?.randomReplyProbability ?? 0.3);
  if (baseProb <= 0) {
    return {
      reason: null,
      matchedTopics: matchedWords,
      skipReason: isKnownBot ? 'AI随机接话已关闭' : '随机插话已关闭',
      eligibleForSemanticJudge: canSemanticJudge,
    };
  }
  const followupBoost = inFollowup ? Math.max(0, Number(config.groupTrigger?.followupBoost ?? 0.35)) : 0;
  const prob = isKnownBot
    ? Math.min(0.65, baseProb + followupBoost + topicBoost * 0.5)
    : Math.min(0.85, baseProb + followupBoost + topicBoost);
  const baseCooldownMs = Number(config.groupTrigger?.randomReplyCooldownMs ?? 30000);
  const followupCooldownMs = Number(config.groupTrigger?.followupCooldownMs ?? 8000);
  const effectiveCooldownMs = inFollowup ? Math.min(baseCooldownMs, followupCooldownMs) : baseCooldownMs;

  if (!(text.length >= 2 || ((topicBoost > 0 || inFollowup) && text.length >= 1))) {
    return { reason: null, matchedTopics: matchedWords, skipReason: '消息过短' };
  }
  const last = lastRandomReplyAt.get(gKey) || 0;
  if (now - last < effectiveCooldownMs) {
    const remainSec = Math.max(1, Math.ceil((effectiveCooldownMs - (now - last)) / 1000));
    return {
      reason: null,
      matchedTopics: matchedWords,
      skipReason: `${isKnownBot ? 'AI' : '群'}${inFollowup ? '续聊' : '随机'}冷却中(剩${remainSec}s)`,
      eligibleForSemanticJudge: canSemanticJudge,
    };
  }
  if (Math.random() < prob) {
    lastRandomReplyAt.set(gKey, now);
    nonOwnerStreak.set(gKey, currentStreak + 1);
    lastNonOwnerTriggerAt.set(gKey, now);
    const reason = topicBoost > 0 ? 'topic' : inFollowup ? 'followup' : 'random';
    return { reason, matchedTopics: matchedWords, skipReason: '' };
  }
  return {
    reason: null,
    matchedTopics: matchedWords,
    skipReason: `${isKnownBot ? 'AI' : '群友'}${inFollowup ? '续聊' : '随机'}概率未中(${Math.round(prob * 100)}%)`,
    eligibleForSemanticJudge: canSemanticJudge,
  };
}

// ── 主动找你聊（定时冷场检查） ───────────────────────────────────────────────
let wsConnected = false;

function isQuietHour() {
  const start = Number(config.proactive?.quietStartHour ?? 23);
  const end = Number(config.proactive?.quietEndHour ?? 8);
  const h = new Date().getHours();
  if (start > end) {
    return h >= start || h < end;
  }
  return h >= start && h < end;
}

function describeTimeOfDay(date = new Date()) {
  const h = date.getHours();
  if (h >= 5 && h < 9) return '早上';
  if (h >= 9 && h < 12) return '上午';
  if (h >= 12 && h < 14) return '中午';
  if (h >= 14 && h < 18) return '下午';
  if (h >= 18 && h < 20) return '傍晚';
  return '晚上';
}

function logProactiveSkip(chatKey, reason) {
  if (config.proactive?.logSkipped !== false) {
    log(`[proactive] 跳过 ${chatKey} (${reason})`);
  }
}

function isProactiveLocked(chatKey, now = Date.now()) {
  const sentAt = proactiveSentAt.get(chatKey) || 0;
  if (!sentAt) return false;
  const resetHours = Number(config.proactive?.unansweredResetHours ?? 12);
  if (resetHours <= 0) return true; // <=0 表示严格锁到对方回复为止
  return now - sentAt < resetHours * 3600 * 1000;
}

/** 启动时从本地 context.db 与 sync-state.json 恢复真实上次活跃时间，避免一重启就归零重算冷场 */
function restoreLastActivityAt(chatKey) {
  const now = Date.now();
  let best = getLastContextTsMs(chatKey);
  try {
    const syncPath = path.join(ROOT, 'state', 'sync-state.json');
    if (fs.existsSync(syncPath)) {
      const parsed = JSON.parse(fs.readFileSync(syncPath, 'utf8'));
      const sec = Number(parsed?.lastHandled?.[chatKey]?.ts || 0);
      if (Number.isFinite(sec) && sec > 0) {
        best = Math.max(best, Math.round(sec * 1000));
      }
    }
  } catch {}
  if (best > 0) return Math.min(best, now);
  return now;
}

function scheduleProactiveCheck(chatKey, targetEvent) {
  if (!config.proactive?.enabled) return;
  const minMs = Math.max(60000, Number(config.proactive?.checkIntervalMinMs ?? 900000));
  const maxMs = Math.max(minMs, Number(config.proactive?.checkIntervalMaxMs ?? 1500000));
  const delay = minMs + Math.floor(Math.random() * Math.max(1000, maxMs - minMs));

  setTimeout(async () => {
    try {
      await maybeSendProactive(chatKey, targetEvent);
    } catch (err) {
      log(`主动冒泡检查异常 (${chatKey}):`, err?.message || err);
    } finally {
      scheduleProactiveCheck(chatKey, targetEvent);
    }
  }, delay);
}

async function maybeSendProactive(chatKey, targetEvent) {
  const now = Date.now();
  if (!wsConnected) {
    logProactiveSkip(chatKey, 'WebSocket 未连接');
    return;
  }
  if (isQuietHour()) {
    logProactiveSkip(chatKey, `夜间免打扰 ${config.proactive?.quietStartHour ?? 23}:00~${config.proactive?.quietEndHour ?? 8}:00`);
    return;
  }
  const graceMs = Math.max(0, Number(config.proactive?.startupGraceMs ?? 600000));
  if (graceMs > 0 && now - bridgeStartedAt < graceMs) {
    const remainMin = Math.ceil((graceMs - (now - bridgeStartedAt)) / 60000);
    logProactiveSkip(chatKey, `启动保护期剩约 ${remainMin} 分`);
    return;
  }
  if (isProactiveLocked(chatKey, now)) {
    const sentAt = proactiveSentAt.get(chatKey) || now;
    const waitedH = ((now - sentAt) / 3600000).toFixed(1);
    const resetH = Number(config.proactive?.unansweredResetHours ?? 12);
    logProactiveSkip(chatKey, `上次主动消息尚未回复，锁定中(${waitedH}/${resetH > 0 ? `${resetH}h` : '∞'})`);
    return;
  }

  const idleThresholdMs = Math.max(60000, Number(config.proactive?.idleThresholdMs ?? 2700000));
  const last = lastActivityAt.get(chatKey) || 0;
  const idleMs = now - last;
  if (idleMs < idleThresholdMs) {
    logProactiveSkip(chatKey, `冷场 ${Math.floor(idleMs / 60000)}/${Math.round(idleThresholdMs / 60000)} 分`);
    return;
  }

  // 冷场越久主动意愿越高：刚满阈值走基础概率，超 2 倍阈值涨至 >=65%，超 4 倍阈值涨至 >=85%，杜绝连黑数小时
  let prob = Number(config.proactive?.probability ?? 0.35);
  if (idleMs >= idleThresholdMs * 4) {
    prob = Math.max(prob, 0.85);
  } else if (idleMs >= idleThresholdMs * 2) {
    prob = Math.max(prob, 0.65);
  }
  // 好感度与心情联动主动意愿：心情极低落或关系疏远时减少主动打扰，开心且亲近时略微更主动
  if (targetEvent.message_type === 'private' && config.emotion?.enabled !== false) {
    const emo = getEmotionSnapshot();
    if (emo.mood <= -20 || emo.affection < 30) {
      logProactiveSkip(chatKey, `当前情绪/好感暂不适合打扰(mood=${emo.mood}, aff=${emo.affection})`);
      return;
    }
    if (emo.mood >= 20 && emo.affection >= 65) prob = Math.min(0.9, prob * 1.25);
  }
  if (Math.random() >= prob) {
    logProactiveSkip(chatKey, `概率未中 ${Math.round(prob * 100)}%，已冷场 ${Math.floor(idleMs / 60000)} 分`);
    return;
  }

  const wakeCat = targetEvent.message_type === 'group' ? 'group_auto' : 'private';
  const wakeCheck = safetyGuard.checkAndRecordWake(chatKey, wakeCat);
  if (!wakeCheck.ok) {
    log(`[safety] 跳过主动冒泡 (${chatKey}): ${wakeCheck.error}`);
    return;
  }

  enqueue(chatKey, async () => {
    const fireNow = Date.now();
    if (isProactiveLocked(chatKey, fireNow)) return;
    proactiveSentAt.set(chatKey, fireNow);
    lastActivityAt.set(chatKey, fireNow);

    try {
      const nowStr = formatNow();
      const isPrivate = targetEvent.message_type === 'private';
      const isTrustedGroup = !isPrivate && trustedGroupSet.has(String(targetEvent.group_id));
      const sceneTag = isPrivate
        ? '[场景：与主人私聊]'
        : isTrustedGroup
          ? '[场景：信任亲密小群]'
          : '[场景：群聊]';

      let emoBlock = '';
      if (config.emotion?.enabled !== false) {
        if (isPrivate) {
          const emoText = formatEmotionForPrompt();
          if (emoText) emoBlock = `\n${emoText}`;
        } else if (isTrustedGroup) {
          const moodText = formatMoodForPrompt({ inGroup: true, includeHint: true });
          if (moodText) emoBlock = `\n${moodText}`;
        } else if (config.emotion?.syncMoodToExternalGroups !== false) {
          const moodText = formatMoodForPrompt({ inGroup: true, maskReason: true, includeHint: false });
          if (moodText) emoBlock = `\n${moodText}`;
        }
      }

      const summaryCtx = buildSummaryContext({
        chatKey,
        ownerId: config.ownerId,
        ownerTitle: config.identity?.ownerTitle || '主人',
        botName: getPersona().name,
        identity: config.identity || null,
        allowGroups: config.allow?.groups || [],
        trustedGroups: config.memoryPrivacy?.trustedGroups || [],
        privateMemoryGroups: config.memoryPrivacy?.privateMemoryGroups || [],
        summaryConfig: config.summary,
        baseMaxContextTurns: activeLlm.maxContextTurns,
        baseGroupRecentCount: 10,
      });

      const recent = getRecentMessages(chatKey, summaryCtx.effectiveGroupRecentCount);
      const recentBlock = recent.length
        ? `\n【之前聊到这儿】\n${recent.map((m) => `${m.time} ${m.sender}: ${m.text}`).join('\n')}`
        : '';

      const todoInjectMax = Math.max(1, Number(config.todos?.injectMaxItems ?? 5));
      const todoLine =
        (isPrivate || isTrustedGroup) && config.todos?.enabled !== false
          ? formatTodosForPrompt(todoInjectMax)
          : '';
      const rawTodoBlock = todoLine ? `\n${todoLine}` : '';
      const rawTimelineBlock = buildTodayTimelineBlock({
        chatKey,
        ownerId: config.ownerId,
        trustedGroups: config.memoryPrivacy?.trustedGroups || [],
        timelineConfig: config.timeline,
      });
      const { summaryBlock: effSummaryBlock, todoBlock, timelineBlock: effTimelineBlock } = filterBlocksForSessionMode(chatKey, {
        summaryBlock: summaryCtx.promptBlock,
        todoBlock: rawTodoBlock,
        timelineBlock: rawTimelineBlock,
      });
      const proactiveBridgeBlock = buildCrossChatBridgeBlock({
        chatKey,
        sessionMode: llm.sessionMode,
        ownerId: config.ownerId,
        ownerTitle: config.identity?.ownerTitle || '主人',
        trustedGroups: config.memoryPrivacy?.trustedGroups || [],
        timelineConfig: config.timeline,
      });
      const timeSlot = describeTimeOfDay();
      const sceneHint = isPrivate
        ? `你和主人已经好一会儿没说话了，现在是${timeSlot}空闲时间，你突然想主动私聊找他聊两句（可以问问他在干嘛、分享个小念头、或者顺着待办小纸条或之前聊过的事随口问一句）。自然一点，1~2句短话就行，别用“在吗”这种机械开场白。`
        : `群里安静好一会儿了，现在是${timeSlot}，你闲不住想主动冒个泡找大家唠嗑（可以随口抛个生活小脑洞、问问大家在干嘛、或者接着之前的话题逗逗大家）。自然简短，1~2句就行，别用“有人吗”这种气氛组话术。`;

      const proactiveMood = config.emotion?.enabled !== false ? getEmotionSnapshot().mood : 0;
      const exprHint =
        config.expression?.enabled !== false
          ? decideExpressionHint({
              chatKey,
              rawText: recent.slice(-2).map((m) => m.text).join(' '),
              mood: proactiveMood,
              memeDir,
              expressionConfig: config.expression,
              isProactive: true,
            })
          : '';
      const voiceHint =
        config.tts?.enabled === true
          ? decideVoiceHint({
              chatKey,
              rawText: recent.slice(-2).map((m) => m.text).join(' '),
              ttsConfig: config.tts,
              isProactive: true,
            })
          : '';
      const exprBlock = [exprHint, voiceHint].filter(Boolean).map((s) => `\n${s}`).join('');
      let proactiveCrossBlock = '';
      if (isPrivate && shouldRunAutoRecall(config.autoRecall, llm.sessionMode)) {
        const personaInfo = getPersona();
        const recentTail = recent.slice(-2).map((m) => m.text).join(' ');
        const summaryTail = String(summaryCtx.ownSummaryText || '').slice(-140);
        proactiveCrossBlock = buildProactiveCrossChatCheckBlock({
          recentPrivateText: `${recentTail} ${summaryTail}`.trim(),
          lastPrivateMsgTsSec: Number(summaryCtx.ownLastMsgTs || 0),
          chatKey,
          sessionMode: llm.sessionMode,
          autoRecallConfig: config.autoRecall,
          ownerId: config.ownerId,
          trustedGroups: config.memoryPrivacy?.trustedGroups || [],
          extraStopwords: [personaInfo.name, ...(personaInfo.keywords || [])],
        });
      }

      const prompt = `[当前时间: ${nowStr}] ${sceneTag}${emoBlock}${todoBlock}${effTimelineBlock}${effSummaryBlock}${proactiveBridgeBlock}${proactiveCrossBlock}${recentBlock}${exprBlock}\n（主动冒泡机会：${sceneHint}）`;
      log(`触发主动找你聊: ${chatKey}（已冷场 ${Math.floor(idleMs / 60000)} 分，命中率 ${Math.round(prob * 100)}%）`);

      let directSent = false;
      const toolContext = {
        chatKey,
        event: targetEvent,
        markDirectSent: (sentText) => {
          directSent = true;
          if (sentText) toolContext.directSentText = sentText;
        },
      };
      const reply = await llm.chat(chatKey, {
        text: prompt,
        persistText: `[${nowStr.slice(11, 16)}] （主动发起闲聊）`,
        toolContext,
        maxContextTurns: summaryCtx.effectiveMaxContextTurns,
      });

      if (reply && !directSent) {
        await sendReply(targetEvent, reply, { isProactive: true });
        if (!isPrivate) {
          lastGroupBotReplyAt.set(String(targetEvent.group_id), Date.now());
          lastGroupBotReplyText.set(String(targetEvent.group_id), sanitizeReplyForHistory(reply).slice(0, 300));
        }
        log(`主动发言 ${chatKey}: ${reply.slice(0, 80)}`);
      } else if (directSent) {
        if (!isPrivate) {
          lastGroupBotReplyAt.set(String(targetEvent.group_id), Date.now());
          if (toolContext.directSentText) {
            lastGroupBotReplyText.set(String(targetEvent.group_id), String(toolContext.directSentText).slice(0, 300));
          }
        }
      } else {
        // 模型返回空且未通过工具发出：释放防连环锁，避免永久锁死
        proactiveSentAt.delete(chatKey);
        log(`主动冒泡返回为空 (${chatKey})，已自动释放锁等待下次机会`);
      }
    } catch (err) {
      proactiveSentAt.delete(chatKey);
      log(`主动冒泡发送失败 (${chatKey})，已自动释放锁:`, err?.message || err);
    }
  });
}

function startProactiveSchedulers() {
  if (!config.proactive?.enabled) {
    log('主动找你聊未启用（如需开启，请在 config.json 将 proactive.enabled 设为 true 并按需填写 proactive.groupIds）');
    return;
  }
  const targets = [];

  if (config.proactive.privateEnabled !== false && config.ownerId) {
    const key = `private:${config.ownerId}`;
    const restored = restoreLastActivityAt(key);
    lastActivityAt.set(key, restored);
    const idleMin = Math.floor((Date.now() - restored) / 60000);
    targets.push(`${key}(已静默${idleMin}分)`);
    scheduleProactiveCheck(key, {
      message_type: 'private',
      user_id: config.ownerId,
      self_id: config.snowluma.botId,
    });
  }

  for (const gid of config.proactive.groupIds || []) {
    const key = `group:${gid}`;
    const restored = restoreLastActivityAt(key);
    lastActivityAt.set(key, restored);
    const idleMin = Math.floor((Date.now() - restored) / 60000);
    targets.push(`${key}(已静默${idleMin}分)`);
    scheduleProactiveCheck(key, {
      message_type: 'group',
      group_id: gid,
      self_id: config.snowluma.botId,
    });
  }

  if (targets.length > 0) {
    const idleMin = Math.round(Number(config.proactive.idleThresholdMs ?? 2700000) / 60000);
    const minM = Math.round(Number(config.proactive.checkIntervalMinMs ?? 900000) / 60000);
    const maxM = Math.round(Number(config.proactive.checkIntervalMaxMs ?? 1500000) / 60000);
    const graceM = Math.round(Number(config.proactive.startupGraceMs ?? 600000) / 60000);
    const probPct = Math.round(Number(config.proactive.probability ?? 0.35) * 100);
    const resetH = Number(config.proactive.unansweredResetHours ?? 12);
    log(
      `已开启主动找你聊: ${targets.join(', ')}（冷场 ${idleMin}分 | 巡检 ${minM}~${maxM}分 | 启动保护 ${graceM}分 | 概率 ${probPct}%→85%递增 | 未回解锁 ${resetH}h | 免打扰 ${config.proactive.quietStartHour ?? 23}:00~${config.proactive.quietEndHour ?? 8}:00）`
    );
  } else {
    log('主动找你聊已开启，但未配置目标会话（请检查 privateEnabled 与 proactive.groupIds）');
  }
}

// ── 待办清单「单一精准预约」调度器（0 轮询、0 空转，全局最多 1 个 setTimeout） ──
const MAX_TODO_TIMER_HOP_MS = 24 * 60 * 60 * 1000;
let todoTimer = null;

function computeNextMorningMs() {
  const endHour = Number(config.proactive?.quietEndHour ?? 8);
  const d = new Date();
  if (d.getHours() >= endHour) d.setDate(d.getDate() + 1);
  d.setHours(endHour, 5, 0, 0);
  return d.getTime();
}

function scheduleNextTodoCheck(overrideWakeAtMs = 0) {
  if (todoTimer) {
    clearTimeout(todoTimer);
    todoTimer = null;
  }
  if (!config.ownerId || config.todos?.enabled === false) return;

  const now = Date.now();
  const { dueItems, staleItems, nextWakeAtMs } = inspectTodoSchedule(now);
  let targetAtMs = overrideWakeAtMs;

  if (!targetAtMs) {
    if (dueItems.length > 0) {
      targetAtMs = now + 1500;
    } else if (staleItems.length > 0) {
      targetAtMs = isQuietHour() ? computeNextMorningMs() : now + 2000;
    } else if (nextWakeAtMs > 0) {
      targetAtMs = nextWakeAtMs;
    }
  }

  if (!targetAtMs) return; // 无待办闹钟：0 定时器，CPU 占用 0%
  const delay = Math.max(1000, Math.min(MAX_TODO_TIMER_HOP_MS, targetAtMs - now));
  todoTimer = setTimeout(() => {
    todoTimer = null;
    runTodoAlarmCheck().catch((err) => log('待办调度异常:', err?.message || err));
  }, delay);
}

async function runTodoAlarmCheck() {
  if (!config.ownerId) return;
  if (!wsConnected) {
    // WS 尚未连通时延后 30s 重试，不丢失到期提醒
    scheduleNextTodoCheck(Date.now() + 30000);
    return;
  }

  const now = Date.now();
  const { dueItems, staleItems } = inspectTodoSchedule(now);
  const ownerKey = `private:${config.ownerId}`;
  const pseudoEvent = {
    message_type: 'private',
    user_id: Number(config.ownerId),
    self_id: config.snowluma.botId,
  };

  // 1. 到点的定时提醒：立即私聊自然提醒，发完自动从待办数组删除
  if (dueItems.length > 0) {
    const dueIds = dueItems.map((it) => it.id);
    removeTodosByIds(dueIds);
    const listText = dueItems.map((it) => `- #${it.id} ${it.content}${it.dueAt ? `（预定 ${it.dueAt}）` : ''}`).join('\n');
    log(`触发定时待办提醒 (${dueItems.length} 条): ${dueItems.map((i) => i.content).join(' / ')}`);

    enqueue(ownerKey, async () => {
      try {
        const nowStr = formatNow();
        const prompt =
          `[当前时间: ${nowStr}] [场景：与主人私聊]\n${formatEmotionForPrompt()}\n` +
          `【定时待办到点提醒（系统已自动划掉这几条）】\n${listText}\n` +
          '（提示：现在到时间啦，用你平时自然的口语私聊提醒主人一句就行，简短自然别像闹钟播报）';
        let directSent = false;
        const reply = await llm.chat(ownerKey, {
          text: prompt,
          persistText: `[${nowStr.slice(11, 16)}] （到点提醒待办：${dueItems.map((i) => i.content).join('、')}）`,
          toolContext: { chatKey: ownerKey, event: pseudoEvent, markDirectSent: () => { directSent = true; } },
        });
        if (reply && !directSent) {
          await sendReply(pseudoEvent, reply);
          log(`已发出定时待办提醒: ${reply.slice(0, 80)}`);
        }
      } catch (err) {
        log('发送定时待办提醒失败:', err?.message || err);
      }
    });
  }

  // 2. 超过 7 天的普通待办：避开夜间免打扰，温柔随口问一次“还要不要做”，等主人确认后再由 chat_todo done 删掉
  if (staleItems.length > 0) {
    if (isQuietHour()) {
      scheduleNextTodoCheck(computeNextMorningMs());
      return;
    }
    const batch = staleItems.slice(0, 3);
    markTodosStaleAsked(batch.map((it) => it.id), now);
    const listText = batch.map((it) => `- #${it.id} ${it.content}（记于 ${it.createdAt}）`).join('\n');
    log(`触发 7 天陈旧待办温柔确认 (${batch.length} 条)`);

    enqueue(ownerKey, async () => {
      try {
        const nowStr = formatNow();
        const prompt =
          `[当前时间: ${nowStr}] [场景：与主人私聊]\n${formatEmotionForPrompt()}\n` +
          `【以下待办已经放了超过 7 天还没划掉，不要擅自删，先随口问主人一句】\n${listText}\n` +
          '（提示：轻松随口问一句主人这些事还要不要做、或者是不是已经搞定了，等他确认不做后再调 chat_todo done 删掉；简短自然 1~2 句就行）';
        let directSent = false;
        const reply = await llm.chat(ownerKey, {
          text: prompt,
          persistText: `[${nowStr.slice(11, 16)}] （随口确认超过7天的待办：${batch.map((i) => i.content).join('、')}）`,
          toolContext: { chatKey: ownerKey, event: pseudoEvent, markDirectSent: () => { directSent = true; } },
        });
        if (reply && !directSent) {
          await sendReply(pseudoEvent, reply);
          log(`已发出 7 天待办确认: ${reply.slice(0, 80)}`);
        }
      } catch (err) {
        log('发送 7 天待办确认失败:', err?.message || err);
      }
    });
  }

  scheduleNextTodoCheck();
}

// ── 消息与拍一拍处理 ─────────────────────────────────────────────────────────
async function handlePoke(event) {
  const selfId = String(event.self_id || config.snowluma.botId || '');
  if (String(event.target_id) !== selfId) return;
  if (String(event.user_id) === selfId) return;

  const isGroup = Boolean(event.group_id);
  const type = isGroup ? 'group' : 'private';
  const targetId = isGroup ? event.group_id : event.user_id;
  if (!isAllowedTarget(type, targetId)) return;

  const chatKey = isGroup ? `group:${event.group_id}` : `private:${event.user_id}`;
  touchActivity(chatKey);
  if (isGroup && String(event.user_id) === String(config.ownerId || '')) {
    nonOwnerStreak.set(String(event.group_id), 0);
  }

  const pseudoEvent = {
    message_type: type,
    user_id: event.user_id,
    group_id: event.group_id,
    self_id: event.self_id,
  };

  log(`收到拍一拍 ${chatKey} from ID:${event.user_id}`);
  const wakeCheck = safetyGuard.checkAndRecordWake(chatKey, isGroup ? 'group_mention' : 'private');
  if (!wakeCheck.ok) {
    log(`[safety] 跳过拍一拍回复 (${chatKey}): ${wakeCheck.error}`);
    return;
  }
  enqueue(chatKey, async () => {
    try {
      let directSent = false;
      const nowStr = formatNow();
      const poker = resolveSpeakerIdentity(event.user_id, `ID:${event.user_id}`, config, getPersona().name);
      const sceneTag = formatSceneTag(pseudoEvent, config, poker);
      const prompt = `[当前时间: ${nowStr}] ${sceneTag}\n（系统事件：[${poker.label}(${event.user_id})] 拍了拍你。你可以自然回一句话，或者顺手调用 chat_send_poke 拍回去！）`;
      const reply = await llm.chat(chatKey, {
        text: prompt,
        persistText: `[${nowStr.slice(11, 16)}] [${poker.label}] 拍了拍你`,
        toolContext: { chatKey, event: pseudoEvent, markDirectSent: () => { directSent = true; } },
      });
      if (reply && !directSent) {
        await sendReply(pseudoEvent, reply);
        log(`回复拍一拍 ${chatKey}: ${reply.slice(0, 60)}`);
      }
    } catch (err) {
      log(`处理拍一拍失败 (${chatKey}):`, err?.message || err);
    }
  });
}

// ── 媒体解析子状态管理器 + 每会话 3 态收件防抖合批状态机（src/intake.js） ──
const mediaTaskManager = createMediaTaskManager({
  downloadImage,
  sendOneBot,
  detectImageMime,
  maxImageBytes: config.maxImageBytes || 5242880,
  retryBackoffMs: config.reply?.intake?.retryBackoffMs ?? 400,
  imageTimeoutMs: config.reply?.intake?.imageTimeoutMs ?? 6000,
  videoTimeoutMs: config.reply?.intake?.videoTimeoutMs ?? 12000,
  forwardTimeoutMs: config.reply?.intake?.forwardTimeoutMs ?? 5000,
  onLateArchive: ({ sourceMsgId, scope, groupId, userId, image }) => {
    if (!sourceMsgId || !image || config.mediaArchive?.enabled === false) return;
    archiveImagesForMessage({
      messageId: String(sourceMsgId),
      images: [image],
      scope,
      groupId,
      userId,
      maxFiles: config.mediaArchive?.maxFiles ?? 300,
      maxTotalMB: config.mediaArchive?.maxTotalMB ?? 200,
    });
  },
  log,
});

const intakeManager = createChatIntakeManager({
  mediaManager: mediaTaskManager,
  getConfig: () => config.reply?.intake || {},
  identifyImage: (img) => matchLocalMeme(memeDir, img),
  onFlush: (chatKey, compiled) => handleCompiledIntakeBatch(chatKey, compiled),
  log,
});

async function handleMessage(event) {
  // 监听 OneBot 心跳/生命周期事件：捕获 离线->重新上线切换，自动重新触发记忆库同步门控
  if (event.post_type === 'meta_event') {
    if (event.meta_event_type === 'heartbeat' && event.status) {
      if (event.status.online === false && clientOnline) {
        clientOnline = false;
        log('检测到 Chat 客户端离线，待重新登录后将自动同步离线记忆库');
      } else if (event.status.online === true && !clientOnline && !syncRunning) {
        triggerOnlineSyncGate('heartbeat_online');
      }
    }
    return;
  }
  if (event.post_type === 'notice' && event.notice_type === 'notify' && event.sub_type === 'poke') {
    return handlePoke(event);
  }
  if (event.post_type !== 'message') return;
  if (String(event.user_id) === String(event.self_id || config.snowluma.botId)) return;

  const targetId = event.message_type === 'group' ? event.group_id : event.user_id;
  if (!isAllowedTarget(event.message_type, targetId)) {
    if (event.message_type === 'group') {
      log(`收到未放行群消息 group:${event.group_id}（请把群号加入 config.json 的 allow.groups）`);
    }
    return;
  }

  const parsedIncoming = parseMessage(event);
  const { imageUrls, imageItems = [], videoItems, recordItems = [], forwardIds, mentionedUserIds, replyId, isAtMe } = parsedIncoming;
  let text = parsedIncoming.text;
  // 纯 @ 机器人、纯短视频、纯语音条或「引用消息/聊天记录 + @ 机器人」（无额外正文）必须放行，不能当空消息静默丢弃
  if (
    !text &&
    imageUrls.length === 0 &&
    imageItems.length === 0 &&
    videoItems.length === 0 &&
    recordItems.length === 0 &&
    !isAtMe &&
    !replyId &&
    forwardIds.length === 0
  ) {
    return;
  }

  const chatKey =
    event.message_type === 'private'
      ? `private:${event.user_id}`
      : `group:${event.group_id}`;

  // 触发判定使用原始发言文本（避免转发的旧聊天记录里出现角色名导致无关外群误触发）
  let rawTextForTrigger = text;
  let recentRecordText = text;
  let fallbackRecordText =
    recordItems.length > 0
      ? '[语音消息]'
      : videoItems.length > 0
        ? '[视频]'
        : imageItems.length > 0 || imageUrls.length > 0
          ? '[图片]'
          : isAtMe && replyId
            ? '[引用消息并@了你]'
            : isAtMe
              ? '[@了你]'
              : '[引用消息]';

  // 收到真实 QQ 语音条时，优先 0ms 从同机共用台词总线 1 对 1 还原对方 Bot 的原文与语气（60s 有效窗，绝不重复念）
  if (recordItems.length > 0 && !text) {
    const busHit = await resolveIncomingVoiceFromBus({
      chatKey,
      senderId: String(event.user_id || ''),
      messageId: String(event.message_id || ''),
      receiverBotId: String(config.snowluma?.botId || ''),
      windowMs: 60000,
    });
    if (busHit.ok && busHit.text) {
      rawTextForTrigger = busHit.text;
      text = busHit.instruction
        ? `[语音(语气: ${busHit.instruction})] ${busHit.text}`
        : `[语音] ${busHit.text}`;
      recentRecordText = text;
      log(
        `[tts-bus] 听懂同机语音 (${chatKey}, from=${event.user_id}, 语气=${busHit.instruction || '默认'}): ${busHit.text.slice(0, 48)}`
      );
    }
  }
  const senderName = event.sender?.card || event.sender?.nickname || String(event.user_id);
  const impScope = resolveImpressionScope(event, {
    ownerId: config.ownerId,
    trustedGroups: config.memoryPrivacy?.trustedGroups || [],
    privateMemoryGroups: config.memoryPrivacy?.privateMemoryGroups || [],
  });
  const dynRel = config.impressions?.enabled !== false ? getDynamicSpeakerRelation(event.user_id, impScope.readScopes) : '';
  const speaker = resolveSpeakerIdentity(event.user_id, senderName, config, getPersona().name, {
    dynamicRelation: dynRel,
  });

  // 人类发送的 QQ 语音条（同机 Bot 台词总线未命中，且非已知 AI Bot）走免费 SenseVoiceSmall 听写
  if (recordItems.length > 0 && !text) {
    if (shouldSkipVoiceAsrForSender({ senderId: event.user_id, selfId, speaker })) {
      log(`[voice-asr] 跳过已知 AI Bot (${event.user_id}) 过期语音条，直接降级 [语音消息]`);
    } else {
      const asrRes = await transcribeIncomingVoice(recordItems[0], {
        videoConfig: config.video,
        voiceAsrConfig: config.video?.voiceAsr,
        sendOneBot,
        log,
      });
      if (asrRes?.ok && asrRes.text) {
        rawTextForTrigger = asrRes.text;
        text = asrRes.formatted || `[语音] ${asrRes.text}`;
        recentRecordText = text;
        log(
          `[voice-asr] 听懂人类语音 (${chatKey}, from=${event.user_id}, cache=${asrRes.fromCache ? 'hit' : 'miss'}, tags=${(asrRes.tags || []).join('/') || '无'}): ${asrRes.text.slice(0, 48)}`
        );
      }
    }
  }

  const incomingSeqAtReceive = (chatIncomingSeq.get(chatKey) || 0) + 1;
  chatIncomingSeq.set(chatKey, incomingSeqAtReceive);

  if (imageUrls.length > 0) {
    cacheMessageImages(chatKey, event.message_id, imageUrls);
  }

  touchActivity(chatKey);
  // 被动更新人物互动次数与曾用名（0 API 消耗，严格按分区隔离）
  try {
    touchUserInteraction({
      userId: event.user_id,
      nickname: senderName,
      scopeKey: impScope.writeScope,
    });
  } catch (err) {
    log('更新人物互动计数失败:', err?.message || err);
  }

  // 先记入最近消息缓存 + 写入本地 SQLite 记忆库（哪怕这句没触发机器人，以后 chat_recall 也能翻到）
  const isOwnerMsg = Boolean(config.ownerId) && String(event.user_id) === String(config.ownerId);
  if (event.message_type === 'group' && isOwnerMsg) {
    lastOwnerGroupSpeakAt.set(String(event.group_id), Date.now());
  }
  if (isOwnerMsg && config.sing?.enabled === true && rawTextForTrigger && hasSingIntentText(rawTextForTrigger)) {
    markOwnerSingAuthorized(chatKey);
  }
  if (isOwnerMsg && config.tts?.enabled === true && rawTextForTrigger) {
    const muteRes = handleOwnerVoiceMuteCommand(chatKey, rawTextForTrigger, {
      isOwner: true,
      defaultMuteMinutes: config.tts?.defaultMuteMinutes ?? 30,
    });
    if (muteRes?.action === 'mute') {
      log(`[tts] 主人开启语音静音 ${chatKey} (${muteRes.minutes} 分钟)`);
    } else if (muteRes?.action === 'unmute' && muteRes.changed) {
      log(`[tts] 主人解除语音静音 ${chatKey}`);
    }
  }
  recordRecentMessage(chatKey, {
    message_id: String(event.message_id || ''),
    time: formatNow().slice(11, 16),
    user_id: String(event.user_id),
    sender: speaker.label,
    text: recentRecordText || fallbackRecordText,
  });

  let triggerReason = 'private';
  let matchedTopics = [];
  let skipReason = '';
  let directDetail = '';
  let allowSkipTurn = false;
  let quotedMessage;
  let joinedActiveGroupBatch = false;
  if (event.message_type === 'group') {
    const triggerRes = checkGroupTrigger(
      event.group_id,
      event.user_id,
      rawTextForTrigger,
      isAtMe,
      replyId,
      imageItems.length > 0 || imageUrls.length > 0 || videoItems.length > 0,
      speaker,
      chatKey,
      mentionedUserIds
    );
    triggerReason = triggerRes?.reason || null;
    matchedTopics = triggerRes?.matchedTopics || [];
    skipReason = triggerRes?.skipReason || '';
    directDetail = triggerRes?.directDetail || '';
    // 兜底：若群友引用的是机器人重启前发的旧消息（不在内存 myMessageIds 中），通过 get_msg 识别并唤醒（同样严格受连聊上限与队列积压约束）
    if (!triggerReason && replyId && config.groupTrigger?.replyToMe !== false) {
      const gKey = String(event.group_id);
      const selfId = String(event.self_id || config.snowluma.botId || '');
      const isOwnerSender = Boolean(config.ownerId) && String(event.user_id) === String(config.ownerId);
      const maxStreak = Number(config.groupTrigger?.maxConsecutiveWithoutOwner ?? 2);
      const streak = nonOwnerStreak.get(gKey) || 0;
      const busy = (activeGroupReplyCount.get(gKey) || 0) > 0;
      if (isOwnerSender || (streak < maxStreak && !busy)) {
        quotedMessage = await resolveQuotedMessage(chatKey, replyId);
        if (quotedMessage && selfId && quotedMessage.userId === selfId) {
          triggerReason = 'reply';
          skipReason = '';
          if (!isOwnerSender) {
            nonOwnerStreak.set(gKey, streak + 1);
            lastNonOwnerTriggerAt.set(gKey, Date.now());
          }
        }
      }
    }

    // 第二层：刚回完话的续聊窗口内若第一层回声/概率未命中，自动走语义裁判（HTTP 极速判 YES/NO，无 HTTP 时退回主模型 [SKIP]）
    if (!triggerReason && triggerRes?.eligibleForSemanticJudge) {
      const gKey = String(event.group_id);
      const sjCooldown = Number(config.groupTrigger?.semanticJudge?.cooldownMs ?? 4000);
      const nowMs = Date.now();
      const lastJudge = lastSemanticJudgeAt.get(gKey) || 0;
      if (nowMs - lastJudge >= sjCooldown) {
        lastSemanticJudgeAt.set(gKey, nowMs);
        const isOwnerSender = Boolean(config.ownerId) && String(event.user_id) === String(config.ownerId);
        if (semanticJudge.mode === 'http') {
          try {
            const verdict = await runHttpSemanticJudge(chatKey, speaker.label, rawTextForTrigger);
            if (verdict === true) {
              triggerReason = 'followup_semantic';
              skipReason = '';
              if (isOwnerSender) {
                lastOwnerRandomReplyAt.set(gKey, nowMs);
              } else {
                lastRandomReplyAt.set(gKey, nowMs);
                nonOwnerStreak.set(gKey, (nonOwnerStreak.get(gKey) || 0) + 1);
              }
            } else if (verdict === false) {
              skipReason = '语义裁判判定无关(NO)';
            }
          } catch (err) {
            log(`语义裁判异常 (${chatKey}):`, err?.message || err);
          }
        } else if (semanticJudge.mode === 'skip') {
          triggerReason = 'followup_skip_check';
          skipReason = '';
          allowSkipTurn = true;
        }
      }
    }

    // 若本群正处于已触发后的短时收件合批窗口（COLLECTING），顺手收录后续补发消息（同一触发人可重置计时，他人插话只收录不重置）
    if (!triggerReason && intakeManager.hasActiveCollecting(chatKey)) {
      joinedActiveGroupBatch = true;
    }
  }

  if (!/^(\/reset|\/清空|重置记忆)$/i.test(text)) {
    saveChatMessageToDb({
      scope: event.message_type === 'group' ? 'group' : 'private',
      groupId: event.message_type === 'group' ? event.group_id : null,
      messageId: event.message_id,
      who: event.user_id,
      whoName: senderName,
      isSelf: false,
      isOwner: String(event.user_id) === String(config.ownerId || ''),
      isTriggered: Boolean(triggerReason || joinedActiveGroupBatch),
      text: text || fallbackRecordText,
      ts: event.time ? Number(event.time) : Date.now() / 1000,
    }).then((r) => {
      if (r && !r.ok && !r.skipped) log('写入记忆库失败(收):', r.error || r);
      else notifySummaryOnMessage(chatKey, {
        isOwnerSender: Boolean(config.ownerId) && String(event.user_id) === String(config.ownerId),
      });
    });
  }

  // 第 2 层：旁听所有群消息（含未触发回复的水聊），0 成本跨发言者重复词捕捉并后台验真入库
  if (
    event.message_type === 'group' &&
    rawTextForTrigger &&
    config.slang?.enabled !== false &&
    config.slang?.repeatDetect !== false &&
    config.tools?.webSearch !== false
  ) {
    const repeatScope = resolveSlangScope(event, {
      ownerId: config.ownerId,
      trustedGroups: config.memoryPrivacy?.trustedGroups || [],
      privateMemoryGroups: config.memoryPrivacy?.privateMemoryGroups || [],
    });
    const p = getPersona();
    observeAndSniffGroupRepeat({
      chatKey,
      userId: event.user_id,
      text: rawTextForTrigger,
      readScopes: repeatScope.readScopes,
      botKeywords: [p.name, ...(p.keywords || []), ...(config.groupTrigger?.keywords || [])],
      windowMs: config.slang?.repeatWindowMs ?? 2700000,
      minSpeakers: config.slang?.repeatMinSpeakers ?? 2,
      missCacheHours: config.slang?.missCacheHours ?? 24,
      searchFn: freeWebSearch,
      timeoutMs: config.slang?.sniffTimeoutMs ?? 3500,
      log,
    });
  }

  if (event.message_type === 'group' && !triggerReason && !joinedActiveGroupBatch) {
    if (config.groupTrigger?.logSkipped !== false) {
      const preview = (recentRecordText || fallbackRecordText || '').replace(/\s+/g, ' ').slice(0, 50);
      log(`已入库 ${chatKey} (${senderName}, 未触发: ${skipReason || '未命中规则'}): ${preview}`);
    }
    return;
  }

  // 只有真正触发了实时回复时，才标记实时活跃与同步游标，避免群友未触发的普通水聊误杀离线补回
  liveMessageAt.set(chatKey, Date.now());
  markSyncHandled(chatKey, event.message_id, event.time ? Number(event.time) : Date.now() / 1000);

  // 重置记忆指令（立刻放行并清空当前未提交的合批缓冲，保留长期小本本记忆与历史库）
  if (/^(\/reset|\/清空|重置记忆)$/i.test(text)) {
    intakeManager.cancel(chatKey);
    llm.resetSession(chatKey);
    persistentInjectCache.delete(chatKey);
    await sendReply(event, '好嘞，刚才的短期对话上下文已经清空啦，长期小本本和历史记录都还保留着哦！');
    log(`已重置会话记忆: ${chatKey}`);
    return;
  }

  // 0ms 启动后台异步媒体解析子任务（图片 3 级原图补救、合并转发展开、引用解析、短视频抽帧转写），绝不阻塞同步入队排序
  const msgScope = event.message_type === 'group' ? 'group' : 'private';
  const msgTag = `${event.message_id || 'm'}_${incomingSeqAtReceive}`;
  const maxBatchImgs = Math.max(1, Number(config.reply?.intake?.maxBatchImages ?? 4));
  const imageTasks = imageItems.slice(0, maxBatchImgs + 2).map((spec, idx) =>
    mediaTaskManager.startImageTask({
      tagId: `${msgTag}_img${idx}`,
      sourceMsgId: event.message_id || '',
      scope: msgScope,
      groupId: msgScope === 'group' ? event.group_id : null,
      userId: event.user_id,
      url: spec.url,
      file: spec.file,
      localPath: spec.localPath,
      imgIndex: idx,
      isQuoted: false,
    })
  );

  const forwardTask =
    forwardIds.length > 0
      ? mediaTaskManager.startGenericTask({
          tagId: `${msgTag}_fwd`,
          kind: 'forward',
          sourceMsgId: event.message_id || '',
          runFn: async () => {
            const expanded = await expandForwardsInMessage(forwardIds, text, imageUrls);
            if (expanded.expandedCount > 0 && event.message_id) {
              updateChatMessageTextInDb({
                scope: msgScope,
                messageId: String(event.message_id),
                text: expanded.text,
              }).catch(() => {});
            }
            return expanded;
          },
        })
      : null;

  const quoteTask =
    replyId && quotedMessage === undefined
      ? mediaTaskManager.startGenericTask({
          tagId: `${msgTag}_quote`,
          kind: 'quote',
          sourceMsgId: event.message_id || '',
          runFn: () => resolveQuotedMessage(chatKey, replyId),
        })
      : null;

  const videoTask =
    videoItems.length > 0
      ? mediaTaskManager.startGenericTask({
          tagId: `${msgTag}_vid`,
          kind: 'video',
          sourceMsgId: event.message_id || '',
          runFn: () =>
            processIncomingVideos(videoItems, {
              videoConfig: config.video,
              sendOneBot,
              log,
            }),
        })
      : null;

  const isExplicitGroupTrigger =
    event.message_type === 'group' && ['at', 'reply', 'name', 'keyword'].includes(triggerReason);

  intakeManager.enqueue(chatKey, {
    ts: event.time ? Number(event.time) : Math.floor(Date.now() / 1000),
    messageId: String(event.message_id || ''),
    isGroup: event.message_type === 'group',
    groupId: event.message_type === 'group' ? event.group_id : null,
    userId: String(event.user_id || ''),
    isOwner: Boolean(config.ownerId) && String(event.user_id) === String(config.ownerId),
    senderName,
    senderLabel: speaker.label,
    speaker,
    impScope,
    event,
    text,
    recentRecordText,
    fallbackRecordText,
    mentionedUserIds,
    replyId,
    isAtMe,
    quotedMessage,
    hasOwnVideo: videoItems.length > 0,
    isTrigger: Boolean(triggerReason),
    isExplicitTrigger: isExplicitGroupTrigger,
    triggerReason: triggerReason || '',
    directDetail,
    matchedTopics,
    allowSkipTurn,
    incomingSeqAtReceive,
    imageTasks,
    forwardTask,
    quoteTask,
    videoTask,
  });
}

async function handleCompiledIntakeBatch(chatKey, compiled) {
  const primary = compiled?.primaryItem;
  if (!primary) return;

  const event = primary.event;
  const speaker = primary.speaker;
  const senderName = primary.senderName;
  const impScope = primary.impScope;
  const triggerReason = primary.triggerReason || (event.message_type === 'private' ? 'private' : 'group');
  const directDetail = primary.directDetail || '';
  const matchedTopics = [...new Set(compiled.items.flatMap((it) => it.matchedTopics || []))];
  const mentionedUserIds = [...new Set(compiled.items.flatMap((it) => it.mentionedUserIds || []))];
  const allowSkipTurn = Boolean(primary.allowSkipTurn) && compiled.items.length === 1;
  const incomingSeqAtReceive = Math.max(...compiled.items.map((it) => Number(it.incomingSeqAtReceive || 0)));
  const rawTextForTrigger = compiled.rawCombinedText || compiled.mergedText || '';
  const text = compiled.mergedText || rawTextForTrigger;
  const fallbackRecordText = primary.fallbackRecordText || '[消息]';
  const recentRecordText = compiled.rawCombinedText || primary.recentRecordText || fallbackRecordText;
  const quotedMessage =
    primary.quotedMessage || (primary.quoteTask?.state === 'READY' ? primary.quoteTask.result : null);
  const images = compiled.images || [];

  const wakeCategory =
    event.message_type === 'private'
      ? 'private'
      : ['at', 'reply', 'name', 'keyword'].includes(triggerReason)
        ? 'group_mention'
        : 'group_auto';
  const wakeCheck = safetyGuard.checkAndRecordWake(chatKey, wakeCategory);
  if (!wakeCheck.ok) {
    log(`[safety] 跳过本次唤醒 (${chatKey}, reason=${triggerReason}): ${wakeCheck.error}`);
    return;
  }

  const activeGroupKey = event.message_type === 'group' ? String(event.group_id) : '';
  if (activeGroupKey) {
    activeGroupReplyCount.set(activeGroupKey, (activeGroupReplyCount.get(activeGroupKey) || 0) + 1);
  }

  await enqueue(chatKey, async () => {
    try {
      const nowStr = formatNow();
      const sceneTag = formatSceneTag(event, config, speaker);
      let contextPrefix = `[当前时间: ${nowStr}] ${sceneTag}`;

      // 主人私聊时：记录每日被动陪伴好感并注入当前好感/心情状态（绝不泄露给外部群聊）
      const isOwnerPrivate =
        event.message_type === 'private' &&
        config.ownerId &&
        String(event.user_id) === String(config.ownerId);
      const isTrustedGroup =
        event.message_type === 'group' && trustedGroupSet.has(String(event.group_id));
      if (isOwnerPrivate && config.emotion?.enabled !== false) {
        recordDailyPassiveInteraction();
        const emoBlock = formatEmotionForPrompt();
        if (emoBlock) contextPrefix += `\n${emoBlock}`;
      } else if (isTrustedGroup && config.emotion?.enabled !== false) {
        const moodBlock = formatMoodForPrompt({ inGroup: true, includeHint: true });
        if (moodBlock) contextPrefix += `\n${moodBlock}`;
      } else if (
        event.message_type === 'group' &&
        config.emotion?.enabled !== false &&
        config.emotion?.syncMoodToExternalGroups !== false
      ) {
        const extMoodBlock = formatMoodForPrompt({ inGroup: true, maskReason: true, includeHint: false });
        if (extMoodBlock) contextPrefix += `\n${extMoodBlock}`;
      }
      const rawTodoBlock =
        (isOwnerPrivate || isTrustedGroup) && config.todos?.enabled !== false
          ? (() => {
              const todoLine = formatTodosForPrompt(Math.max(1, Number(config.todos?.injectMaxItems ?? 5)));
              return todoLine ? `\n${todoLine}` : '';
            })()
          : '';

      const summaryCtx = buildSummaryContext({
        chatKey,
        ownerId: config.ownerId,
        ownerTitle: config.identity?.ownerTitle || '主人',
        botName: getPersona().name,
        identity: config.identity || null,
        allowGroups: config.allow?.groups || [],
        trustedGroups: config.memoryPrivacy?.trustedGroups || [],
        privateMemoryGroups: config.memoryPrivacy?.privateMemoryGroups || [],
        summaryConfig: config.summary,
        baseMaxContextTurns: activeLlm.maxContextTurns,
        baseGroupRecentCount: 12,
      });
      const rawTimelineBlock = buildTodayTimelineBlock({
        chatKey,
        ownerId: config.ownerId,
        trustedGroups: config.memoryPrivacy?.trustedGroups || [],
        timelineConfig: config.timeline,
      });
      const { summaryBlock: effSummaryBlock, todoBlock: effTodoBlock, timelineBlock: effTimelineBlock } = filterBlocksForSessionMode(chatKey, {
        summaryBlock: summaryCtx.promptBlock,
        todoBlock: rawTodoBlock,
        timelineBlock: rawTimelineBlock,
      });
      if (effTodoBlock) contextPrefix += effTodoBlock;
      if (effTimelineBlock) contextPrefix += effTimelineBlock;
      if (effSummaryBlock) contextPrefix += effSummaryBlock;

      // 私聊 ↔ 亲密群无缝接话桥（默认仅 http 无状态模型，绝不写入 context.db）
      const bridgeBlock = buildCrossChatBridgeBlock({
        chatKey,
        sessionMode: llm.sessionMode,
        ownerId: config.ownerId,
        ownerTitle: config.identity?.ownerTitle || '主人',
        trustedGroups: config.memoryPrivacy?.trustedGroups || [],
        timelineConfig: config.timeline,
      });
      if (bridgeBlock) {
        contextPrefix += bridgeBlock;
      }

      // 并行执行：① 毫秒级关键词 + 向量语义联想召回；② 免费小模型（helperLlm）工具意图路由与动态工具瘦身
      const personaInfoForTurn = getPersona();
      const hasRefImgsForTurn =
        listPersonaReferenceImages(personaInfoForTurn.referencePath, path.dirname(personaPath)).length > 0;
      const recentForRouter = getRecentMessages(chatKey, 6).slice(0, -1);
      const ownerLastGroupTs =
        event.message_type === 'group' ? lastOwnerGroupSpeakAt.get(String(event.group_id)) || 0 : 0;
      const ownerRecentlySpokeInGroup =
        event.message_type === 'group' &&
        (String(event.user_id) === String(config.ownerId || '') ||
          (ownerLastGroupTs > 0 && Date.now() - ownerLastGroupTs < 10 * 60 * 1000));

      const recallPromise =
        text && shouldRunAutoRecall(config.autoRecall, llm.sessionMode)
          ? buildAutoRecallBlockAsync({
              rawText: text,
              fallbackContextText: recentForRouter.slice(-2).map((m) => m.text).join(' '),
              chatKey,
              sessionMode: llm.sessionMode,
              autoRecallConfig: config.autoRecall,
              ownerId: config.ownerId,
              trustedGroups: config.memoryPrivacy?.trustedGroups || [],
              privateMemoryGroups: config.memoryPrivacy?.privateMemoryGroups || [],
              extraStopwords: [personaInfoForTurn.name, ...(personaInfoForTurn.keywords || [])],
            })
          : Promise.resolve('');

      const routerPromise = routeToolsForTurn({
        chatKey,
        rawText: rawTextForTrigger || text,
        senderName,
        recentMessages: recentForRouter,
        images,
        isGroup: event.message_type === 'group',
        isOwnerPrivate,
        isTrustedGroup,
        hasOwner: Boolean(config.ownerId),
        ownerRecentlySpokeInGroup,
        hasImageGen: imageGenConfig.enabled === true,
        hasReferenceImages: hasRefImgsForTurn,
        toolsConfig: config.tools,
        enableEmotion: config.emotion?.enabled !== false,
        enableTodos: config.todos?.enabled !== false,
        enableWatchVideo: config.video?.watchVideo?.enabled !== false,
        helperClient: helperLlm.enabled ? helperLlm.client : null,
        helperModel: helperLlm.enabled ? helperLlm.model : '',
      });

      const [rawRecallBlock, toolRoute] = await Promise.all([recallPromise, routerPromise]);

      // 跨聊近期关键词 0ms 联想 + 跨块通用原文去重（bridge + recall + crossHits 统一过一道探针防同一句重复注入）
      const isPrivateMemoryGroup =
        event.message_type === 'group' && !isTrustedGroup && privateMemoryGroupSet.has(String(event.group_id));
      let crossChatKeys = [];
      if (isOwnerPrivate) {
        crossChatKeys = [
          ...new Set([
            ...(config.memoryPrivacy?.trustedGroups || []),
            ...(config.memoryPrivacy?.privateMemoryGroups || []),
          ]),
        ].map((g) => `group:${g}`);
      } else if ((isTrustedGroup || isPrivateMemoryGroup) && config.ownerId) {
        crossChatKeys = [`private:${config.ownerId}`];
      }
      const rawCrossHits =
        crossChatKeys.length > 0 && text
          ? findCrossChatRecentMatches(crossChatKeys, text, { maxHits: 2, maxChars: 180 })
          : [];
      const { recallBlock, crossHits } = dedupeCrossChatBlocks({
        bridgeBlock,
        recallBlock: rawRecallBlock,
        crossHits: rawCrossHits,
      });
      if (recallBlock) {
        contextPrefix += recallBlock;
      }

      const presentIds = [...new Set(compiled.items.map((it) => it.userId).filter(Boolean))];
      if (event.message_type === 'group') {
        const batchMsgIds = new Set(compiled.items.map((it) => String(it.messageId || '')).filter(Boolean));
        const recent = getRecentMessages(chatKey, summaryCtx.effectiveGroupRecentCount + compiled.items.length).filter(
          (m) => !batchMsgIds.has(String(m.message_id || ''))
        ).slice(-summaryCtx.effectiveGroupRecentCount);
        for (const m of recent) presentIds.push(m.user_id);
        if (recent.length > 0) {
          const historyLines = recent
            .map((m) => `[msg_id=${m.message_id}] ${m.time} [${m.sender}(${m.user_id})]: ${m.text}`)
            .join('\n');
          contextPrefix += `\n【群里刚才的聊天记录（供了解上下文）】\n${historyLines}`;
        }
        if (triggerReason === 'random') {
          contextPrefix += '\n（提示：没人特意叫你，你是路过觉得好玩顺嘴插一句，简短自然即可）';
        } else if (triggerReason === 'followup_echo') {
          contextPrefix += `\n（提示：对方紧接着提到了你刚才说的「${directDetail || '原话'}」，是在回应你，顺着话茬自然接一句即可）`;
        } else if (triggerReason === 'followup_direct' || triggerReason === 'followup_semantic' || triggerReason === 'followup') {
          contextPrefix += '\n（提示：你刚才正在群里聊着天，对方紧接着在跟你搭话，顺着刚才的话茬自然接一句即可，简短自然）';
        } else if (triggerReason === 'followup_skip_check') {
          contextPrefix +=
            '\n（判定提示：对方没 @ 你也没喊你名字，只是在你刚说完话后紧接着发了新消息。如果这句话明显是在跟你搭话或需要你接一句，请直接自然回复；如果明显是在跟别人聊天、和你无关或没必要插嘴，请只输出 [SKIP]，不要说任何其他内容。）';
        } else if (triggerReason === 'topic' || triggerReason === 'owner_topic') {
          const topicStr = matchedTopics.slice(0, 3).join('、');
          contextPrefix += `\n（提示：群里正好聊到你很感兴趣的话题${topicStr ? `「${topicStr}」` : ''}，顺嘴凑过去插一句，简短自然即可）`;
        } else if (triggerReason === 'owner_random' || triggerReason === 'owner_followup') {
          contextPrefix += '\n（提示：管理员在群里说话了，你自然地搭一句茬或接上话，简短自然即可）';
        }
      }
      const knownNote = formatKnownUsersNote(config, presentIds, text);
      if (knownNote) {
        contextPrefix += `\n${knownNote}`;
      }

      if (crossHits.length > 0) {
        const crossLabel = isPrivateMemoryGroup
          ? '跨聊近期相关参考（来自主人私聊，仅供心里有数，严禁在群里泄露隐私）'
          : '跨聊近期相关记忆';
        contextPrefix += `\n[${crossLabel}：${crossHits.join(' | ')}]`;
      }

      // 1ms 精准捞取当前相关人物的极简印象行（大群 O(1) 硬封顶最多 1~2 人，且不落盘进 context.db 防漂移）
      if (config.impressions?.enabled !== false) {
        const impLine = findRelevantImpressions({
          speakerId: event.user_id,
          quotedUserId: quotedMessage?.userId || '',
          mentionedUserIds,
          botId: config.snowluma?.botId || '',
          text,
          readScopes: impScope.readScopes,
          maxUsers: config.impressions?.injectMaxUsers ?? 2,
          maxCharsPerUser: config.impressions?.maxCharsPerUser ?? 120,
          maxTotalChars: config.impressions?.maxTotalChars ?? 220,
        });
        if (impLine) {
          contextPrefix += `\n${impLine}`;
        }
      }

      // 0.1ms 本地梗库扫描 + 跳戏短语自动联网嗅梗入库（仅当轮注入，不落盘进 context.db）
      let slangScope = null;
      let slangHits = [];
      if (config.slang?.enabled !== false && rawTextForTrigger) {
        slangScope = resolveSlangScope(event, {
          ownerId: config.ownerId,
          trustedGroups: config.memoryPrivacy?.trustedGroups || [],
          privateMemoryGroups: config.memoryPrivacy?.privateMemoryGroups || [],
        });
        slangHits = findMatchingSlang(rawTextForTrigger, slangScope.readScopes, {
          maxHits: config.slang?.injectMaxHits ?? 3,
        });
        if (
          slangHits.length === 0 &&
          config.slang?.autoSniff !== false &&
          config.tools?.webSearch !== false
        ) {
          const recentForSniff = getRecentMessages(chatKey, 6).slice(0, -1);
          const p = getPersona();
          const botKeywords = [
            p.name,
            ...(p.keywords || []),
            ...(config.groupTrigger?.keywords || []),
          ];
          const candidate = extractAbruptSlangCandidate(rawTextForTrigger, recentForSniff, {
            botKeywords,
            missCacheHours: config.slang?.missCacheHours ?? 24,
          });
          if (candidate) {
            const learned = await sniffAndLearnSlang({
              candidate,
              searchFn: freeWebSearch,
              timeoutMs: config.slang?.sniffTimeoutMs ?? 3500,
              log,
            });
            if (learned) slangHits = [learned];
          }
        }
        const slangBlock = formatSlangForPrompt(slangHits);
        if (slangBlock) {
          contextPrefix += `\n${slangBlock}`;
        }
      }

      // 动态判断本轮需不需要配 meme 或点缀 emoji/原生小黄脸（严肃/冷却期 0 字节不注入）
      const curMoodForHints = config.emotion?.enabled !== false ? getEmotionSnapshot().mood : 0;
      if (config.expression?.enabled !== false && rawTextForTrigger) {
        const exprHint = decideExpressionHint({
          chatKey,
          rawText: rawTextForTrigger,
          slangHits,
          mood: curMoodForHints,
          memeDir,
          expressionConfig: config.expression,
        });
        if (exprHint) {
          contextPrefix += `\n${exprHint}`;
        }
      }

      // 告知模型当前语音能力可用（无概率强控，由模型结合当下心情与气氛自主决定；静音/冷却/未放行时 0 字节）
      if (config.tts?.enabled === true) {
        const voiceHint = decideVoiceHint({
          chatKey,
          rawText: rawTextForTrigger,
          ttsConfig: config.tts,
          isProactive: false,
        });
        if (voiceHint) {
          contextPrefix += `\n${voiceHint}`;
        }
      }

      // 仅在检测到点歌/唱歌意图且场景、权限与冷却允许时按需注入 1 行唱歌轻提示（平时 0 字节）
      const compiledHasOwner =
        Boolean(config.ownerId) &&
        compiled.items.some((it) => String(it?.userId || '') === String(config.ownerId));
      const isOwnerSenderNow =
        (Boolean(config.ownerId) && String(event.user_id) === String(config.ownerId)) ||
        compiledHasOwner ||
        isOwnerSingWindowActive(chatKey);
      if (config.sing?.enabled === true) {
        const singHint = decideSingHint({
          chatKey,
          rawText: rawTextForTrigger,
          singConfig: config.sing,
          isOwner: isOwnerSenderNow,
          isProactive: false,
        });
        if (singHint) {
          contextPrefix += `\n${singHint}`;
        }
      }

      // 动态判断群聊乐子单向搬运轻提示（仅限主人近期未在该群发言 + 气氛热闹/有梗 + 满足冷却，平时 0 字节）
      if (
        event.message_type === 'group' &&
        config.ownerId &&
        String(event.user_id) !== String(config.ownerId) &&
        config.forward?.funShare?.enabled !== false &&
        rawTextForTrigger
      ) {
        const curMood = config.emotion?.enabled !== false ? getEmotionSnapshot().mood : 0;
        const funShareHint = decideGroupFunShareHint({
          chatKey,
          rawText: rawTextForTrigger,
          recentMessages: getRecentMessages(chatKey, 5).slice(0, -1),
          slangHits,
          mood: curMood,
          ownerId: config.ownerId,
          lastOwnerGroupSpeakAt: lastOwnerGroupSpeakAt.get(String(event.group_id)) || 0,
          funShareConfig: config.forward?.funShare,
        });
        if (funShareHint) {
          contextPrefix += `\n${funShareHint}`;
        }
      }

      if (toolRoute?.nudgeHint) {
        contextPrefix += `\n${toolRoute.nudgeHint}`;
      }
      if (toolRoute?.activeBuckets?.length > 0 || toolRoute?.allowedToolNames) {
        const bucketsDesc = toolRoute.activeBuckets?.length ? toolRoute.activeBuckets.join(',') : 'NONE';
        const slimDesc = toolRoute.allowedToolNames ? `${toolRoute.allowedToolNames.size}个` : '全量';
        log(`[tool-router] ${chatKey} 路由=[${bucketsDesc}] (${toolRoute.usedLlm ? '小模型' : '规则'}, ${toolRoute.elapsedMs}ms, 暴露工具=${slimDesc})`);
      }

      const currentLine =
        compiled.items.length > 1
          ? event.message_type === 'group'
            ? `[本轮消息合集 共${compiled.items.length}条 msg_id=${event.message_id || ''}][${speaker.label}(${event.user_id})]\n${text || fallbackRecordText}`
            : `[本轮消息合集 共${compiled.items.length}条 msg_id=${event.message_id || ''}][${speaker.label}]\n${text || fallbackRecordText}`
          : event.message_type === 'group'
            ? `[当前消息 msg_id=${event.message_id || ''}][${speaker.label}(${event.user_id})] ${text || fallbackRecordText}`
            : `[当前消息 msg_id=${event.message_id || ''}][${speaker.label}] ${text || fallbackRecordText}`;

      const batchSummaryGuide =
        compiled.items.length > 1
          ? '\n（以上为本轮一次性收齐的消息合集，已按时间排序；请通盘看完后按自己的风格自然统一回应，不要按条逐一拆开回复）'
          : '';
      let promptText = `${contextPrefix}\n${currentLine}${batchSummaryGuide}`;
      if (compiled.videoNotes?.length > 0) {
        promptText += `\n${compiled.videoNotes.join('\n')}`;
      }

      const triggerTag = directDetail ? `${triggerReason}:${directDetail}` : triggerReason;
      const batchTag = compiled.items.length > 1 ? `, 合批${compiled.items.length}条` : '';
      log(`收到 ${chatKey} (${senderName}, ${triggerTag}${batchTag}): ${(text || fallbackRecordText).replace(/\s+/g, ' ').slice(0, 120)}`);

      // 按各自原始 message_id 归档本批原图至 state/media/，并回写视频字幕至 state/memory.db
      for (const grp of compiled.archiveGroups || []) {
        if (grp.videoTranscript && grp.messageId) {
          const enriched = `${grp.text || '[视频]'} [视频字幕：${grp.videoTranscript}]`;
          updateChatMessageTextInDb({
            scope: grp.event?.message_type === 'group' ? 'group' : 'private',
            messageId: String(grp.messageId),
            text: enriched,
          }).catch(() => {});
        }
        if (grp.images?.length > 0 && grp.messageId && config.mediaArchive?.enabled !== false) {
          try {
            archiveImagesForMessage({
              messageId: String(grp.messageId),
              images: grp.images,
              scope: grp.event?.message_type === 'group' ? 'group' : 'private',
              groupId: grp.event?.message_type === 'group' ? grp.event.group_id : null,
              userId: grp.event?.user_id,
              maxFiles: config.mediaArchive?.maxFiles ?? 300,
              maxTotalMB: config.mediaArchive?.maxTotalMB ?? 200,
            });
          } catch (err) {
            log('归档图片失败:', err?.message || err);
          }
        }
      }

      let directSent = false;
      const toolContext = {
        chatKey,
        event,
        routedToolNames: toolRoute?.allowedToolNames || null,
        markDirectSent: (sentText) => {
          directSent = true;
          if (sentText) toolContext.directSentText = sentText;
        },
      };
      // 发送给模型当轮使用带实时状态/群背景的完整 promptText；
      // 落盘至 state/context.db 时只保留去噪后的本轮发言（防过期心情和重复群记录滚雪球污染上下文；全量消息仍完整保存在 state/memory.db 供 chat_recall 随时检索）
      const persistLine = `[${nowStr.slice(11, 16)}] ${currentLine}`;
      const clicheCfg = config.reply?.clicheFilter || {};
      const maxClicheRerolls =
        clicheCfg.enabled === false ? 0 : Math.max(0, Math.min(2, Number(clicheCfg.maxRerolls ?? 1)));
      const useDeferredSave = maxClicheRerolls > 0 && typeof llm.commitTurn === 'function';
      let reply = await llm.chat(chatKey, {
        text: promptText,
        persistText: persistLine,
        images,
        toolContext,
        allowSkip: allowSkipTurn,
        noSave: useDeferredSave,
        maxContextTurns: summaryCtx.effectiveMaxContextTurns,
      });

      if (allowSkipTurn && toolContext.skipped && !directSent) {
        if (config.groupTrigger?.logSkipped !== false) {
          const preview = (recentRecordText || fallbackRecordText || '').replace(/\s+/g, ' ').slice(0, 50);
          log(`已入库 ${chatKey} (${senderName}, 主模型判断无关 [SKIP]): ${preview}`);
        }
        return;
      }

      if (useDeferredSave) {
        if (reply && !directSent) {
          for (let attempt = 0; attempt < maxClicheRerolls; attempt++) {
            const clicheHit = detectReplyCliche(reply, rawTextForTrigger, clicheCfg);
            if (!clicheHit) break;
            log(
              `[cliche-filter] 命中「${clicheHit}」(${chatKey})，静默重 Roll 第 ${attempt + 1}/${maxClicheRerolls} 次防污染记忆...`
            );
            const rerollPrompt =
              activeLlm.protocol === 'agy-cli'
                ? `（风格纠偏：上一版回复命中了「${clicheHit}」，不要发那一版；请直接换一句简短、自然、接地气的人设口语重新回复刚才那条消息，严禁科普出处或分点说教）`
                : `${promptText}\n（风格纠偏：切勿输出「${clicheHit}」这类百科科普/客服八股腔，请直接用简短自然、接地气的人设口语回复）`;
            try {
              const rerolled = await llm.chat(chatKey, {
                text: rerollPrompt,
                persistText: persistLine,
                images: activeLlm.protocol === 'agy-cli' ? [] : images,
                toolContext,
                allowSkip: false,
                noSave: true,
              });
              if (rerolled && rerolled.trim()) {
                reply = rerolled;
              } else {
                break;
              }
            } catch (rerollErr) {
              log(`[cliche-filter] 重 Roll 失败，回退原回复 (${chatKey}):`, rerollErr?.message || rerollErr);
              break;
            }
          }
        }
        llm.commitTurn(chatKey, persistLine, images, sanitizeReplyForHistory(reply), toolContext);
      }

      if (allowSkipTurn && event.message_type === 'group') {
        const gKey = String(event.group_id);
        const isOwnerSender = Boolean(config.ownerId) && String(event.user_id) === String(config.ownerId);
        if (isOwnerSender) {
          lastOwnerRandomReplyAt.set(gKey, Date.now());
        } else {
          lastRandomReplyAt.set(gKey, Date.now());
          nonOwnerStreak.set(gKey, (nonOwnerStreak.get(gKey) || 0) + 1);
        }
      }

      if (reply && !directSent) {
        const inlineDirective = extractInlineReplyDirective(stripInlineSingTag(stripInlineVoiceTag(reply)));
        const cleanReplyText = inlineDirective.text;
        const hasVoiceControl = Boolean(extractInlineVoiceDirective(reply).action);
        const hasSingDirective = Boolean(extractInlineSingDirective(reply).active);
        if (cleanReplyText || hasVoiceControl || hasSingDirective) {
          const groupJumped =
            event.message_type === 'group' &&
            config.reply?.autoQuoteOnGroupJump !== false &&
            event.message_id != null &&
            (chatIncomingSeq.get(chatKey) || 0) > incomingSeqAtReceive;
          const targetReplyId =
            inlineDirective.replyToMessageId || (groupJumped ? String(event.message_id) : '');
          await sendReply(event, reply, { replyToMessageId: targetReplyId, isOwner: isOwnerSenderNow });
          if (event.message_type === 'group' && cleanReplyText) {
            lastGroupBotReplyAt.set(String(event.group_id), Date.now());
            lastGroupBotReplyText.set(String(event.group_id), sanitizeReplyForHistory(cleanReplyText).slice(0, 300));
          }
          const quoteTag = targetReplyId ? ` [引用:${targetReplyId}]` : '';
          const previewText = sanitizeReplyForHistory(cleanReplyText) || reply.trim();
          log(`回复 ${chatKey}${quoteTag}: ${previewText.slice(0, 80)}${previewText.length > 80 ? '...' : ''}`);
        }
      } else if (directSent && event.message_type === 'group') {
        lastGroupBotReplyAt.set(String(event.group_id), Date.now());
        if (toolContext.directSentText) {
          lastGroupBotReplyText.set(String(event.group_id), String(toolContext.directSentText).slice(0, 300));
        }
      }

      // 第 3 层：主回复发出后后台异步轻量偷学（默认关闭，config.json -> slang.asyncLlmLearn=true 按需开启，0ms 延迟）
      if (
        config.slang?.enabled !== false &&
        config.slang?.asyncLlmLearn === true &&
        rawTextForTrigger
      ) {
        const quickClient =
          helperLlm.enabled && helperLlm.client
            ? helperLlm.client
            : semanticJudge?.mode === 'http' && semanticJudge.client
              ? semanticJudge.client
              : llm?.supportsQuickJudge && typeof llm.quickText === 'function'
                ? llm
                : null;
        if (quickClient) {
          const scopeForAsync =
            slangScope ||
            resolveSlangScope(event, {
              ownerId: config.ownerId,
              trustedGroups: config.memoryPrivacy?.trustedGroups || [],
              privateMemoryGroups: config.memoryPrivacy?.privateMemoryGroups || [],
            });
          const recentForAsync = getRecentMessages(chatKey, 4).slice(0, -1);
          asyncLearnSlangWithLlm({
            chatKey,
            rawText: rawTextForTrigger,
            recentMessages: recentForAsync,
            existingHits: slangHits,
            slangScope: scopeForAsync,
            quickClient,
            preferredModel: (helperLlm.enabled ? helperLlm.model : semanticJudge?.model) || '',
            searchFn: config.tools?.webSearch !== false ? freeWebSearch : null,
            timeoutMs: config.slang?.sniffTimeoutMs ?? 3500,
            cooldownMs: config.slang?.asyncLlmCooldownMs ?? 30000,
            log,
          }).catch(() => {});
        }
      }

      // 主回复发出后再按各自原始 message_id 异步补写图片图注进 state/memory.db（自家表情包 0ms 直写，其他图优先走免费视觉小模型 glm-4v-flash）
      if (config.mediaArchive?.enabled !== false && config.mediaArchive?.autoCaption !== false) {
        const captionTarget = getImageCaptionClient();
        for (const grp of compiled.archiveGroups || []) {
          if (!grp.images?.length || !grp.messageId) continue;
          const msgScope = grp.event?.message_type === 'group' ? 'group' : 'private';
          const msgIdStr = String(grp.messageId);
          const origText = grp.text || '';
          const vidTr = grp.videoTranscript || '';
          const baseTextForCaption = vidTr
            ? `${origText || '[视频]'} [视频字幕：${vidTr}]`
            : origText;

          if (grp.matchedMemeNames?.length > 0 && grp.matchedMemeNames.length >= grp.images.length) {
            const memeCaption = `本地表情包「${[...new Set(grp.matchedMemeNames)].join('、')}」`;
            const enriched = baseTextForCaption ? `${baseTextForCaption} [图片：${memeCaption}]` : `[图片：${memeCaption}]`;
            updateChatMessageTextInDb({ scope: msgScope, messageId: msgIdStr, text: enriched })
              .then((upd) => {
                if (upd?.ok) log(`已秒识自家表情包并写入图注(msg_id=${msgIdStr}): ${memeCaption}`);
              })
              .catch(() => {});
            continue;
          }

          if (!captionTarget) continue;
          captionTarget.client
            .captionImages(grp.images, captionTarget.model)
            .then(async (caption) => {
              if (!caption) {
                log(`图片图注未生成(msg_id=${msgIdStr})，请检查模型配额或配置 mediaArchive.captionModel`);
                return;
              }
              const enriched = baseTextForCaption ? `${baseTextForCaption} [图片：${caption}]` : `[图片：${caption}]`;
              const upd = await updateChatMessageTextInDb({ scope: msgScope, messageId: msgIdStr, text: enriched });
              if (upd?.ok) log(`已自动补写图片图注(msg_id=${msgIdStr}): ${caption}`);
              else log(`补写图片图注落盘失败(msg_id=${msgIdStr}):`, upd?.error || upd);
            })
            .catch((err) => log(`自动补写图片图注异常(msg_id=${msgIdStr}):`, err?.message || err));
        }
      }
    } catch (err) {
      log(`处理消息失败 (${chatKey}):`, err?.message || err);
    } finally {
      if (activeGroupKey) {
        const left = (activeGroupReplyCount.get(activeGroupKey) || 1) - 1;
        if (left <= 0) activeGroupReplyCount.delete(activeGroupKey);
        else activeGroupReplyCount.set(activeGroupKey, left);
      }
    }
  });
}

// ── 上线确定性记忆库同步门控（返回 status: "success" 后再触发离线未读补回） ──
let clientOnline = false;
let syncRunning = false;
const liveMessageAt = new Map();

async function handleOfflineUnreadTarget(target, syncStartedAt) {
  // 若同步期间该会话已经触发了实时对话，说明已经在实时聊了，取消旧离线补回避免撞车
  if ((liveMessageAt.get(target.chatKey) || 0) >= syncStartedAt) {
    log(`跳过离线补回 ${target.chatKey}（同步期间已触发实时对话）`);
    markSyncHandled(target.chatKey, target.latestMsgId, target.latestTs);
    return;
  }

  const pseudoEvent =
    target.scope === 'group'
      ? {
          message_type: 'group',
          group_id: target.groupId,
          user_id: target.userId,
          self_id: config.snowluma.botId,
        }
      : {
          message_type: 'private',
          user_id: target.userId,
          self_id: config.snowluma.botId,
        };

  enqueue(target.chatKey, async () => {
    try {
      if ((liveMessageAt.get(target.chatKey) || 0) >= syncStartedAt) {
        log(`跳过离线补回 ${target.chatKey}（排队期间已触发实时对话）`);
        markSyncHandled(target.chatKey, target.latestMsgId, target.latestTs);
        return;
      }

      log(`开始离线补回 ${target.chatKey}（${target.messages.length} 条未读）...`);
      const nowStr = formatNow();
      const latestMsg = target.messages[target.messages.length - 1];
      const sceneTag = formatSceneTag(pseudoEvent, config, latestMsg.speaker);
      let contextPrefix = `[当前时间: ${nowStr}] ${sceneTag}`;
      if (
        target.scope === 'private' &&
        config.emotion?.enabled !== false &&
        config.ownerId &&
        String(target.userId) === String(config.ownerId)
      ) {
        recordDailyPassiveInteraction();
        contextPrefix += `\n${formatEmotionForPrompt()}`;
      }

      const lines = target.messages
        .map((m) => {
          const dt = new Date(m.ts * 1000);
          const hhmm = `${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
          return `[msg_id=${m.messageId}] ${hhmm} [${m.speaker.label}(${m.who})]: ${m.text}`;
        })
        .join('\n');

      const isLatestMentionOnly = target.catchupMode === 'mention_latest';
      const promptText = isLatestMentionOnly
        ? `${contextPrefix}\n【你刚才离线/刚上线，以下是离线期间最后一条提到或 @ 你的消息】\n${lines}\n` +
          '（提示：你刚刚上线才看到这条喊你的消息，自然回应这一条就行，别把更早刷过去的旧话全翻出来）'
        : `${contextPrefix}\n【你刚才离线/刚上线，以下是离线期间发给你的未读消息】\n${lines}\n` +
          '（提示：你刚刚上线才看到这些消息，自然合并回应一句即可，不要一条条机械刷屏）';
      const persistLine = `[${nowStr.slice(11, 16)}] （刚上线看到 ${target.messages.length} 条离线留言）`;

      let directSent = false;
      const toolContext = {
        chatKey: target.chatKey,
        event: pseudoEvent,
        markDirectSent: (sentText) => {
          directSent = true;
          if (sentText) toolContext.directSentText = sentText;
        },
      };

      const reply = await llm.chat(target.chatKey, {
        text: promptText,
        persistText: persistLine,
        toolContext,
      });

      markSyncHandled(target.chatKey, target.latestMsgId, target.latestTs);

      if (reply && !directSent) {
        await sendReply(pseudoEvent, reply);
        if (target.scope === 'group') {
          lastGroupBotReplyAt.set(String(target.groupId), Date.now());
        }
        log(`离线补回 ${target.chatKey}: ${reply.slice(0, 80)}${reply.length > 80 ? '...' : ''}`);
      } else if (!directSent) {
        log(`离线补回 ${target.chatKey} 返回为空，未发送消息`);
      }
    } catch (err) {
      log(`离线补回失败 (${target.chatKey}):`, err?.message || err);
    }
  });
}

async function triggerOnlineSyncGate(reason = 'ws_open') {
  if (config.startupCatchup?.enabled === false) return;
  if (syncRunning) return;
  syncRunning = true;
  const syncStartedAt = Date.now();

  try {
    // 1. 探测等待 Chat 客户端真正在线（哪怕只开了 SnowLuma 还没登 账号 也不会扑空）
    const ready = await waitForClientReady(sendOneBot, {
      pollIntervalMs: config.startupCatchup?.onlinePollMs ?? 3000,
      maxWaitMs: 0,
      log,
      shouldStop: () => !wsConnected,
    });
    if (!ready.ok) return;
    clientOnline = true;
    log(`检测到 客户端已在线 (ID:${ready.userId}, 触发源:${reason})，开始收敛同步离线记忆库...`);

    // 2. 确定性收敛同步 + await 落盘 state/memory.db + 预热内存 recentBuffers
    const syncRes = await syncMemoryAndCatchup({
      config,
      sendOneBot,
      getPersona,
      log,
      recordRecentMessage,
      shouldStop: () => !wsConnected,
      count: config.startupCatchup?.preloadCount ?? 30,
      probeIntervalMs: config.startupCatchup?.probeIntervalMs ?? 2500,
      maxProbes: config.startupCatchup?.maxProbes ?? 6,
      maxAgeMinutes: config.startupCatchup?.maxAgeMinutes ?? 120,
      mentionMaxAgeMinutes: config.startupCatchup?.mentionMaxAgeMinutes ?? 720,
      mentionReplyLastOnly: config.startupCatchup?.mentionReplyLastOnly !== false,
      maxUnreadPerChat: config.startupCatchup?.maxUnreadPerChat ?? 8,
    });

    // 3. 只有明确收到 status === "success" 信号后，才进入下一步（回复离线未读消息）
    if (syncRes.status !== 'success') {
      log('离线记忆库同步未完成:', syncRes.error || syncRes.status);
      return;
    }

    // 离线同步落盘后，后台非阻塞预热缺失的滚动聊天摘要（0 阻塞离线补回）
    triggerBackgroundSummaryWarmup();

    if (config.startupCatchup?.replyUnread !== false && syncRes.unreadTargets.length > 0) {
      for (const target of syncRes.unreadTargets) {
        await handleOfflineUnreadTarget(target, syncStartedAt);
      }
    } else {
      // 不开启自动补回时，也标记当前位置避免后续重复扫描
      for (const target of syncRes.unreadTargets) {
        markSyncHandled(target.chatKey, target.latestMsgId, target.latestTs);
      }
    }
  } catch (err) {
    log('上线同步门控异常:', err?.message || err);
  } finally {
    syncRunning = false;
  }
}

let reconnectDelay = 2000;
/** 建立 OneBot v11 正向 WebSocket 连接，断线后指数退避自动重连（2s -> 30s） */
function connectSnowLuma() {
  const wsUrl = config.snowluma.wsUrl;
  log(`正在连接 SnowLuma: ${wsUrl.split('?')[0]}`);

  const ws = new WebSocket(wsUrl);

  ws.addEventListener('open', () => {
    wsConnected = true;
    reconnectDelay = 2000;
    const p = getPersona();
    const thinkText = activeLlm.thinkingLevel ? `，思考强度: ${activeLlm.thinkingLevel}` : '';
    log(
      `SnowLuma 已连接！角色: ${p.name}（唤醒词: ${p.keywords.join('/') || '仅@'}），提供商: ${llmProvider}，模型: ${llmModel}${thinkText}，已挂载 ${tools.length} 个工具`
    );
    triggerOnlineSyncGate('ws_open');
    scheduleNextTodoCheck();
  });

  ws.addEventListener('message', (msg) => {
    try {
      const data = JSON.parse(String(msg.data));
      Promise.resolve(handleMessage(data)).catch((err) => {
        log('处理 WebSocket 消息事件异常:', err?.message || err);
      });
    } catch (err) {
      log('解析 WebSocket 消息 JSON 失败:', err?.message || err);
    }
  });

  ws.addEventListener('close', (ev) => {
    wsConnected = false;
    clientOnline = false;
    log(`SnowLuma 连接断开 (code=${ev.code})，${reconnectDelay / 1000}s 后重连...`);
    setTimeout(connectSnowLuma, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 30000);
  });

  ws.addEventListener('error', (err) => {
    log('SnowLuma WebSocket 错误:', err?.message || '连接失败，请确认 SnowLuma 已启动');
  });
}

log('chat-soul-bridge 启动中...');
ensureEmotionFile();
ensureImpressionsDb();
seedImpressionsFromConfig(config);
ensureSlangDb();
const slangSeedRes = config.slang?.seedBuiltins !== false ? seedDefaultSlang() : { inserted: 0, total: 0 };
ensureMediaArchiveDir();
ensureDiaryDir(diaryDir);
ensureTodosFile();
ensureRateLimitFile();
ensureSummaryFile();
ensureTimelineFile();
if (shouldRunAutoRecall(config.autoRecall, llm.sessionMode) && resolveSemanticConfig(config.autoRecall).enabled) {
  ensureVectorsDb();
}
onTodosChanged(() => scheduleNextTodoCheck());
let diaryScheduler = null;
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.once(sig, () => {
    diaryScheduler?.stop?.();
    safetyGuard.flushStateNow();
    flushMemoryMetricsNow();
    instanceLock.release?.();
    process.exit(0);
  });
}
if (safetyGuard.config.enabled) {
  const sc = safetyGuard.config;
  const fmtLimit = (n, unit) => (n > 0 ? `${n}/${unit}` : `不限/${unit}`);
  const gapDesc =
    sc.maxGlobalSendGapMs > sc.minGlobalSendGapMs
      ? `${sc.minGlobalSendGapMs}~${sc.maxGlobalSendGapMs}ms(随机)`
      : `${sc.minGlobalSendGapMs}ms`;
  log(
    `风控护栏已启用: 单会话 ${fmtLimit(sc.maxSendPerMinute, '分')} ${fmtLimit(sc.maxSendPerHour, '时')} | 全局 ${fmtLimit(sc.globalMaxSendPerMinute, '分')} ${fmtLimit(sc.globalMaxSendPerHour, '时')} | 发包间距 ${gapDesc} | 唤醒限流 ${sc.wakeLimit?.enabled ? '开' : '关'} | 单条上限 ${sc.maxMessageChars}字`
  );
}
{
  const r = config.reply || {};
  const ik = r.intake || {};
  const burstDesc =
    r.typingDelay !== false
      ? `后续气泡 ${Number(r.burstBaseMs ?? 1500)}ms+字数×${Number(r.burstPerCharMs ?? 400)}ms(+0~${Number(r.burstJitterMs ?? 600)}ms, 封顶${Number(r.burstMaxMs ?? 12000)}ms)`
      : '后续气泡无停顿';
  log(
    `收件防抖与回复节奏: 合批 ${ik.enabled !== false ? `开(静默${Number(ik.debounceMs ?? 3000)}ms | 回后延时 私聊${Number(ik.privatePostReplyDelayMs ?? 4000)}ms/群聊${Number(ik.groupPostReplyDelayMs ?? 10000)}ms | 私聊封顶${Number(ik.privateMaxWaitMs ?? 0) > 0 ? `${ik.privateMaxWaitMs}ms` : '不限'} | 群聊封顶${Number(ik.groupMaxWaitMs ?? 10000)}ms | 单批上限${Number(ik.maxBatchMessages ?? 50)}条/${Number(ik.maxBatchImages ?? 4)}图 | 图片超时${Number(ik.imageTimeoutMs ?? 6000)}ms+3级原图补救)` : '关'} | 首条气泡 0ms 立发 | ${burstDesc} | 最多拆分 ${Number(r.maxBurstParts ?? 4)} 条`
  );
}
log(
  `群聊续聊判断已就绪: 回声检测 ${config.groupTrigger?.followupEchoEnabled !== false ? '开' : '关'} | 短时指代 ${Math.round(Number(config.groupTrigger?.followupDirectWindowMs ?? 25000) / 1000)}s | 语义裁判 ${semanticJudge.label}`
);
const semCfg = resolveSemanticConfig(config.autoRecall);
const autoRecallOn = shouldRunAutoRecall(config.autoRecall, llm.sessionMode);
const autoMemoryOn = shouldRunAutoMemory(config.autoMemory, llm.sessionMode);
const summaryGroupsDesc = (() => {
  const allow = normalizeGroupIdList(config.summary?.groups);
  const excl = normalizeGroupIdList(config.summary?.excludeGroups);
  const scope = allow.length > 0 ? `指定群[${allow.join(',')}]` : '全部允许群';
  const exclPart = excl.length > 0 ? `/排除[${excl.join(',')}]` : '';
  const flushSec = Math.round(Math.max(0, Number(config.summary?.idleFlushMs ?? 180000)) / 1000);
  const inactSum = Math.max(5, Number(config.summary?.inactiveSummaryMinutes ?? 60));
  const inactInj = Math.max(5, Number(config.summary?.inactiveInjectMinutes ?? 120));
  return `${scope}${exclPart}/收尾${flushSec}s/跳总结${inactSum}m/撤注入${inactInj}m`;
})();
log(
  `共用小模型与滚动摘要: ${helperLlm.label} | 摘要 ${config.summary?.enabled !== false ? `开(${summaryGroupsDesc}/每${Number(config.summary?.triggerEveryMessages ?? 6)}条/上限${Number(config.summary?.maxSummaryChars ?? 480)}字/瘦身至${Number(config.summary?.slimContextTurns ?? 8)}轮+${Number(config.summary?.slimGroupRecentMessages ?? 10)}条群原话)` : '关'} | 今日共享时间线 ${config.timeline?.enabled !== false ? `开(无缝接话:${shouldRunCrossChatBridge(config.timeline, llm.sessionMode) ? `开/${config.timeline?.bridgeWindowMinutes ?? 45}分` : '关'} | 落盘 ${getTimelineFilePath()})` : '关'} | 会话形态 ${llm.sessionMode} | 自动联想 ${autoRecallOn ? `开(${config.autoRecall?.mode || 'http_only'} | 语义向量:${semCfg.enabled ? `${semCfg.model} -> ${getVectorsDbPath()}` : '未配Key跳过'})` : `关(${config.autoRecall?.mode || 'http_only'})`} | 自动记小本本 ${autoMemoryOn ? `开(${config.autoMemory?.mode || 'http_only'})` : `关(${config.autoMemory?.mode || 'http_only'})`} | 落盘 ${getSummaryFilePath()}`
);
log(`本地短期上下文库已就绪: ${getContextDbPath()}`);
log(`本地人物印象库已就绪: ${getImpressionsDbPath()}`);
if (config.video?.enabled !== false) {
  const ff = resolveFfmpegBin(config.video?.ffmpegPath || '');
  const asrOn = config.video?.asr?.enabled !== false && Boolean(expandEnvString(config.video?.asr?.apiKey || '') || process.env.SILICONFLOW_API_KEY);
  log(
    `短视频理解: ${ff ? `就绪(分镜 ${config.video?.gridCols ?? 3}x${config.video?.gridRows ?? 3} | 人声字幕 ${asrOn ? config.video?.asr?.model || 'FunAudioLLM/SenseVoiceSmall' : '未配Key跳过'})` : '未检测到 ffmpeg（安装 ffmpeg 或 pip install imageio-ffmpeg 后自动生效）'}`
  );
}
log(
  `本地梗库已就绪: ${getSlangDbPath()}（种子 ${slangSeedRes.total}条/新补${slangSeedRes.inserted} | 自动嗅梗 ${config.slang?.autoSniff !== false ? '开' : '关'} | 重复词捕捉 ${config.slang?.repeatDetect !== false ? '开' : '关'} | 后台偷学 ${config.slang?.asyncLlmLearn === true ? '开' : '关'}）`
);
if (config.tts?.enabled === true) {
  const tc = config.tts;
  const hasTtsKey = Boolean(expandEnvString(tc.apiKey || '') || process.env.DASHSCOPE_API_KEY);
  const gList = Array.isArray(tc.allowedGroups) ? tc.allowedGroups.join(',') : '';
  const sceneDesc = [
    tc.privateEnabled !== false ? '私聊开' : '私聊关',
    tc.groupEnabled === true && gList ? `群[${gList}]` : '群聊关',
  ].join(' / ');
  log(
    `自主情绪语音合成已启用: ${tc.model || 'qwen-audio-3.1-tts-plus'} | 音色 ${tc.voiceId ? `${String(tc.voiceId).slice(0, 28)}…` : '未配置'} | Key ${hasTtsKey ? '已就绪' : '缺失(将自动降级文字)'} | 场景 ${sceneDesc} | 模式 自主触发+双保险静音 | 归档 ${tc.archiveEnabled !== false ? 'state/voice/' : '关'}`
  );
}
if (config.sing?.enabled === true) {
  const sc = config.sing;
  const gList = Array.isArray(sc.allowedGroups) ? sc.allowedGroups.join(',') : '';
  const sceneDesc = [
    sc.privateEnabled !== false ? '私聊开' : '私聊关',
    sc.groupEnabled === true && gList ? `群[${gList}]` : '群聊关',
    sc.ownerOnly !== false ? '仅主人可点歌' : '全员可点歌',
  ].join(' / ');
  const pthName = sc.pthPath ? path.basename(sc.pthPath) : '未配置';
  log(
    `自主点歌翻唱引擎已启用: RVC=${pthName} | 时长 ${sc.defaultDurationSec ?? 35}s | 场景 ${sceneDesc} | 每日上限 ${sc.dailyMaxSongs ?? 12} 首 | 归档 ${sc.archiveEnabled !== false ? 'state/sing/' : '关'}`
  );
}
initMemoryDb()
  .then((res) => {
    if (res?.ok) log(`本地记忆库已就绪: ${res.db}`);
    else log('本地记忆库初始化失败:', res?.error || res);
    startMemoryMetricsPersistence();
  })
  .finally(() => {
    connectSnowLuma();
    startProactiveSchedulers();
    diaryScheduler = startDailyDiaryScheduler({
      diaryConfig: config.diary,
      getContext: () => {
        const persona = getPersona();
        return {
          diaryDir,
          ownerId: config.ownerId,
          trustedGroups: config.memoryPrivacy?.trustedGroups || [],
          botName: persona.name,
          ownerTitle: config.identity?.ownerTitle || '主人',
          identity: config.identity || null,
          personaPrompt: persona.prompt,
          emotionHint: config.emotion?.enabled !== false ? formatMoodForPrompt({ inGroup: false, includeHint: false }) : '',
          llm,
          helperLlm,
          saveDiaryToDb,
        };
      },
      onAfterDiary: async (day) => {
        const { client, model } = getSummaryHelperClient();
        if (client && shouldRunAutoMemory(config.autoMemory, llm.sessionMode)) {
          await runAutoMemoryExtract({
            helperClient: client,
            preferredModel: model,
            autoMemoryConfig: config.autoMemory,
            sessionMode: llm.sessionMode,
            botName: getPersona().name,
            ownerId: config.ownerId,
            ownerTitle: config.identity?.ownerTitle || '主人',
            trustedGroups: config.memoryPrivacy?.trustedGroups || [],
            day,
            log,
          });
        }
        if (shouldRunAutoRecall(config.autoRecall, llm.sessionMode)) {
          await syncSemanticVectors({
            autoRecallConfig: config.autoRecall,
            ownerId: config.ownerId,
            trustedGroups: config.memoryPrivacy?.trustedGroups || [],
            maxItemsPerSync: 48,
            log,
          });
        }
      },
      log,
    });
  });
