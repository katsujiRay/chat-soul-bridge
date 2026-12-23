// 捕获 URL 中的一次性会话令牌并立刻从地址栏抹去（防截图泄露）
const urlParams = new URLSearchParams(window.location.search);
const tokenFromUrl = urlParams.get('token');
if (tokenFromUrl) {
  sessionStorage.setItem('soul_ui_token', tokenFromUrl);
  window.history.replaceState({}, document.title, window.location.pathname);
}
const UI_TOKEN = sessionStorage.getItem('soul_ui_token') || '';

const PLACEHOLDER_VIEWS = {
  'view:emotion': {
    icon: '💖',
    title: '心情 / 好感度',
    desc: '后续将在此展示当前 Bot 的即时心情值、对主人的好感度等级与最近情绪变化轨迹。',
    source: 'state/emotion.json',
    slotId: 'emotion-panel',
  },
  'view:diary': {
    icon: '📔',
    title: '小本本 · 日记',
    desc: '后续将在此按日期浏览和编辑每日自动/手动生成的角色日记。',
    source: 'tools/Diary/*.md',
    slotId: 'diary-panel',
  },
  'view:todos': {
    icon: '📌',
    title: '小本本 · 待办',
    desc: '后续将在此查看、添加、勾选完成或清理动态待办小纸条与定时提醒。',
    source: 'state/todos.json',
    slotId: 'todos-panel',
  },
  'view:long-memory': {
    icon: '🗂️',
    title: '小本本 · 长期小本本',
    desc: '后续将在此查看与维护 Bot 长期记住的主人偏好、习惯与重要事实。',
    source: 'state/memory.md',
    slotId: 'long-memory-panel',
  },
  'view:summaries': {
    icon: '📝',
    title: '总结',
    desc: '后续将在此查看今日各群与私聊的滚动总结、活跃/归档状态及手动刷新入口。',
    source: 'state/summaries.json',
    slotId: 'summaries-panel',
  },
  'view:timeline': {
    icon: '🗓️',
    title: '时间线',
    desc: '后续将在此展示今日共享大事记时间轴与跨聊最新进展节点。',
    source: 'state/today-timeline.json',
    slotId: 'timeline-panel',
  },
};

const TAB_SECTIONS = {
  connect: ['snowluma', 'llm', 'helperLlm', 'proxyUrl'],
  access: ['ownerId', 'identity', 'allowAllGroups', 'allowAllPrivate', 'allow', 'deny', 'memoryPrivacy', 'groupTrigger'],
  memory: ['summary', 'timeline', 'autoRecall', 'autoMemory', 'impressions', 'contextFade', 'diary', 'todos'],
  rhythm: ['reply', 'safety', 'proactive', 'emotion', 'expression', 'slang'],
  media: ['video', 'imageGen', 'mediaArchive', 'forward', 'tools', 'startupCatchup', 'paths'],
};

const SECTION_META = {
  snowluma: { title: 'SnowLuma / OneBot 协议连接', icon: '🔌' },
  llm: { title: '主模型路由与提供商', icon: '🤖' },
  helperLlm: { title: '共用免费小模型（摘要/裁判/偷学梗）', icon: '⚡' },
  proxyUrl: { title: '全局网络代理', icon: '🌐' },
  ownerId: { title: '主人 / 管理员账号', icon: '👑' },
  identity: { title: '身份称呼与群内伙伴', icon: '🪪' },
  allowAllGroups: { title: '群聊总放行开关', icon: '👥' },
  allowAllPrivate: { title: '私聊总放行开关', icon: '💬' },
  allow: { title: '白名单（允许响应的群与私聊）', icon: '✅' },
  deny: { title: '黑名单（屏蔽的群与私聊）', icon: '🚫' },
  memoryPrivacy: { title: '记忆隐私三级隔离', icon: '🔒' },
  groupTrigger: { title: '群聊触发与语义续聊', icon: '🎯' },
  summary: { title: '滚动聊天摘要（三级静默梯度）', icon: '📝' },
  timeline: { title: '今日共享大事记与跨聊接话桥', icon: '🗓️' },
  autoRecall: { title: '脑海闪回（关键词 + 语义向量）', icon: '💡' },
  autoMemory: { title: '后台自动记小本本', icon: '📓' },
  impressions: { title: '人物印象库注入预算', icon: '🎭' },
  contextFade: { title: '短期上下文自然遗忘', icon: '⏳' },
  diary: { title: '每日自动写日记', icon: '📔' },
  todos: { title: '动态待办小纸条', icon: '📌' },
  reply: { title: '收件合批防抖与气泡打字节奏', icon: '⏱️' },
  safety: { title: '频率限流与反死循环护栏', icon: '🛡️' },
  proactive: { title: '主动冒泡与闲置问候', icon: '✨' },
  emotion: { title: '好感度与即时心情系统', icon: '💖' },
  expression: { title: '表情包与小黄脸表达引擎', icon: '😜' },
  slang: { title: '本地梗库与三层嗅梗', icon: '🔥' },
  video: { title: '短视频多模态抽帧与转写', icon: '🎬' },
  imageGen: { title: 'AI 画图配置', icon: '🎨' },
  mediaArchive: { title: '历史原图归档与后台图注', icon: '🖼️' },
  forward: { title: '合并转发展开与发送', icon: '📨' },
  tools: { title: '内置工具开关', icon: '🧰' },
  startupCatchup: { title: '离线补同步与漏回追补', icon: '🔄' },
  paths: { title: '人设与数据相对路径', icon: '📁' },
};

