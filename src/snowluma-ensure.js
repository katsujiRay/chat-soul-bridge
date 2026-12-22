/**
 * SnowLuma 启动前自动托管、端口冲突探测避让与自动拉起引擎（src/snowluma-ensure.js）
 *
 * 设计目标：
 *   1. 零写死绝对路径：按优先级读取 --snowluma-dir > config.json snowluma.installDir > .env SNOWLUMA_DIR，
 *      未配置时静默跳过，对远端协议端或手动管理用户 100% 无侵入；
 *   2. 自动确保 SnowLuma runtime.json 开启 hookAutoLoad=true（已登录客户端进程自动挂载）；
 *   3. 自动检查/补全 onebot_<botId>.json，并同时检测「多 Bot 配置撞号」与「系统运行时端口占用冲突」
 *      （通过 get_login_info 区分“本 Bot 自己正在监听”与“被其他进程占用了”）；
 *   4. 发现冲突时自动挑选空闲端口，原子写回 onebot_<botId>.json 与 Bot 的 config.json（保留 ${ENV} 模板）；
 *   5. 若 SnowLuma 未启动，自动以独立后台进程拉起（带 EULA/PRIVACY 同意环境变量、日志落盘、不随桥退出），
 *      并短暂等待挂载就绪；内置文件锁防止同时双击多个 start.bat 并发抢端口或重复拉起。
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

function expandEnvTemplate(val, env = process.env) {
  return String(val ?? '').replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, k) => env[k] || '');
}

function writeJsonAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function normalizeHost(host) {
  const h = String(host || '').trim();
  if (!h || h === '0.0.0.0' || h === '::' || h === '[::]') return '127.0.0.1';
  return h;
}

function normalizePath(p) {
  const s = String(p || '/').trim();
  if (!s || s === '/') return '';
  return s.startsWith('/') ? s.replace(/\/+$/, '') : `/${s.replace(/\/+$/, '')}`;
}

function extractPortFromUrl(urlStr) {
  try {
    const u = new URL(String(urlStr || '').trim());
    const p = Number(u.port || 0);
    return Number.isInteger(p) && p > 0 && p <= 65535 ? p : 0;
  } catch {
    return 0;
  }
}

function replaceUrlPortAndHost(urlStr, { host = '127.0.0.1', port, fallbackProtocol = 'http:', fallbackPath = '' } = {}) {
  const cleanHost = normalizeHost(host);
  try {
    const raw = String(urlStr || '').trim();
    if (raw) {
      // 保留形如 ${TOKEN} 的环境变量模板不被 URL 编码破坏
      const placeholders = [];
      const masked = raw.replace(/\$\{[A-Za-z_][A-Za-z0-9_]*\}/g, (m) => {
        const key = `__ENVPH_${placeholders.length}__`;
        placeholders.push({ key, val: m });
        return key;
      });
      const u = new URL(masked);
      u.hostname = cleanHost;
      u.port = String(port);
      let out = u.toString();
      if (fallbackProtocol === 'http:' && out.endsWith('/') && !raw.endsWith('/')) {
        out = out.slice(0, -1);
      }
      for (const ph of placeholders) {
        out = out.replaceAll(ph.key, ph.val);
      }
      return out;
    }
  } catch {}
  const p = normalizePath(fallbackPath);
  if (fallbackProtocol === 'ws:') {
    return `ws://${cleanHost}:${port}${p || '/'}`;
  }
  return `http://${cleanHost}:${port}${p}`;
}

export function resolveSnowLumaDir({ cliSnowlumaDir = '', botConfig = {}, env = process.env } = {}) {
  const raw =
    String(cliSnowlumaDir || '').trim() ||
    String(botConfig?.snowluma?.installDir || '').trim() ||
    String(env?.SNOWLUMA_DIR || '').trim();
  if (!raw) return '';
  return path.resolve(raw.replace(/^["']|["']$/g, ''));
}

/** 检测指定 host:port 当前是否有服务正在监听 */
export function isPortListening(port, host = '127.0.0.1', timeoutMs = 600) {
  const p = Number(port || 0);
  if (!Number.isInteger(p) || p <= 0 || p > 65535) return Promise.resolve(false);
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: normalizeHost(host), port: p });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try {
        sock.destroy();
      } catch {}
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
  });
}

