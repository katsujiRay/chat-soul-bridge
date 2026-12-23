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
  isPlainObject,
  listBotTargets,
  mergeConfigPreservingComments,
  parseEnvEntries,
  writeTextAtomicWithBackup,
} from '../src/config-ui-core.js';
import { CODE_ROOT } from '../src/runtime.js';
import { findFreePort, probeOneBotLogin } from '../src/snowluma-ensure.js';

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
      if (req.method === 'GET' && pathname === '/app.js') {
        const js = fs.readFileSync(path.join(uiDir, 'app.js'), 'utf8');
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