const FIELD_LABELS = {
  wsUrl: '正向 WebSocket 地址',
  httpUrl: 'HTTP 接口地址',
  accessToken: '接口鉴权 Token',
  botId: '机器人自身账号',
  installDir: 'SnowLuma 安装目录（可选，留空读 .env）',
  autoEnsure: '启动前自动检测端口冲突并同步配置',
  autoLaunch: 'SnowLuma 未启动时自动后台拉起',
  launchWaitSeconds: '拉起后等待挂载秒数',
  active: '当前启用主模型提供商',
  temperature: '采样温度 (temperature)',
  maxTokens: '单次回复最大 Token',
  thinkingLevel: '思考强度 (thinkingLevel)',
  maxContextTurns: '短期上下文保留轮数',
  enabled: '启用开关',
  mode: '生效会话形态',
  ownerId: '主人 / 管理员账号',
  ownerTitle: '对主人的称呼',
  groups: '群号列表',
  private: '私聊账号列表',
  excludeGroups: '排除群号列表',
  trustedGroups: '信任亲密小群（与私聊互通）',
  privateMemoryGroups: '熟人互通群（单向参考不外泄）',
  idleFlushMs: '停聊收尾补齐延迟 (ms)',
  inactiveSummaryMinutes: '静默跳过预热分钟数',
  inactiveInjectMinutes: '静默撤出正文注入分钟数',
  maxSummaryLagMinutes: '旧稿滞后拒注阈值 (分钟)',
  maxReviveRawMessages: '复活空窗期原话条数上限',
  maxReviveRawLines: '复活空窗期直带行数上限',
  triggerEveryMessages: '每 N 条触发滚动更新',
  minIntervalMs: '最小更新冷却 (ms)',
  dailyResetHour: '每日清空重置小时 (0-23)',
  maxCharsPerUser: '单人印象注入上限 (字)',
  maxTotalChars: '印象块总字数硬预算 (含提示尾巴)',
  injectMaxUsers: '每轮最多注入人数',
  debounceMs: '收件合并静默等待 (ms)',
  privatePostReplyDelayMs: '私聊回后再次等待 (ms)',
  groupPostReplyDelayMs: '群聊回后再次等待 (ms)',
  privateMaxWaitMs: '私聊合批封顶等待 (ms, 0=不限)',
  groupMaxWaitMs: '群聊合批封顶等待 (ms)',
  imageTimeoutMs: '图片解析硬超时 (ms)',
  typingDelay: '多条气泡模拟打字停顿',
  burstBaseMs: '后续气泡基础停顿 (ms)',
  burstPerCharMs: '每字增加停顿 (ms)',
  maxBurstParts: '单轮最多拆分成几条气泡',
  proxyUrl: 'HTTP/HTTPS 代理地址',
  allowAllGroups: '放行所有群聊',
  allowAllPrivate: '放行所有私聊',
};

const SELECT_OPTIONS = {
  'llm.thinkingLevel': ['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh'],
  'autoRecall.mode': ['http_only', 'always', 'persistent_only', 'off'],
  'autoMemory.mode': ['http_only', 'always', 'persistent_only', 'off'],
  'timeline.bridgeMode': ['http_only', 'always', 'persistent_only', 'off'],
};

const NUMERIC_ARRAY_KEYS = new Set([
  'groups',
  'private',
  'excludeGroups',
  'trustedGroups',
  'privateMemoryGroups',
]);

const state = {
  bots: [],
  currentBotId: '',
  currentTab: 'connect',
  searchQuery: '',
  config: null,
  originalConfigStr: '',
  exampleConfig: {},
  configPath: '',
  rawJsonText: '',
  rawDirty: false,
  envScope: 'root',
  envData: null,
  envEntries: [],
  envRawMode: false,
  envRawText: '',
  envDirty: false,
  revealedSecrets: new Set(),
};

const $ = (id) => document.getElementById(id);

function showToast(msg, type = 'ok') {
  const el = $('toast');
  el.textContent = msg;
  el.className = `toast ${type}`;
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add('hidden'), 3200);
}

async function api(pathname, { method = 'GET', body } = {}) {
  const headers = { 'X-UI-Token': UI_TOKEN };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(pathname, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!res.ok || json.ok === false) {
    throw new Error(json.error || `请求失败 (${res.status})`);
  }
  return json;
}

function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function getByPath(obj, pathArr) {
  let cur = obj;
  for (const k of pathArr) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[k];
  }
  return cur;
}

function setByPath(obj, pathArr, value) {
  let cur = obj;
  for (let i = 0; i < pathArr.length - 1; i++) {
    const k = pathArr[i];
    if (cur[k] == null || typeof cur[k] !== 'object' || Array.isArray(cur[k])) {
      cur[k] = {};
    }
    cur = cur[k];
  }
  cur[pathArr[pathArr.length - 1]] = value;
}

function isConfigDirty() {
  if (!state.config) return false;
  if (state.currentTab === 'raw' && state.rawDirty) return true;
  return JSON.stringify(state.config) !== state.originalConfigStr;
}

function isPlaceholderTab(tab = state.currentTab) {
  return Boolean(PLACEHOLDER_VIEWS[tab]);
}

function updateDirtyIndicator() {
  const inPlaceholder = isPlaceholderTab();
  $('saveBtn').classList.toggle('hidden', inPlaceholder);
  if (inPlaceholder) {
    $('dirtyBadge').classList.add('hidden');
    $('discardBtn').classList.add('hidden');
    return;
  }
  const dirty = state.currentTab === 'env' ? state.envDirty : isConfigDirty();
  $('dirtyBadge').classList.toggle('hidden', !dirty);
  $('discardBtn').classList.toggle('hidden', !dirty);
}