/** 检测指定 host:port 当前是否空闲可绑定 */
export function canBindPort(port, host = '127.0.0.1') {
  const p = Number(port || 0);
  if (!Number.isInteger(p) || p <= 0 || p > 65535) return Promise.resolve(false);
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => {
      srv.close(() => resolve(true));
    });
    try {
      srv.listen(p, normalizeHost(host));
    } catch {
      resolve(false);
    }
  });
}

/** 向上寻找一个既不在 reservedSet 中、又实际未被系统占用的空闲端口 */
export async function findFreePort(startPort = 5010, reservedSet = new Set(), host = '127.0.0.1', maxTries = 200) {
  let candidate = Math.max(1024, Math.min(65000, Number(startPort) || 5010));
  for (let i = 0; i < maxTries; i++) {
    if (!reservedSet.has(candidate)) {
      const ok = await canBindPort(candidate, host);
      if (ok) return candidate;
    }
    candidate += 1;
    if (candidate > 65500) candidate = 15000;
  }
  throw new Error(`在 ${startPort} 附近尝试 ${maxTries} 个端口仍未找到可用空闲端口`);
}

/** 轻量探测 OneBot HTTP 接口当前登录的账号 */
export async function probeOneBotLogin(httpUrl, accessToken = '', timeoutMs = 1500) {
  const base = String(httpUrl || '').trim().replace(/\/+$/, '');
  if (!base) return { ok: false, userId: '', nickname: '' };
  try {
    const headers = { 'Content-Type': 'application/json' };
    const tok = String(accessToken || '').trim();
    if (tok) headers.Authorization = `Bearer ${tok}`;
    const res = await fetch(`${base}/get_login_info`, {
      method: 'POST',
      headers,
      body: '{}',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ok: false, userId: '', nickname: '' };
    const json = await res.json().catch(() => ({}));
    const uid = String(json?.data?.user_id || '').trim();
    const nick = String(json?.data?.nickname || '').trim();
    if (uid && uid !== '0') {
      return { ok: true, userId: uid, nickname: nick };
    }
    return { ok: false, userId: '', nickname: '' };
  } catch {
    return { ok: false, userId: '', nickname: '' };
  }
}

/** 确保 SnowLuma config/runtime.json 开启 hookAutoLoad=true，并返回 WebUI 监听地址 */
export function ensureRuntimeHookAutoLoad(snowlumaDir, { log = console.log } = {}) {
  const runtimePath = path.join(snowlumaDir, 'config', 'runtime.json');
  let runtime = {};
  let existed = false;
  if (fs.existsSync(runtimePath)) {
    existed = true;
    try {
      runtime = JSON.parse(fs.readFileSync(runtimePath, 'utf8'));
    } catch {
      runtime = {};
    }
  }
  const webuiHost = normalizeHost(runtime.webuiHost || '127.0.0.1');
  const webuiPort = Number(runtime.webuiPort || 5099);
  let updated = false;

  if (runtime.hookAutoLoad !== true) {
    runtime.hookAutoLoad = true;
    if (!existed) {
      runtime.webuiHost = webuiHost;
      runtime.webuiPort = webuiPort;
    }
    writeJsonAtomic(runtimePath, runtime);
    updated = true;
    log(`[snowluma-ensure] 已自动开启 ${path.basename(runtimePath)} 的 hookAutoLoad=true（已登录客户端将自动挂载）`);
  }

  return { runtimePath, webuiHost, webuiPort, updated };
}

/** 扫描 SnowLuma config/ 下其他 Bot 已占用的所有端口 */
export function collectOtherBotPorts(snowlumaDir, selfBotId) {
  const cfgDir = path.join(snowlumaDir, 'config');
  const ports = new Set();
  if (!fs.existsSync(cfgDir)) return ports;

  const selfStr = String(selfBotId || '').trim();
  let entries = [];
  try {
    entries = fs.readdirSync(cfgDir);
  } catch {
    return ports;
  }

  for (const name of entries) {
    const m = name.match(/^onebot(?:11)?_(\d{5,12})\.json$/i);
    if (!m) continue;
    if (m[1] === selfStr) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(cfgDir, name), 'utf8'));
      const netCfg = raw?.networks || raw?.network || {};
      for (const s of [...(netCfg.httpServers || []), ...(netCfg.wsServers || []), ...(netCfg.websocketServers || [])]) {
        const p = Number(s?.port || 0);
        if (Number.isInteger(p) && p > 0) ports.add(p);
      }
    } catch {}
  }
  return ports;
}

