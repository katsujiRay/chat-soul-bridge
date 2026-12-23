// 捕获 URL 中的一次性会话令牌并立刻从地址栏抹去（防截图泄露）
const urlParams = new URLSearchParams(window.location.search);
const tokenFromUrl = urlParams.get('token');
if (tokenFromUrl) {
  sessionStorage.setItem('soul_ui_token', tokenFromUrl);
  window.history.replaceState({}, document.title, window.location.pathname);
}
const UI_TOKEN = sessionStorage.getItem('soul_ui_token') || '';

const DATA_VIEW_META = {
  'view:emotion': { searchPlaceholder: '当前页为心情/好感度视图...' },
  'view:diary': { searchPlaceholder: '按日期或摘要关键词筛选日记...' },
  'view:todos': { searchPlaceholder: '筛选待办内容或到期时间...' },
  'view:long-memory': { searchPlaceholder: '按标题或正文筛选长期小本本...' },
  'view:summaries': { searchPlaceholder: '按会话号或摘要正文筛选总结...' },
  'view:timeline': { searchPlaceholder: '按时间、来源或事件筛选时间线...' },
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
  // 6 个数据视图缓存状态
  viewLoading: false,
  viewError: '',
  emotionData: null,
  diaryList: [],
  diaryDir: '',
  diarySelectedDay: '',
  diaryContent: '',
  diaryDraft: '',
  diaryEditing: false,
  diaryExisted: false,
  todosData: null,
  todoEditingId: null,
  memoryData: null,
  memoryEditingKey: null,
  summariesData: null,
  timelineData: null,
  timelineEditingIdx: null,
  probeSeq: 0,
  lastProbeAt: 0,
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

function isDataViewTab(tab = state.currentTab) {
  return Boolean(DATA_VIEW_META[tab]);
}

function updateSearchPlaceholder() {
  const input = $('searchInput');
  if (!input) return;
  if (isDataViewTab()) {
    input.placeholder = DATA_VIEW_META[state.currentTab].searchPlaceholder;
  } else {
    input.placeholder = '搜索任意配置项（如：延时、总结、端口、闪回、印象、model）...';
  }
}

function updateDirtyIndicator() {
  const inDataView = isDataViewTab();
  $('saveBtn').classList.toggle('hidden', inDataView);
  if (inDataView) {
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
      state.diarySelectedDay = '';
      state.diaryEditing = false;
      state.todoEditingId = null;
      state.memoryEditingKey = null;
      state.timelineEditingIdx = null;
      renderBotDropdown();
      await loadConfigForCurrentBot();
      if (state.currentTab === 'env') {
        const target = state.bots.find((x) => x.id === state.currentBotId);
        await loadEnv(target && !target.isRoot ? state.currentBotId : 'root');
      } else if (isDataViewTab()) {
        await loadDataView(state.currentTab);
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

async function runAutoProbe({ silent = true } = {}) {
  const pill = $('probeStatus');
  const btn = $('probeBtn');
  if (!pill || !state.currentBotId) return;
  const seq = ++state.probeSeq;
  const botId = state.currentBotId;
  if (!silent || pill.classList.contains('status-idle')) {
    pill.className = 'status-pill status-idle';
    pill.textContent = 'SnowLuma 探测中...';
  }
  btn?.classList.add('spinning');
  try {
    const res = await api(`/api/probe?bot=${encodeURIComponent(botId)}`, {
      method: 'POST',
      body: {
        httpUrl: state.config?.snowluma?.httpUrl || '',
        accessToken: state.config?.snowluma?.accessToken || '',
      },
    });
    if (seq !== state.probeSeq) return;
    state.lastProbeAt = Date.now();
    if (res.online) {
      pill.className = 'status-pill status-ok';
      pill.textContent = `在线 · ${res.nickname || res.userId}`;
      pill.title = `SnowLuma 在线：${res.httpUrl} (${res.userId})`;
    } else {
      pill.className = 'status-pill status-off';
      pill.textContent = 'SnowLuma 未连接';
      pill.title = `未能连接：${res.httpUrl || '未配置 httpUrl'}`;
    }
  } catch (err) {
    if (seq !== state.probeSeq) return;
    pill.className = 'status-pill status-off';
    pill.textContent = 'SnowLuma 探测失败';
    pill.title = err.message || '探测异常';
    if (!silent) showToast(err.message, 'err');
  } finally {
    if (seq === state.probeSeq) {
      btn?.classList.remove('spinning');
    }
  }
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
  $('probeStatus').textContent = 'SnowLuma 探测中...';
  updateDirtyIndicator();
  // 自动异步探测当前实例的 SnowLuma 在线状态
  runAutoProbe({ silent: true });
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

function formatLocalDay(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function formatLocalHm(msOrDate = new Date()) {
  const d = msOrDate instanceof Date ? msOrDate : new Date(Number(msOrDate) || Date.now());
  if (Number.isNaN(d.getTime())) return '--:--';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function formatLocalDateTime(ms) {
  const n = Number(ms || 0);
  if (!n) return '';
  const d = new Date(n);
  if (Number.isNaN(d.getTime())) return '';
  return `${formatLocalDay(d)} ${formatLocalHm(d)}`;
}

function formatWeekdayZh(dayStr) {
  const m = String(dayStr || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return '';
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getDay()] || '';
}

function renderSafeMarkdown(mdText) {
  const lines = String(mdText || '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let inList = false;
  const closeList = () => {
    if (inList) {
      out.push('</ul>');
      inList = false;
    }
  };
  const inline = (s) =>
    escapeHtml(s)
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/`([^`]+)`/g, '<code>$1</code>');

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!line.trim()) {
      closeList();
      continue;
    }
    if (line.startsWith('### ')) {
      closeList();
      out.push(`<h3>${inline(line.slice(4))}</h3>`);
    } else if (line.startsWith('## ')) {
      closeList();
      out.push(`<h2>${inline(line.slice(3))}</h2>`);
    } else if (line.startsWith('# ')) {
      closeList();
      out.push(`<h1>${inline(line.slice(2))}</h1>`);
    } else if (line.startsWith('> ')) {
      closeList();
      out.push(`<blockquote>${inline(line.slice(2))}</blockquote>`);
    } else if (/^[-*]\s+/.test(line)) {
      if (!inList) {
        out.push('<ul>');
        inList = true;
      }
      out.push(`<li>${inline(line.replace(/^[-*]\s+/, ''))}</li>`);
    } else {
      closeList();
      out.push(`<p>${inline(line)}</p>`);
    }
  }
  closeList();
  return out.join('\n') || '<p style="color:var(--text-muted)">（这篇日记目前是空的）</p>';
}

function getCurrentBotName() {
  const cur = state.bots.find((b) => b.id === state.currentBotId);
  return cur?.botName || (cur?.isRoot ? '根目录默认实例' : cur?.id || '当前实例');
}

async function loadDiaryDay(day, { edit = false } = {}) {
  state.diarySelectedDay = day;
  state.diaryEditing = edit;
  const res = await api(`/api/diary?bot=${encodeURIComponent(state.currentBotId)}&day=${encodeURIComponent(day)}`);
  state.diaryExisted = Boolean(res.existed);
  state.diaryContent = res.content || '';
  if (!res.existed && edit) {
    const wk = formatWeekdayZh(day);
    state.diaryDraft = `# ${day}${wk ? ` ${wk}` : ''}\n\n`;
  } else {
    state.diaryDraft = state.diaryContent;
  }
}

async function loadDataView(tabKey) {
  state.viewLoading = true;
  state.viewError = '';
  const botQ = `bot=${encodeURIComponent(state.currentBotId)}`;
  try {
    if (tabKey === 'view:emotion') {
      state.emotionData = await api(`/api/emotion?${botQ}`);
    } else if (tabKey === 'view:diary') {
      const listRes = await api(`/api/diaries?${botQ}`);
      state.diaryDir = listRes.diaryDir || '';
      state.diaryList = listRes.days || [];
      const validSelected = state.diarySelectedDay && state.diaryList.some((d) => d.day === state.diarySelectedDay);
      const pickDay = validSelected ? state.diarySelectedDay : state.diaryList[0]?.day || '';
      if (pickDay) {
        await loadDiaryDay(pickDay, { edit: false });
      } else {
        state.diarySelectedDay = '';
        state.diaryContent = '';
        state.diaryDraft = '';
        state.diaryExisted = false;
        state.diaryEditing = false;
      }
    } else if (tabKey === 'view:todos') {
      state.todosData = await api(`/api/todos?${botQ}`);
    } else if (tabKey === 'view:long-memory') {
      state.memoryData = await api(`/api/memory?${botQ}`);
    } else if (tabKey === 'view:summaries') {
      state.summariesData = await api(`/api/summaries?${botQ}`);
    } else if (tabKey === 'view:timeline') {
      state.timelineData = await api(`/api/timeline?${botQ}`);
    }
  } catch (err) {
    state.viewError = err.message || String(err);
  } finally {
    state.viewLoading = false;
  }
}

async function refreshCurrentDataView() {
  await loadDataView(state.currentTab);
  renderContent();
}

function renderEmotionView() {
  const frag = document.createDocumentFragment();
  const payload = state.emotionData || {};
  const data = payload.data || {};
  const aff = data.affection || { score: 50, history: [] };
  const mood = data.mood || { value: 0, reason: '', history: [] };
  const affScore = Math.max(0, Math.min(100, Number(aff.score ?? 50)));
  const moodVal = Math.max(-100, Math.min(100, Number(mood.value ?? 0)));

  const header = document.createElement('section');
  header.className = 'view-header-card';
  header.innerHTML = `
    <div class="view-header-left">
      <div class="view-title">💖 心情 / 好感度 <span class="pill pill-accent">${escapeHtml(getCurrentBotName())}</span></div>
      <div class="view-sub">
        <span>数据源：<code>${escapeHtml(payload.filePath || 'state/emotion.json')}</code></span>
        ${payload.existed === false ? '<span class="pill pill-warn">尚未生成，调整后将自动创建</span>' : ''}
      </div>
    </div>
    <div class="view-actions">
      <button id="refreshEmotionBtn" class="btn btn-ghost btn-sm" type="button">🔄 刷新</button>
    </div>
  `;
  header.querySelector('#refreshEmotionBtn').addEventListener('click', refreshCurrentDataView);
  frag.appendChild(header);

  // 顶部双指标卡片
  const topGrid = document.createElement('div');
  topGrid.className = 'data-grid-2';

  // 好感度卡
  const affCard = document.createElement('section');
  affCard.className = 'stat-card';
  affCard.innerHTML = `
    <div class="stat-top">
      <div>
        <div class="mini-label">对主人的好感度</div>
        <div class="stat-value-row">
          <span class="stat-big">${escapeHtml(String(affScore))}</span>
          <span class="stat-max">/ 100</span>
        </div>
      </div>
      <span class="pill pill-pink">${escapeHtml(payload.affectionTier || '普通')}</span>
    </div>
    <div class="meter-track"><div class="meter-fill-affection" style="width:${affScore}%"></div></div>
    <div class="view-sub">
      <span class="pill">今日互动增益：${escapeHtml(String(aff.dailyGain ?? 0))}</span>
      <span class="pill">今日被动计数：${escapeHtml(String(aff.passiveCount ?? 0))}</span>
    </div>
    <div class="stat-adjust-form">
      <div class="mini-label">手动微调好感度</div>
      <div class="stat-adjust-row">
        <input id="affRange" type="range" min="0" max="100" step="1" value="${affScore}" />
        <input id="affNum" type="number" class="num-input" min="0" max="100" step="0.5" value="${affScore}" />
      </div>
      <div class="stat-adjust-row">
        <input id="affReason" type="text" class="text-input" placeholder="变动备注（如：通过面板手动调整）" />
        <button id="saveAffBtn" type="button" class="btn btn-primary btn-sm">应用</button>
      </div>
    </div>
  `;
  const affRange = affCard.querySelector('#affRange');
  const affNum = affCard.querySelector('#affNum');
  affRange.addEventListener('input', () => { affNum.value = affRange.value; });
  affNum.addEventListener('input', () => {
    const n = Number(affNum.value);
    if (Number.isFinite(n)) affRange.value = String(Math.max(0, Math.min(100, n)));
  });
  affCard.querySelector('#saveAffBtn').addEventListener('click', async () => {
    try {
      const nextScore = Number(affNum.value);
      const reason = affCard.querySelector('#affReason').value.trim();
      state.emotionData = await api(`/api/emotion?bot=${encodeURIComponent(state.currentBotId)}`, {
        method: 'POST',
        body: { affectionScore: nextScore, affectionReason: reason || undefined },
      });
      renderContent();
      showToast(`好感度已更新为 ${state.emotionData.data?.affection?.score}`);
    } catch (err) {
      showToast(`更新好感度失败: ${err.message}`, 'err');
    }
  });
  topGrid.appendChild(affCard);

  // 心情卡
  const moodCard = document.createElement('section');
  moodCard.className = 'stat-card';
  const moodPct = Math.abs(moodVal) / 2;
  const moodLeft = moodVal >= 0 ? 50 : 50 - moodPct;
  const moodSign = moodVal > 0 ? `+${moodVal}` : String(moodVal);
  const moodPillCls = moodVal >= 20 ? 'pill-ok' : moodVal <= -20 ? 'pill-danger' : 'pill-accent';
  moodCard.innerHTML = `
    <div class="stat-top">
      <div>
        <div class="mini-label">当前即时心情</div>
        <div class="stat-value-row">
          <span class="stat-big">${escapeHtml(moodSign)}</span>
          <span class="stat-max">-100 ~ +100</span>
        </div>
      </div>
      <span class="pill ${moodPillCls}">${escapeHtml(payload.moodTier || '平静')}</span>
    </div>
    <div class="meter-bipolar">
      <div class="meter-center-tick"></div>
      <div class="meter-bipolar-fill ${moodVal >= 0 ? 'pos' : 'neg'}" style="left:${moodLeft}%;width:${moodPct}%"></div>
    </div>
    <div class="stat-quote">
      <div>${escapeHtml(mood.reason || '暂无心情备注')}</div>
      ${mood.updatedAt ? `<div class="history-time" style="margin-top:4px">更新于 ${escapeHtml(formatLocalDateTime(mood.updatedAt))}</div>` : ''}
    </div>
    <div class="stat-adjust-form">
      <div class="mini-label">手动微调心情</div>
      <div class="stat-adjust-row">
        <input id="moodRange" type="range" min="-100" max="100" step="1" value="${moodVal}" />
        <input id="moodNum" type="number" class="num-input" min="-100" max="100" step="1" value="${moodVal}" />
      </div>
      <div class="stat-adjust-row">
        <input id="moodReason" type="text" class="text-input" placeholder="心情原因（可选）" value="${escapeHtml(mood.reason || '')}" />
        <button id="saveMoodBtn" type="button" class="btn btn-primary btn-sm">应用</button>
      </div>
    </div>
  `;
  const moodRange = moodCard.querySelector('#moodRange');
  const moodNum = moodCard.querySelector('#moodNum');
  moodRange.addEventListener('input', () => { moodNum.value = moodRange.value; });
  moodNum.addEventListener('input', () => {
    const n = Number(moodNum.value);
    if (Number.isFinite(n)) moodRange.value = String(Math.max(-100, Math.min(100, n)));
  });
  moodCard.querySelector('#saveMoodBtn').addEventListener('click', async () => {
    try {
      const nextMood = Number(moodNum.value);
      const reason = moodCard.querySelector('#moodReason').value.trim();
      state.emotionData = await api(`/api/emotion?bot=${encodeURIComponent(state.currentBotId)}`, {
        method: 'POST',
        body: { moodValue: nextMood, moodReason: reason },
      });
      renderContent();
      showToast(`心情值已更新为 ${state.emotionData.data?.mood?.value}`);
    } catch (err) {
      showToast(`更新心情失败: ${err.message}`, 'err');
    }
  });
  topGrid.appendChild(moodCard);
  frag.appendChild(topGrid);

  // 底部双历史轨迹
  const histGrid = document.createElement('div');
  histGrid.className = 'data-grid-2';

  const makeHistoryCard = (title, rows, isAffection) => {
    const card = document.createElement('section');
    card.className = 'section-card';
    card.innerHTML = `<div class="section-header"><div class="section-title">${title} <span class="pill">${rows.length} 条</span></div></div>`;
    const list = document.createElement('div');
    list.className = 'history-list';
    if (!rows.length) {
      list.innerHTML = '<div class="empty-state">暂无变动记录</div>';
    } else {
      [...rows].reverse().forEach((item) => {
        const d = Number(item.delta || 0);
        const deltaStr = d > 0 ? `+${d}` : String(d);
        const deltaCls = d > 0 ? 'pill-ok' : d < 0 ? 'pill-danger' : '';
        const val = isAffection ? item.score : item.value;
        const row = document.createElement('div');
        row.className = 'history-item';
        row.innerHTML = `
          <div class="history-left">
            <div class="history-reason">${escapeHtml(item.reason || '日常波动')}</div>
            <div class="history-time">${escapeHtml(item.time || '')}${item.type ? ` · ${escapeHtml(item.type)}` : ''}</div>
          </div>
          <div class="history-right">
            <span class="pill ${deltaCls}">${escapeHtml(deltaStr)}</span>
            ${val !== undefined ? `<span class="pill">→ ${escapeHtml(String(val))}</span>` : ''}
          </div>
        `;
        list.appendChild(row);
      });
    }
    card.appendChild(list);
    return card;
  };

  histGrid.appendChild(makeHistoryCard('💗 好感度变化轨迹', Array.isArray(aff.history) ? aff.history : [], true));
  histGrid.appendChild(makeHistoryCard('🌤️ 心情波动轨迹', Array.isArray(mood.history) ? mood.history : [], false));
  frag.appendChild(histGrid);
  return frag;
}

async function saveCurrentDiary() {
  if (!state.diarySelectedDay) return;
  try {
    const res = await api(`/api/diary?bot=${encodeURIComponent(state.currentBotId)}`, {
      method: 'POST',
      body: { day: state.diarySelectedDay, content: state.diaryDraft },
    });
    state.diaryList = res.days || state.diaryList;
    state.diaryContent = state.diaryDraft;
    state.diaryExisted = true;
    state.diaryEditing = false;
    renderContent();
    showToast(`已保存 ${state.diarySelectedDay} 的日记（自动留 .bak-ui 备份）`);
  } catch (err) {
    showToast(`保存日记失败: ${err.message}`, 'err');
  }
}

function renderDiaryView() {
  const frag = document.createDocumentFragment();
  const q = state.searchQuery.trim().toLowerCase();
  const filteredDays = q
    ? state.diaryList.filter((d) => `${d.day} ${d.preview}`.toLowerCase().includes(q))
    : state.diaryList;

  const header = document.createElement('section');
  header.className = 'view-header-card';
  header.innerHTML = `
    <div class="view-header-left">
      <div class="view-title">📔 小本本 · 日记 <span class="pill pill-accent">${escapeHtml(getCurrentBotName())}</span></div>
      <div class="view-sub"><span>共 ${state.diaryList.length} 篇</span><span>目录：<code>${escapeHtml(state.diaryDir || 'tools/Diary')}</code></span></div>
    </div>
    <div class="view-actions">
      <input id="diaryCustomDate" type="date" class="text-input" style="width:150px;padding:5px 8px" value="${escapeHtml(state.diarySelectedDay || formatLocalDay())}" />
      <button id="openCustomDayBtn" class="btn btn-ghost btn-sm" type="button">打开/新建该日</button>
      <button id="newTodayDiaryBtn" class="btn btn-primary btn-sm" type="button">＋ 新建今日日记</button>
      <button id="refreshDiaryBtn" class="btn btn-ghost btn-sm" type="button">🔄 刷新</button>
    </div>
  `;
  header.querySelector('#refreshDiaryBtn').addEventListener('click', refreshCurrentDataView);
  header.querySelector('#newTodayDiaryBtn').addEventListener('click', async () => {
    const today = formatLocalDay();
    await loadDiaryDay(today, { edit: true });
    renderContent();
  });
  header.querySelector('#openCustomDayBtn').addEventListener('click', async () => {
    const day = header.querySelector('#diaryCustomDate').value.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
      showToast('请选择有效日期', 'err');
      return;
    }
    await loadDiaryDay(day, { edit: !state.diaryList.some((d) => d.day === day) });
    renderContent();
  });
  frag.appendChild(header);

  const layout = document.createElement('div');
  layout.className = 'diary-layout';

  // 左栏日期列表
  const sideCard = document.createElement('aside');
  sideCard.className = 'diary-sidebar-card';
  sideCard.innerHTML = `<div class="section-header"><div class="section-title">📅 日期归档 <span class="pill">${filteredDays.length}</span></div></div>`;
  const dayList = document.createElement('div');
  dayList.className = 'diary-day-list';
  if (!filteredDays.length) {
    dayList.innerHTML = `<div class="empty-state">${q ? '没有匹配的日记' : '还没有写过日记，点上方「新建今日日记」吧'}</div>`;
  } else {
    for (const d of filteredDays) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `diary-day-item${d.day === state.diarySelectedDay ? ' active' : ''}`;
      btn.innerHTML = `
        <div class="diary-day-date">
          <span>${escapeHtml(d.day)}</span>
          <span class="field-code">${escapeHtml(formatWeekdayZh(d.day))}</span>
        </div>
        <div class="diary-day-preview">${escapeHtml(d.preview || '（空白日记）')}</div>
      `;
      btn.addEventListener('click', async () => {
        await loadDiaryDay(d.day, { edit: false });
        renderContent();
      });
      dayList.appendChild(btn);
    }
  }
  sideCard.appendChild(dayList);
  layout.appendChild(sideCard);

  // 右栏正文 / 编辑器
  const mainCard = document.createElement('section');
  mainCard.className = 'diary-main-card';
  if (!state.diarySelectedDay) {
    mainCard.innerHTML = `
      <div class="empty-state" style="margin:auto">
        <div class="empty-state-icon">📔</div>
        <div>请从左侧选择一篇日记，或点击右上角「新建今日日记」开始记录</div>
      </div>
    `;
  } else {
    const wk = formatWeekdayZh(state.diarySelectedDay);
    const head = document.createElement('div');
    head.className = 'section-header';
    head.innerHTML = `
      <div>
        <div class="section-title">
          ${escapeHtml(state.diarySelectedDay)} ${wk ? `<span class="pill">${escapeHtml(wk)}</span>` : ''}
          ${!state.diaryExisted ? '<span class="pill pill-warn">未保存新日记</span>' : ''}
        </div>
      </div>
      <div class="view-actions">
        ${
          state.diaryEditing
            ? `<button id="cancelDiaryEditBtn" class="btn btn-ghost btn-sm" type="button">取消</button>
               <button id="saveDiaryBtn" class="btn btn-primary btn-sm" type="button">💾 保存日记 (Ctrl+S)</button>`
            : `<button id="editDiaryBtn" class="btn btn-primary btn-sm" type="button">✏️ 编辑</button>`
        }
        ${state.diaryExisted ? '<button id="delDiaryBtn" class="btn btn-danger btn-sm" type="button">🗑️ 删除</button>' : ''}
      </div>
    `;
    head.querySelector('#editDiaryBtn')?.addEventListener('click', () => {
      state.diaryDraft = state.diaryContent;
      state.diaryEditing = true;
      renderContent();
    });
    head.querySelector('#cancelDiaryEditBtn')?.addEventListener('click', () => {
      state.diaryDraft = state.diaryContent;
      state.diaryEditing = false;
      renderContent();
    });
    head.querySelector('#saveDiaryBtn')?.addEventListener('click', saveCurrentDiary);
    head.querySelector('#delDiaryBtn')?.addEventListener('click', async () => {
      if (!confirm(`确定删除 ${state.diarySelectedDay} 的日记吗？（磁盘会保留 .bak-ui 备份）`)) return;
      try {
        const res = await api(`/api/diary?bot=${encodeURIComponent(state.currentBotId)}`, {
          method: 'POST',
          body: { day: state.diarySelectedDay, delete: true },
        });
        state.diaryList = res.days || [];
        const nextDay = state.diaryList[0]?.day || '';
        if (nextDay) {
          await loadDiaryDay(nextDay, { edit: false });
        } else {
          state.diarySelectedDay = '';
          state.diaryContent = '';
          state.diaryDraft = '';
          state.diaryExisted = false;
          state.diaryEditing = false;
        }
        renderContent();
        showToast('已删除日记');
      } catch (err) {
        showToast(`删除失败: ${err.message}`, 'err');
      }
    });
    mainCard.appendChild(head);

    const body = document.createElement('div');
    body.className = 'diary-body';
    if (state.diaryEditing) {
      const ta = document.createElement('textarea');
      ta.className = 'diary-editor';
      ta.value = state.diaryDraft;
      ta.placeholder = '支持 Markdown 标题（# / ##）、引用（>）与列表（-）...';
      ta.addEventListener('input', () => {
        state.diaryDraft = ta.value;
      });
      body.appendChild(ta);
    } else {
      const md = document.createElement('div');
      md.className = 'diary-markdown';
      md.innerHTML = renderSafeMarkdown(state.diaryContent);
      body.appendChild(md);
    }
    mainCard.appendChild(body);
  }
  layout.appendChild(mainCard);
  frag.appendChild(layout);
  return frag;
}

function renderTodosView() {
  const frag = document.createDocumentFragment();
  const payload = state.todosData || { items: [] };
  const allItems = Array.isArray(payload.items) ? payload.items : [];
  const q = state.searchQuery.trim().toLowerCase();
  const items = (q ? allItems.filter((it) => `${it.content} ${it.dueAt || ''}`.toLowerCase().includes(q)) : [...allItems]).sort(
    (a, b) => (Number(a.dueAtMs || 9e15) - Number(b.dueAtMs || 9e15)) || (Number(b.createdAtMs || 0) - Number(a.createdAtMs || 0))
  );

  const header = document.createElement('section');
  header.className = 'view-header-card';
  header.innerHTML = `
    <div class="view-header-left">
      <div class="view-title">📌 小本本 · 待办 <span class="pill pill-accent">${escapeHtml(getCurrentBotName())}</span></div>
      <div class="view-sub"><span>共 ${allItems.length} 条未完成</span><span>数据源：<code>${escapeHtml(payload.filePath || 'state/todos.json')}</code></span></div>
    </div>
    <div class="view-actions">
      <button id="refreshTodosBtn" class="btn btn-ghost btn-sm" type="button">🔄 刷新</button>
    </div>
  `;
  header.querySelector('#refreshTodosBtn').addEventListener('click', refreshCurrentDataView);
  frag.appendChild(header);

  const card = document.createElement('section');
  card.className = 'section-card';

  const addBar = document.createElement('div');
  addBar.className = 'quick-add-bar';
  addBar.innerHTML = `
    <input id="newTodoContent" class="text-input grow" placeholder="输入新的待办事项（如：明早提醒喝水、买猫粮）..." />
    <input id="newTodoDue" class="text-input due-input" placeholder="可选到期时间：+30m / 明天 09:00" />
    <button id="addTodoBtn" class="btn btn-primary btn-sm" type="button">＋ 添加待办</button>
  `;
  const submitAdd = async () => {
    const content = addBar.querySelector('#newTodoContent').value.trim();
    const dueAt = addBar.querySelector('#newTodoDue').value.trim();
    if (!content) {
      showToast('请填写待办内容', 'err');
      return;
    }
    try {
      state.todosData = await api(`/api/todos?bot=${encodeURIComponent(state.currentBotId)}`, {
        method: 'POST',
        body: { action: 'add', content, dueAt },
      });
      renderContent();
      showToast('已添加待办小纸条');
    } catch (err) {
      showToast(err.message, 'err');
    }
  };
  addBar.querySelector('#addTodoBtn').addEventListener('click', submitAdd);
  addBar.querySelector('#newTodoContent').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submitAdd();
  });
  addBar.querySelector('#newTodoDue').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submitAdd();
  });
  card.appendChild(addBar);

  const list = document.createElement('div');
  list.className = 'todo-list';
  if (!items.length) {
    list.innerHTML = `<div class="empty-state"><div class="empty-state-icon">✨</div><div>${q ? '没有匹配的待办事项' : '当前没有待办小纸条，轻松惬意~'}</div></div>`;
  } else {
    const now = Date.now();
    for (const it of items) {
      const row = document.createElement('div');
      row.className = 'todo-item';
      const isEditing = state.todoEditingId === it.id;
      if (isEditing) {
        row.innerHTML = `
          <div class="todo-main" style="flex-direction:row;flex-wrap:wrap;gap:8px;align-items:center">
            <input class="text-input edit-todo-content" style="flex:1;min-width:200px" value="${escapeHtml(it.content)}" />
            <input class="text-input edit-todo-due" style="width:210px" placeholder="到期时间（留空清除）" value="${escapeHtml(it.dueAt || '')}" />
          </div>
          <div class="todo-actions">
            <button class="btn btn-primary btn-sm save-todo-btn" type="button">保存</button>
            <button class="btn btn-ghost btn-sm cancel-todo-btn" type="button">取消</button>
          </div>
        `;
        row.querySelector('.cancel-todo-btn').addEventListener('click', () => {
          state.todoEditingId = null;
          renderContent();
        });
        row.querySelector('.save-todo-btn').addEventListener('click', async () => {
          const content = row.querySelector('.edit-todo-content').value.trim();
          const dueAt = row.querySelector('.edit-todo-due').value.trim();
          try {
            state.todosData = await api(`/api/todos?bot=${encodeURIComponent(state.currentBotId)}`, {
              method: 'POST',
              body: { action: 'update', id: it.id, content, dueAt },
            });
            state.todoEditingId = null;
            renderContent();
            showToast('待办已更新');
          } catch (err) {
            showToast(err.message, 'err');
          }
        });
      } else {
        const overdue = Number(it.dueAtMs || 0) > 0 && Number(it.dueAtMs) < now;
        const duePill = it.dueAt
          ? `<span class="pill ${overdue ? 'pill-danger' : 'pill-accent'}">${overdue ? '⏰ 已逾期 · ' : '⏰ '}${escapeHtml(it.dueAt)}</span>`
          : '<span class="pill">无固定期限</span>';
        row.innerHTML = `
          <div class="todo-main">
            <div class="todo-content">${escapeHtml(it.content)}</div>
            <div class="todo-meta">
              ${duePill}
              <span>#${escapeHtml(String(it.id))}</span>
              ${it.createdAt ? `<span>创建于 ${escapeHtml(it.createdAt)}</span>` : ''}
            </div>
          </div>
          <div class="todo-actions">
            <button class="btn btn-ghost btn-sm edit-todo-btn" type="button">编辑</button>
            <button class="btn btn-primary btn-sm done-todo-btn" type="button">✓ 完成</button>
          </div>
        `;
        row.querySelector('.edit-todo-btn').addEventListener('click', () => {
          state.todoEditingId = it.id;
          renderContent();
        });
        row.querySelector('.done-todo-btn').addEventListener('click', async () => {
          try {
            state.todosData = await api(`/api/todos?bot=${encodeURIComponent(state.currentBotId)}`, {
              method: 'POST',
              body: { action: 'delete', id: it.id },
            });
            renderContent();
            showToast(`已完成待办：${it.content}`);
          } catch (err) {
            showToast(err.message, 'err');
          }
        });
      }
      list.appendChild(row);
    }
  }
  card.appendChild(list);
  frag.appendChild(card);
  return frag;
}

