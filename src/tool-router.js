/**
 * 智能工具路由与动态瘦身引擎（src/tool-router.js）
 *
 * 目标：解决轻量/对话向模型（如 deepseek-flash）面对 30+ 个工具 Schema 时产生
 * 「工具注意力稀释 / 懒得挑工具 / 想不起来用互动工具」的问题。
 *
 * 三段式架构（与 autoRecall 并行执行，几乎零额外感知延迟）：
 *   1. 硬事件与明确意图嗅探（0ms）：收图、网页链接、合并转发、明确画图/自拍/待办/日记/翻旧账/查资料关键词直接命中；
 *   2. 免费小模型语义路由（复用 config.helperLlm，如智谱 glm-4-flash）：读最近 4~6 条聊天记录 + 当前消息，
 *      捕捉隐晦语境意图，只输出 `NONE` 或 1~2 个工具桶代号（硬超时熔断 2.2s，超时静默降级不卡主模型）；
 *   3. 冷却闸门 + 严肃场景静音 + 动态工具瘦身：
 *      - 输出 `allowedToolNames`（核心常驻工具 + 本轮命中工具桶），把 30+ 工具精准压到 8~13 个；
 *      - 输出最多 1 行精炼的 `【本轮顺手工具参考】` 轻提示，只提醒不强制，100% 保留角色自主权。
 */

import { hasSupportedMediaUrl } from './watch-video.js';

export const CORE_ALWAYS_TOOLS = [
  'web_search',
  'chat_recall',
  'chat_mood_adjust',
  'chat_affection_adjust',
  'memory_save',
  'chat_todo',
  'chat_impression_update',
  'chat_slang_learn',
];

const URL_NON_MEDIA_RE = /https?:\/\/(?!(?:www\.|m\.)?(?:bilibili\.com|b23\.tv|youtube\.com|youtu\.be|music\.youtube\.com|v\.douyin\.com|douyin\.com\/video))\S+/i;
const SING_COVER_INTENT_RE = /(?:翻唱|唱一首|唱这首|唱首|唱个|唱一下|点歌|来唱|给我唱|试唱)/i;
const SERIOUS_RE = /(?:报错|崩溃|异常|stack\s*trace|生病|发烧|住院|难过|难受|焦虑|抑郁|分手|吵架|去世|求助|急事|帮帮我|救命.*bug|怎么修)/i;

