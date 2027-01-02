/**
 * 统一配置加载与默认值合并模块（src/config.js）
 *
 * 作用：
 *   1. 将全项目所有开关、阈值、冷却与相对路径统一收口到 config.json；
 *   2. 自动补全缺省字段的合理默认值（新手只填核心项也能稳稳启动，老手可全量精调）；
 *   3. 100% 向下兼容旧版顶层路径字段（personaFile / toolsPromptFile / memeDir / diaryDir / maxImageBytes）。
 */
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_CONFIG = {
  snowluma: {
    wsUrl: 'ws://127.0.0.1:3001/',
    httpUrl: 'http://127.0.0.1:3000',
    accessToken: '',
    botId: 0,
  },
  llm: {
    active: 'gemini',
    temperature: 1.0,
    presencePenalty: null,
    frequencyPenalty: null,
    maxTokens: 1024,
    thinkingLevel: '',
    maxContextTurns: 20,
    providers: {},
  },
  helperLlm: {
    enabled: true,
    protocol: 'openai',
    apiKey: '${ZHIPU_API_KEY}',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-4-flash',
    fallbackModels: ['glm-4-flash-250414'],
    timeoutMs: 12000,
  },
  proxyUrl: '',
  ownerId: 0,
  identity: {
    ownerTitle: '主人',
    ownerNickname: '',
    ownerAliases: [],
    selfAliases: [],
    aiBots: {},
    knownUsers: {},
  },
  allowAllGroups: false,
  allowAllPrivate: false,
  allow: {
    private: [],
    groups: [],
  },
  deny: {
    private: [],
    groups: [],
  },
  groupTrigger: {
    atMention: true,
    replyToMe: true,
    keywords: [],
    topicKeywords: [],
    topicBoostStep: 0.25,
    topicMaxBoost: 0.45,
    ownerRandomReplyProbability: 0.75,
    ownerReplyCooldownMs: 10000,
    ownerFollowupWindowMs: 90000,
    followupWindowMs: 60000,
    followupBoost: 0.35,
    followupCooldownMs: 8000,
    followupEchoEnabled: true,
    followupDirectWindowMs: 25000,
    randomReplyProbability: 0.3,
    botRandomReplyProbability: 0.15,
    randomReplyCooldownMs: 30000,
    maxConsecutiveWithoutOwner: 2,
    nonOwnerStreakResetMs: 0,
    logSkipped: true,
    semanticJudge: {
      enabled: true,
      mode: 'auto',
      provider: '',
      model: '',
      maxContextMessages: 6,
      timeoutMs: 8000,
      cooldownMs: 4000,
    },
  },
  proactive: {
    enabled: false,
    privateEnabled: true,
    groupIds: [],
    idleThresholdMs: 2700000,
    checkIntervalMinMs: 900000,
    checkIntervalMaxMs: 1500000,
    startupGraceMs: 600000,
    probability: 0.35,
    unansweredResetHours: 12,
    quietStartHour: 23,
    quietEndHour: 8,
    logSkipped: true,
  },
  reply: {
    maxBurstParts: 4,
    maxImageBytes: 5242880,
    typingDelay: true,
    autoQuoteOnGroupJump: true,
    burstBaseMs: 1200,
    burstPerCharMs: 120,
    burstMaxMs: 4000,
    burstJitterMs: 400,
    longGapProbability: 0,
    longGapMinMs: 3000,
    longGapMaxMs: 5500,
    intake: {
      enabled: true,
      debounceMs: 6000,
      privateMaxWaitMs: 0,
      groupMaxWaitMs: 15000,
      privatePostReplyDelayMs: 5000,
      groupPostReplyDelayMs: 10000,
      maxBatchMessages: 50,
      maxBatchImages: 4,
      imageTimeoutMs: 6000,
      videoTimeoutMs: 12000,
      forwardTimeoutMs: 5000,
      retryBackoffMs: 400,
    },
    clicheFilter: {
      enabled: true,
      maxRerolls: 1,
      patterns: [],
    },
  },
  video: {
    enabled: true,
    maxVideoBytes: 31457280,
    maxDurationSec: 180,
    gridCols: 3,
    gridRows: 3,
    frameWidth: 420,
    ffmpegPath: '',
    asr: {
      enabled: true,
      apiKey: '${SILICONFLOW_API_KEY}',
      baseUrl: 'https://api.siliconflow.cn/v1',
      model: 'FunAudioLLM/SenseVoiceSmall',
      maxAudioSec: 120,
      timeoutMs: 30000,
    },
    watchVideo: {
      enabled: true,
      cacheTtlMs: 604800000,
      biliPacingMs: 2500,
      biliCooldownMs: 300000,
      cookiesFile: '',
      cookiesFromBrowser: '',
      characterHints: [],
    },
  },
  safety: {
    enabled: true,
    minGlobalSendGapMs: 800,
    maxGlobalSendGapMs: 1200,
    maxSendPerMinute: 0,
    maxSendPerHour: 0,
    globalMaxSendPerMinute: 0,
    globalMaxSendPerHour: 200,
    maxMessageChars: 500,
    sensitiveCheck: true,
    wakeLimit: {
      enabled: false,
      groupAutoPerMinute: 2,
      groupAutoPerHour: 18,
      groupMentionPerMinute: 5,
      groupMentionPerHour: 45,
      privatePerMinute: 10,
      privatePerHour: 90,
    },
    retcodeGuard: {
      enabled: true,
      consecutiveFailThreshold: 3,
      cooldownMs: 120000,
    },
  },
  contextFade: {
    fullWindowHours: 12,
    overnightMaxTurns: 4,
    maxAgeHours: 48,
  },
  summary: {
    enabled: true,
    triggerEveryMessages: 6,
    minIntervalMs: 60000,
    maxSourceMessages: 45,
    maxSummaryChars: 480,
    maxClauses: 8,
    maxSummaryAgeHours: 24,
    dailyResetHour: 5,
    slimContextTurns: 8,
    slimGroupRecentMessages: 10,
    includeCrossChatSummary: true,
    maxCrossChatGroups: 2,
    timeoutMs: 25000,
  },
  autoRecall: {
    enabled: true,
    mode: 'http_only',
    maxHits: 2,
    maxCharsPerHit: 70,
    minAgeMinutes: 90,
    includeDiary: true,
    semantic: {
      enabled: true,
      apiKey: '${SILICONFLOW_API_KEY}',
      baseUrl: 'https://api.siliconflow.cn/v1',
      model: 'BAAI/bge-m3',
      minScore: 0.56,
      timeoutMs: 2500,
      maxVectors: 2000,
      batchSize: 24,
    },
  },
  autoMemory: {
    enabled: true,
    mode: 'http_only',
    intervalHours: 6,
    minOwnerMessages: 8,
    maxNewPerRun: 2,
    maxTotalEntries: 30,
    timeoutMs: 25000,
  },
  timeline: {
    enabled: true,
    minIntervalMs: 900000,
    triggerEveryMessages: 16,
    maxItems: 10,
    maxCharsPerItem: 40,
    bridgeEnabled: true,
    bridgeMode: 'http_only',
    bridgeWindowMinutes: 45,
    bridgeMaxMessages: 6,
    timeoutMs: 20000,
  },
  emotion: {
    enabled: true,
    style: 'balanced',
    syncMoodToExternalGroups: true,
    runtimeMoodHint: true,
    initialAffection: 50,
    affectionFloor: 25,
    passiveStep: 0.05,
    passiveDailyCap: 0.5,
    dailyNormalGainCap: 2,
    decayAfterHours: 24,
    decayPerDay: 1,
    affectionCooldownMinutes: 60,
    milestoneCooldownHours: 168,
    moodDecayAfterMinutes: 30,
    moodDecayPerHour: 8,
    moodCooldownMinutes: 5,
    moodMaxAdjustPerCall: 40,
    moodBaselineFactor: 0.2,
  },
  todos: {
    enabled: true,
    maxItems: 20,
    staleDays: 7,
    injectMaxItems: 5,
  },
  diary: {
    enabled: true,
    hour: 22,
    minute: 40,
    catchupYesterday: true,
    minMessages: 4,
    maxSourceMessages: 90,
    maxChars: 340,
    useHelperLlm: false,
  },
  forward: {
    autoExpand: true,
    maxExpandItems: 60,
    maxExpandDepth: 5,
    maxExpandImages: 4,
    maxExpandChars: 5000,
    maxSendNodes: 20,
    funShare: {
      enabled: true,
      ownerSilentMinutes: 10,
      cooldownMinutes: 45,
      hintChance: 0.55,
    },
  },
  tools: {
    googleSearch: false,
    webSearch: true,
    smartRouter: true,
    // Default false: keep the tools array stable across turns to preserve LLM Prompt Prefix Cache (DeepSeek/Anthropic/OpenAI);
    // helperLlm still provides cache-friendly tail nudge hints in the current user turn.
    dynamicFilter: false,
    nudgeEnabled: true,
    routerTimeoutMs: 2200,
  },
  imageGen: {
    enabled: false,
    active: 'siliconflow',
    fallbackProviders: [],
    cooldownMs: 30000,
    providers: {},
  },
  memoryPrivacy: {
    trustedGroups: [],
    privateMemoryGroups: [],
  },
  impressions: {
    enabled: true,
    injectMaxUsers: 2,
    maxCharsPerUser: 60,
  },
  slang: {
    enabled: true,
    seedBuiltins: true,
    autoSniff: true,
    repeatDetect: true,
    repeatWindowMs: 2700000,
    repeatMinSpeakers: 2,
    asyncLlmLearn: false,
    asyncLlmCooldownMs: 30000,
    sniffTimeoutMs: 3500,
    missCacheHours: 24,
    injectMaxHits: 3,
  },
  expression: {
    enabled: true,
    faceEnabled: true,
    memeEnabled: true,
    memeBaseChance: 0.28,
    memeTagMatchBoost: 0.45,
    memeCooldownTurns: 3,
    memeCooldownMs: 120000,
    emojiChance: 0.38,
    maxSuggestMemes: 6,
  },
  tts: {
    enabled: false,
    provider: 'dashscope',
    apiKey: '${DASHSCOPE_API_KEY}',
    baseUrl: 'https://dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer',
    model: 'qwen-audio-3.1-tts-plus',
    voiceId: '',
    format: 'mp3',
    sampleRate: 24000,
    speechRate: 1.0,
    timeoutMs: 12000,
    privateEnabled: true,
    groupEnabled: false,
    allowedGroups: [],
    minChars: 4,
    maxChars: 60,
    cooldownTurns: 2,
    cooldownMs: 30000,
    dailyMaxCalls: 60,
    defaultMuteMinutes: 30,
    archiveEnabled: true,
    archiveMaxFiles: 300,
    archiveMaxTotalMB: 50,
  },
  sing: {
    enabled: false,
    applioDir: 'D:\\Applio',
    pythonBin: '',
    pthPath: '',
    indexPath: '',
    cacheDir: '',
    sourcePriority: 'youtube_first',
    cookiesFile: '',
    uvrModel: 'UVR-MDX-NET-Voc_FT.onnx',
    karaokeModel: 'UVR_MDXNET_KARA_2.onnx',
    // Default OFF: FoxJoy only dropped inter-phrase pause tails by -1.15 dB at 12.9s cold cost;
    // only enable a stronger de-reverb model after verifying >= 6 dB pause decay. Fail-open with warning.
    deReverbModel: '',
    backingGain: 0.82,
    targetF0Hz: 355,
    defaultDurationSec: 35,
    indexRate: 0.35,
    volumeEnvelope: 0.25,
    protect: 0.33,
    // Uncached real-time Pedalboard studio polish (fail-open):
    // Highpass(90Hz) -> LowShelf(240Hz, role-configurable) -> Peak(4200Hz, -1.5dB, Q=1.4; no 7200Hz cut)
    // -> Compressor(-18dB, 2.2:1) -> Reverb(room=0.22, damp=0.48, wet=0.09 fast / 0.15 ballad) -> Limiter(-1dB)
    polishEnabled: true,
    polishGenre: 'auto',
    polishLowShelfDb: 0.0,
    polishReverbWet: -1,
    timeoutMs: 300000,
    ownerOnly: true,
    privateEnabled: true,
    groupEnabled: false,
    allowedGroups: [],
    cooldownMs: 120000,
    dailyMaxSongs: 12,
    archiveEnabled: true,
    archiveMaxFiles: 60,
    archiveMaxTotalMB: 80,
  },
  mediaArchive: {
    enabled: true,
    autoCaption: true,
    captionModel: '',
    maxFiles: 300,
    maxTotalMB: 200,
  },
  startupCatchup: {
    enabled: true,
    replyUnread: true,
    replyGroupOwner: true,
    preloadCount: 30,
    onlinePollMs: 3000,
    probeIntervalMs: 2500,
    maxProbes: 6,
    maxAgeMinutes: 120,
    mentionMaxAgeMinutes: 720,
    mentionReplyLastOnly: true,
    maxUnreadPerChat: 8,
  },
  paths: {
    personaFile: 'roles/persona.txt',
    toolsPromptFile: 'roles/persona-tools-detail.txt',
    memeDir: 'tools/meme',
    diaryDir: 'tools/Diary',
    pythonBin: '',
  },
};

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/** 浅层合并配置块并忽略仅供人类阅读的 _comment* 字段 */
function mergeSection(defaults, rawSection) {
  const out = { ...defaults };
  if (!isPlainObject(rawSection)) return out;
  for (const [k, v] of Object.entries(rawSection)) {
    if (k.startsWith('_comment')) continue;
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/** 清理字典对象里的 _comment* 键（例如 knownUsers / providers） */
function stripCommentKeys(obj) {
  if (!isPlainObject(obj)) return {};
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k.startsWith('_comment')) continue;
    out[k] = v;
  }
  return out;
}