function renderLongMemoryView() {
  const frag = document.createDocumentFragment();
  const payload = state.memoryData || { items: [] };
  const allItems = Array.isArray(payload.items) ? payload.items : [];
  const q = state.searchQuery.trim().toLowerCase();
  const items = q
    ? allItems.filter((it) => `${it.key} ${it.value}`.toLowerCase().includes(q))
    : allItems;

  const header = document.createElement('section');
  header.className = 'view-header-card';
  header.innerHTML = `
    <div class="view-header-left">
      <div class="view-title">🗂️ 小本本 · 长期小本本 <span class="pill pill-accent">${escapeHtml(getCurrentBotName())}</span></div>
      <div class="view-sub"><span>共 ${allItems.length} 条长期记忆</span><span>数据源：<code>${escapeHtml(payload.filePath || 'state/memory.json')}</code></span></div>
    </div>
    <div class="view-actions">
      <button id="refreshMemBtn" class="btn btn-ghost btn-sm" type="button">🔄 刷新</button>
    </div>
  `;
  header.querySelector('#refreshMemBtn').addEventListener('click', refreshCurrentDataView);
  frag.appendChild(header);

  const card = document.createElement('section');
  card.className = 'section-card';

  const addBar = document.createElement('div');
  addBar.className = 'quick-add-bar';
  addBar.innerHTML = `
    <input id="newMemKey" class="text-input" style="width:210px" placeholder="标题 / 关键词（如：口味偏好）" />
    <input id="newMemVal" class="text-input grow" placeholder="长期记住的内容..." />
    <button id="addMemBtn" class="btn btn-primary btn-sm" type="button">＋ 新增记忆</button>
  `;
  const submitMem = async () => {
    const key = addBar.querySelector('#newMemKey').value.trim();
    const value = addBar.querySelector('#newMemVal').value.trim();
    if (!key || !value) {
      showToast('标题和内容都不能为空', 'err');
      return;
    }
    try {
      state.memoryData = await api(`/api/memory?bot=${encodeURIComponent(state.currentBotId)}`, {
        method: 'POST',
        body: { action: 'upsert', key, value },
      });
      renderContent();
      showToast(`已写入长期记忆「${key}」`);
    } catch (err) {
      showToast(err.message, 'err');
    }
  };
  addBar.querySelector('#addMemBtn').addEventListener('click', submitMem);
  addBar.querySelector('#newMemVal').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submitMem();
  });
  card.appendChild(addBar);

  if (!items.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.innerHTML = `<div class="empty-state-icon">🗂️</div><div>${q ? '没有匹配的长期记忆' : '小本本里还没有记东西，可在上方手动添加'}</div>`;
    card.appendChild(empty);
  } else {
    const grid = document.createElement('div');
    grid.className = 'memory-grid';
    for (const it of items) {
      const mCard = document.createElement('article');
      mCard.className = 'memory-card';
      const isEditing = state.memoryEditingKey === it.key;
      if (isEditing) {
        mCard.innerHTML = `
          <input class="text-input edit-mem-key" value="${escapeHtml(it.key)}" placeholder="记忆标题" />
          <textarea class="textarea-input edit-mem-val" rows="4" placeholder="记忆正文">${escapeHtml(it.value)}</textarea>
          <div class="memory-foot">
            <span>正在编辑</span>
            <div class="view-actions">
              <button class="btn btn-ghost btn-sm cancel-mem-btn" type="button">取消</button>
              <button class="btn btn-primary btn-sm save-mem-btn" type="button">💾 保存</button>
            </div>
          </div>
        `;
        mCard.querySelector('.cancel-mem-btn').addEventListener('click', () => {
          state.memoryEditingKey = null;
          renderContent();
        });
        mCard.querySelector('.save-mem-btn').addEventListener('click', async () => {
          const nextKey = mCard.querySelector('.edit-mem-key').value.trim();
          const nextVal = mCard.querySelector('.edit-mem-val').value.trim();
          try {
            state.memoryData = await api(`/api/memory?bot=${encodeURIComponent(state.currentBotId)}`, {
              method: 'POST',
              body: { action: 'upsert', oldKey: it.key, key: nextKey, value: nextVal },
            });
            state.memoryEditingKey = null;
            renderContent();
            showToast(`已更新记忆「${nextKey}」`);
          } catch (err) {
            showToast(err.message, 'err');
          }
        });
      } else {
        mCard.innerHTML = `
          <div class="memory-card-head">
            <div class="memory-key">${escapeHtml(it.key)}</div>
          </div>
          <div class="memory-val">${escapeHtml(it.value)}</div>
          <div class="memory-foot">
            <span>${it.updatedAt ? `更新于 ${escapeHtml(it.updatedAt)}` : '长期保存'}</span>
            <div class="view-actions">
              <button class="btn btn-ghost btn-sm edit-mem-btn" type="button">编辑</button>
              <button class="btn btn-danger btn-sm del-mem-btn" type="button">删除</button>
            </div>
          </div>
        `;
        mCard.querySelector('.edit-mem-btn').addEventListener('click', () => {
          state.memoryEditingKey = it.key;
          renderContent();
        });
        mCard.querySelector('.del-mem-btn').addEventListener('click', async () => {
          if (!confirm(`确定删除长期记忆「${it.key}」吗？`)) return;
          try {
            state.memoryData = await api(`/api/memory?bot=${encodeURIComponent(state.currentBotId)}`, {
              method: 'POST',
              body: { action: 'delete', key: it.key },
            });
            renderContent();
            showToast(`已删除记忆「${it.key}」`);
          } catch (err) {
            showToast(err.message, 'err');
          }
        });
      }
      grid.appendChild(mCard);
    }
    card.appendChild(grid);
  }
  frag.appendChild(card);
  return frag;
}

