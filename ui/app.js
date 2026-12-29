import {
  getFieldLabel,
  getLang,
  getSectionMeta,
  getSectionSearchText,
  setLang,
  t,
  toggleLang,
  translateTier,
  translateTimelineSource,
} from './i18n.js';

// 捕获 URL 中的一次性会话令牌并立刻从地址栏抹去（防截图泄露）
const urlParams = new URLSearchParams(window.location.search);
const tokenFromUrl = urlParams.get('token');
if (tokenFromUrl) {
  sessionStorage.setItem('soul_ui_token', tokenFromUrl);
  window.history.replaceState({}, document.title, window.location.pathname);
}
const UI_TOKEN = sessionStorage.getItem('soul_ui_token') || '';

const DATA_VIEW_SEARCH_KEYS = {
  'view:emotion': 'searchEmotion',
  'view:diary': 'searchDiary',
  'view:todos': 'searchTodos',
  'view:long-memory': 'searchLongMemory',
  'view:summaries': 'searchSummaries',
  'view:timeline': 'searchTimeline',
};

const TAB_SECTIONS = {
  connect: ['snowluma', 'llm', 'helperLlm', 'proxyUrl'],
  access: ['ownerId', 'identity', 'allowAllGroups', 'allowAllPrivate', 'allow', 'deny', 'memoryPrivacy', 'groupTrigger'],
  memory: ['summary', 'timeline', 'autoRecall', 'autoMemory', 'impressions', 'contextFade', 'diary', 'todos'],
  rhythm: ['reply', 'safety', 'proactive', 'emotion', 'expression', 'tts', 'sing', 'slang'],
  media: ['video', 'imageGen', 'mediaArchive', 'forward', 'tools', 'startupCatchup', 'paths'],
};

const SELECT_OPTIONS = {
  'llm.thinkingLevel': ['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh'],
  'autoRecall.mode': ['http_only', 'always', 'persistent_only', 'off'],
  'autoMemory.mode': ['http_only', 'always', 'persistent_only', 'off'],
  'sing.sourcePriority': ['youtube_first', 'bilibili_first', 'local_first'],
  'sing.polishGenre': ['auto', 'fast', 'ballad'],
  'sing.karaokeModel': [
    'UVR_MDXNET_KARA_2.onnx',
    'mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt',
    '',
  ],
  'timeline.bridgeMode': ['http_only', 'always', 'persistent_only', 'off'],
  'tts.format': ['mp3', 'wav'],
};

const NUMERIC_ARRAY_KEYS = new Set([
  'groups',
  'private',
  'excludeGroups',
  'trustedGroups',
  'privateMemoryGroups',
  'allowedGroups',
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
  lastProbeState: { status: 'idle', nickname: '', userId: '', httpUrl: '', err: '' },
};

const $ = (id) => document.getElementById(id);

function showToast(msg, type = 'ok') {
  const el = $('toast');
  el.textContent = msg;
  el.className = `toast ${type}`;
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add('hidden'), 3200);
}

function getChangedTopSections(prevJsonStr, nextObj) {
  try {
    const prev = prevJsonStr ? JSON.parse(prevJsonStr) : {};
    const next = nextObj || {};
    const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
    const changed = [];
    for (const k of keys) {
      if (k.startsWith('_comment')) continue;
      if (JSON.stringify(prev[k]) !== JSON.stringify(next[k])) {
        changed.push(k);
      }
    }
    return changed;
  } catch {
    return [];
  }
}

function closeSaveNoticeModal() {
  $('saveNoticeModal')?.classList.add('hidden');
}

function showSaveNoticeModal({ needsRestart = true, kind = 'config', changedSections = [] } = {}) {
  const modal = $('saveNoticeModal');
  if (!modal) return;
  const iconEl = $('saveNoticeIcon');
  const titleEl = $('saveNoticeTitle');
  const badgeEl = $('saveNoticeBadge');
  const descEl = $('saveNoticeDesc');
  const tagsEl = $('saveNoticeTags');
  const tipEl = $('saveNoticeTip');
  const okBtn = $('saveNoticeOk');

  if (iconEl) iconEl.textContent = needsRestart ? '🔄' : '✅';
  if (titleEl) titleEl.textContent = t('saveModalTitle');
  if (badgeEl) {
    badgeEl.textContent = needsRestart ? t('saveModalRestartBadge') : t('saveModalHotBadge');
    badgeEl.className = `restart-pill ${needsRestart ? 'restart-pill-warn' : 'restart-pill-ok'}`;
  }
  if (descEl) {
    descEl.textContent = kind === 'env' ? t('saveModalEnvDesc') : t('saveModalConfigDesc');
  }
  if (tagsEl) {
    tagsEl.innerHTML = '';
    if (changedSections.length > 0) {
      for (const secKey of changedSections.slice(0, 8)) {
        const meta = getSectionMeta(secKey);
        const span = document.createElement('span');
        span.className = 'modal-tag';
        span.textContent = `${meta.icon} ${meta.title}`;
        tagsEl.appendChild(span);
      }
      tagsEl.classList.remove('hidden');
    } else {
      tagsEl.classList.add('hidden');
    }
  }
  if (tipEl) tipEl.textContent = t('saveModalHotTip');
  if (okBtn) okBtn.textContent = t('saveModalOkBtn');

  modal.classList.remove('hidden');
  okBtn?.focus();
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
  return Boolean(DATA_VIEW_SEARCH_KEYS[tab]);
}

function updateSearchPlaceholder() {
  const input = $('searchInput');
  if (!input) return;
  const key = DATA_VIEW_SEARCH_KEYS[state.currentTab] || 'searchConfig';
  input.placeholder = t(key);
}

function renderProbeStatus() {
  const pill = $('probeStatus');
  if (!pill) return;
  const ps = state.lastProbeState || { status: 'idle' };
  if (ps.status === 'ok') {
    pill.className = 'status-pill status-ok';
    pill.textContent = t('probeOnline', { name: ps.nickname || ps.userId });
    pill.title = t('probeOnlineTitle', { url: ps.httpUrl, uid: ps.userId });
  } else if (ps.status === 'off') {
    pill.className = 'status-pill status-off';
    pill.textContent = t('probeOffline');
    pill.title = t('probeOfflineTitle', { url: ps.httpUrl || t('probeUnconfigured') });
  } else if (ps.status === 'err') {
    pill.className = 'status-pill status-off';
    pill.textContent = t('probeFailed');
    pill.title = ps.err || t('probeFailed');
  } else {
    pill.className = 'status-pill status-idle';
    pill.textContent = t('probeProbing');
    pill.title = t('probeTitle');
  }
}