const EXPLICIT_PATTERNS = {
  draw: {
    include: /(?:画一张|画个(?!大?饼|句号|叉|重点|圈|问号|感叹号)|帮我画|给我画|生图|画幅|画只|画出来|画一幅|画成)/i,
  },
  self_img: {
    include: /(?:长什么样|长啥样|看看你(?:长啥样|长什么样|的样子|本人|照片|自拍)|发张自拍|自拍照|你什么样子|(?:发|看|给|来).*立绘|人设图|三视图|发张照片)/i,
  },
  recall: {
    include:
      /(?:还记得|答应过|跟你说过|刚才群里|之前聊|翻翻记录|查查记录|(?:翻|查)一下.{0,8}(?:聊天记录|记录|记忆库)|(?:上次|之前|前几天).{0,24}(?:说过|聊过|提过|问过|教过|发过|买过|记不记得|来着|是啥|是什么|哪款|哪个|几天|多久|什么时候|啥时候|[？?])|(?:查|翻|找|看).{0,8}(?:上次|之前|前几天))/i,
  },
  todo: {
    include:
      /(?:记个待办|记一下待办|加个待办|记到待办|待办清单|待办事项|有什么待办|做完了.*待办|晚点喊我|记得喊我|(?:帮我|记得|今天|明天|后天|今晚|明早|周[一二三四五六日天]|下周|\d+\s*[点分时]|半小时|稍后|过会儿).{0,12}提醒我|提醒我一下|(?:今天|明天|后天|今晚|明早|\d+\s*[点分时]).{0,10}别忘了(?:喊我|叫我|提醒))/i,
    exclude: /(?:引用回复|精准引用).{0,35}提醒我|待办栏就是个摆设/i,
  },
  diary: {
    include: /(?:写进日记|记进日记|记到日记|写篇日记|看看.*日记|翻(?:几篇|两篇|看|一下|翻).{0,14}日记|翻日记|写了什么日记)/i,
  },
  search: {
    include:
      /(?:(?:查|看|问|今天|明天|周末|本地|这边|外面).{0,6}天气(?:咋样|怎么样|好不好|预报|几度|[？?])|天气预报|(?:卖|要|大概|现在|目前|一台|一个).{0,8}多少钱|多少钱(?:一台|一个|一斤|买|啊|[？?])|股价|汇率|攻略|什么梗|啥梗|啥意思|什么意思|查一下|搜一下|帮我查|帮我搜|最新消息|谁演的|哪里买)/i,
    exclude: /(?:你这|这话|你到底|搞|没)是?(?:什么意思|啥意思)|(?:查一下|搜一下|帮我查).{0,6}(?:记忆库|聊天记录|记录|印象)/i,
  },
  forward: {
    include: /(?:转发给|转给|打包转|去群里说|帮我带句话|打个小报告|合并转发)/i,
    exclude: /(?:别|不要|不用)(?:转发给|转给|打小报告)/i,
  },
  poke: {
    include: /(?:戳一戳|戳我|戳一下|拍一拍)/i,
    exclude: /(?:别|不要|再也别|怎么又).{0,4}(?:戳|拍)/i,
  },
  memory: {
    include:
      /(?:记在(?:长期)?小本本|记(?:长期)?小本本|往.*小本本.*记|记在印象库|更新.*印象|改一下印象|别忘.*偏好|忘了.*小本本|(?:帮我|请|你)?记住(?:我|他|她)(?:的|一下|喜欢|讨厌|过敏|怕|爱|不吃|不喝|其实|平时))/i,
    exclude: /我记住你了/i,
  },
};

function matchesBucketPattern(bucket, text) {
  const rule = EXPLICIT_PATTERNS[bucket];
  const s = String(text || '').trim();
  if (!rule || !s) return false;
  if (!rule.include.test(s)) return false;
  if (rule.exclude && rule.exclude.test(s)) return false;
  return true;
}

/** 纯函数：返回文本直接命中的显式硬规则桶列表（便于单测与体检，不暴露内部正则对象） */
export function matchExplicitBuckets(text) {
  const s = String(text || '').trim();
  if (!s) return [];
  const hits = [];
  for (const bucket of Object.keys(EXPLICIT_PATTERNS)) {
    if (matchesBucketPattern(bucket, s)) hits.push(bucket);
  }
  return hits;
}