/** 从指定根目录加载并规范化 config.json */
export function loadConfig(rootDir = process.cwd(), configFilename = 'config.json') {
  const fullPath = path.resolve(rootDir, configFilename);
  const raw = JSON.parse(fs.readFileSync(fullPath, 'utf8'));

  const paths = mergeSection(DEFAULT_CONFIG.paths, {
    ...(raw.personaFile !== undefined ? { personaFile: raw.personaFile } : {}),
    ...(raw.toolsPromptFile !== undefined ? { toolsPromptFile: raw.toolsPromptFile } : {}),
    ...(raw.memeDir !== undefined ? { memeDir: raw.memeDir } : {}),
    ...(raw.diaryDir !== undefined ? { diaryDir: raw.diaryDir } : {}),
    ...(raw.pythonBin !== undefined ? { pythonBin: raw.pythonBin } : {}),
    ...(isPlainObject(raw.paths) ? raw.paths : {}),
  });

  const replyRaw = isPlainObject(raw.reply) ? stripCommentKeys(raw.reply) : {};
  const reply = {
    ...mergeSection(DEFAULT_CONFIG.reply, {
      ...(raw.maxImageBytes !== undefined ? { maxImageBytes: raw.maxImageBytes } : {}),
      ...replyRaw,
    }),
    intake: mergeSection(DEFAULT_CONFIG.reply.intake, replyRaw.intake),
    clicheFilter: mergeSection(DEFAULT_CONFIG.reply.clicheFilter, replyRaw.clicheFilter),
  };

  const identity = mergeSection(DEFAULT_CONFIG.identity, raw.identity);
  if (Array.isArray(identity.aiBots)) {
    const map = {};
    for (const uid of identity.aiBots) {
      const k = String(uid || '').trim();
      if (k) map[k] = '';
    }
    identity.aiBots = map;
  } else {
    identity.aiBots = stripCommentKeys(identity.aiBots);
  }
  identity.knownUsers = stripCommentKeys(identity.knownUsers);

  const llm = mergeSection(DEFAULT_CONFIG.llm, raw.llm);
  if (isPlainObject(llm.providers)) {
    llm.providers = stripCommentKeys(llm.providers);
  }

  const imageGen = mergeSection(DEFAULT_CONFIG.imageGen, raw.imageGen);
  if (isPlainObject(imageGen.providers)) {
    imageGen.providers = stripCommentKeys(imageGen.providers);
  }

  const snowluma = mergeSection(DEFAULT_CONFIG.snowluma, raw.snowluma);
  if (!snowluma.botId && raw.snowluma?.botQQ) {
    snowluma.botId = raw.snowluma.botQQ;
  }

  const safetyRaw = isPlainObject(raw.safety) ? stripCommentKeys(raw.safety) : {};
  const safety = {
    ...DEFAULT_CONFIG.safety,
    ...(reply.maxSendPerMinute !== undefined ? { maxSendPerMinute: reply.maxSendPerMinute } : {}),
    ...(reply.maxSendPerHour !== undefined ? { maxSendPerHour: reply.maxSendPerHour } : {}),
    ...(reply.maxMessageChars !== undefined ? { maxMessageChars: reply.maxMessageChars } : {}),
    ...safetyRaw,
    wakeLimit: mergeSection(DEFAULT_CONFIG.safety.wakeLimit, safetyRaw.wakeLimit),
    retcodeGuard: mergeSection(DEFAULT_CONFIG.safety.retcodeGuard, safetyRaw.retcodeGuard),
  };

  const groupTriggerRaw = isPlainObject(raw.groupTrigger) ? stripCommentKeys(raw.groupTrigger) : {};
  const groupTrigger = {
    ...mergeSection(DEFAULT_CONFIG.groupTrigger, groupTriggerRaw),
    semanticJudge: mergeSection(DEFAULT_CONFIG.groupTrigger.semanticJudge, groupTriggerRaw.semanticJudge),
  };

  return {
    ...raw,
    snowluma,
    llm,
    helperLlm: mergeSection(DEFAULT_CONFIG.helperLlm, raw.helperLlm),
    proxyUrl: typeof raw.proxyUrl === 'string' ? raw.proxyUrl.trim() : '',
    ownerId: raw.ownerId ?? raw.ownerQQ ?? DEFAULT_CONFIG.ownerId,
    identity,
    allowAllGroups: raw.allowAllGroups === true,
    allowAllPrivate: raw.allowAllPrivate === true,
    allow: mergeSection(DEFAULT_CONFIG.allow, raw.allow),
    deny: mergeSection(DEFAULT_CONFIG.deny, raw.deny),
    groupTrigger,
    proactive: mergeSection(DEFAULT_CONFIG.proactive, raw.proactive),
    reply,
    video: {
      ...mergeSection(DEFAULT_CONFIG.video, raw.video),
      asr: mergeSection(DEFAULT_CONFIG.video.asr, raw.video?.asr),
    },
    safety,
    contextFade: mergeSection(DEFAULT_CONFIG.contextFade, raw.contextFade),
    summary: mergeSection(DEFAULT_CONFIG.summary, raw.summary),
    autoRecall: {
      ...mergeSection(DEFAULT_CONFIG.autoRecall, raw.autoRecall),
      semantic: mergeSection(DEFAULT_CONFIG.autoRecall.semantic, raw.autoRecall?.semantic),
    },
    autoMemory: mergeSection(DEFAULT_CONFIG.autoMemory, raw.autoMemory),
    timeline: mergeSection(DEFAULT_CONFIG.timeline, raw.timeline),
    emotion: mergeSection(DEFAULT_CONFIG.emotion, raw.emotion),
    todos: mergeSection(DEFAULT_CONFIG.todos, raw.todos),
    diary: mergeSection(DEFAULT_CONFIG.diary, raw.diary),
    forward: {
      ...mergeSection(DEFAULT_CONFIG.forward, raw.forward),
      funShare: mergeSection(DEFAULT_CONFIG.forward.funShare, raw.forward?.funShare),
    },
    tools: mergeSection(DEFAULT_CONFIG.tools, raw.tools),
    imageGen,
    memoryPrivacy: mergeSection(DEFAULT_CONFIG.memoryPrivacy, raw.memoryPrivacy),
    impressions: mergeSection(DEFAULT_CONFIG.impressions, raw.impressions),
    slang: mergeSection(DEFAULT_CONFIG.slang, raw.slang),
    expression: mergeSection(DEFAULT_CONFIG.expression, raw.expression),
    tts: mergeSection(DEFAULT_CONFIG.tts, raw.tts),
    sing: mergeSection(DEFAULT_CONFIG.sing, raw.sing),
    mediaArchive: mergeSection(DEFAULT_CONFIG.mediaArchive, raw.mediaArchive),
    startupCatchup: mergeSection(DEFAULT_CONFIG.startupCatchup, raw.startupCatchup),
    paths,
    // 向下兼容旧顶层字段读取
    personaFile: paths.personaFile,
    toolsPromptFile: paths.toolsPromptFile,
    memeDir: paths.memeDir,
    diaryDir: paths.diaryDir,
    maxImageBytes: reply.maxImageBytes,
  };
}