function applyStaticI18n() {
  document.title = t('pageTitle');
  document.documentElement.lang = getLang() === 'en' ? 'en' : 'zh-CN';
  document.querySelectorAll('[data-i18n]').forEach((el) => {
    const key = el.dataset.i18n;
    if (key) el.textContent = t(key);
  });
  const langBtn = $('langBtn');
  if (langBtn) {
    langBtn.textContent = t('langBtnText');
    langBtn.title = t('langBtnTitle');
  }
  const themeBtn = $('themeBtn');
  if (themeBtn) themeBtn.title = t('themeTitle');
  const probeBtn = $('probeBtn');
  if (probeBtn) probeBtn.title = t('probeTitle');
  const clearBtn = $('clearSearchBtn');
  if (clearBtn) clearBtn.title = t('clearSearch');
  updateSearchPlaceholder();
  renderProbeStatus();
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
    const shortName = current.botName || (current.isRoot ? t('rootInstanceName') : current.id);
    const metaText = [current.id, current.activeLlm].filter(Boolean).join(' · ');
    $('botTriggerTitle').textContent = shortName;
    $('botTriggerTitle').title = current.label;
    $('botTriggerSub').textContent = metaText;
  }

  const menu = $('botMenu');
  menu.innerHTML = '';
  for (const b of state.bots) {
    const isSel = b.id === state.currentBotId;
    const shortName = b.botName || (b.isRoot ? t('rootInstanceName') : b.id);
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
      if ((isConfigDirty() || state.envDirty) && !confirm(t('confirmSwitchBot'))) {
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
  if (!silent || state.lastProbeState.status === 'idle') {
    state.lastProbeState = { status: 'idle', nickname: '', userId: '', httpUrl: '', err: '' };
    renderProbeStatus();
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
    state.lastProbeState = res.online
      ? { status: 'ok', nickname: res.nickname, userId: res.userId, httpUrl: res.httpUrl, err: '' }
      : { status: 'off', nickname: '', userId: '', httpUrl: res.httpUrl, err: '' };
    renderProbeStatus();
  } catch (err) {
    if (seq !== state.probeSeq) return;
    state.lastProbeState = { status: 'err', nickname: '', userId: '', httpUrl: '', err: err.message };
    renderProbeStatus();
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
  state.lastProbeState = { status: 'idle', nickname: '', userId: '', httpUrl: '', err: '' };
  renderProbeStatus();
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
  if (fullPath === 'imageGen.active') {
    const providers = Object.keys(state.config?.imageGen?.providers || state.exampleConfig?.imageGen?.providers || {});
    return { type: 'select', options: providers.length ? providers : ['siliconflow', 'zhipu', 'gemini', 'openai'] };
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

function renderFieldControl(pathArr, val, exampleVal) {
  const key = pathArr[pathArr.length - 1];
  const control = inferFieldControl(pathArr, val, exampleVal);
  const label = getFieldLabel(pathArr);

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
    status.textContent = checked ? t('switchOn') : t('switchOff');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.className = 'switch-input';
    input.checked = checked;
    input.addEventListener('change', () => {
      setByPath(state.config, pathArr, input.checked);
      status.textContent = input.checked ? t('switchOn') : t('switchOff');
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
      opt.textContent = optVal === '' ? t('defaultEmptyOpt') : optVal;
      sel.appendChild(opt);
    }
    sel.value = String(val ?? '');
    sel.addEventListener('change', () => {
      setByPath(state.config, pathArr, sel.value);
      state.rawJsonText = JSON.stringify(state.config, null, 2);
      updateDirtyIndicator();
      if (pathArr.join('.') === 'llm.active' || pathArr.join('.') === 'imageGen.active') renderContent();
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
        chip.innerHTML = `${escapeHtml(String(item))}<button class="chip-del" type="button" title="${escapeHtml(t('chipRemove'))}">✕</button>`;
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
      inp.placeholder = control.numeric ? t('chipPlaceholderNum') : t('chipPlaceholderStr');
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
        showToast(t('jsonFieldErr', { key }), 'err');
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

  return wrap;
}

function renderSubObjectCard(pathArr, objVal, exampleObj, { badge = '', collapsedByDefault = false } = {}) {
  const key = pathArr[pathArr.length - 1];
  const card = document.createElement('div');
  card.className = 'sub-card';

  const head = document.createElement('div');
  head.className = 'sub-card-head';
  head.innerHTML = `
    <div class="sub-card-title">
      <span>${escapeHtml(getFieldLabel(pathArr))}</span>
      <span class="field-code">${escapeHtml(key)}</span>
      ${badge ? `<span class="active-tag">${escapeHtml(badge)}</span>` : ''}
    </div>
    <span class="field-code toggle-arrow">${collapsedByDefault ? t('expand') : t('collapse')}</span>
  `;
  const body = document.createElement('div');
  body.className = `sub-card-body${collapsedByDefault ? ' hidden' : ''}`;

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
    head.querySelector('.toggle-arrow').textContent = hidden ? t('expand') : t('collapse');
  });

  card.append(head, body);
  return card;
}

function renderSectionCard(secKey) {
  const val = state.config?.[secKey];
  const exVal = state.exampleConfig?.[secKey];
  if (val === undefined && exVal === undefined) return null;

  const meta = getSectionMeta(secKey);

  const card = document.createElement('section');
  card.className = 'section-card';
  card.innerHTML = `
    <div class="section-header">
      <div>
        <div class="section-title">${meta.icon} ${escapeHtml(meta.title)} <span class="section-key">${escapeHtml(secKey)}</span></div>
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
      if ((secKey === 'llm' || secKey === 'imageGen') && k === 'providers') {
        const providersObj = fv || fev || {};
        const activeName = state.config?.[secKey]?.active || '';
        const providerNames = [...new Set([...Object.keys(fev || {}), ...Object.keys(providersObj || {})])].filter(
          (p) => !p.startsWith('_comment')
        );
        for (const pName of providerNames) {
          const isAct = pName === activeName;
          grid.appendChild(
            renderSubObjectCard([secKey, 'providers', pName], providersObj[pName] || {}, fev?.[pName] || {}, {
              badge: isAct ? t('activeBadge') : '',
              collapsedByDefault: !isAct,
            })
          );
        }
      } else if (fref && typeof fref === 'object' && !Array.isArray(fref)) {
        grid.appendChild(renderSubObjectCard([secKey, k], fv || {}, fev || {}, { collapsedByDefault: false }));
      } else {
        grid.appendChild(renderFieldControl([secKey, k], fv !== undefined ? fv : fev, fev));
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
      <div class="section-title">${escapeHtml(t('envTitle'))}</div>
      <div class="section-desc"><code>${escapeHtml(state.envData?.envPath || '')}</code></div>
    </div>
    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
      <div class="seg-group">
        <button class="seg-btn ${state.envScope === 'root' ? 'active' : ''}" data-scope="root" type="button">${escapeHtml(t('envRootBtn'))}</button>
        ${canBotEnv ? `<button class="seg-btn ${state.envScope === state.currentBotId ? 'active' : ''}" data-scope="${escapeHtml(state.currentBotId)}" type="button">${escapeHtml(t('envBotBtn'))}</button>` : ''}
      </div>
      <button id="toggleEnvModeBtn" class="btn btn-ghost btn-sm" type="button">${escapeHtml(state.envRawMode ? t('envToForm') : t('envToRaw'))}</button>
    </div>
  `;

  toolbar.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const nextScope = btn.dataset.scope;
      if (nextScope === state.envScope) return;
      if (state.envDirty && !confirm(t('confirmSwitchEnv'))) return;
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
    ta.placeholder = '# KEY=VALUE\nGEMINI_API_KEY=...\nSNOWLUMA_DIR=D:\\SnowLuma';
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
    empty.textContent = t('envEmpty');
    list.appendChild(empty);
  }

  state.envEntries.forEach((entry, idx) => {
    const row = document.createElement('div');
    row.className = `env-row${entry.enabled ? '' : ' disabled'}`;

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = entry.enabled;
    cb.title = t('envCheckboxTitle');
    cb.addEventListener('change', () => {
      entry.enabled = cb.checked;
      row.classList.toggle('disabled', !entry.enabled);
      state.envDirty = true;
      updateDirtyIndicator();
    });

    const keyCol = document.createElement('div');
    keyCol.className = 'env-key-col';
    keyCol.innerHTML = `<span class="env-key-name">${escapeHtml(entry.key)}</span>`;

    const valWrap = document.createElement('div');
    valWrap.className = 'env-val-wrap';
    const inp = document.createElement('input');
    const revealed = state.revealedSecrets.has(entry.key);
    inp.type = entry.isSecret && !revealed ? 'password' : 'text';
    inp.className = 'text-input';
    inp.value = entry.value || '';
    inp.placeholder = entry.placeholder || t('envValPlaceholder');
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
      eye.title = revealed ? t('envHideSecret') : t('envShowSecret');
      eye.addEventListener('click', () => {
        if (state.revealedSecrets.has(entry.key)) {
          state.revealedSecrets.delete(entry.key);
          inp.type = 'password';
          eye.textContent = '👁️';
          eye.title = t('envShowSecret');
        } else {
          state.revealedSecrets.add(entry.key);
          inp.type = 'text';
          eye.textContent = '🙈';
          eye.title = t('envHideSecret');
        }
      });
      valWrap.appendChild(eye);
    }

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn btn-danger btn-sm';
    delBtn.textContent = t('envDelete');
    delBtn.addEventListener('click', () => {
      entry.remove = true;
      state.envEntries.splice(idx, 1);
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

  const addBar = document.createElement('div');
  addBar.className = 'env-add-bar';
  addBar.innerHTML = `
    <input id="newEnvKey" class="text-input" placeholder="${escapeHtml(t('envNewKeyPh'))}" />
    <input id="newEnvVal" class="text-input" placeholder="${escapeHtml(t('envNewValPh'))}" />
    <button id="addEnvBtn" class="btn btn-ghost" type="button">${escapeHtml(t('envAddBtn'))}</button>
  `;
  addBar.querySelector('#addEnvBtn').addEventListener('click', () => {
    const k = addBar.querySelector('#newEnvKey').value.trim();
    const v = addBar.querySelector('#newEnvVal').value.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
      showToast(t('envKeyInvalid'), 'err');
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
        <div class="section-title">${escapeHtml(t('rawTitle'))}</div>
        <div class="section-desc">${escapeHtml(t('rawDesc'))}</div>
      </div>
      <button id="formatJsonBtn" class="btn btn-ghost btn-sm" type="button">${escapeHtml(t('rawFormatBtn'))}</button>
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
      showToast(t('rawFormattedToast'));
    } catch (e) {
      showToast(t('rawSyntaxErr', { err: e.message }), 'err');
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
    const hay = getSectionSearchText(secKey, state.config?.[secKey], state.exampleConfig?.[secKey]);
    return hay.includes(q);
  });

  const frag = document.createDocumentFragment();
  if (matched.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'loading-box';
    empty.textContent = t('searchNoResult', { q: query });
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

function formatWeekday(dayStr) {
  const m = String(dayStr || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return '';
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const arr = t('weekdays');
  return (Array.isArray(arr) ? arr[d.getDay()] : '') || '';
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
  return out.join('\n') || `<p style="color:var(--text-muted)">${escapeHtml(t('diaryEmptyBody'))}</p>`;
}

function getCurrentBotName() {
  const cur = state.bots.find((b) => b.id === state.currentBotId);
  return cur?.botName || (cur?.isRoot ? t('rootInstanceName') : cur?.id || t('currentInstance'));
}

async function loadDiaryDay(day, { edit = false } = {}) {
  state.diarySelectedDay = day;
  state.diaryEditing = edit;
  const res = await api(`/api/diary?bot=${encodeURIComponent(state.currentBotId)}&day=${encodeURIComponent(day)}`);
  state.diaryExisted = Boolean(res.existed);
  state.diaryContent = res.content || '';
  if (!res.existed && edit) {
    const wk = formatWeekday(day);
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
      <div class="view-title">${escapeHtml(t('emotionTitle'))} <span class="pill pill-accent">${escapeHtml(getCurrentBotName())}</span></div>
      <div class="view-sub">
        <span>${escapeHtml(t('sourceLabel'))}<code>${escapeHtml(payload.filePath || 'state/emotion.json')}</code></span>
        ${payload.existed === false ? `<span class="pill pill-warn">${escapeHtml(t('emotionNotCreated'))}</span>` : ''}
      </div>
    </div>
    <div class="view-actions">
      <button id="refreshEmotionBtn" class="btn btn-ghost btn-sm" type="button">${escapeHtml(t('refreshBtn'))}</button>
    </div>
  `;
  header.querySelector('#refreshEmotionBtn').addEventListener('click', refreshCurrentDataView);
  frag.appendChild(header);

  const topGrid = document.createElement('div');
  topGrid.className = 'data-grid-2';

  const affCard = document.createElement('section');
  affCard.className = 'stat-card';
  affCard.innerHTML = `
    <div class="stat-top">
      <div>
        <div class="mini-label">${escapeHtml(t('affectionLabel'))}</div>
        <div class="stat-value-row">
          <span class="stat-big">${escapeHtml(String(affScore))}</span>
          <span class="stat-max">/ 100</span>
        </div>
      </div>
      <span class="pill pill-pink">${escapeHtml(translateTier(payload.affectionTier || '普通', 'affection'))}</span>
    </div>
    <div class="meter-track"><div class="meter-fill-affection" style="width:${affScore}%"></div></div>
    <div class="view-sub">
      <span class="pill">${escapeHtml(t('affectionDailyGain', { val: aff.dailyGain ?? 0 }))}</span>
      <span class="pill">${escapeHtml(t('affectionPassiveCount', { val: aff.passiveCount ?? 0 }))}</span>
    </div>
    <div class="stat-adjust-form">
      <div class="mini-label">${escapeHtml(t('affectionAdjustTitle'))}</div>
      <div class="stat-adjust-row">
        <input id="affRange" type="range" min="0" max="100" step="1" value="${affScore}" />
        <input id="affNum" type="number" class="num-input" min="0" max="100" step="0.5" value="${affScore}" />
      </div>
      <div class="stat-adjust-row">
        <input id="affReason" type="text" class="text-input" placeholder="${escapeHtml(t('affectionReasonPh'))}" />
        <button id="saveAffBtn" type="button" class="btn btn-primary btn-sm">${escapeHtml(t('applyBtn'))}</button>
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
      showToast(t('affectionUpdatedToast', { val: state.emotionData.data?.affection?.score }));
    } catch (err) {
      showToast(t('affectionUpdateErr', { err: err.message }), 'err');
    }
  });
  topGrid.appendChild(affCard);

  const moodCard = document.createElement('section');
  moodCard.className = 'stat-card';
  const moodPct = Math.abs(moodVal) / 2;
  const moodLeft = moodVal >= 0 ? 50 : 50 - moodPct;
  const moodSign = moodVal > 0 ? `+${moodVal}` : String(moodVal);
  const moodPillCls = moodVal >= 20 ? 'pill-ok' : moodVal <= -20 ? 'pill-danger' : 'pill-accent';
  moodCard.innerHTML = `
    <div class="stat-top">
      <div>
        <div class="mini-label">${escapeHtml(t('moodLabel'))}</div>
        <div class="stat-value-row">
          <span class="stat-big">${escapeHtml(moodSign)}</span>
          <span class="stat-max">-100 ~ +100</span>
        </div>
      </div>
      <span class="pill ${moodPillCls}">${escapeHtml(translateTier(payload.moodTier || '平静', 'mood'))}</span>
    </div>
    <div class="meter-bipolar">
      <div class="meter-center-tick"></div>
      <div class="meter-bipolar-fill ${moodVal >= 0 ? 'pos' : 'neg'}" style="left:${moodLeft}%;width:${moodPct}%"></div>
    </div>
    <div class="stat-quote">
      <div>${escapeHtml(mood.reason || t('moodNoReason'))}</div>
      ${mood.updatedAt ? `<div class="history-time" style="margin-top:4px">${escapeHtml(t('updatedAt', { time: formatLocalDateTime(mood.updatedAt) }))}</div>` : ''}
    </div>
    <div class="stat-adjust-form">
      <div class="mini-label">${escapeHtml(t('moodAdjustTitle'))}</div>
      <div class="stat-adjust-row">
        <input id="moodRange" type="range" min="-100" max="100" step="1" value="${moodVal}" />
        <input id="moodNum" type="number" class="num-input" min="-100" max="100" step="1" value="${moodVal}" />
      </div>
      <div class="stat-adjust-row">
        <input id="moodReason" type="text" class="text-input" placeholder="${escapeHtml(t('moodReasonPh'))}" value="${escapeHtml(mood.reason || '')}" />
        <button id="saveMoodBtn" type="button" class="btn btn-primary btn-sm">${escapeHtml(t('applyBtn'))}</button>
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
      showToast(t('moodUpdatedToast', { val: state.emotionData.data?.mood?.value }));
    } catch (err) {
      showToast(t('moodUpdateErr', { err: err.message }), 'err');
    }
  });
  topGrid.appendChild(moodCard);
  frag.appendChild(topGrid);

  const histGrid = document.createElement('div');
  histGrid.className = 'data-grid-2';

  const makeHistoryCard = (title, rows, isAffection) => {
    const card = document.createElement('section');
    card.className = 'section-card';
    card.innerHTML = `<div class="section-header"><div class="section-title">${escapeHtml(title)} <span class="pill">${escapeHtml(t('countItems', { n: rows.length }))}</span></div></div>`;
    const list = document.createElement('div');
    list.className = 'history-list';
    if (!rows.length) {
      list.innerHTML = `<div class="empty-state">${escapeHtml(t('historyEmpty'))}</div>`;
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
            <div class="history-reason">${escapeHtml(item.reason || t('historyDefaultReason'))}</div>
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

  histGrid.appendChild(makeHistoryCard(t('affectionHistoryTitle'), Array.isArray(aff.history) ? aff.history : [], true));
  histGrid.appendChild(makeHistoryCard(t('moodHistoryTitle'), Array.isArray(mood.history) ? mood.history : [], false));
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
    showToast(t('diarySavedToast', { day: state.diarySelectedDay }));
  } catch (err) {
    showToast(t('diarySaveErr', { err: err.message }), 'err');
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
      <div class="view-title">${escapeHtml(t('diaryTitle'))} <span class="pill pill-accent">${escapeHtml(getCurrentBotName())}</span></div>
      <div class="view-sub"><span>${escapeHtml(t('diaryCount', { n: state.diaryList.length }))}</span><span>${escapeHtml(t('diaryDirLabel'))}<code>${escapeHtml(state.diaryDir || 'tools/Diary')}</code></span></div>
    </div>
    <div class="view-actions">
      <input id="diaryCustomDate" type="date" class="text-input" style="width:150px;padding:5px 8px" value="${escapeHtml(state.diarySelectedDay || formatLocalDay())}" />
      <button id="openCustomDayBtn" class="btn btn-ghost btn-sm" type="button">${escapeHtml(t('diaryOpenDayBtn'))}</button>
      <button id="newTodayDiaryBtn" class="btn btn-primary btn-sm" type="button">${escapeHtml(t('diaryNewTodayBtn'))}</button>
      <button id="refreshDiaryBtn" class="btn btn-ghost btn-sm" type="button">${escapeHtml(t('refreshBtn'))}</button>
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
      showToast(t('diaryInvalidDate'), 'err');
      return;
    }
    await loadDiaryDay(day, { edit: !state.diaryList.some((d) => d.day === day) });
    renderContent();
  });
  frag.appendChild(header);

  const layout = document.createElement('div');
  layout.className = 'diary-layout';

  const sideCard = document.createElement('aside');
  sideCard.className = 'diary-sidebar-card';
  sideCard.innerHTML = `<div class="section-header"><div class="section-title">${escapeHtml(t('diaryArchiveTitle'))} <span class="pill">${filteredDays.length}</span></div></div>`;
  const dayList = document.createElement('div');
  dayList.className = 'diary-day-list';
  if (!filteredDays.length) {
    dayList.innerHTML = `<div class="empty-state">${escapeHtml(q ? t('diaryNoMatch') : t('diaryEmptyList'))}</div>`;
  } else {
    for (const d of filteredDays) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `diary-day-item${d.day === state.diarySelectedDay ? ' active' : ''}`;
      btn.innerHTML = `
        <div class="diary-day-date">
          <span>${escapeHtml(d.day)}</span>
          <span class="field-code">${escapeHtml(formatWeekday(d.day))}</span>
        </div>
        <div class="diary-day-preview">${escapeHtml(d.preview || t('diaryBlankPreview'))}</div>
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

  const mainCard = document.createElement('section');
  mainCard.className = 'diary-main-card';
  if (!state.diarySelectedDay) {
    mainCard.innerHTML = `
      <div class="empty-state" style="margin:auto">
        <div class="empty-state-icon">📔</div>
        <div>${escapeHtml(t('diarySelectHint'))}</div>
      </div>
    `;
  } else {
    const wk = formatWeekday(state.diarySelectedDay);
    const head = document.createElement('div');
    head.className = 'section-header';
    head.innerHTML = `
      <div>
        <div class="section-title">
          ${escapeHtml(state.diarySelectedDay)} ${wk ? `<span class="pill">${escapeHtml(wk)}</span>` : ''}
          ${!state.diaryExisted ? `<span class="pill pill-warn">${escapeHtml(t('diaryUnsavedBadge'))}</span>` : ''}
        </div>
      </div>
      <div class="view-actions">
        ${
          state.diaryEditing
            ? `<button id="cancelDiaryEditBtn" class="btn btn-ghost btn-sm" type="button">${escapeHtml(t('cancelBtn'))}</button>
               <button id="saveDiaryBtn" class="btn btn-primary btn-sm" type="button">${escapeHtml(t('diarySaveBtn'))}</button>`
            : `<button id="editDiaryBtn" class="btn btn-primary btn-sm" type="button">${escapeHtml(t('diaryEditBtn'))}</button>`
        }
        ${state.diaryExisted ? `<button id="delDiaryBtn" class="btn btn-danger btn-sm" type="button">${escapeHtml(t('diaryDelBtn'))}</button>` : ''}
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
      if (!confirm(t('diaryDelConfirm', { day: state.diarySelectedDay }))) return;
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
        showToast(t('diaryDeletedToast'));
      } catch (err) {
        showToast(t('diaryDelErr', { err: err.message }), 'err');
      }
    });
    mainCard.appendChild(head);

    const body = document.createElement('div');
    body.className = 'diary-body';
    if (state.diaryEditing) {
      const ta = document.createElement('textarea');
      ta.className = 'diary-editor';
      ta.value = state.diaryDraft;
      ta.placeholder = t('diaryEditorPh');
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
      <div class="view-title">${escapeHtml(t('todosTitle'))} <span class="pill pill-accent">${escapeHtml(getCurrentBotName())}</span></div>
      <div class="view-sub"><span>${escapeHtml(t('todosCount', { n: allItems.length }))}</span><span>${escapeHtml(t('sourceLabel'))}<code>${escapeHtml(payload.filePath || 'state/todos.json')}</code></span></div>
    </div>
    <div class="view-actions">
      <button id="refreshTodosBtn" class="btn btn-ghost btn-sm" type="button">${escapeHtml(t('refreshBtn'))}</button>
    </div>
  `;
  header.querySelector('#refreshTodosBtn').addEventListener('click', refreshCurrentDataView);
  frag.appendChild(header);

  const card = document.createElement('section');
  card.className = 'section-card';

  const addBar = document.createElement('div');
  addBar.className = 'quick-add-bar';
  addBar.innerHTML = `
    <input id="newTodoContent" class="text-input grow" placeholder="${escapeHtml(t('todosContentPh'))}" />
    <input id="newTodoDue" class="text-input due-input" placeholder="${escapeHtml(t('todosDuePh'))}" />
    <button id="addTodoBtn" class="btn btn-primary btn-sm" type="button">${escapeHtml(t('todosAddBtn'))}</button>
  `;
  const submitAdd = async () => {
    const content = addBar.querySelector('#newTodoContent').value.trim();
    const dueAt = addBar.querySelector('#newTodoDue').value.trim();
    if (!content) {
      showToast(t('todosEmptyContent'), 'err');
      return;
    }
    try {
      state.todosData = await api(`/api/todos?bot=${encodeURIComponent(state.currentBotId)}`, {
        method: 'POST',
        body: { action: 'add', content, dueAt },
      });
      renderContent();
      showToast(t('todosAddedToast'));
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
    list.innerHTML = `<div class="empty-state"><div class="empty-state-icon">✨</div><div>${escapeHtml(q ? t('todosNoMatch') : t('todosEmpty'))}</div></div>`;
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
            <input class="text-input edit-todo-due" style="width:210px" placeholder="${escapeHtml(t('todosEditDuePh'))}" value="${escapeHtml(it.dueAt || '')}" />
          </div>
          <div class="todo-actions">
            <button class="btn btn-primary btn-sm save-todo-btn" type="button">${escapeHtml(t('savePlain'))}</button>
            <button class="btn btn-ghost btn-sm cancel-todo-btn" type="button">${escapeHtml(t('cancelBtn'))}</button>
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
            showToast(t('todosUpdatedToast'));
          } catch (err) {
            showToast(err.message, 'err');
          }
        });
      } else {
        const overdue = Number(it.dueAtMs || 0) > 0 && Number(it.dueAtMs) < now;
        const duePill = it.dueAt
          ? `<span class="pill ${overdue ? 'pill-danger' : 'pill-accent'}">${escapeHtml(overdue ? t('todosOverdue', { due: it.dueAt }) : t('todosDue', { due: it.dueAt }))}</span>`
          : `<span class="pill">${escapeHtml(t('todosNoDue'))}</span>`;
        row.innerHTML = `
          <div class="todo-main">
            <div class="todo-content">${escapeHtml(it.content)}</div>
            <div class="todo-meta">
              ${duePill}
              <span>#${escapeHtml(String(it.id))}</span>
              ${it.createdAt ? `<span>${escapeHtml(t('todosCreatedAt', { time: it.createdAt }))}</span>` : ''}
            </div>
          </div>
          <div class="todo-actions">
            <button class="btn btn-ghost btn-sm edit-todo-btn" type="button">${escapeHtml(t('editBtn'))}</button>
            <button class="btn btn-primary btn-sm done-todo-btn" type="button">${escapeHtml(t('todosDoneBtn'))}</button>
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
            showToast(t('todosDoneToast', { content: it.content }));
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
      <div class="view-title">${escapeHtml(t('memTitle'))} <span class="pill pill-accent">${escapeHtml(getCurrentBotName())}</span></div>
      <div class="view-sub"><span>${escapeHtml(t('memCount', { n: allItems.length }))}</span><span>${escapeHtml(t('sourceLabel'))}<code>${escapeHtml(payload.filePath || 'state/memory.json')}</code></span></div>
    </div>
    <div class="view-actions">
      <button id="refreshMemBtn" class="btn btn-ghost btn-sm" type="button">${escapeHtml(t('refreshBtn'))}</button>
    </div>
  `;
  header.querySelector('#refreshMemBtn').addEventListener('click', refreshCurrentDataView);
  frag.appendChild(header);

  const card = document.createElement('section');
  card.className = 'section-card';

  const addBar = document.createElement('div');
  addBar.className = 'quick-add-bar';
  addBar.innerHTML = `
    <input id="newMemKey" class="text-input" style="width:210px" placeholder="${escapeHtml(t('memKeyPh'))}" />
    <input id="newMemVal" class="text-input grow" placeholder="${escapeHtml(t('memValPh'))}" />
    <button id="addMemBtn" class="btn btn-primary btn-sm" type="button">${escapeHtml(t('memAddBtn'))}</button>
  `;
  const submitMem = async () => {
    const key = addBar.querySelector('#newMemKey').value.trim();
    const value = addBar.querySelector('#newMemVal').value.trim();
    if (!key || !value) {
      showToast(t('memEmptyErr'), 'err');
      return;
    }
    try {
      state.memoryData = await api(`/api/memory?bot=${encodeURIComponent(state.currentBotId)}`, {
        method: 'POST',
        body: { action: 'upsert', key, value },
      });
      renderContent();
      showToast(t('memAddedToast', { key }));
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
    empty.innerHTML = `<div class="empty-state-icon">🗂️</div><div>${escapeHtml(q ? t('memNoMatch') : t('memEmpty'))}</div>`;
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
          <input class="text-input edit-mem-key" value="${escapeHtml(it.key)}" placeholder="${escapeHtml(t('memEditKeyPh'))}" />
          <textarea class="textarea-input edit-mem-val" rows="4" placeholder="${escapeHtml(t('memEditValPh'))}">${escapeHtml(it.value)}</textarea>
          <div class="memory-foot">
            <span>${escapeHtml(t('memEditingLabel'))}</span>
            <div class="view-actions">
              <button class="btn btn-ghost btn-sm cancel-mem-btn" type="button">${escapeHtml(t('cancelBtn'))}</button>
              <button class="btn btn-primary btn-sm save-mem-btn" type="button">${escapeHtml(t('saveShort'))}</button>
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
            showToast(t('memUpdatedToast', { key: nextKey }));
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
            <span>${it.updatedAt ? escapeHtml(t('updatedAt', { time: it.updatedAt })) : escapeHtml(t('memSavedLong'))}</span>
            <div class="view-actions">
              <button class="btn btn-ghost btn-sm edit-mem-btn" type="button">${escapeHtml(t('editBtn'))}</button>
              <button class="btn btn-danger btn-sm del-mem-btn" type="button">${escapeHtml(t('deleteBtn'))}</button>
            </div>
          </div>
        `;
        mCard.querySelector('.edit-mem-btn').addEventListener('click', () => {
          state.memoryEditingKey = it.key;
          renderContent();
        });
        mCard.querySelector('.del-mem-btn').addEventListener('click', async () => {
          if (!confirm(t('memDelConfirm', { key: it.key }))) return;
          try {
            state.memoryData = await api(`/api/memory?bot=${encodeURIComponent(state.currentBotId)}`, {
              method: 'POST',
              body: { action: 'delete', key: it.key },
            });
            renderContent();
            showToast(t('memDeletedToast', { key: it.key }));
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
      <div class="view-title">${escapeHtml(t('sumTitle'))} <span class="pill pill-accent">${escapeHtml(getCurrentBotName())}</span></div>
      <div class="view-sub">
        <span class="pill">${escapeHtml(t('sumLogicDay', { day: payload.meta?.day || t('sumNone') }))}</span>
        <span>${escapeHtml(t('sumCount', { n: allItems.length }))}</span>
        <span>${escapeHtml(t('sourceLabel'))}<code>${escapeHtml(payload.filePath || 'state/summaries.json')}</code></span>
      </div>
    </div>
    <div class="view-actions">
      <button id="refreshSumBtn" class="btn btn-ghost btn-sm" type="button">${escapeHtml(t('refreshBtn'))}</button>
      ${allItems.length ? `<button id="clearAllSumBtn" class="btn btn-danger btn-sm" type="button">${escapeHtml(t('sumClearAllBtn'))}</button>` : ''}
    </div>
  `;
  header.querySelector('#refreshSumBtn').addEventListener('click', refreshCurrentDataView);
  header.querySelector('#clearAllSumBtn')?.addEventListener('click', async () => {
    if (!confirm(t('sumClearAllConfirm'))) return;
    try {
      await api(`/api/summaries?bot=${encodeURIComponent(state.currentBotId)}`, {
        method: 'POST',
        body: { action: 'clear_all' },
      });
      await refreshCurrentDataView();
      showToast(t('sumClearedToast'));
    } catch (err) {
      showToast(err.message, 'err');
    }
  });
  frag.appendChild(header);

  if (!items.length) {
    const emptyCard = document.createElement('section');
    emptyCard.className = 'section-card';
    emptyCard.innerHTML = `<div class="empty-state"><div class="empty-state-icon">📝</div><div>${escapeHtml(q ? t('sumNoMatch') : t('sumEmpty'))}</div></div>`;
    frag.appendChild(emptyCard);
    return frag;
  }

  const list = document.createElement('div');
  list.className = 'summary-list';
  for (const it of items) {
    const sCard = document.createElement('section');
    sCard.className = 'summary-card';
    const statusPill = it.active
      ? `<span class="pill pill-ok">${escapeHtml(t('sumActivePill'))}</span>`
      : `<span class="pill pill-warn">${escapeHtml(t('sumArchivedPill', { min: it.inactiveMinutes }))}</span>`;
    sCard.innerHTML = `
      <div class="summary-card-head">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <span class="section-title" style="font-size:14.5px">${it.isGroup ? '👥' : '💬'} ${escapeHtml(it.label)}</span>
          ${it.isTrusted ? `<span class="pill pill-pink">${escapeHtml(t('sumTrustedPill'))}</span>` : ''}
          ${statusPill}
        </div>
        <div class="view-sub">
          <span class="pill">${escapeHtml(t('sumSourceCount', { n: it.sourceCount }))}</span>
          <span class="pill">${escapeHtml(t('sumMode', { mode: it.mode || 'llm' }))}</span>
          ${it.writtenAt ? `<span class="field-code">${escapeHtml(t('sumWrittenAt', { time: formatLocalDateTime(it.writtenAt) }))}</span>` : ''}
        </div>
      </div>
      <div class="summary-card-body">
        <textarea class="summary-textarea">${escapeHtml(it.text)}</textarea>
        <div class="summary-foot">
          <span class="field-code sum-char-count">${escapeHtml(t('sumCharCount', { n: it.text.length, key: it.chatKey }))}</span>
          <div class="view-actions">
            <button class="btn btn-danger btn-sm del-sum-btn" type="button">${escapeHtml(t('sumDelBtn'))}</button>
            <button class="btn btn-primary btn-sm save-sum-btn" type="button">${escapeHtml(t('sumSaveBtn'))}</button>
          </div>
        </div>
      </div>
    `;
    const ta = sCard.querySelector('.summary-textarea');
    const countEl = sCard.querySelector('.sum-char-count');
    ta.addEventListener('input', () => {
      countEl.textContent = t('sumCharCount', { n: ta.value.length, key: it.chatKey });
    });
    sCard.querySelector('.save-sum-btn').addEventListener('click', async () => {
      const nextText = ta.value.trim();
      if (!nextText) {
        showToast(t('sumEmptyErr'), 'err');
        return;
      }
      try {
        await api(`/api/summaries?bot=${encodeURIComponent(state.currentBotId)}`, {
          method: 'POST',
          body: { action: 'update', chatKey: it.chatKey, text: nextText },
        });
        await refreshCurrentDataView();
        showToast(t('sumSavedToast', { label: it.label }));
      } catch (err) {
        showToast(err.message, 'err');
      }
    });
    sCard.querySelector('.del-sum-btn').addEventListener('click', async () => {
      if (!confirm(t('sumDelConfirm', { label: it.label }))) return;
      try {
        await api(`/api/summaries?bot=${encodeURIComponent(state.currentBotId)}`, {
          method: 'POST',
          body: { action: 'delete', chatKey: it.chatKey },
        });
        await refreshCurrentDataView();
        showToast(t('sumDeletedToast', { label: it.label }));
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
      <div class="view-title">${escapeHtml(t('tlTitle'))} <span class="pill pill-accent">${escapeHtml(getCurrentBotName())}</span></div>
      <div class="view-sub">
        <span class="pill">${escapeHtml(t('tlDate', { day: tl.day || formatLocalDay() }))}</span>
        <span>${escapeHtml(t('tlCount', { n: allItems.length }))}</span>
        ${tl.updatedAt ? `<span>${escapeHtml(t('updatedAt', { time: formatLocalDateTime(tl.updatedAt) }))}</span>` : ''}
      </div>
    </div>
    <div class="view-actions">
      <button id="refreshTlBtn" class="btn btn-ghost btn-sm" type="button">${escapeHtml(t('refreshBtn'))}</button>
      ${allItems.length ? `<button id="clearTlBtn" class="btn btn-danger btn-sm" type="button">${escapeHtml(t('tlClearBtn'))}</button>` : ''}
    </div>
  `;
  header.querySelector('#refreshTlBtn').addEventListener('click', refreshCurrentDataView);
  header.querySelector('#clearTlBtn')?.addEventListener('click', async () => {
    if (!confirm(t('tlClearConfirm'))) return;
    await saveTimelineItems([], t('tlClearedToast'));
  });
  frag.appendChild(header);

  const card = document.createElement('section');
  card.className = 'section-card';

  const addBar = document.createElement('div');
  addBar.className = 'quick-add-bar';
  addBar.innerHTML = `
    <input id="newTlTime" class="text-input" style="width:92px;font-family:ui-monospace,Consolas,monospace" value="${escapeHtml(formatLocalHm())}" placeholder="HH:MM" />
    <select id="newTlSource" class="select-input" style="width:128px">
      <option value="私聊">${escapeHtml(t('srcPrivate'))}</option>
      <option value="亲密群">${escapeHtml(t('srcTrustedGroup'))}</option>
      <option value="群聊">${escapeHtml(t('srcGroup'))}</option>
      <option value="日常">${escapeHtml(t('srcDaily'))}</option>
    </select>
    <input id="newTlText" class="text-input grow" placeholder="${escapeHtml(t('tlTextPh'))}" />
    <button id="addTlBtn" class="btn btn-primary btn-sm" type="button">${escapeHtml(t('tlAddBtn'))}</button>
  `;
  const submitNode = async () => {
    const time = addBar.querySelector('#newTlTime').value.trim() || formatLocalHm();
    const source = addBar.querySelector('#newTlSource').value.trim() || '私聊';
    const text = addBar.querySelector('#newTlText').value.trim();
    if (!text) {
      showToast(t('tlEmptyTextErr'), 'err');
      return;
    }
    await saveTimelineItems([...allItems, { time, source, text }], t('tlAddedToast'));
  };
  addBar.querySelector('#addTlBtn').addEventListener('click', submitNode);
  addBar.querySelector('#newTlText').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submitNode();
  });
  card.appendChild(addBar);

  const indexed = allItems
    .map((item, idx) => ({ item, idx }))
    .filter(({ item }) => !q || `${item.time} ${item.source} ${translateTimelineSource(item.source)} ${item.text}`.toLowerCase().includes(q));

  if (!indexed.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.innerHTML = `<div class="empty-state-icon">🗓️</div><div>${escapeHtml(q ? t('tlNoMatch') : t('tlEmpty'))}</div>`;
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
            <button class="btn btn-primary btn-sm save-tl-btn" type="button">${escapeHtml(t('savePlain'))}</button>
            <button class="btn btn-ghost btn-sm cancel-tl-btn" type="button">${escapeHtml(t('cancelBtn'))}</button>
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
          await saveTimelineItems(next, t('tlUpdatedToast'));
        });
      } else {
        const srcCls = item.source === '亲密群' ? 'pill-pink' : item.source === '私聊' ? 'pill-accent' : '';
        node.innerHTML = `
          <div class="timeline-node-main">
            <div class="timeline-node-head">
              <span class="timeline-time">${escapeHtml(item.time || '--:--')}</span>
              <span class="pill ${srcCls}">${escapeHtml(translateTimelineSource(item.source || '私聊'))}</span>
            </div>
            <div class="timeline-text">${escapeHtml(item.text || '')}</div>
          </div>
          <div class="timeline-actions">
            ${idx > 0 ? `<button class="btn btn-ghost btn-sm move-up-btn" type="button" title="${escapeHtml(t('tlMoveUp'))}">↑</button>` : ''}
            ${idx < allItems.length - 1 ? `<button class="btn btn-ghost btn-sm move-down-btn" type="button" title="${escapeHtml(t('tlMoveDown'))}">↓</button>` : ''}
            <button class="btn btn-ghost btn-sm edit-tl-btn" type="button">${escapeHtml(t('editBtn'))}</button>
            <button class="btn btn-danger btn-sm del-tl-btn" type="button">${escapeHtml(t('deleteBtn'))}</button>
          </div>
        `;
        node.querySelector('.move-up-btn')?.addEventListener('click', async () => {
          const next = [...allItems];
          [next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
          await saveTimelineItems(next, t('tlReorderedToast'));
        });
        node.querySelector('.move-down-btn')?.addEventListener('click', async () => {
          const next = [...allItems];
          [next[idx], next[idx + 1]] = [next[idx + 1], next[idx]];
          await saveTimelineItems(next, t('tlReorderedToast'));
        });
        node.querySelector('.edit-tl-btn').addEventListener('click', () => {
          state.timelineEditingIdx = idx;
          renderContent();
        });
        node.querySelector('.del-tl-btn').addEventListener('click', async () => {
          const next = allItems.filter((_, i) => i !== idx);
          await saveTimelineItems(next, t('tlDeletedToast'));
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
    box.textContent = t('loadingData');
    return box;
  }
  if (state.viewError) {
    const box = document.createElement('div');
    box.className = 'loading-box';
    box.style.color = 'var(--danger)';
    box.textContent = t('loadFailed', { err: state.viewError });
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
      showToast(t('envSavedToast'));
      showSaveNoticeModal({ needsRestart: true, kind: 'env', changedSections: [] });
      return;
    }

    let configToSave = state.config;
    let rawMode = false;
    if (state.currentTab === 'raw') {
      try {
        configToSave = JSON.parse(state.rawJsonText);
      } catch (e) {
        showToast(t('rawSaveErr', { err: e.message }), 'err');
        return;
      }
      rawMode = true;
    }

    const prevConfigStr = state.originalConfigStr;
    const res = await api(`/api/config?bot=${encodeURIComponent(state.currentBotId)}`, {
      method: 'POST',
      body: { config: configToSave, rawMode },
    });
    const changedSections = getChangedTopSections(prevConfigStr, res.config);
    state.config = res.config;
    state.originalConfigStr = JSON.stringify(state.config);
    state.rawJsonText = JSON.stringify(state.config, null, 2);
    state.rawDirty = false;
    updateDirtyIndicator();
    renderContent();
    showToast(t('configSavedToast'));
    showSaveNoticeModal({ needsRestart: true, kind: 'config', changedSections });
    runAutoProbe({ silent: true });
  } catch (err) {
    showToast(t('saveFailedToast', { err: err.message }), 'err');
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

  setLang(getLang());
  applyStaticI18n();

  $('saveNoticeOk')?.addEventListener('click', closeSaveNoticeModal);
  $('saveNoticeClose')?.addEventListener('click', closeSaveNoticeModal);
  $('saveNoticeModal')?.addEventListener('click', (e) => {
    if (e.target === $('saveNoticeModal')) closeSaveNoticeModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('saveNoticeModal')?.classList.contains('hidden')) {
      closeSaveNoticeModal();
    }
  });

  $('langBtn')?.addEventListener('click', () => {
    toggleLang();
    applyStaticI18n();
    renderBotDropdown();
    renderContent();
  });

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
    showToast(t('restoredToast'));
  });

  $('probeBtn').addEventListener('click', () => runAutoProbe({ silent: false }));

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
    applyStaticI18n();
    renderContent();
  } catch (err) {
    $('contentArea').innerHTML = `<div class="loading-box" style="color:var(--danger)">${escapeHtml(t('loadFailed', { err: err.message }))}</div>`;
  }
}

init();