function closeBotDropdown() {
  $('botDropdown')?.classList.remove('open');
  $('botMenu')?.classList.add('hidden');
  $('botTrigger')?.setAttribute('aria-expanded', 'false');
}

function renderBotDropdown() {
  const current = state.bots.find((b) => b.id === state.currentBotId) || state.bots[0];
  if (current) {
    const shortName = current.botName || (current.isRoot ? '根目录默认实例' : current.id);
    const metaText = [current.id, current.activeLlm].filter(Boolean).join(' · ');
    $('botTriggerTitle').textContent = shortName;
    $('botTriggerTitle').title = current.label;
    $('botTriggerSub').textContent = metaText;
  }

  const menu = $('botMenu');
  menu.innerHTML = '';
  for (const b of state.bots) {
    const isSel = b.id === state.currentBotId;
    const shortName = b.botName || (b.isRoot ? '根目录默认实例' : b.id);
    const metaText = [b.id, b.activeLlm].filter(Boolean).join(' · ');
    const item = document.createElement('button');
    item.type = 'button';
    item.role = 'option';
    item.className = `custom-select-option${isSel ? ' selected' : ''}`;
    item.setAttribute('aria-selected', String(isSel));
    item.innerHTML = `
      <div class="custom-select-option-text">
        <span class="custom-select-option-name" title="${escapeHtml(b.label)}">${escapeHtml(shortName)}</span>
        <span class="custom-select-option-meta">${escapeHtml(metaText)}</span>
      </div>
      ${isSel ? '<span class="custom-select-check">✓</span>' : ''}
    `;
    item.addEventListener('click', async () => {
      closeBotDropdown();
      if (b.id === state.currentBotId) return;
      if ((isConfigDirty() || state.envDirty) && !confirm('当前有未保存修改，切换实例将丢失改动，确认切换？')) {
        return;
      }
      state.currentBotId = b.id;
      renderBotDropdown();
      await loadConfigForCurrentBot();
      if (state.currentTab === 'env') {
        const target = state.bots.find((x) => x.id === state.currentBotId);
        await loadEnv(target && !target.isRoot ? state.currentBotId : 'root');
      }
      renderContent();
    });
    menu.appendChild(item);
  }
}

async function loadBots() {
  const data = await api('/api/bots');
  state.bots = data.bots || [];
  if (!state.currentBotId || !state.bots.some((b) => b.id === state.currentBotId)) {
    state.currentBotId = state.bots[0]?.id || 'root';
  }
  renderBotDropdown();
}

async function loadConfigForCurrentBot() {
  const data = await api(`/api/config?bot=${encodeURIComponent(state.currentBotId)}`);
  state.config = data.config || {};
  state.exampleConfig = data.exampleConfig || {};
  state.configPath = data.configPath || '';
  state.originalConfigStr = JSON.stringify(state.config);
  state.rawJsonText = JSON.stringify(state.config, null, 2);
  state.rawDirty = false;
  $('pathHint').textContent = state.configPath;
  $('pathHint').title = state.configPath;
  $('probeStatus').className = 'status-pill status-idle';
  $('probeStatus').textContent = '未探测';
  updateDirtyIndicator();
}

async function loadEnv(scope) {
  state.envScope = scope;
  const data = await api(`/api/env?scope=${encodeURIComponent(scope)}`);
  state.envData = data;
  state.envEntries = deepClone(data.entries || []);
  state.envRawText = data.rawText || '';
  state.envDirty = false;
  updateDirtyIndicator();
}

function inferFieldControl(pathArr, val, exampleVal) {
  const fullPath = pathArr.join('.');
  const key = pathArr[pathArr.length - 1];

  if (fullPath === 'llm.active') {
    const providers = Object.keys(state.config?.llm?.providers || state.exampleConfig?.llm?.providers || {});
    return { type: 'select', options: providers.length ? providers : ['gemini', 'deepseek', 'openai', 'claude'] };
  }
  if (SELECT_OPTIONS[fullPath]) {
    return { type: 'select', options: SELECT_OPTIONS[fullPath] };
  }
  if (key === 'protocol') {
    return { type: 'select', options: ['gemini', 'openai', 'anthropic', 'agy-cli'] };
  }
  if (key === 'thinkingLevel') {
    return { type: 'select', options: ['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh'] };
  }

  const ref = val !== undefined ? val : exampleVal;
  if (typeof ref === 'boolean') return { type: 'boolean' };
  if (typeof ref === 'number') return { type: 'number' };
  if (Array.isArray(ref)) {
    const allPrimitive = ref.every((x) => typeof x === 'string' || typeof x === 'number');
    if (allPrimitive) {
      const numeric = NUMERIC_ARRAY_KEYS.has(key) || (ref.length > 0 && ref.every((x) => typeof x === 'number'));
      return { type: 'chips', numeric };
    }
    return { type: 'json' };
  }
  if (ref && typeof ref === 'object') return { type: 'object' };
  if (typeof ref === 'string' && ref.length > 90) return { type: 'textarea' };
  return { type: 'string' };
}