async function acquireEnsureLock(lockPath, { staleMs = 15000, waitMs = 6000 } = {}) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + waitMs;
  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8');
      fs.closeSync(fd);
      return () => {
        try {
          fs.unlinkSync(lockPath);
        } catch {}
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') return () => {};
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > staleMs) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {}
      if (Date.now() >= deadline) {
        return () => {};
      }
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}

function buildDefaultOneBotConfig({ host = '127.0.0.1', httpPort, wsPort, accessToken = '' }) {
  return {
    mode: 'snapshot',
    networks: {
      httpServers: [
        {
          name: 'http-default',
          accessToken,
          messageFormat: 'array',
          reportSelfMessage: false,
          host,
          port: httpPort,
          path: '/',
          enableWebSocket: false,
        },
      ],
      httpClients: [],
      wsServers: [
        {
          name: 'ws-default',
          accessToken,
          messageFormat: 'array',
          reportSelfMessage: false,
          host,
          port: wsPort,
          path: '/',
          role: 'Universal',
        },
      ],
      wsClients: [],
    },
    statusCommand: {
      enabled: true,
      swallow: false,
      cooldownSeconds: 5,
      trigger: '#sl',
    },
    historySync: {
      enabled: false,
    },
    notifications: {
      channelIds: [],
    },
  };
}