export const TOOL_BUCKETS = {
  video: {
    desc: '用户发来具体 B站/YouTube 等音视频链接要求看视频或听歌赏析（重型工具，仅 URL 硬命中，禁小模型诱导）',
    tools: ['watch_video'],
    playful: false,
    heavy: true,
    cooldownMs: 0,
    nudge: () =>
      '对方发来了音视频链接想让你看/听，可调用 watch_video 同步看画面听旋律（若是让你翻唱/点歌请用行内 [sing:]，绝勿调 watch_video）',
  },
  search: {
    desc: '需要联网查实时信息/攻略/百科/陌生网络热梗，或读取消息里的网页链接',
    tools: ['web_search', 'web_fetch', 'chat_slang_learn'],
    playful: false,
    cooldownMs: 0,
    nudge: ({ hasWebUrl }) =>
      hasWebUrl
        ? '对方发了网页链接，可先用 web_fetch 读正文再聊'
        : '涉及不确定事实或新梗，可先用 web_search 查准（查懂新梗顺手 chat_slang_learn 记下）',
  },
  recall: {
    desc: '对方提到过去聊过的事、熟人、旧图片、或需要翻查历史记录/今日群总结/人物印象',
    tools: [
      'chat_recall',
      'chat_summary_read',
      'get_recent_messages',
      'chat_impression_read',
      'chat_view_memory_image',
      'memory_list',
      'diary_read',
    ],
    playful: false,
    cooldownMs: 0,
    nudge: () => '涉及过往记忆或旧话题，可先调 chat_recall / chat_summary_read / chat_impression_read 查准再接',
  },
  draw: {
    desc: '对方明确或隐晦想看你画一张图、生成某个场景/造型/二次元画面',
    tools: ['chat_draw_image', 'get_self_image'],
    playful: false,
    cooldownMs: 0,
    nudge: () => '对方想看画面或让你画图，可直接调 chat_draw_image 画出来发（别用纯文字假装发图）',
  },
  self_img: {
    desc: '对方好奇你长什么样、想看你的形象照/自拍/立绘',
    tools: ['get_self_image', 'send_self_image'],
    playful: false,
    cooldownMs: 0,
    nudge: () => '对方想看你的样子，可直接调 send_self_image 发你的人设参考图',
  },
  meme: {
    desc: '对方发了搞笑图片适合顺手偷图收藏，或你想主动翻库发表情包/贴纸斗图',
    tools: ['meme_list', 'meme_send', 'meme_save', 'chat_list_stickers', 'chat_send_sticker'],
    playful: true,
    cooldownMs: 5 * 60 * 1000,
    nudge: ({ hasImages }) =>
      hasImages
        ? '对方发了图，如果觉得搞笑好用可顺手调 meme_save 偷进自己表情包库'
        : '气氛合适时可顺手用 meme_list / meme_send 或 [meme:名字] 配张表情包',
  },
  poke: {
    desc: '轻松互怼、撒娇、调侃或叫你名字时，很适合俏皮地戳对方一下',
    tools: ['chat_send_poke'],
    playful: true,
    cooldownMs: 10 * 60 * 1000,
    nudge: () => '气氛轻松俏皮，可顺手调 chat_send_poke 轻轻戳对方一下增加互动感',
  },
  diary: {
    desc: '聊到特别值得纪念/感动/委屈的大事适合记一笔日记，或对方想听你翻日记',
    tools: ['diary_write', 'diary_read'],
    playful: false,
    cooldownMs: 4 * 60 * 60 * 1000,
    nudge: ({ rawText }) =>
      /(?:看|翻|读|写了什么).*日记/.test(String(rawText || ''))
        ? '可调 diary_read 翻看以前写过的日记'
        : '这件事挺值得记住，可顺手调 diary_write 用自己口吻简短记一笔日记',
  },
  todo: {
    desc: '对方让你提醒某事、约定待办、完成或查询待办清单',
    tools: ['chat_todo'],
    playful: false,
    cooldownMs: 0,
    nudge: () => '涉及提醒或约定事项，可顺手调 chat_todo 记下/核对/划掉（上下文已有时间，勿额外调 get_current_time）',
  },
  memory: {
    desc: '对方透露了重要长期偏好/人际关系/雷区，或明确让你记在小本本里',
    tools: ['memory_save', 'memory_list', 'memory_delete', 'chat_impression_read', 'chat_impression_update'],
    playful: false,
    cooldownMs: 0,
    nudge: () => '涉及主人长期稳定偏好可调 memory_save，涉及具体某人的性格/外号/关系变化才调 chat_impression_update',
  },
  forward: {
    desc: '需要展开/打包转发聊天记录，或群里出现爆笑名场面且主人不在场适合私聊打小报告',
    tools: [
      'chat_forward_messages',
      'chat_get_forward_msg',
      'chat_dm_owner',
      'chat_send_to_group',
    ],
    playful: false,
    cooldownMs: 20 * 60 * 1000,
    nudge: ({ isGroup, isOwnerPrivate, hasForwardTag }) => {
      if (hasForwardTag) return '消息含合并转发，如需细看可调 chat_get_forward_msg';
      if (isGroup) return '群里热闹时：原样搬运已有消息给主人用 chat_forward_messages(target_type="private")，自己新说一句悄悄话用 chat_dm_owner';
      if (isOwnerPrivate) return '原样转发记录到群用 chat_forward_messages(target_type="group")，自己带一句新话到群用 chat_send_to_group';
      return '精准引用某条消息请在回复首行写 [reply:消息ID]，转发已有记录用 chat_forward_messages';
    },
  },
  mood: {
    desc: '对方说了让你明显开心、感动、害羞、生气、委屈或拉近/拉远关系的话',
    tools: ['chat_mood_adjust', 'chat_affection_adjust'],
    playful: false,
    cooldownMs: 5 * 60 * 1000,
    nudge: ({ isOwnerPrivate }) =>
      isOwnerPrivate
        ? '有真实情绪起伏调 chat_mood_adjust；仅在明显走心/难忘/里程碑或冷落越界时才另调 chat_affection_adjust（普通开心勿双调）'
        : '如果真有明显情绪起伏，记得顺手调 chat_mood_adjust 更新心情',
  },
};