function renderFieldControl(pathArr, val, exampleVal, commentText = '') {
  const key = pathArr[pathArr.length - 1];
  const control = inferFieldControl(pathArr, val, exampleVal);
  const label = FIELD_LABELS[key] || key;

  const wrap = document.createElement('div');
  wrap.className = 'field-item';
  if (control.type === 'chips' || control.type === 'textarea' || control.type === 'json') {
    wrap.classList.add('span-full');
  }

  const head = document.createElement('div');
  head.className = 'field-head';
  head.innerHTML = `<span class="field-label-text">${escapeHtml(label)}</span><span class="field-code">${escapeHtml(key)}</span>`;
  wrap.appendChild(head);

  if (control.type === 'boolean') {
    const row = document.createElement('label');
    row.className = 'switch-row';
    const status = document.createElement('span');
    status.className = 'switch-state';
    const checked = Boolean(val);
    status.textContent = checked ? '已开启' : '已关闭';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.className = 'switch-input';
    input.checked = checked;
    input.addEventListener('change', () => {
      setByPath(state.config, pathArr, input.checked);
      status.textContent = input.checked ? '已开启' : '已关闭';
      state.rawJsonText = JSON.stringify(state.config, null, 2);
      updateDirtyIndicator();
    });
    row.append(status, input);
    wrap.appendChild(row);
  } else if (control.type === 'select') {
    const sel = document.createElement('select');
    sel.className = 'select-input';
    const opts = [...new Set([...control.options, String(val ?? '')])];
    for (const optVal of opts) {
      const opt = document.createElement('option');
      opt.value = optVal;
      opt.textContent = optVal === '' ? '（默认 / 留空）' : optVal;
      sel.appendChild(opt);
    }
    sel.value = String(val ?? '');
    sel.addEventListener('change', () => {
      setByPath(state.config, pathArr, sel.value);
      state.rawJsonText = JSON.stringify(state.config, null, 2);
      updateDirtyIndicator();
      if (pathArr.join('.') === 'llm.active') renderContent();
    });
    wrap.appendChild(sel);
  } else if (control.type === 'number') {
    const input = document.createElement('input');
    input.type = 'number';
    input.step = 'any';
    input.className = 'num-input';
    input.value = val ?? '';
    input.addEventListener('input', () => {
      const n = input.value === '' ? 0 : Number(input.value);
      if (Number.isFinite(n)) {
        setByPath(state.config, pathArr, n);
        state.rawJsonText = JSON.stringify(state.config, null, 2);
        updateDirtyIndicator();
      }
    });
    wrap.appendChild(input);
  } else if (control.type === 'chips') {
    const box = document.createElement('div');
    box.className = 'chip-box';
    const arr = Array.isArray(val) ? [...val] : [];
    const renderChips = () => {
      box.innerHTML = '';
      arr.forEach((item, idx) => {
        const chip = document.createElement('span');
        chip.className = 'chip';
        chip.innerHTML = `${escapeHtml(String(item))}<button class="chip-del" type="button" title="移除">✕</button>`;
        chip.querySelector('.chip-del').addEventListener('click', () => {
          arr.splice(idx, 1);
          setByPath(state.config, pathArr, [...arr]);
          state.rawJsonText = JSON.stringify(state.config, null, 2);
          updateDirtyIndicator();
          renderChips();
        });
        box.appendChild(chip);
      });
      const inp = document.createElement('input');
      inp.className = 'chip-input';
      inp.placeholder = control.numeric ? '输入数字后按回车添加...' : '输入内容后按回车添加...';
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ',') {
          e.preventDefault();
          const raw = inp.value.trim().replace(/,$/, '');
          if (!raw) return;
          const next = control.numeric && /^\d+$/.test(raw) ? Number(raw) : raw;
          if (!arr.includes(next)) {
            arr.push(next);
            setByPath(state.config, pathArr, [...arr]);
            state.rawJsonText = JSON.stringify(state.config, null, 2);
            updateDirtyIndicator();
          }
          inp.value = '';
          renderChips();
        }
      });
      box.appendChild(inp);
    };
    renderChips();
    wrap.appendChild(box);
  } else if (control.type === 'textarea') {
    const ta = document.createElement('textarea');
    ta.className = 'textarea-input';
    ta.rows = 3;
    ta.value = String(val ?? '');
    ta.addEventListener('input', () => {
      setByPath(state.config, pathArr, ta.value);
      state.rawJsonText = JSON.stringify(state.config, null, 2);
      updateDirtyIndicator();
    });
    wrap.appendChild(ta);
  } else if (control.type === 'json') {
    const ta = document.createElement('textarea');
    ta.className = 'textarea-input';
    ta.rows = 4;
    ta.style.fontFamily = 'ui-monospace, Consolas, monospace';
    ta.value = JSON.stringify(val ?? [], null, 2);
    ta.addEventListener('change', () => {
      try {
        const parsed = JSON.parse(ta.value);
        setByPath(state.config, pathArr, parsed);
        state.rawJsonText = JSON.stringify(state.config, null, 2);
        ta.style.borderColor = '';
        updateDirtyIndicator();
      } catch {
        ta.style.borderColor = 'var(--danger)';
        showToast(`${key} JSON 格式有误，请检查括号与逗号`, 'err');
      }
    });
    wrap.appendChild(ta);
  } else {
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'text-input';
    input.value = String(val ?? '');
    if (typeof exampleVal === 'string' && exampleVal && !val) {
      input.placeholder = exampleVal;
    }
    input.addEventListener('input', () => {
      setByPath(state.config, pathArr, input.value);
      state.rawJsonText = JSON.stringify(state.config, null, 2);
      updateDirtyIndicator();
    });
    wrap.appendChild(input);
  }

  if (commentText) {
    const help = document.createElement('div');
    help.className = 'field-help';
    help.textContent = commentText;
    wrap.appendChild(help);
  }
  return wrap;
}