function spawnSnowLumaDetached(snowlumaDir, { spawnFn = spawn, log = console.log } = {}) {
  const indexMjs = path.join(snowlumaDir, 'index.mjs');
  if (!fs.existsSync(indexMjs)) {
    return { ok: false, error: `找不到 SnowLuma 入口文件: ${indexMjs}` };
  }
  const bundledNode = path.join(snowlumaDir, 'node.exe');
  const nodeBin = fs.existsSync(bundledNode) ? bundledNode : process.execPath;
  const logsDir = path.join(snowlumaDir, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const runLogPath = path.join(logsDir, 'snowluma-run.log');

  let outFd = 'ignore';
  try {
    outFd = fs.openSync(runLogPath, 'a');
  } catch {
    outFd = 'ignore';
  }

  try {
    const child = spawnFn(nodeBin, [indexMjs], {
      cwd: snowlumaDir,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', outFd, outFd],
      env: {
        ...process.env,
        SNOWLUMA_ACCEPT_EULA: '1',
        SNOWLUMA_ACCEPT_PRIVACY: '1',
        PATH: `${snowlumaDir}${path.delimiter}${process.env.PATH || ''}`,
      },
    });
    child?.unref?.();
    if (typeof outFd === 'number') {
      try {
        fs.closeSync(outFd);
      } catch {}
    }
    log(`[snowluma-ensure] 已在后台拉起 SnowLuma (PID: ${child?.pid || '未知'}，日志: ${runLogPath})`);
    return { ok: true, pid: child?.pid || 0, runLogPath };
  } catch (err) {
    if (typeof outFd === 'number') {
      try {
        fs.closeSync(outFd);
      } catch {}
    }
    return { ok: false, error: err?.message || String(err) };
  }
}

/**
 * 启动桥接前的一站式 SnowLuma 预检与自动托管入口
 */
export async function ensureSnowLumaReady({
  snowlumaDir = '',
  botConfigPath = '',
  botId = 0,
  autoLaunch = true,
  waitReadySeconds = 15,
  env = process.env,
  log = console.log,
  spawnFn = spawn,
  probeLoginFn = probeOneBotLogin,
} = {}) {
  if (!botConfigPath || !fs.existsSync(botConfigPath)) {
    return { ok: true, skipped: true, reason: 'no_bot_config' };
  }

  let botConfig;
  try {
    botConfig = JSON.parse(fs.readFileSync(botConfigPath, 'utf8'));
  } catch (err) {
    return { ok: false, skipped: false, reason: 'invalid_bot_config', error: err?.message || String(err) };
  }

  if (botConfig?.snowluma?.autoEnsure === false) {
    return { ok: true, skipped: true, reason: 'disabled_in_config' };
  }

  const resolvedDir = resolveSnowLumaDir({ cliSnowlumaDir: snowlumaDir, botConfig, env });
  if (!resolvedDir) {
    return { ok: true, skipped: true, reason: 'no_snowluma_dir' };
  }
  if (!fs.existsSync(resolvedDir)) {
    log(`[snowluma-ensure] 配置的 SnowLuma 目录不存在，跳过自动托管: ${resolvedDir}`);
    return { ok: true, skipped: true, reason: 'dir_not_found' };
  }

  const resolvedBotId = String(botId || botConfig?.snowluma?.botId || '').trim();
  if (!/^\d{5,12}$/.test(resolvedBotId)) {
    return { ok: true, skipped: true, reason: 'no_bot_id' };
  }

  const lockPath = path.join(resolvedDir, 'config', '.snowluma-ensure.lock');
  const releaseLock = await acquireEnsureLock(lockPath);
  try {
    // 1. 确保 runtime.json 开启 hookAutoLoad=true
    const runtimeInfo = ensureRuntimeHookAutoLoad(resolvedDir, { log });

    // 2. 探测当前 Bot 是否已经在线、以及 SnowLuma 主进程是否已经在跑
    const cfgHttpUrl = expandEnvTemplate(botConfig?.snowluma?.httpUrl || '', env);
    const cfgToken = expandEnvTemplate(botConfig?.snowluma?.accessToken || '', env);
    const initialProbe = cfgHttpUrl ? await probeLoginFn(cfgHttpUrl, cfgToken, 1200) : { ok: false, userId: '' };
    const ownBotOnline = initialProbe.ok && initialProbe.userId === resolvedBotId;
    const snowlumaRunning = ownBotOnline || (await isPortListening(runtimeInfo.webuiPort, runtimeInfo.webuiHost, 600));

    // 3. 读取或创建 onebot_<botId>.json，并检查端口冲突
    const cfgDir = path.join(resolvedDir, 'config');
    fs.mkdirSync(cfgDir, { recursive: true });
    const onebotPath = path.join(cfgDir, `onebot_${resolvedBotId}.json`);
    const otherBotPorts = collectOtherBotPorts(resolvedDir, resolvedBotId);
    const reservedPorts = new Set([...otherBotPorts, runtimeInfo.webuiPort]);

    let onebotJson = null;
    let onebotExisted = false;
    if (fs.existsSync(onebotPath)) {
      onebotExisted = true;
      try {
        onebotJson = JSON.parse(fs.readFileSync(onebotPath, 'utf8'));
      } catch {
        onebotJson = null;
      }
    }

    const cfgHttpPort = extractPortFromUrl(cfgHttpUrl);
    const cfgWsPort = extractPortFromUrl(expandEnvTemplate(botConfig?.snowluma?.wsUrl || '', env));
    const existingHttpSrv = onebotJson?.networks?.httpServers?.[0] || null;
    const existingWsSrv = onebotJson?.networks?.wsServers?.[0] || null;

    let httpHost = normalizeHost(existingHttpSrv?.host || '127.0.0.1');
    let wsHost = normalizeHost(existingWsSrv?.host || '127.0.0.1');
    let httpPort = Number(existingHttpSrv?.port || cfgHttpPort || 5010);
    let wsPort = Number(existingWsSrv?.port || cfgWsPort || 5011);
    const tokenInOneBot = String(existingHttpSrv?.accessToken ?? existingWsSrv?.accessToken ?? '').trim();
    const effectiveToken = tokenInOneBot || cfgToken || crypto.randomBytes(12).toString('hex');

    let onebotChanged = !onebotExisted || !onebotJson || !existingHttpSrv || !existingWsSrv;
    let portsChanged = false;

    const isHttpPortConflicted = async (p) => {
      if (!Number.isInteger(p) || p <= 0 || p > 65535) return true;
      if (reservedPorts.has(p)) return true;
      if (ownBotOnline && p === cfgHttpPort) return false;
      const bindable = await canBindPort(p, httpHost);
      if (bindable) return false;
      // 已被监听：探测一下是不是正是我们自己的 Bot（例如 config.json 里的端口滞后于 onebot.json）
      const probe = await probeLoginFn(`http://${httpHost}:${p}`, effectiveToken, 1000);
      if (probe.ok && probe.userId === resolvedBotId) return false;
      return true;
    };

    const isWsPortConflicted = async (p, chosenHttpPort) => {
      if (!Number.isInteger(p) || p <= 0 || p > 65535) return true;
      if (p === chosenHttpPort || reservedPorts.has(p)) return true;
      if (ownBotOnline && p === cfgWsPort) return false;
      const bindable = await canBindPort(p, wsHost);
      if (bindable) return false;
      // 若同账号 HTTP 已经在跑且监听中，且该端口本来就写在自己的 onebot.json 里，说明是 SnowLuma 自己在占着
      if (ownBotOnline && existingWsSrv && p === Number(existingWsSrv.port)) return false;
      return true;
    };

    if (await isHttpPortConflicted(httpPort)) {
      const oldPort = httpPort;
      httpPort = await findFreePort(Math.max(5010, httpPort + 1), reservedPorts, httpHost);
      log(`[snowluma-ensure] 检测到 Bot ${resolvedBotId} HTTP 端口 ${oldPort} 冲突，已自动改为 ${httpPort}`);
      onebotChanged = true;
      portsChanged = true;
    }
    reservedPorts.add(httpPort);

    if (await isWsPortConflicted(wsPort, httpPort)) {
      const oldPort = wsPort;
      wsPort = await findFreePort(Math.max(5010, httpPort + 1), reservedPorts, wsHost);
      log(`[snowluma-ensure] 检测到 Bot ${resolvedBotId} WS 端口 ${oldPort} 冲突，已自动改为 ${wsPort}`);
      onebotChanged = true;
      portsChanged = true;
    }

    if (onebotChanged) {
      if (onebotExisted) {
        const bakPath = `${onebotPath}.bak-auto`;
        if (!fs.existsSync(bakPath)) {
          try {
            fs.copyFileSync(onebotPath, bakPath);
          } catch {}
        }
      }
      if (!onebotJson || typeof onebotJson !== 'object') {
        onebotJson = buildDefaultOneBotConfig({
          host: httpHost,
          httpPort,
          wsPort,
          accessToken: effectiveToken,
        });
      } else {
        onebotJson.networks = onebotJson.networks || {};
        if (!Array.isArray(onebotJson.networks.httpServers) || onebotJson.networks.httpServers.length === 0) {
          onebotJson.networks.httpServers = buildDefaultOneBotConfig({
            host: httpHost,
            httpPort,
            wsPort,
            accessToken: effectiveToken,
          }).networks.httpServers;
        } else {
          onebotJson.networks.httpServers[0].host = httpHost;
          onebotJson.networks.httpServers[0].port = httpPort;
          if (!onebotJson.networks.httpServers[0].accessToken) {
            onebotJson.networks.httpServers[0].accessToken = effectiveToken;
          }
        }
        if (!Array.isArray(onebotJson.networks.wsServers) || onebotJson.networks.wsServers.length === 0) {
          onebotJson.networks.wsServers = buildDefaultOneBotConfig({
            host: wsHost,
            httpPort,
            wsPort,
            accessToken: effectiveToken,
          }).networks.wsServers;
        } else {
          onebotJson.networks.wsServers[0].host = wsHost;
          onebotJson.networks.wsServers[0].port = wsPort;
          if (!onebotJson.networks.wsServers[0].accessToken) {
            onebotJson.networks.wsServers[0].accessToken = effectiveToken;
          }
        }
      }
      writeJsonAtomic(onebotPath, onebotJson);
      log(
        `[snowluma-ensure] 已${onebotExisted ? '更新' : '生成'} SnowLuma 配置 ${path.basename(onebotPath)} (HTTP:${httpPort} / WS:${wsPort})`
      );
    }

    // 4. 双向同步端口与 Token 到 Bot 自己的 config.json（保留 ${ENV} 模板）
    const nextHttpUrl = replaceUrlPortAndHost(botConfig?.snowluma?.httpUrl, {
      host: httpHost,
      port: httpPort,
      fallbackProtocol: 'http:',
      fallbackPath: onebotJson?.networks?.httpServers?.[0]?.path || '',
    });
    let nextWsUrl = replaceUrlPortAndHost(botConfig?.snowluma?.wsUrl, {
      host: wsHost,
      port: wsPort,
      fallbackProtocol: 'ws:',
      fallbackPath: onebotJson?.networks?.wsServers?.[0]?.path || '/',
    });
    const rawCfgToken = String(botConfig?.snowluma?.accessToken || '');
    const usesEnvTemplate = /\$\{[A-Za-z_][A-Za-z0-9_]*\}/.test(rawCfgToken);
    const nextTokenField = usesEnvTemplate ? rawCfgToken : effectiveToken;
    if (!nextWsUrl.includes('access_token=') && nextTokenField) {
      const sep = nextWsUrl.includes('?') ? '&' : '?';
      nextWsUrl = `${nextWsUrl}${sep}access_token=${usesEnvTemplate ? nextTokenField : encodeURIComponent(nextTokenField)}`;
    }

    let botConfigChanged = false;
    botConfig.snowluma = botConfig.snowluma || {};
    if (botConfig.snowluma.httpUrl !== nextHttpUrl) {
      botConfig.snowluma.httpUrl = nextHttpUrl;
      botConfigChanged = true;
    }
    if (botConfig.snowluma.wsUrl !== nextWsUrl) {
      botConfig.snowluma.wsUrl = nextWsUrl;
      botConfigChanged = true;
    }
    if (!usesEnvTemplate && botConfig.snowluma.accessToken !== nextTokenField) {
      botConfig.snowluma.accessToken = nextTokenField;
      botConfigChanged = true;
    }
    if (botConfigChanged) {
      writeJsonAtomic(botConfigPath, botConfig);
      log(`[snowluma-ensure] 已同步最新地址到 ${path.basename(botConfigPath)} (HTTP:${httpPort} / WS:${wsPort})`);
    }

    // 5. 若 SnowLuma 未启动，则自动后台拉起并短暂等待挂载就绪
    let launched = false;
    let ready = ownBotOnline;
    const shouldLaunch = autoLaunch && botConfig?.snowluma?.autoLaunch !== false;

    if (!snowlumaRunning && shouldLaunch) {
      const launchRes = spawnSnowLumaDetached(resolvedDir, { spawnFn, log });
      if (!launchRes.ok) {
        log(`[snowluma-ensure] 自动拉起 SnowLuma 失败: ${launchRes.error}`);
        return {
          ok: false,
          launched: false,
          portsChanged,
          httpPort,
          wsPort,
          error: launchRes.error,
        };
      }
      launched = true;
      const waitSec = Math.max(2, Math.min(60, Number(botConfig?.snowluma?.launchWaitSeconds ?? waitReadySeconds)));
      const deadline = Date.now() + waitSec * 1000;
      const checkUrl = `http://${httpHost}:${httpPort}`;
      log(`[snowluma-ensure] 等待 SnowLuma 就绪并自动挂载账号 ${resolvedBotId}（最多 ${waitSec}s）...`);
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1000));
        const p = await probeLoginFn(checkUrl, effectiveToken, 1000);
        if (p.ok && p.userId === resolvedBotId) {
          ready = true;
          log(`[snowluma-ensure] SnowLuma 已就绪并挂载成功：${p.nickname || resolvedBotId} (${resolvedBotId})`);
          break;
        }
      }
      if (!ready) {
        const webuiUp = await isPortListening(runtimeInfo.webuiPort, runtimeInfo.webuiHost, 600);
        log(
          webuiUp
            ? `[snowluma-ensure] SnowLuma 已启动（WebUI :${runtimeInfo.webuiPort} 就绪），账号 ${resolvedBotId} 尚未登录或挂载中，桥接将继续启动并自动重连。`
            : `[snowluma-ensure] SnowLuma 仍在后台初始化中，桥接将继续启动并自动重连。`
        );
      }
    } else if (snowlumaRunning && portsChanged) {
      // SnowLuma 已在运行且刚刚因端口冲突修改了配置：稍等检测是否热生效，不强杀以免踢掉其他在线 Bot
      await new Promise((r) => setTimeout(r, 1500));
      const p = await probeLoginFn(`http://${httpHost}:${httpPort}`, effectiveToken, 1000);
      if (p.ok && p.userId === resolvedBotId) {
        ready = true;
        log(`[snowluma-ensure] SnowLuma 已热生效新端口 (HTTP:${httpPort} / WS:${wsPort})`);
      } else {
        log(
          `[snowluma-ensure] 提示：已为 Bot ${resolvedBotId} 分配新端口 (HTTP:${httpPort} / WS:${wsPort})；当前 SnowLuma 正在运行中（为免踢掉其他在线 Bot 未强行重启），若连接不上请重启一次 SnowLuma 即可生效。`
        );
      }
    } else if (ownBotOnline) {
      log(`[snowluma-ensure] SnowLuma 运行正常，Bot ${resolvedBotId} 已在线 (HTTP:${httpPort} / WS:${wsPort})`);
    } else if (snowlumaRunning) {
      log(`[snowluma-ensure] SnowLuma 已在运行（WebUI :${runtimeInfo.webuiPort}），端口校验通过 (HTTP:${httpPort} / WS:${wsPort})`);
    }

    return {
      ok: true,
      skipped: false,
      launched,
      ready,
      portsChanged,
      onebotChanged,
      botConfigChanged,
      httpPort,
      wsPort,
    };
  } finally {
    releaseLock();
  }
}