const nudgeCooldownMap = new Map();

export function resetRouterCooldowns() {
  nudgeCooldownMap.clear();
}

/**
 * 启动期 fail-fast 注册表自检：
 * 校验 CORE_ALWAYS_TOOLS 与 TOOL_BUCKETS 中所有工具名均真实存在于 buildTools() 全量注册表中，
 * 且每个桶的 tools 数组非空；任意不匹配直接抛错拒绝启动。
 */
export function validateToolBucketsRegistry(
  allTools,
  { buckets = TOOL_BUCKETS, coreTools = CORE_ALWAYS_TOOLS } = {}
) {
  const registered = new Set(
    (Array.isArray(allTools) ? allTools : [])
      .map((t) => t?.name)
      .filter((name) => typeof name === 'string' && name.trim().length > 0)
  );
  const errors = [];

  if (!Array.isArray(coreTools) || coreTools.length === 0) {
    errors.push('CORE_ALWAYS_TOOLS 不能为空');
  } else {
    for (const name of coreTools) {
      if (!registered.has(name)) {
        errors.push(`CORE_ALWAYS_TOOLS 包含未注册工具: ${name}`);
      }
    }
  }

  for (const [bucketName, spec] of Object.entries(buckets || {})) {
    if (!spec || !Array.isArray(spec.tools) || spec.tools.length === 0) {
      errors.push(`TOOL_BUCKETS.${bucketName}.tools 不能为空`);
      continue;
    }
    for (const name of spec.tools) {
      if (!registered.has(name)) {
        errors.push(`TOOL_BUCKETS.${bucketName} 包含未注册工具: ${name}`);
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(`[tool-router] 启动期工具注册表自检失败:\n- ${errors.join('\n- ')}`);
  }
  return {
    ok: true,
    registeredCount: registered.size,
    bucketCount: Object.keys(buckets || {}).length,
    coreCount: coreTools.length,
  };
}

function getCooldownKey(chatKey, bucket) {
  return `${String(chatKey || '')}::${bucket}`;
}

function isOnCooldown(chatKey, bucket, cooldownMs, nowMs) {
  if (!cooldownMs || cooldownMs <= 0) return false;
  const last = nudgeCooldownMap.get(getCooldownKey(chatKey, bucket)) || 0;
  return last > 0 && nowMs - last < cooldownMs;
}

function markCooldown(chatKey, bucket, nowMs) {
  nudgeCooldownMap.set(getCooldownKey(chatKey, bucket), nowMs);
}

/** 根据当前会话权限与开关，筛选本会话真正可用的工具桶列表 */
function getEligibleBuckets({
  isGroup = false,
  isOwnerPrivate = false,
  isTrustedGroup = false,
  hasImageGen = false,
  hasReferenceImages = false,
  webSearchEnabled = true,
  enableWatchVideo = true,
  enableEmotion = true,
  enableTodos = true,
  hasOwner = false,
  ownerRecentlySpokeInGroup = false,
}) {
  const canPrivateMemory = isOwnerPrivate || isTrustedGroup;
  const eligible = [];

  if (webSearchEnabled) eligible.push('search');
  if (enableWatchVideo) eligible.push('video');
  eligible.push('recall');
  if (hasImageGen) eligible.push('draw');
  if (hasReferenceImages) eligible.push('self_img');
  eligible.push('meme');
  eligible.push('poke');
  if (canPrivateMemory) {
    eligible.push('diary');
    if (enableTodos) eligible.push('todo');
    eligible.push('memory');
  }
  // 群里主人刚说过话时，不诱导打小报告；其余场景保留 forward 能力
  if (isOwnerPrivate || (isGroup && hasOwner && !ownerRecentlySpokeInGroup)) {
    eligible.push('forward');
  }
  if (enableEmotion && canPrivateMemory) {
    eligible.push('mood');
  }

  return eligible;
}

/** 第一层：0ms 硬事件与明确关键词检测 */
export function detectHardBuckets({ rawText, hasImages = false, hasWebUrl = false, hasMediaUrl = false, hasForwardTag = false, eligibleSet = null }) {
  const hits = new Set();
  const text = String(rawText || '').trim();
  const allow = (b) => !eligibleSet || eligibleSet.has(b);

  if (hasMediaUrl && allow('video')) hits.add('video');
  if (hasWebUrl && allow('search')) hits.add('search');
  if (hasForwardTag && allow('forward')) hits.add('forward');
  if (hasImages && allow('meme')) hits.add('meme');

  if (text) {
    for (const bucket of matchExplicitBuckets(text)) {
      if (allow(bucket)) {
        hits.add(bucket);
      }
    }
  }
  return [...hits];
}

/** 第二层：复用免费小模型（如 glm-4-flash）按近期聊天上下文判工具桶 */
async function classifyWithHelperLlm({
  helperClient,
  helperModel,
  recentMessages = [],
  rawText = '',
  senderName = '',
  isGroup = false,
  eligibleBuckets = [],
  timeoutMs = 2200,
}) {
  if (!helperClient?.quickText || eligibleBuckets.length === 0) {
    return { ok: false, buckets: [] };
  }

  const menu = eligibleBuckets
    .map((k) => `- ${k}: ${TOOL_BUCKETS[k]?.desc || k}`)
    .join('\n');

  const hist = (Array.isArray(recentMessages) ? recentMessages : [])
    .slice(-5)
    .map((m) => `[${m.sender || '用户'}]: ${String(m.text || '').replace(/\s+/g, ' ').slice(0, 90)}`)
    .join('\n');

  const prompt =
    `你是聊天机器人的「工具使用意图路由器」。请根据最近聊天记录和最新消息，判断机器人这轮回复是否明显适合调用下列工具桶。\n` +
    `严格规则：\n` +
    `1. 日常寒暄、问吃啥/在干嘛、随便唠嗑、普通哈哈大笑、简短附和，一律只回复 NONE！不要过度联想。\n` +
    `2. 只有存在明显对应需求时才挑 1~2 个代号：例如真要查实时信息/新梗(search)、追问过去聊过的事(recall)、想看某个画面/让你画图(draw)、好奇你长相(self_img)、明确撒娇挑逗叫你互动(poke)、明确托付待办(todo)、重大情绪波动或委屈感动(mood/diary)。\n` +
    `3. 只输出 NONE 或英文代号（多个用英文逗号隔开），严禁输出任何解释。\n` +
    `示例：\n` +
    `- "中午吃啥呀，好饿" -> NONE\n` +
    `- "哈哈哈太离谱了" -> NONE\n` +
    `- "真想看看你戴兔耳朵端奶茶的样子" -> draw\n` +
    `- "大肥鱼又摸鱼啦，快过来给我捏捏脸" -> poke\n\n` +
    `【当前场景】${isGroup ? '群聊' : '私聊'}\n` +
    `【可用工具桶】\n${menu}\n\n` +
    `【最近聊天】\n${hist || '（无）'}\n` +
    `【最新消息】\n[${senderName || '对方'}]: ${String(rawText || '').replace(/\s+/g, ' ').slice(0, 260)}\n\n` +
    `输出：`;

  try {
    const raw = await helperClient.quickText(prompt, {
      preferredModel: helperModel || '',
      maxTokens: 24,
      timeoutMs: Math.max(800, Number(timeoutMs) || 2200),
    });
    const cleaned = String(raw || '').trim();
    if (!cleaned) return { ok: false, buckets: [] };
    if (/^NONE\b/i.test(cleaned)) return { ok: true, buckets: [] };

    const eligibleSet = new Set(eligibleBuckets);
    const tokens = cleaned
      .toLowerCase()
      .replace(/[^a-z0-9_,\s]/g, ' ')
      .split(/[\s,]+/)
      .filter(Boolean);

    const picked = [];
    for (const tok of tokens) {
      if (eligibleSet.has(tok) && !picked.includes(tok)) {
        picked.push(tok);
        if (picked.length >= 2) break;
      }
    }
    return { ok: true, buckets: picked };
  } catch {
    return { ok: false, buckets: [] };
  }
}

/**
 * 执行单轮工具路由与情景轻提示：
 * - 返回 `allowedToolNames`（Set 或 null）：默认 `dynamicFilter=false`（保持全量工具列表稳定以吃满 DeepSeek/Anthropic/OpenAI 的 Prompt Prefix Cache）；仅在显式开启 `dynamicFilter=true`（如超小上下文模型）且路由成功时压到核心 + 命中桶；
 * - 返回 `nudgeHint`（string）：当 `nudgeEnabled=true` 且命中工具通过冷却/严肃校验时，返回最多 1 行轻提示（拼在当轮 user 消息末尾，不破坏前缀缓存）。
 */
export async function routeToolsForTurn({
  chatKey = '',
  rawText = '',
  senderName = '',
  recentMessages = [],
  images = [],
  isGroup = false,
  isOwnerPrivate = false,
  isTrustedGroup = false,
  hasOwner = false,
  ownerRecentlySpokeInGroup = false,
  hasImageGen = false,
  hasReferenceImages = false,
  toolsConfig = {},
  enableEmotion = true,
  enableTodos = true,
  enableWatchVideo = true,
  helperClient = null,
  helperModel = '',
} = {}) {
  const t0 = Date.now();
  const smartRouterEnabled = toolsConfig?.smartRouter !== false;
  const dynamicFilterEnabled = toolsConfig?.dynamicFilter === true;
  const nudgeEnabled = toolsConfig?.nudgeEnabled !== false;
  const webSearchEnabled = toolsConfig?.webSearch !== false;

  if (!smartRouterEnabled && !dynamicFilterEnabled && !nudgeEnabled) {
    return {
      usedLlm: false,
      llmBuckets: [],
      hardBuckets: [],
      activeBuckets: [],
      allowedToolNames: null,
      nudgeHint: '',
      elapsedMs: 0,
    };
  }

  const eligibleBuckets = getEligibleBuckets({
    isGroup,
    isOwnerPrivate,
    isTrustedGroup,
    hasImageGen,
    hasReferenceImages,
    webSearchEnabled,
    enableWatchVideo,
    enableEmotion,
    enableTodos,
    hasOwner,
    ownerRecentlySpokeInGroup,
  });
  const eligibleSet = new Set(eligibleBuckets);

  const textStr = String(rawText || '').trim();
  const hasImages = Array.isArray(images) && images.length > 0;
  const hasWebUrl = URL_NON_MEDIA_RE.test(textStr) && !hasSupportedMediaUrl(textStr);
  const hasMediaUrl = hasSupportedMediaUrl(textStr) && !SING_COVER_INTENT_RE.test(textStr);
  const hasForwardTag = /\[合并转发/.test(textStr);
  const isSerious = SERIOUS_RE.test(textStr);

  const hardBuckets = detectHardBuckets({
    rawText: textStr,
    hasImages,
    hasWebUrl,
    hasMediaUrl,
    hasForwardTag,
    eligibleSet,
  });

  // heavy: true 重型桶严禁参与小模型语义路由诱导，只允许 URL / 显式硬规则命中
  const llmEligibleBuckets = eligibleBuckets.filter((b) => !TOOL_BUCKETS[b]?.heavy);

  let usedLlm = false;
  let llmBuckets = [];
  if (smartRouterEnabled && helperClient?.quickText && textStr && llmEligibleBuckets.length > 0) {
    const llmRes = await classifyWithHelperLlm({
      helperClient,
      helperModel,
      recentMessages,
      rawText: textStr,
      senderName,
      isGroup,
      eligibleBuckets: llmEligibleBuckets,
      timeoutMs: toolsConfig?.routerTimeoutMs ?? 2200,
    });
    usedLlm = llmRes.ok;
    llmBuckets = llmRes.buckets.filter((b) => !TOOL_BUCKETS[b]?.heavy);
  }

  // 合并硬规则命中 + 小模型语义命中（硬规则优先排序）
  const activeBuckets = [];
  for (const b of [...hardBuckets, ...llmBuckets]) {
    if (eligibleSet.has(b) && !activeBuckets.includes(b)) {
      activeBuckets.push(b);
    }
  }

  // 构建动态瘦身白名单：仅在 dynamicFilter 开启且至少有小模型或硬规则完成判定时启用，超时降级时返回 null 保留全量
  let allowedToolNames = null;
  if (dynamicFilterEnabled && (usedLlm || hardBuckets.length > 0)) {
    allowedToolNames = new Set(CORE_ALWAYS_TOOLS);
    for (const b of activeBuckets) {
      for (const toolName of TOOL_BUCKETS[b]?.tools || []) {
        allowedToolNames.add(toolName);
      }
    }
    // 合并转发与网页/视频链接始终开放对应读取工具
    if (hasForwardTag) allowedToolNames.add('chat_get_forward_msg');
    if (hasWebUrl) allowedToolNames.add('web_fetch');
    if (hasMediaUrl) allowedToolNames.add('watch_video');
  }

  // 构建最多 2 条的精炼顺手提示（严格受冷却阀与严肃场景约束）
  let nudgeHint = '';
  if (nudgeEnabled && activeBuckets.length > 0) {
    const nowMs = Date.now();
    const tips = [];
    const hardSet = new Set(hardBuckets);
    const ctxObj = { rawText: textStr, hasImages, hasWebUrl, hasForwardTag, isGroup, isOwnerPrivate };

    for (const b of activeBuckets) {
      if (tips.length >= 2) break;
      const spec = TOOL_BUCKETS[b];
      if (!spec || typeof spec.nudge !== 'function') continue;

      const isExplicitHard = hardSet.has(b) && matchesBucketPattern(b, textStr);
      // 严肃报错/难过场景自动静音非明确请求的玩乐类轻推
      if (isSerious && spec.playful && !isExplicitHard) continue;
      // 非明确关键词触发的桶受冷却闸门约束（防止变成多动症）
      if (!isExplicitHard && isOnCooldown(chatKey, b, spec.cooldownMs, nowMs)) continue;

      // 收到图片触发的 meme_save 仅 35% 概率顺手提一句，避免每发一张图都偷
      if (b === 'meme' && hasImages && !isExplicitHard && !llmBuckets.includes('meme')) {
        if (Math.random() > 0.35) continue;
      }

      const tip = spec.nudge(ctxObj);
      if (tip) {
        tips.push(tip);
        if (spec.cooldownMs > 0) markCooldown(chatKey, b, nowMs);
      }
    }

    if (tips.length > 0) {
      nudgeHint = `【本轮顺手工具参考】${tips.join('；')}。（觉得自然合适就顺手用，不需要就直接聊，绝不硬凑）`;
    }
  }

  return {
    usedLlm,
    llmBuckets,
    hardBuckets,
    activeBuckets,
    allowedToolNames,
    nudgeHint,
    elapsedMs: Date.now() - t0,
  };
}