function renderSubObjectCard(pathArr, objVal, exampleObj, { badge = '', collapsedByDefault = false } = {}) {
  const key = pathArr[pathArr.length - 1];
  const card = document.createElement('div');
  card.className = 'sub-card';

  const head = document.createElement('div');
  head.className = 'sub-card-head';
  const comment = objVal?._comment || exampleObj?._comment || '';
  head.innerHTML = `
    <div class="sub-card-title">
      <span>${escapeHtml(FIELD_LABELS[key] || key)}</span>
      <span class="field-code">${escapeHtml(key)}</span>
      ${badge ? `<span class="active-tag">${escapeHtml(badge)}</span>` : ''}
    </div>
    <span class="field-code toggle-arrow">${collapsedByDefault ? '▶ 展开' : '▼ 收起'}</span>
  `;
  const body = document.createElement('div');
  body.className = `sub-card-body${collapsedByDefault ? ' hidden' : ''}`;

  if (comment) {
    const desc = document.createElement('div');
    desc.className = 'field-help span-full';
    desc.style.gridColumn = '1 / -1';
    desc.textContent = comment;
    body.appendChild(desc);
  }

  const mergedKeys = [...new Set([...Object.keys(exampleObj || {}), ...Object.keys(objVal || {})])].filter(
    (k) => !k.startsWith('_comment')
  );
  for (const subKey of mergedKeys) {
    const subPath = [...pathArr, subKey];
    const v = objVal ? objVal[subKey] : undefined;
    const ev = exampleObj ? exampleObj[subKey] : undefined;
    const ref = v !== undefined ? v : ev;
    if (ref && typeof ref === 'object' && !Array.isArray(ref)) {
      body.appendChild(renderSubObjectCard(subPath, v || {}, ev || {}, { collapsedByDefault: true }));
    } else {
      body.appendChild(renderFieldControl(subPath, v !== undefined ? v : ev, ev));
    }
  }

  head.addEventListener('click', () => {
    const hidden = body.classList.toggle('hidden');
    head.querySelector('.toggle-arrow').textContent = hidden ? '▶ 展开' : '▼ 收起';
  });

  card.append(head, body);
  return card;
}

function renderSectionCard(secKey) {
  const val = state.config?.[secKey];
  const exVal = state.exampleConfig?.[secKey];
  if (val === undefined && exVal === undefined) return null;

  const meta = SECTION_META[secKey] || { title: secKey, icon: '⚙️' };
  const sectionDesc =
    (val && typeof val === 'object' ? val._comment : '') ||
    (exVal && typeof exVal === 'object' ? exVal._comment : '') ||
    state.config?.[`_comment_${secKey}`] ||
    state.exampleConfig?.[`_comment_${secKey}`] ||
    '';

  const card = document.createElement('section');
  card.className = 'section-card';
  card.innerHTML = `
    <div class="section-header">
      <div>
        <div class="section-title">${meta.icon} ${escapeHtml(meta.title)} <span class="section-key">${escapeHtml(secKey)}</span></div>
        ${sectionDesc ? `<div class="section-desc">${escapeHtml(sectionDesc)}</div>` : ''}
      </div>
    </div>
  `;

  const grid = document.createElement('div');
  grid.className = 'fields-grid';

  const ref = val !== undefined ? val : exVal;
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)) {
    grid.appendChild(renderFieldControl([secKey], val !== undefined ? val : exVal, exVal));
  } else {
    const keys = [...new Set([...Object.keys(exVal || {}), ...Object.keys(val || {})])].filter(
      (k) => !k.startsWith('_comment')
    );
    for (const k of keys) {
      const fv = val ? val[k] : undefined;
      const fev = exVal ? exVal[k] : undefined;
      const fref = fv !== undefined ? fv : fev;
      if (secKey === 'llm' && k === 'providers') {
        const providersObj = fv || fev || {};
        const activeName = state.config?.llm?.active || '';
        const providerNames = [...new Set([...Object.keys(fev || {}), ...Object.keys(providersObj || {})])].filter(
          (p) => !p.startsWith('_comment')
        );
        for (const pName of providerNames) {
          const isAct = pName === activeName;
          grid.appendChild(
            renderSubObjectCard(['llm', 'providers', pName], providersObj[pName] || {}, fev?.[pName] || {}, {
              badge: isAct ? '当前启用' : '',
              collapsedByDefault: !isAct,
            })
          );
        }
      } else if (fref && typeof fref === 'object' && !Array.isArray(fref)) {
        grid.appendChild(renderSubObjectCard([secKey, k], fv || {}, fev || {}, { collapsedByDefault: false }));
      } else {
        const subComment = (val && val[`_comment_${k}`]) || (exVal && exVal[`_comment_${k}`]) || '';
        grid.appendChild(renderFieldControl([secKey, k], fv !== undefined ? fv : fev, fev, subComment));
      }
    }
  }

  card.appendChild(grid);
  return card;
}