function renderSummariesView() {
  const frag = document.createDocumentFragment();
  const payload = state.summariesData || { meta: {}, items: [] };
  const allItems = Array.isArray(payload.items) ? payload.items : [];
  const q = state.searchQuery.trim().toLowerCase();
  const items = q
    ? allItems.filter((it) => `${it.label} ${it.chatKey} ${it.text}`.toLowerCase().includes(q))
    : allItems;

  const header = document.createElement('section');
  header.className = 'view-header-card';
  header.innerHTML = `
    <div class="view-header-left">
      <div class="view-title">📝 滚动聊天总结 <span class="pill pill-accent">${escapeHtml(getCurrentBotName())}</span></div>
      <div class="view-sub">
        <span class="pill">逻辑日：${escapeHtml(payload.meta?.day || '暂无')}</span>
        <span>共 ${allItems.length} 个会话摘要</span>
        <span>数据源：<code>${escapeHtml(payload.filePath || 'state/summaries.json')}</code></span>
      </div>
    </div>
    <div class="view-actions">
      <button id="refreshSumBtn" class="btn btn-ghost btn-sm" type="button">🔄 刷新</button>
      ${allItems.length ? '<button id="clearAllSumBtn" class="btn btn-danger btn-sm" type="button">🧹 清空全部摘要</button>' : ''}
    </div>
  `;
  header.querySelector('#refreshSumBtn').addEventListener('click', refreshCurrentDataView);
  header.querySelector('#clearAllSumBtn')?.addEventListener('click', async () => {
    if (!confirm('确定清空当前 Bot 今日所有会话的滚动摘要吗？（磁盘会保留 .bak-ui 备份）')) return;
    try {
      await api(`/api/summaries?bot=${encodeURIComponent(state.currentBotId)}`, {
        method: 'POST',
        body: { action: 'clear_all' },
      });
      await refreshCurrentDataView();
      showToast('已清空全部滚动摘要');
    } catch (err) {
      showToast(err.message, 'err');
    }
  });
  frag.appendChild(header);

  if (!items.length) {
    const emptyCard = document.createElement('section');
    emptyCard.className = 'section-card';
    emptyCard.innerHTML = `<div class="empty-state"><div class="empty-state-icon">📝</div><div>${q ? '没有匹配的会话摘要' : '今日还没有生成滚动聊天总结'}</div></div>`;
    frag.appendChild(emptyCard);
    return frag;
  }

  const list = document.createElement('div');
  list.className = 'summary-list';
  for (const it of items) {
    const sCard = document.createElement('section');
    sCard.className = 'summary-card';
    const statusPill = it.active
      ? '<span class="pill pill-ok">🟢 活跃注入中</span>'
      : `<span class="pill pill-warn">📦 静默归档（${escapeHtml(String(it.inactiveMinutes))} 分钟）</span>`;
    sCard.innerHTML = `
      <div class="summary-card-head">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <span class="section-title" style="font-size:14.5px">${it.isGroup ? '👥' : '💬'} ${escapeHtml(it.label)}</span>
          ${it.isTrusted ? '<span class="pill pill-pink">亲密群互通</span>' : ''}
          ${statusPill}
        </div>
        <div class="view-sub">
          <span class="pill">来源 ${escapeHtml(String(it.sourceCount))} 条</span>
          <span class="pill">模式 ${escapeHtml(it.mode || 'llm')}</span>
          ${it.writtenAt ? `<span class="field-code">写于 ${escapeHtml(formatLocalDateTime(it.writtenAt))}</span>` : ''}
        </div>
      </div>
      <div class="summary-card-body">
        <textarea class="summary-textarea">${escapeHtml(it.text)}</textarea>
        <div class="summary-foot">
          <span class="field-code sum-char-count">${it.text.length} 字 · ${escapeHtml(it.chatKey)}</span>
          <div class="view-actions">
            <button class="btn btn-danger btn-sm del-sum-btn" type="button">🗑️ 删除该条</button>
            <button class="btn btn-primary btn-sm save-sum-btn" type="button">💾 保存修改</button>
          </div>
        </div>
      </div>
    `;
    const ta = sCard.querySelector('.summary-textarea');
    const countEl = sCard.querySelector('.sum-char-count');
    ta.addEventListener('input', () => {
      countEl.textContent = `${ta.value.length} 字 · ${it.chatKey}`;
    });
    sCard.querySelector('.save-sum-btn').addEventListener('click', async () => {
      const nextText = ta.value.trim();
      if (!nextText) {
        showToast('摘要正文不能为空', 'err');
        return;
      }
      try {
        await api(`/api/summaries?bot=${encodeURIComponent(state.currentBotId)}`, {
          method: 'POST',
          body: { action: 'update', chatKey: it.chatKey, text: nextText },
        });
        await refreshCurrentDataView();
        showToast(`已保存 ${it.label} 的摘要`);
      } catch (err) {
        showToast(err.message, 'err');
      }
    });
    sCard.querySelector('.del-sum-btn').addEventListener('click', async () => {
      if (!confirm(`确定删除「${it.label}」的摘要吗？`)) return;
      try {
        await api(`/api/summaries?bot=${encodeURIComponent(state.currentBotId)}`, {
          method: 'POST',
          body: { action: 'delete', chatKey: it.chatKey },
        });
        await refreshCurrentDataView();
        showToast(`已删除 ${it.label} 的摘要`);
      } catch (err) {
        showToast(err.message, 'err');
      }
    });
    list.appendChild(sCard);
  }
  frag.appendChild(list);
  return frag;
}

