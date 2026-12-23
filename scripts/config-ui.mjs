/**
 * 本地可视化配置面板服务端（scripts/config-ui.mjs）
 *
 * 用法：
 *   npm run ui
 *   node scripts/config-ui.mjs [--port=18790] [--no-open]
 *
 * 安全设计：
 *   - 严格只绑定 127.0.0.1（不暴露局域网/公网）；
 *   - 每次启动生成随机一次性会话 Token，所有 /api/* 请求必须携带 X-UI-Token 校验；
 *   - 保存 config.json 与 .env 时均自动留 .bak-ui 备份并采用 tmp -> renameSync 原子写盘。
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyEnvUpdates,
  getAffectionTierLabel,
  getMoodTierLabel,
  isPlainObject,
  listBotTargets,
  listDiaryDays,
  mergeConfigPreservingComments,
  parseEnvEntries,
  resolveBotDiaryDir,
  writeTextAtomicWithBackup,
} from '../src/config-ui-core.js';
import { formatNow } from '../src/memory.js';
import { CODE_ROOT } from '../src/runtime.js';
import { findFreePort, probeOneBotLogin } from '../src/snowluma-ensure.js';
import { parseDueAt } from '../src/todos.js';

const __filename = fileURLToPath(import.meta.url);
const DEFAULT_UI_DIR = path.join(CODE_ROOT, 'ui');

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('JSON 格式无效'));
      }
    });
    req.on('error', reject);
  });
}

function openBrowserUrl(url) {
  try {
    if (process.platform === 'win32') {
      const child = spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, windowsHide: true, stdio: 'ignore' });
      child.unref();
    } else if (process.platform === 'darwin') {
      const child = spawn('open', [url], { detached: true, stdio: 'ignore' });
      child.unref();
    } else {
      const child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
      child.unref();
    }
  } catch {}
}

function loadLayeredEnvSnapshot(codeRoot, botDir) {
  const merged = { ...process.env };
  const readInto = (p) => {
    if (!fs.existsSync(p)) return;
    for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const m = t.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/);
      if (!m) continue;
      let val = m[2].trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      merged[m[1]] = val;
    }
  };
  readInto(path.join(codeRoot, '.env'));
  if (path.resolve(botDir).toLowerCase() !== path.resolve(codeRoot).toLowerCase()) {
    readInto(path.join(botDir, '.env'));
  }
  return merged;
}

function expandEnv(str, envMap) {
  return String(str ?? '').replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, k) => envMap[k] || '');
}

export async function startConfigUiServer({
  codeRoot = CODE_ROOT,
  uiDir = DEFAULT_UI_DIR,
  port = 18790,
  openBrowser = true,
  log = console.log,
} = {}) {
  const root = path.resolve(codeRoot);
  const sessionToken = crypto.randomBytes(24).toString('hex');
  const listenPort = port === 0 ? 0 : await findFreePort(port, new Set(), '127.0.0.1', 50);

  const resolveTarget = (botIdParam) => {
    const bots = listBotTargets(root);
    const id = String(botIdParam || '').trim();
    if (!id) return bots[0];
    return bots.find((b) => b.id === id) || null;
  };

  const loadExampleConfig = () => {
    const p = path.join(root, 'config.example.json');
    if (!fs.existsSync(p)) return {};
    try {
      return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch {
      return {};
    }
  };

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = reqUrl.pathname;

      // 静态前端资源
      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        const html = fs.readFileSync(path.join(uiDir, 'index.html'), 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(html);
        return;
      }
      if (req.method === 'GET' && pathname === '/style.css') {
        const css = fs.readFileSync(path.join(uiDir, 'style.css'), 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(css);
        return;
      }
      if (req.method === 'GET' && (pathname === '/app.js' || pathname === '/i18n.js')) {
        const js = fs.readFileSync(path.join(uiDir, pathname.slice(1)), 'utf8');
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(js);
        return;
      }

      // 所有 /api/* 必须通过一次性随机 Token 校验，防跨站 CSRF
      if (pathname.startsWith('/api/')) {
        const headerToken = String(req.headers['x-ui-token'] || '').trim();
        if (!headerToken || headerToken !== sessionToken) {
          sendJson(res, 401, { ok: false, error: '无效的会话令牌，请通过启动时打开的链接访问' });
          return;
        }
      }

      if (req.method === 'GET' && pathname === '/api/bots') {
        const bots = listBotTargets(root);
        sendJson(res, 200, {
          ok: true,
          codeRoot: root,
          rootEnvExists: fs.existsSync(path.join(root, '.env')),
          bots,
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/config') {
        const target = resolveTarget(reqUrl.searchParams.get('bot'));
        if (!target) {
          sendJson(res, 404, { ok: false, error: '找不到指定 Bot 实例' });
          return;
        }
        const configPath = path.join(target.dir, 'config.json');
        const exampleConfig = loadExampleConfig();
        let config = {};
        let existed = false;
        let modifiedAt = 0;
        if (fs.existsSync(configPath)) {
          existed = true;
          modifiedAt = fs.statSync(configPath).mtimeMs;
          config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        } else {
          config = exampleConfig;
        }
        sendJson(res, 200, {
          ok: true,
          bot: target,
          existed,
          configPath,
          modifiedAt,
          config,
          exampleConfig,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/config') {
        const target = resolveTarget(reqUrl.searchParams.get('bot'));
        if (!target) {
          sendJson(res, 404, { ok: false, error: '找不到指定 Bot 实例' });
          return;
        }
        const body = await readJsonBody(req);
        if (!isPlainObject(body.config)) {
          sendJson(res, 400, { ok: false, error: 'config 必须为合法的 JSON 对象' });
          return;
        }
        const configPath = path.join(target.dir, 'config.json');
        let diskObj = {};
        if (fs.existsSync(configPath)) {
          try {
            diskObj = JSON.parse(fs.readFileSync(configPath, 'utf8'));
          } catch {
            diskObj = {};
          }
        }
        const nextObj = body.rawMode === true ? body.config : mergeConfigPreservingComments(diskObj, body.config);
        writeTextAtomicWithBackup(configPath, `${JSON.stringify(nextObj, null, 2)}\n`);
        sendJson(res, 200, {
          ok: true,
          configPath,
          modifiedAt: fs.statSync(configPath).mtimeMs,
          config: nextObj,
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/env') {
        const scope = String(reqUrl.searchParams.get('scope') || 'root').trim();
        let envDir = root;
        let scopeLabel = '根目录共用 .env（所有 Bot 默认继承）';
        if (scope !== 'root') {
          const target = resolveTarget(scope);
          if (!target) {
            sendJson(res, 404, { ok: false, error: '找不到指定 Bot 实例' });
            return;
          }
          envDir = target.dir;
          scopeLabel = `${target.label} 专属 .env（仅覆盖当前 Bot）`;
        }
        const envPath = path.join(envDir, '.env');
        const exampleEnvPath = path.join(root, '.env.example');
        const existed = fs.existsSync(envPath);
        const entries = parseEnvEntries(envPath, scope === 'root' ? exampleEnvPath : '');
        sendJson(res, 200, {
          ok: true,
          scope,
          scopeLabel,
          envPath,
          existed,
          entries,
          rawText: existed ? fs.readFileSync(envPath, 'utf8') : '',
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/env') {
        const scope = String(reqUrl.searchParams.get('scope') || 'root').trim();
        let envDir = root;
        if (scope !== 'root') {
          const target = resolveTarget(scope);
          if (!target) {
            sendJson(res, 404, { ok: false, error: '找不到指定 Bot 实例' });
            return;
          }
          envDir = target.dir;
        }
        const body = await readJsonBody(req);
        const envPath = path.join(envDir, '.env');
        const existingRaw = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
        let nextRaw = '';
        if (body.rawMode === true) {
          nextRaw = String(body.rawText ?? '');
          if (nextRaw && !nextRaw.endsWith('\n')) nextRaw += '\n';
        } else {
          if (!Array.isArray(body.items)) {
            sendJson(res, 400, { ok: false, error: 'items 必须为数组' });
            return;
          }
          nextRaw = applyEnvUpdates(existingRaw, body.items);
        }
        writeTextAtomicWithBackup(envPath, nextRaw);
        const exampleEnvPath = path.join(root, '.env.example');
        sendJson(res, 200, {
          ok: true,
          envPath,
          entries: parseEnvEntries(envPath, scope === 'root' ? exampleEnvPath : ''),
          rawText: nextRaw,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/probe') {
        const target = resolveTarget(reqUrl.searchParams.get('bot'));
        if (!target) {
          sendJson(res, 404, { ok: false, error: '找不到指定 Bot 实例' });
          return;
        }
        const body = await readJsonBody(req);
        const envMap = loadLayeredEnvSnapshot(root, target.dir);
        let httpUrl = String(body.httpUrl || '').trim();
        let accessToken = String(body.accessToken || '').trim();
        if (!httpUrl) {
          const cfgPath = path.join(target.dir, 'config.json');
          if (fs.existsSync(cfgPath)) {
            const c = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
            httpUrl = String(c?.snowluma?.httpUrl || '');
            accessToken = accessToken || String(c?.snowluma?.accessToken || '');
          }
        }
        const resolvedUrl = expandEnv(httpUrl, envMap);
        const resolvedToken = expandEnv(accessToken, envMap);
        const probe = await probeOneBotLogin(resolvedUrl, resolvedToken, 2000);
        sendJson(res, 200, {
          ok: true,
          httpUrl: resolvedUrl,
          online: probe.ok,
          userId: probe.userId,
          nickname: probe.nickname,
        });
        return;
      }

      // === 1. 心情 / 好感度 (state/emotion.json) ===
      if (req.method === 'GET' && pathname === '/api/emotion') {
        const target = resolveTarget(reqUrl.searchParams.get('bot'));
        if (!target) {
          sendJson(res, 404, { ok: false, error: '找不到指定 Bot 实例' });
          return;
        }
        const fp = path.join(target.dir, 'state', 'emotion.json');
        let data = { affection: { score: 50, history: [] }, mood: { value: 0, reason: '', history: [] } };
        let existed = false;
        if (fs.existsSync(fp)) {
          existed = true;
          try {
            data = JSON.parse(fs.readFileSync(fp, 'utf8'));
          } catch {}
        }
        const affScore = Number(data?.affection?.score ?? 50);
        const moodVal = Number(data?.mood?.value ?? 0);
        sendJson(res, 200, {
          ok: true,
          existed,
          filePath: fp,
          affectionTier: getAffectionTierLabel(affScore),
          moodTier: getMoodTierLabel(moodVal),
          data,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/emotion') {
        const target = resolveTarget(reqUrl.searchParams.get('bot'));
        if (!target) {
          sendJson(res, 404, { ok: false, error: '找不到指定 Bot 实例' });
          return;
        }
        const body = await readJsonBody(req);
        const fp = path.join(target.dir, 'state', 'emotion.json');
        let cur = { affection: { score: 50, history: [] }, mood: { value: 0, reason: '', history: [] } };
        if (fs.existsSync(fp)) {
          try {
            cur = JSON.parse(fs.readFileSync(fp, 'utf8'));
          } catch {}
        }
        cur.affection = isPlainObject(cur.affection) ? cur.affection : { score: 50, history: [] };
        cur.mood = isPlainObject(cur.mood) ? cur.mood : { value: 0, reason: '', history: [] };
        cur.affection.history = Array.isArray(cur.affection.history) ? cur.affection.history : [];
        cur.mood.history = Array.isArray(cur.mood.history) ? cur.mood.history : [];

        const nowLabel = formatNow();
        if (body.affectionScore !== undefined && Number.isFinite(Number(body.affectionScore))) {
          const nextScore = Math.max(0, Math.min(100, Math.round(Number(body.affectionScore) * 100) / 100));
          const delta = Math.round((nextScore - Number(cur.affection.score || 0)) * 100) / 100;
          cur.affection.score = nextScore;
          if (delta !== 0) {
            cur.affection.history.push({
              time: nowLabel,
              delta,
              score: nextScore,
              type: 'ui',
              reason: String(body.affectionReason || '通过可视化面板手动调整').trim().slice(0, 120),
            });
            cur.affection.history = cur.affection.history.slice(-40);
          }
        }
        if (body.moodValue !== undefined && Number.isFinite(Number(body.moodValue))) {
          const nextMood = Math.max(-100, Math.min(100, Math.round(Number(body.moodValue))));
          const delta = nextMood - Number(cur.mood.value || 0);
          const reason = String(body.moodReason ?? cur.mood.reason ?? '').trim().slice(0, 120);
          cur.mood.value = nextMood;
          cur.mood.reason = reason;
          cur.mood.updatedAt = Date.now();
          if (delta !== 0 || body.moodReason !== undefined) {
            cur.mood.history.push({
              time: nowLabel,
              delta,
              value: nextMood,
              reason: reason || '通过可视化面板手动调整',
            });
            cur.mood.history = cur.mood.history.slice(-40);
          }
        }
        writeTextAtomicWithBackup(fp, `${JSON.stringify(cur, null, 2)}\n`);
        sendJson(res, 200, {
          ok: true,
          filePath: fp,
          affectionTier: getAffectionTierLabel(cur.affection.score),
          moodTier: getMoodTierLabel(cur.mood.value),
          data: cur,
        });
        return;
      }

      // === 2. 日记 (tools/Diary/YYYY-MM-DD.md) ===
      if (req.method === 'GET' && pathname === '/api/diaries') {
        const target = resolveTarget(reqUrl.searchParams.get('bot'));
        if (!target) {
          sendJson(res, 404, { ok: false, error: '找不到指定 Bot 实例' });
          return;
        }
        let botCfg = {};
        try {
          botCfg = JSON.parse(fs.readFileSync(path.join(target.dir, 'config.json'), 'utf8'));
        } catch {}
        const diaryDir = resolveBotDiaryDir(target.dir, botCfg);
        const days = listDiaryDays(diaryDir);
        sendJson(res, 200, { ok: true, diaryDir, days });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/diary') {
        const target = resolveTarget(reqUrl.searchParams.get('bot'));
        if (!target) {
          sendJson(res, 404, { ok: false, error: '找不到指定 Bot 实例' });
          return;
        }
        const day = String(reqUrl.searchParams.get('day') || '').trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
          sendJson(res, 400, { ok: false, error: '日期格式须为 YYYY-MM-DD' });
          return;
        }
        let botCfg = {};
        try {
          botCfg = JSON.parse(fs.readFileSync(path.join(target.dir, 'config.json'), 'utf8'));
        } catch {}
        const diaryDir = resolveBotDiaryDir(target.dir, botCfg);
        const fp = path.join(diaryDir, `${day}.md`);
        const existed = fs.existsSync(fp);
        const content = existed ? fs.readFileSync(fp, 'utf8') : '';
        sendJson(res, 200, { ok: true, day, existed, filePath: fp, content });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/diary') {
        const target = resolveTarget(reqUrl.searchParams.get('bot'));
        if (!target) {
          sendJson(res, 404, { ok: false, error: '找不到指定 Bot 实例' });
          return;
        }
        const body = await readJsonBody(req);
        const day = String(body.day || '').trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
          sendJson(res, 400, { ok: false, error: '日期格式须为 YYYY-MM-DD' });
          return;
        }
        let botCfg = {};
        try {
          botCfg = JSON.parse(fs.readFileSync(path.join(target.dir, 'config.json'), 'utf8'));
        } catch {}
        const diaryDir = resolveBotDiaryDir(target.dir, botCfg);
        const fp = path.join(diaryDir, `${day}.md`);
        if (body.delete === true) {
          if (fs.existsSync(fp)) {
            writeTextAtomicWithBackup(fp, fs.readFileSync(fp, 'utf8'));
            fs.unlinkSync(fp);
          }
          sendJson(res, 200, { ok: true, deleted: true, day, days: listDiaryDays(diaryDir) });
          return;
        }
        const content = String(body.content ?? '');
        writeTextAtomicWithBackup(fp, content.endsWith('\n') ? content : `${content}\n`);
        sendJson(res, 200, { ok: true, day, filePath: fp, days: listDiaryDays(diaryDir) });
        return;
      }

      // === 3. 待办 (state/todos.json) ===
      if (req.method === 'GET' && pathname === '/api/todos') {
        const target = resolveTarget(reqUrl.searchParams.get('bot'));
        if (!target) {
          sendJson(res, 404, { ok: false, error: '找不到指定 Bot 实例' });
          return;
        }
        const fp = path.join(target.dir, 'state', 'todos.json');
        let items = [];
        if (fs.existsSync(fp)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
            if (Array.isArray(parsed)) items = parsed;
          } catch {}
        }
        sendJson(res, 200, { ok: true, filePath: fp, items });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/todos') {
        const target = resolveTarget(reqUrl.searchParams.get('bot'));
        if (!target) {
          sendJson(res, 404, { ok: false, error: '找不到指定 Bot 实例' });
          return;
        }
        const body = await readJsonBody(req);
        const fp = path.join(target.dir, 'state', 'todos.json');
        let items = [];
        if (fs.existsSync(fp)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
            if (Array.isArray(parsed)) items = parsed;
          } catch {}
        }

        const action = String(body.action || 'replace');
        if (action === 'add') {
          const content = String(body.content || '').trim().slice(0, 120);
          if (!content) {
            sendJson(res, 400, { ok: false, error: '待办内容不能为空' });
            return;
          }
          const nowMs = Date.now();
          let duePart = {};
          if (String(body.dueAt || '').trim()) {
            const parsed = parseDueAt(body.dueAt, nowMs);
            if (!parsed) {
              sendJson(res, 400, { ok: false, error: `无法识别到期时间 "${body.dueAt}"，示例：+30m / 明天 09:00 / 2026-12-24 10:00` });
              return;
            }
            duePart = { dueAt: parsed.dueAtLabel, dueAtMs: parsed.dueAtMs };
          }
          const nextId = items.reduce((m, it) => Math.max(m, Number(it?.id || 0)), 0) + 1;
          items.push({
            id: nextId,
            content,
            ...duePart,
            createdAt: formatNow(new Date(nowMs)),
            createdAtMs: nowMs,
            staleAskedAt: 0,
          });
        } else if (action === 'delete') {
          const id = Number(body.id || 0);
          items = items.filter((it) => Number(it?.id) !== id);
        } else if (action === 'update') {
          const id = Number(body.id || 0);
          const idx = items.findIndex((it) => Number(it?.id) === id);
          if (idx < 0) {
            sendJson(res, 404, { ok: false, error: '找不到该待办条目' });
            return;
          }
          const content = String(body.content || '').trim().slice(0, 120);
          if (!content) {
            sendJson(res, 400, { ok: false, error: '待办内容不能为空' });
            return;
          }
          const nextItem = { ...items[idx], content };
          if (body.dueAt !== undefined) {
            const rawDue = String(body.dueAt || '').trim();
            if (!rawDue) {
              delete nextItem.dueAt;
              delete nextItem.dueAtMs;
            } else {
              const parsed = parseDueAt(rawDue, Date.now());
              if (!parsed) {
                sendJson(res, 400, { ok: false, error: `无法识别到期时间 "${rawDue}"` });
                return;
              }
              nextItem.dueAt = parsed.dueAtLabel;
              nextItem.dueAtMs = parsed.dueAtMs;
            }
          }
          items[idx] = nextItem;
        } else if (Array.isArray(body.items)) {
          items = body.items;
        }

        writeTextAtomicWithBackup(fp, `${JSON.stringify(items, null, 2)}\n`);
        sendJson(res, 200, { ok: true, filePath: fp, items });
        return;
      }

      // === 4. 长期小本本 (state/memory.json) ===
      if (req.method === 'GET' && pathname === '/api/memory') {
        const target = resolveTarget(reqUrl.searchParams.get('bot'));
        if (!target) {
          sendJson(res, 404, { ok: false, error: '找不到指定 Bot 实例' });
          return;
        }
        const fp = path.join(target.dir, 'state', 'memory.json');
        let store = {};
        if (fs.existsSync(fp)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
            if (isPlainObject(parsed)) store = parsed;
          } catch {}
        }
        const items = Object.entries(store).map(([key, v]) => ({
          key,
          value: typeof v === 'string' ? v : String(v?.value ?? ''),
          updatedAt: typeof v === 'object' && v ? String(v.updatedAt || '') : '',
        }));
        sendJson(res, 200, { ok: true, filePath: fp, items });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/memory') {
        const target = resolveTarget(reqUrl.searchParams.get('bot'));
        if (!target) {
          sendJson(res, 404, { ok: false, error: '找不到指定 Bot 实例' });
          return;
        }
        const body = await readJsonBody(req);
        const fp = path.join(target.dir, 'state', 'memory.json');
        let store = {};
        if (fs.existsSync(fp)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
            if (isPlainObject(parsed)) store = parsed;
          } catch {}
        }
        const action = String(body.action || 'upsert');
        if (action === 'delete') {
          const key = String(body.key || '').trim();
          delete store[key];
        } else {
          const key = String(body.key || '').trim();
          const oldKey = String(body.oldKey || '').trim();
          const value = String(body.value || '').trim();
          if (!key || !value) {
            sendJson(res, 400, { ok: false, error: '标题和内容均不能为空' });
            return;
          }
          if (oldKey && oldKey !== key) {
            delete store[oldKey];
          }
          store[key] = { value, updatedAt: formatNow() };
        }
        writeTextAtomicWithBackup(fp, `${JSON.stringify(store, null, 2)}\n`);
        const items = Object.entries(store).map(([key, v]) => ({
          key,
          value: typeof v === 'string' ? v : String(v?.value ?? ''),
          updatedAt: typeof v === 'object' && v ? String(v.updatedAt || '') : '',
        }));
        sendJson(res, 200, { ok: true, filePath: fp, items });
        return;
      }

      // === 5. 总结 (state/summaries.json) ===
      if (req.method === 'GET' && pathname === '/api/summaries') {
        const target = resolveTarget(reqUrl.searchParams.get('bot'));
        if (!target) {
          sendJson(res, 404, { ok: false, error: '找不到指定 Bot 实例' });
          return;
        }
        const fp = path.join(target.dir, 'state', 'summaries.json');
        let botCfg = {};
        try {
          botCfg = JSON.parse(fs.readFileSync(path.join(target.dir, 'config.json'), 'utf8'));
        } catch {}
        let store = {};
        if (fs.existsSync(fp)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
            if (isPlainObject(parsed)) store = parsed;
          } catch {}
        }
        const trustedSet = new Set((botCfg?.memoryPrivacy?.trustedGroups || []).map(String));
        const inactiveMs = Math.max(5, Number(botCfg?.summary?.inactiveInjectMinutes ?? 120)) * 60 * 1000;
        const now = Date.now();
        const items = Object.entries(store)
          .filter(([k]) => k.startsWith('group:') || k.startsWith('private:'))
          .map(([chatKey, rec]) => {
            const isGroup = chatKey.startsWith('group:');
            const gid = isGroup ? chatKey.slice('group:'.length) : '';
            const humanTs = Number(rec?.lastHumanMsgTs || rec?.lastMsgTs || 0);
            const humanMs = humanTs > 0 ? humanTs * 1000 : Number(rec?.writtenAt || rec?.updatedAt || 0);
            const inactiveMin = humanMs > 0 ? Math.max(0, Math.round((now - humanMs) / 60000)) : 0;
            const active = !isGroup || (humanMs > 0 && now - humanMs <= inactiveMs);
            return {
              chatKey,
              isGroup,
              isTrusted: isGroup && trustedSet.has(gid),
              label: isGroup ? (trustedSet.has(gid) ? `亲密群 ${gid}` : `群 ${gid}`) : `私聊 ${chatKey.slice('private:'.length)}`,
              active,
              inactiveMinutes: inactiveMin,
              day: String(rec?.day || store?._meta?.day || ''),
              mode: String(rec?.mode || 'llm'),
              sourceCount: Number(rec?.sourceCount || 0),
              lastHumanMsgTs: humanTs,
              writtenAt: Number(rec?.writtenAt || rec?.updatedAt || 0),
              text: String(rec?.text || ''),
            };
          })
          .sort((a, b) => Number(b.active) - Number(a.active) || b.lastHumanMsgTs - a.lastHumanMsgTs);
        sendJson(res, 200, { ok: true, filePath: fp, meta: store._meta || {}, items });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/summaries') {
        const target = resolveTarget(reqUrl.searchParams.get('bot'));
        if (!target) {
          sendJson(res, 404, { ok: false, error: '找不到指定 Bot 实例' });
          return;
        }
        const body = await readJsonBody(req);
        const fp = path.join(target.dir, 'state', 'summaries.json');
        let store = {};
        if (fs.existsSync(fp)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
            if (isPlainObject(parsed)) store = parsed;
          } catch {}
        }
        const action = String(body.action || 'update');
        if (action === 'clear_all') {
          store = { _meta: { day: store?._meta?.day || '', resetAt: Date.now() } };
        } else if (action === 'delete') {
          const chatKey = String(body.chatKey || '').trim();
          delete store[chatKey];
        } else {
          const chatKey = String(body.chatKey || '').trim();
          const text = String(body.text || '').trim();
          if (!chatKey || !text) {
            sendJson(res, 400, { ok: false, error: 'chatKey 和摘要正文不能为空' });
            return;
          }
          const prev = isPlainObject(store[chatKey]) ? store[chatKey] : {};
          const now = Date.now();
          store[chatKey] = {
            ...prev,
            text,
            writtenAt: now,
            updatedAt: now,
          };
        }
        writeTextAtomicWithBackup(fp, `${JSON.stringify(store, null, 2)}\n`);
        sendJson(res, 200, { ok: true, filePath: fp });
        return;
      }

      // === 6. 时间线 (state/today-timeline.json) ===
      if (req.method === 'GET' && pathname === '/api/timeline') {
        const target = resolveTarget(reqUrl.searchParams.get('bot'));
        if (!target) {
          sendJson(res, 404, { ok: false, error: '找不到指定 Bot 实例' });
          return;
        }
        const fp = path.join(target.dir, 'state', 'today-timeline.json');
        let data = { day: '', lastMsgId: 0, updatedAt: 0, items: [] };
        if (fs.existsSync(fp)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
            if (isPlainObject(parsed)) {
              data = { ...data, ...parsed, items: Array.isArray(parsed.items) ? parsed.items : [] };
            }
          } catch {}
        }
        sendJson(res, 200, { ok: true, filePath: fp, data });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/timeline') {
        const target = resolveTarget(reqUrl.searchParams.get('bot'));
        if (!target) {
          sendJson(res, 404, { ok: false, error: '找不到指定 Bot 实例' });
          return;
        }
        const body = await readJsonBody(req);
        const fp = path.join(target.dir, 'state', 'today-timeline.json');
        let data = { day: new Date().toISOString().slice(0, 10), lastMsgId: 0, updatedAt: Date.now(), items: [] };
        if (fs.existsSync(fp)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
            if (isPlainObject(parsed)) {
              data = { ...data, ...parsed, items: Array.isArray(parsed.items) ? parsed.items : [] };
            }
          } catch {}
        }
        if (Array.isArray(body.items)) {
          data.items = body.items
            .map((it) => ({
              time: String(it?.time || '').trim().slice(0, 10) || '--:--',
              source: String(it?.source || '私聊').trim().slice(0, 12),
              text: String(it?.text || '').trim().slice(0, 160),
            }))
            .filter((it) => it.text);
          data.updatedAt = Date.now();
        }
        writeTextAtomicWithBackup(fp, `${JSON.stringify(data, null, 2)}\n`);
        sendJson(res, 200, { ok: true, filePath: fp, data });
        return;
      }

      sendJson(res, 404, { ok: false, error: '未找到接口' });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err?.message || String(err) });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, '127.0.0.1', resolve);
  });

  const actualPort = server.address().port;
  const url = `http://127.0.0.1:${actualPort}/?token=${sessionToken}`;
  log(`\n[config-ui] 可视化配置面板已启动（仅限本机访问）：`);
  log(`  地址: ${url}`);
  log(`  目录: ${root}`);
  log(`  按 Ctrl+C 可随时关闭面板。\n`);

  if (openBrowser) {
    openBrowserUrl(url);
  }

  return {
    server,
    port: actualPort,
    token: sessionToken,
    url,
    close: () => new Promise((r) => server.close(r)),
  };
}

// 直接作为 CLI 运行时启动服务
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  const args = process.argv.slice(2);
  let port = 18790;
  let openBrowser = true;
  for (const a of args) {
    if (a.startsWith('--port=')) port = Number(a.slice('--port='.length)) || 18790;
    if (a === '--no-open') openBrowser = false;
  }
  startConfigUiServer({ port, openBrowser }).catch((err) => {
    console.error('[config-ui] 启动失败:', err?.message || err);
    process.exit(1);
  });
}