function renderEnvTab() {
  const wrap = document.createElement('section');
  wrap.className = 'section-card';

  const currentBot = state.bots.find((b) => b.id === state.currentBotId);
  const canBotEnv = currentBot && !currentBot.isRoot;

  const toolbar = document.createElement('div');
  toolbar.className = 'env-toolbar';
  toolbar.innerHTML = `
    <div>
      <div class="section-title">🔑 环境变量与 API 密钥（.env）</div>
      <div class="section-desc">${escapeHtml(state.envData?.scopeLabel || '')} · <code>${escapeHtml(state.envData?.envPath || '')}</code></div>
    </div>
    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
      <div class="seg-group">
        <button class="seg-btn ${state.envScope === 'root' ? 'active' : ''}" data-scope="root" type="button">根目录共用 .env</button>
        ${canBotEnv ? `<button class="seg-btn ${state.envScope === state.currentBotId ? 'active' : ''}" data-scope="${escapeHtml(state.currentBotId)}" type="button">当前 Bot 专属 .env</button>` : ''}
      </div>
      <button id="toggleEnvModeBtn" class="btn btn-ghost btn-sm" type="button">${state.envRawMode ? '切换表单视图' : '切换原始文本'}</button>
    </div>
  `;

  toolbar.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const nextScope = btn.dataset.scope;
      if (nextScope === state.envScope) return;
      if (state.envDirty && !confirm('当前 .env 有未保存修改，切换将放弃改动，确认继续？')) return;
      await loadEnv(nextScope);
      renderContent();
    });
  });

  toolbar.querySelector('#toggleEnvModeBtn').addEventListener('click', () => {
    state.envRawMode = !state.envRawMode;
    renderContent();
  });

  wrap.appendChild(toolbar);

  if (state.envRawMode) {
    const box = document.createElement('div');
    box.style.padding = '16px 18px';
    const ta = document.createElement('textarea');
    ta.className = 'raw-editor';
    ta.value = state.envRawText;
    ta.placeholder = '# 每行一条 KEY=VALUE，支持 # 注释\nGEMINI_API_KEY=...\nSNOWLUMA_DIR=D:\\SnowLuma';
    ta.addEventListener('input', () => {
      state.envRawText = ta.value;
      state.envDirty = true;
      updateDirtyIndicator();
    });
    box.appendChild(ta);
    wrap.appendChild(box);
    return wrap;
  }

  const list = document.createElement('div');
  list.className = 'env-list';

  if (state.envEntries.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'field-help';
    empty.textContent = '当前 Bot 专属 .env 为空（默认自动继承根目录共用 .env）。如需为该 Bot 单独覆盖 Key，可在下方新增。';
    list.appendChild(empty);
  }

  state.envEntries.forEach((entry, idx) => {
    const row = document.createElement('div');
    row.className = `env-row${entry.enabled ? '' : ' disabled'}`;

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = entry.enabled;
    cb.title = '勾选表示启用并写入 .env，取消勾选则注释掉';
    cb.addEventListener('change', () => {
      entry.enabled = cb.checked;
      row.classList.toggle('disabled', !entry.enabled);
      state.envDirty = true;
      updateDirtyIndicator();
    });

    const keyCol = document.createElement('div');
    keyCol.className = 'env-key-col';
    keyCol.innerHTML = `
      <span class="env-key-name">${escapeHtml(entry.key)}</span>
      ${entry.comment ? `<span class="env-comment">${escapeHtml(entry.comment)}</span>` : ''}
    `;

    const valWrap = document.createElement('div');
    valWrap.className = 'env-val-wrap';
    const inp = document.createElement('input');
    const revealed = state.revealedSecrets.has(entry.key);
    inp.type = entry.isSecret && !revealed ? 'password' : 'text';
    inp.className = 'text-input';
    inp.value = entry.value || '';
    inp.placeholder = entry.placeholder || '输入环境变量值...';
    inp.autocomplete = 'off';
    inp.addEventListener('input', () => {
      entry.value = inp.value;
      if (inp.value.length > 0 && !entry.enabled) {
        entry.enabled = true;
        cb.checked = true;
        row.classList.remove('disabled');
      }
      state.envDirty = true;
      updateDirtyIndicator();
    });
    valWrap.appendChild(inp);

    if (entry.isSecret) {
      const eye = document.createElement('button');
      eye.type = 'button';
      eye.className = 'btn btn-ghost btn-sm';
      eye.textContent = revealed ? '🙈' : '👁️';
      eye.title = revealed ? '隐藏明文' : '显示明文';
      eye.addEventListener('click', () => {
        if (state.revealedSecrets.has(entry.key)) {
          state.revealedSecrets.delete(entry.key);
          inp.type = 'password';
          eye.textContent = '👁️';
        } else {
          state.revealedSecrets.add(entry.key);
          inp.type = 'text';
          eye.textContent = '🙈';
        }
      });
      valWrap.appendChild(eye);
    }

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn btn-danger btn-sm';
    delBtn.textContent = '删除';
    delBtn.addEventListener('click', () => {
      entry.remove = true;
      state.envEntries.splice(idx, 1);
      // 记录删除标记给服务端
      state.envEntries.push({ key: entry.key, remove: true, _hidden: true });
      state.envDirty = true;
      updateDirtyIndicator();
      renderContent();
    });

    if (!entry._hidden) {
      row.append(cb, keyCol, valWrap, delBtn);
      list.appendChild(row);
    }
  });

  wrap.appendChild(list);

  // 新增自定义变量栏
  const addBar = document.createElement('div');
  addBar.className = 'env-add-bar';
  addBar.innerHTML = `
    <input id="newEnvKey" class="text-input" placeholder="新变量名（如 DEEPSEEK_API_KEY）" />
    <input id="newEnvVal" class="text-input" placeholder="变量值" />
    <button id="addEnvBtn" class="btn btn-ghost" type="button">＋ 添加变量</button>
  `;
  addBar.querySelector('#addEnvBtn').addEventListener('click', () => {
    const k = addBar.querySelector('#newEnvKey').value.trim();
    const v = addBar.querySelector('#newEnvVal').value.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
      showToast('变量名只能包含字母、数字和下划线，且不能以数字开头', 'err');
      return;
    }
    const existing = state.envEntries.find((e) => e.key === k && !e._hidden);
    if (existing) {
      existing.value = v;
      existing.enabled = true;
    } else {
      state.envEntries.push({
        key: k,
        value: v,
        enabled: true,
        comment: '',
        isSecret: /(?:KEY|TOKEN|SECRET|PASSWORD|PASS|COOKIE|AUTH)/i.test(k),
      });
    }
    state.envDirty = true;
    updateDirtyIndicator();
    renderContent();
  });
  wrap.appendChild(addBar);
  return wrap;
}