function renderTimelineView() {
  const frag = document.createDocumentFragment();
  const payload = state.timelineData || { data: { day: '', items: [] } };
  const tl = payload.data || { day: '', items: [] };
  const allItems = Array.isArray(tl.items) ? tl.items : [];
  const q = state.searchQuery.trim().toLowerCase();

  const saveTimelineItems = async (nextItems, okMsg) => {
    try {
      state.timelineData = await api(`/api/timeline?bot=${encodeURIComponent(state.currentBotId)}`, {
        method: 'POST',
        body: { items: nextItems },
      });
      state.timelineEditingIdx = null;
      renderContent();
      showToast(okMsg);
    } catch (err) {
      showToast(err.message, 'err');
    }
  };

  const header = document.createElement('section');
  header.className = 'view-header-card';
  header.innerHTML = `
    <div class="view-header-left">
      <div class="view-title">🗓️ 今日共享大事记时间线 <span class="pill pill-accent">${escapeHtml(getCurrentBotName())}</span></div>
      <div class="view-sub">
        <span class="pill">日期：${escapeHtml(tl.day || formatLocalDay())}</span>
        <span>共 ${allItems.length} 个节点</span>
        ${tl.updatedAt ? `<span>更新于 ${escapeHtml(formatLocalDateTime(tl.updatedAt))}</span>` : ''}
      </div>
    </div>
    <div class="view-actions">
      <button id="refreshTlBtn" class="btn btn-ghost btn-sm" type="button">🔄 刷新</button>
      ${allItems.length ? '<button id="clearTlBtn" class="btn btn-danger btn-sm" type="button">🧹 清空今日时间线</button>' : ''}
    </div>
  `;
  header.querySelector('#refreshTlBtn').addEventListener('click', refreshCurrentDataView);
  header.querySelector('#clearTlBtn')?.addEventListener('click', async () => {
    if (!confirm('确定清空今日时间线的所有节点吗？（磁盘会保留 .bak-ui 备份）')) return;
    await saveTimelineItems([], '已清空今日时间线');
  });
  frag.appendChild(header);

  const card = document.createElement('section');
  card.className = 'section-card';

  const addBar = document.createElement('div');
  addBar.className = 'quick-add-bar';
  addBar.innerHTML = `
    <input id="newTlTime" class="text-input" style="width:92px;font-family:ui-monospace,Consolas,monospace" value="${escapeHtml(formatLocalHm())}" placeholder="HH:MM" />
    <select id="newTlSource" class="select-input" style="width:110px">
      <option value="私聊">私聊</option>
      <option value="亲密群">亲密群</option>
      <option value="群聊">群聊</option>
      <option value="日常">日常</option>
    </select>
    <input id="newTlText" class="text-input grow" placeholder="补充一条今日大事记节点..." />
    <button id="addTlBtn" class="btn btn-primary btn-sm" type="button">＋ 添加节点</button>
  `;
  const submitNode = async () => {
    const time = addBar.querySelector('#newTlTime').value.trim() || formatLocalHm();
    const source = addBar.querySelector('#newTlSource').value.trim() || '私聊';
    const text = addBar.querySelector('#newTlText').value.trim();
    if (!text) {
      showToast('请输入事件描述', 'err');
      return;
    }
    await saveTimelineItems([...allItems, { time, source, text }], '已添加时间线节点');
  };
  addBar.querySelector('#addTlBtn').addEventListener('click', submitNode);
  addBar.querySelector('#newTlText').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submitNode();
  });
  card.appendChild(addBar);

  const indexed = allItems
    .map((item, idx) => ({ item, idx }))
    .filter(({ item }) => !q || `${item.time} ${item.source} ${item.text}`.toLowerCase().includes(q));

  if (!indexed.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.innerHTML = `<div class="empty-state-icon">🗓️</div><div>${q ? '没有匹配的时间线节点' : '今日还没有时间线记录'}</div>`;
    card.appendChild(empty);
  } else {
    const rail = document.createElement('div');
    rail.className = 'timeline-rail';
    for (const { item, idx } of indexed) {
      const node = document.createElement('div');
      node.className = 'timeline-node';
      if (state.timelineEditingIdx === idx) {
        node.innerHTML = `
          <div class="timeline-node-main" style="flex-direction:row;flex-wrap:wrap;gap:8px;align-items:center">
            <input class="text-input edit-tl-time" style="width:86px" value="${escapeHtml(item.time || '')}" />
            <input class="text-input edit-tl-source" style="width:96px" value="${escapeHtml(item.source || '')}" />
            <input class="text-input edit-tl-text" style="flex:1;min-width:200px" value="${escapeHtml(item.text || '')}" />
          </div>
          <div class="timeline-actions">
            <button class="btn btn-primary btn-sm save-tl-btn" type="button">保存</button>
            <button class="btn btn-ghost btn-sm cancel-tl-btn" type="button">取消</button>
          </div>
        `;
        node.querySelector('.cancel-tl-btn').addEventListener('click', () => {
          state.timelineEditingIdx = null;
          renderContent();
        });
        node.querySelector('.save-tl-btn').addEventListener('click', async () => {
          const next = [...allItems];
          next[idx] = {
            time: node.querySelector('.edit-tl-time').value.trim() || '--:--',
            source: node.querySelector('.edit-tl-source').value.trim() || '私聊',
            text: node.querySelector('.edit-tl-text').value.trim(),
          };
          await saveTimelineItems(next, '时间线节点已更新');
        });
      } else {
        const srcCls = item.source === '亲密群' ? 'pill-pink' : item.source === '私聊' ? 'pill-accent' : '';
        node.innerHTML = `
          <div class="timeline-node-main">
            <div class="timeline-node-head">
              <span class="timeline-time">${escapeHtml(item.time || '--:--')}</span>
              <span class="pill ${srcCls}">${escapeHtml(item.source || '私聊')}</span>
            </div>
            <div class="timeline-text">${escapeHtml(item.text || '')}</div>
          </div>
          <div class="timeline-actions">
            ${idx > 0 ? '<button class="btn btn-ghost btn-sm move-up-btn" type="button" title="上移">↑</button>' : ''}
            ${idx < allItems.length - 1 ? '<button class="btn btn-ghost btn-sm move-down-btn" type="button" title="下移">↓</button>' : ''}
            <button class="btn btn-ghost btn-sm edit-tl-btn" type="button">编辑</button>
            <button class="btn btn-danger btn-sm del-tl-btn" type="button">删除</button>
          </div>
        `;
        node.querySelector('.move-up-btn')?.addEventListener('click', async () => {
          const next = [...allItems];
          [next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
          await saveTimelineItems(next, '已调整节点顺序');
        });
        node.querySelector('.move-down-btn')?.addEventListener('click', async () => {
          const next = [...allItems];
          [next[idx], next[idx + 1]] = [next[idx + 1], next[idx]];
          await saveTimelineItems(next, '已调整节点顺序');
        });
        node.querySelector('.edit-tl-btn').addEventListener('click', () => {
          state.timelineEditingIdx = idx;
          renderContent();
        });
        node.querySelector('.del-tl-btn').addEventListener('click', async () => {
          const next = allItems.filter((_, i) => i !== idx);
          await saveTimelineItems(next, '已删除该时间线节点');
        });
      }
      rail.appendChild(node);
    }
    card.appendChild(rail);
  }
  frag.appendChild(card);
  return frag;
}

function renderDataView(tabKey) {
  if (state.viewLoading) {
    const box = document.createElement('div');
    box.className = 'loading-box';
    box.textContent = '正在读取数据...';
    return box;
  }
  if (state.viewError) {
    const box = document.createElement('div');
    box.className = 'loading-box';
    box.style.color = 'var(--danger)';
    box.textContent = `加载失败：${state.viewError}`;
    return box;
  }
  if (tabKey === 'view:emotion') return renderEmotionView();
  if (tabKey === 'view:diary') return renderDiaryView();
  if (tabKey === 'view:todos') return renderTodosView();
  if (tabKey === 'view:long-memory') return renderLongMemoryView();
  if (tabKey === 'view:summaries') return renderSummariesView();
  if (tabKey === 'view:timeline') return renderTimelineView();
  return document.createDocumentFragment();
}

function renderContent() {
  const area = $('contentArea');
  area.innerHTML = '';

  if (isDataViewTab()) {
    area.appendChild(renderDataView(state.currentTab));
    return;
  }

  if (state.searchQuery.trim() && state.currentTab !== 'env' && state.currentTab !== 'raw') {
    area.appendChild(renderSearchResults(state.searchQuery));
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
    runAutoProbe({ silent: true });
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
      state.todoEditingId = null;
      state.memoryEditingKey = null;
      state.timelineEditingIdx = null;
      updateSearchPlaceholder();
      updateDirtyIndicator();
      if (nextTab === 'env') {
        await loadEnv(state.envScope || 'root');
      } else if (nextTab === 'raw' && !state.rawDirty) {
        state.rawJsonText = JSON.stringify(state.config, null, 2);
      } else if (isDataViewTab(nextTab)) {
        state.viewLoading = true;
        renderContent();
        await loadDataView(nextTab);
      }
      renderContent();
    });
  });

  $('searchInput').addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    $('clearSearchBtn').classList.toggle('hidden', !state.searchQuery);
    if (state.currentTab === 'env' || state.currentTab === 'raw') {
      state.currentTab = 'connect';
      const settingsGrp = $('navList').querySelector('[data-group="settings"]');
      settingsGrp?.classList.add('open');
      $('navList').querySelectorAll('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.tab === 'connect'));
      updateSearchPlaceholder();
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

  $('probeBtn').addEventListener('click', () => runAutoProbe({ silent: false }));

  // 每 30 秒静默自动巡检一次 SnowLuma 在线状态（仅在页面可见时触发）
  setInterval(() => {
    if (document.visibilityState === 'visible' && state.currentBotId) {
      runAutoProbe({ silent: true });
    }
  }, 30_000);

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.currentBotId && Date.now() - state.lastProbeAt > 15_000) {
      runAutoProbe({ silent: true });
    }
  });

  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      if (state.currentTab === 'view:diary' && state.diaryEditing) {
        saveCurrentDiary();
      } else if (!isDataViewTab()) {
        saveCurrent();
      }
    }
  });

  try {
    await loadBots();
    await loadConfigForCurrentBot();
    updateSearchPlaceholder();
    renderContent();
  } catch (err) {
    $('contentArea').innerHTML = `<div class="loading-box" style="color:var(--danger)">加载失败：${escapeHtml(err.message)}</div>`;
  }
}

init();