function renderRawJsonTab() {
  const wrap = document.createElement('section');
  wrap.className = 'section-card';
  wrap.innerHTML = `
    <div class="section-header">
      <div>
        <div class="section-title">🧾 原始 config.json 编辑器</div>
        <div class="section-desc">完整编辑 JSON（含 _comment 注释）。保存前会自动校验 JSON 合法性并保留 .bak-ui 备份。</div>
      </div>
      <button id="formatJsonBtn" class="btn btn-ghost btn-sm" type="button">✨ 格式化 JSON</button>
    </div>
  `;
  const box = document.createElement('div');
  box.style.padding = '16px 18px';
  const ta = document.createElement('textarea');
  ta.className = 'raw-editor';
  ta.value = state.rawJsonText;
  ta.addEventListener('input', () => {
    state.rawJsonText = ta.value;
    state.rawDirty = true;
    updateDirtyIndicator();
  });
  wrap.querySelector('#formatJsonBtn').addEventListener('click', () => {
    try {
      const parsed = JSON.parse(ta.value);
      ta.value = JSON.stringify(parsed, null, 2);
      state.rawJsonText = ta.value;
      showToast('已格式化 JSON');
    } catch (e) {
      showToast(`JSON 语法有误: ${e.message}`, 'err');
    }
  });
  box.appendChild(ta);
  wrap.appendChild(box);
  return wrap;
}

function renderSearchResults(query) {
  const q = query.trim().toLowerCase();
  const allTopKeys = [
    ...new Set([
      ...Object.values(TAB_SECTIONS).flat(),
      ...Object.keys(state.config || {}),
      ...Object.keys(state.exampleConfig || {}),
    ]),
  ].filter((k) => !k.startsWith('_comment'));

  const matched = allTopKeys.filter((secKey) => {
    const meta = SECTION_META[secKey] || { title: '' };
    const hay = `${secKey} ${meta.title} ${JSON.stringify(state.config?.[secKey] ?? '')} ${JSON.stringify(state.exampleConfig?.[secKey] ?? '')}`.toLowerCase();
    return hay.includes(q);
  });

  const frag = document.createDocumentFragment();
  if (matched.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'loading-box';
    empty.textContent = `未找到包含「${query}」的配置项`;
    frag.appendChild(empty);
    return frag;
  }
  for (const secKey of matched) {
    const card = renderSectionCard(secKey);
    if (card) frag.appendChild(card);
  }
  return frag;
}

function renderPlaceholderTab(tabKey) {
  const meta = PLACEHOLDER_VIEWS[tabKey];
  const current = state.bots.find((b) => b.id === state.currentBotId);
  const botLabel = current?.botName || current?.id || '当前实例';
  const card = document.createElement('section');
  card.className = 'placeholder-card';
  card.innerHTML = `
    <div class="placeholder-head">
      <div class="placeholder-title">${meta.icon} ${escapeHtml(meta.title)}</div>
      <span class="placeholder-badge">占位模块 · 待接入</span>
    </div>
    <div class="placeholder-desc">${escapeHtml(meta.desc)}</div>
    <div class="placeholder-slot" id="${escapeHtml(meta.slotId)}" data-slot="${escapeHtml(meta.slotId)}" data-bot="${escapeHtml(state.currentBotId)}">
      <div class="placeholder-slot-icon">${meta.icon}</div>
      <div>「${escapeHtml(botLabel)}」的 ${escapeHtml(meta.title)} 面板占位区</div>
      <div class="placeholder-slot-meta">数据源：${escapeHtml(meta.source)}</div>
    </div>
  `;
  return card;
}

function renderContent() {
  const area = $('contentArea');
  area.innerHTML = '';

  if (state.searchQuery.trim() && !isPlaceholderTab() && state.currentTab !== 'env' && state.currentTab !== 'raw') {
    area.appendChild(renderSearchResults(state.searchQuery));
    return;
  }

  if (isPlaceholderTab()) {
    area.appendChild(renderPlaceholderTab(state.currentTab));
    return;
  }

  if (state.currentTab === 'env') {
    area.appendChild(renderEnvTab());
    return;
  }
  if (state.currentTab === 'raw') {
    area.appendChild(renderRawJsonTab());
    return;
  }

  const sections = TAB_SECTIONS[state.currentTab] || [];
  // 在「媒体与工具」末尾附带任何未归类的扩展顶级分区，保证永不漏项
  const extraKeys =
    state.currentTab === 'media'
      ? Object.keys(state.config || {}).filter(
          (k) => !k.startsWith('_comment') && !Object.values(TAB_SECTIONS).flat().includes(k)
        )
      : [];

  for (const secKey of [...sections, ...extraKeys]) {
    const card = renderSectionCard(secKey);
    if (card) area.appendChild(card);
  }
}

async function saveCurrent() {
  try {
    if (state.currentTab === 'env') {
      const payload = state.envRawMode
        ? { rawMode: true, rawText: state.envRawText }
        : { rawMode: false, items: state.envEntries };
      const res = await api(`/api/env?scope=${encodeURIComponent(state.envScope)}`, {
        method: 'POST',
        body: payload,
      });
      state.envEntries = deepClone(res.entries || []);
      state.envRawText = res.rawText || '';
      state.envDirty = false;
      updateDirtyIndicator();
      renderContent();
      showToast(`已安全保存 .env（自动留 .bak-ui 备份）`);
      return;
    }

    let configToSave = state.config;
    let rawMode = false;
    if (state.currentTab === 'raw') {
      try {
        configToSave = JSON.parse(state.rawJsonText);
      } catch (e) {
        showToast(`JSON 语法错误，无法保存: ${e.message}`, 'err');
        return;
      }
      rawMode = true;
    }

    const res = await api(`/api/config?bot=${encodeURIComponent(state.currentBotId)}`, {
      method: 'POST',
      body: { config: configToSave, rawMode },
    });
    state.config = res.config;
    state.originalConfigStr = JSON.stringify(state.config);
    state.rawJsonText = JSON.stringify(state.config, null, 2);
    state.rawDirty = false;
    updateDirtyIndicator();
    renderContent();
    showToast('已保存 config.json（保留全部注释并已备份 .bak-ui）');
  } catch (err) {
    showToast(`保存失败: ${err.message}`, 'err');
  }
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function init() {
  if (localStorage.getItem('soul_ui_theme') === 'light') {
    document.body.classList.add('light');
  }

  $('themeBtn').addEventListener('click', () => {
    const isLight = document.body.classList.toggle('light');
    localStorage.setItem('soul_ui_theme', isLight ? 'light' : 'dark');
  });

  $('botTrigger').addEventListener('click', (e) => {
    e.stopPropagation();
    const dd = $('botDropdown');
    const menu = $('botMenu');
    const willOpen = menu.classList.contains('hidden');
    dd.classList.toggle('open', willOpen);
    menu.classList.toggle('hidden', !willOpen);
    $('botTrigger').setAttribute('aria-expanded', String(willOpen));
  });

  document.addEventListener('click', (e) => {
    if (!$('botDropdown').contains(e.target)) {
      closeBotDropdown();
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeBotDropdown();
  });

  $('navList').querySelectorAll('.nav-group-toggle').forEach((toggleBtn) => {
    toggleBtn.addEventListener('click', () => {
      const grp = toggleBtn.closest('.nav-group');
      const isOpen = grp.classList.toggle('open');
      toggleBtn.setAttribute('aria-expanded', String(isOpen));
    });
  });

  $('navList').querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const nextTab = btn.dataset.tab;
      if (nextTab === state.currentTab) return;
      $('navList').querySelectorAll('.nav-item').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.currentTab = nextTab;
      if (nextTab === 'env') {
        await loadEnv(state.envScope || 'root');
      } else if (nextTab === 'raw' && !state.rawDirty) {
        state.rawJsonText = JSON.stringify(state.config, null, 2);
      }
      updateDirtyIndicator();
      renderContent();
    });
  });

  $('searchInput').addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    $('clearSearchBtn').classList.toggle('hidden', !state.searchQuery);
    if (isPlaceholderTab() || state.currentTab === 'env' || state.currentTab === 'raw') {
      state.currentTab = 'connect';
      const settingsGrp = $('navList').querySelector('[data-group="settings"]');
      settingsGrp?.classList.add('open');
      $('navList').querySelectorAll('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.tab === 'connect'));
      updateDirtyIndicator();
    }
    renderContent();
  });

  $('clearSearchBtn').addEventListener('click', () => {
    state.searchQuery = '';
    $('searchInput').value = '';
    $('clearSearchBtn').classList.add('hidden');
    renderContent();
  });

  $('saveBtn').addEventListener('click', saveCurrent);
  $('discardBtn').addEventListener('click', async () => {
    if (state.currentTab === 'env') {
      await loadEnv(state.envScope);
    } else {
      await loadConfigForCurrentBot();
    }
    renderContent();
    showToast('已恢复到磁盘上的最新内容');
  });

  $('probeBtn').addEventListener('click', async () => {
    const pill = $('probeStatus');
    pill.className = 'status-pill status-idle';
    pill.textContent = '探测中...';
    try {
      const res = await api(`/api/probe?bot=${encodeURIComponent(state.currentBotId)}`, {
        method: 'POST',
        body: {
          httpUrl: state.config?.snowluma?.httpUrl || '',
          accessToken: state.config?.snowluma?.accessToken || '',
        },
      });
      if (res.online) {
        pill.className = 'status-pill status-ok';
        pill.textContent = `在线 · ${res.nickname || res.userId}`;
        pill.title = `${res.httpUrl} (${res.userId})`;
      } else {
        pill.className = 'status-pill status-off';
        pill.textContent = '未连接';
        pill.title = res.httpUrl;
      }
    } catch (err) {
      pill.className = 'status-pill status-off';
      pill.textContent = '探测失败';
      showToast(err.message, 'err');
    }
  });

  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      if (!isPlaceholderTab()) saveCurrent();
    }
  });

  try {
    await loadBots();
    await loadConfigForCurrentBot();
    renderContent();
  } catch (err) {
    $('contentArea').innerHTML = `<div class="loading-box" style="color:var(--danger)">加载失败：${escapeHtml(err.message)}</div>`;
  }
}

init();
