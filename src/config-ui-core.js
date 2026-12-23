/**
 * 可视化配置后台纯逻辑核心（src/config-ui-core.js）
 *
 * 职责：
 *   1. 多 Bot 目录扫描（兼容根目录单 Bot 与 bots/<name>/ 多 Bot 模式）；
 *   2. 深度合并 config.json（完整保留原有 _comment* 注释键与界面未改动字段）；
 *   3. .env 无损按行解析与更新（保留所有注释行、空行和原始顺序，自动识别敏感 Key）；
 *   4. 原子写盘 + 自动留 .bak 备份。
 */
import fs from 'node:fs';
import path from 'node:path';

export function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

/**
 * 深度合并用户编辑后的配置到磁盘原始配置：
 * - 完整保留磁盘原始对象中的 _comment* 注释键；
 * - 数组整体替换（用户增删群号/关键词以新数组为准）；
 * - 普通对象递归合并，同时允许删除用户主动删掉的动态子键（仅当在 prunedPaths 或普通对象对比时）。
 */
export function mergeConfigPreservingComments(diskObj, editedObj) {
  if (!isPlainObject(editedObj)) return editedObj;
  const base = isPlainObject(diskObj) ? diskObj : {};
  const result = {};

  // 先按原始顺序保留键（含 _comment* 注释），已存在的值用 editedObj 覆盖
  const seen = new Set();
  for (const key of Object.keys(base)) {
    seen.add(key);
    if (key.startsWith('_comment')) {
      result[key] = base[key];
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(editedObj, key)) {
      // 用户未在编辑对象中删除或未触碰的未知字段，默认保留防误丢
      result[key] = base[key];
      continue;
    }
    const nextVal = editedObj[key];
    if (isPlainObject(base[key]) && isPlainObject(nextVal)) {
      result[key] = mergeConfigPreservingComments(base[key], nextVal);
    } else {
      result[key] = nextVal;
    }
  }

  // 再追加 editedObj 中新增的键
  for (const key of Object.keys(editedObj)) {
    if (seen.has(key)) continue;
    if (key.startsWith('_comment')) continue;
    result[key] = editedObj[key];
  }
  return result;
}

export function writeTextAtomicWithBackup(filePath, content, { backupExt = '.bak-ui' } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (fs.existsSync(filePath)) {
    const bakPath = `${filePath}${backupExt}`;
    try {
      fs.copyFileSync(filePath, bakPath);
    } catch {}
  }
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

/** 扫描代码根目录与 bots/ 下的全部 Bot 实例 */
export function listBotTargets(codeRoot) {
  const root = path.resolve(codeRoot);
  const targets = [];

  const readBotMeta = (dir, id, isRoot) => {
    const cfgPath = path.join(dir, 'config.json');
    const envPath = path.join(dir, '.env');
    let botId = '';
    let activeLlm = '';
    let botName = '';
    if (fs.existsSync(cfgPath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        botId = String(raw?.snowluma?.botId || '').trim();
        activeLlm = String(raw?.llm?.active || '').trim();
      } catch {}
    }
    const personaPath = path.join(dir, 'roles', 'persona.txt');
    if (fs.existsSync(personaPath)) {
      try {
        const m = fs.readFileSync(personaPath, 'utf8').match(/^name\s*:\s*(.+)$/m);
        if (m) botName = m[1].trim();
      } catch {}
    }
    return {
      id,
      isRoot,
      dir,
      label: isRoot ? '根目录默认实例' : botName ? `${botName} (${id})` : id,
      botName,
      botId,
      activeLlm,
      hasConfig: fs.existsSync(cfgPath),
      hasEnv: fs.existsSync(envPath),
    };
  };

  if (fs.existsSync(path.join(root, 'config.json'))) {
    targets.push(readBotMeta(root, 'root', true));
  }

  const botsDir = path.join(root, 'bots');
  if (fs.existsSync(botsDir)) {
    let entries = [];
    try {
      entries = fs.readdirSync(botsDir, { withFileTypes: true });
    } catch {}
    for (const ent of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!ent.isDirectory()) continue;
      if (ent.name.startsWith('.')) continue;
      const dir = path.join(botsDir, ent.name);
      if (fs.existsSync(path.join(dir, 'config.json')) || fs.existsSync(path.join(dir, '.env'))) {
        targets.push(readBotMeta(dir, ent.name, false));
      }
    }
  }

  // 如果既没有 root/config.json 也没有 bots/，仍返回 root 方便初始化创建
  if (targets.length === 0) {
    targets.push(readBotMeta(root, 'root', true));
  }
  return targets;
}

const SECRET_KEY_RE = /(?:KEY|TOKEN|SECRET|PASSWORD|PASS|COOKIE|AUTH)/i;

function unquoteEnvValue(raw) {
  const v = String(raw ?? '').trim();
  if ((v.startsWith('"') && v.endsWith('"') && v.length >= 2) || (v.startsWith("'") && v.endsWith("'") && v.length >= 2)) {
    return v.slice(1, -1);
  }
  return v;
}

function formatEnvValue(val) {
  const s = String(val ?? '');
  if (!s) return '';
  if (/[\s#"']/.test(s)) {
    return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  return s;
}

/**
 * 解析 .env 文件（结合 .env.example 提取推荐键和中文注释），返回给前端展示的条目列表
 */
export function parseEnvEntries(envPath, exampleEnvPath = '') {
  const exampleDocs = new Map();
  const exampleOrder = [];
  if (exampleEnvPath && fs.existsSync(exampleEnvPath)) {
    const raw = fs.readFileSync(exampleEnvPath, 'utf8');
    let pendingComments = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) {
        pendingComments = [];
        continue;
      }
      // 匹配被注释掉的示例键：# KEY=value
      const commentedKv = trimmed.match(/^#\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/);
      if (commentedKv) {
        const k = commentedKv[1];
        if (!exampleDocs.has(k)) {
          exampleOrder.push(k);
          exampleDocs.set(k, {
            key: k,
            exampleValue: unquoteEnvValue(commentedKv[2]),
            comment: pendingComments.join(' '),
          });
        }
        continue;
      }
      if (trimmed.startsWith('#')) {
        pendingComments.push(trimmed.replace(/^#+\s*/, '').trim());
        continue;
      }
      const activeKv = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/);
      if (activeKv) {
        const k = activeKv[1];
        if (!exampleDocs.has(k)) {
          exampleOrder.push(k);
          exampleDocs.set(k, {
            key: k,
            exampleValue: unquoteEnvValue(activeKv[2]),
            comment: pendingComments.join(' '),
          });
        }
        pendingComments = [];
      }
    }
  }

  const entries = [];
  const seenKeys = new Set();
  if (envPath && fs.existsSync(envPath)) {
    const raw = fs.readFileSync(envPath, 'utf8');
    let pendingComments = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) {
        pendingComments = [];
        continue;
      }
      const commentedKv = trimmed.match(/^#\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/);
      if (commentedKv) {
        const k = commentedKv[1];
        if (!seenKeys.has(k)) {
          seenKeys.add(k);
          const doc = exampleDocs.get(k);
          entries.push({
            key: k,
            value: '',
            enabled: false,
            comment: pendingComments.join(' ') || doc?.comment || '',
            placeholder: doc?.exampleValue || unquoteEnvValue(commentedKv[2]),
            isSecret: SECRET_KEY_RE.test(k),
            fromExample: Boolean(doc),
          });
        }
        continue;
      }
      if (trimmed.startsWith('#')) {
        pendingComments.push(trimmed.replace(/^#+\s*/, '').trim());
        continue;
      }
      const activeKv = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/);
      if (activeKv) {
        const k = activeKv[1];
        const val = unquoteEnvValue(activeKv[2]);
        const doc = exampleDocs.get(k);
        if (!seenKeys.has(k)) {
          seenKeys.add(k);
          entries.push({
            key: k,
            value: val,
            enabled: true,
            comment: pendingComments.join(' ') || doc?.comment || '',
            placeholder: doc?.exampleValue || '',
            isSecret: SECRET_KEY_RE.test(k),
            fromExample: Boolean(doc),
          });
        } else {
          // 重复键以最后出现为准
          const idx = entries.findIndex((e) => e.key === k);
          if (idx >= 0) {
            entries[idx].value = val;
            entries[idx].enabled = true;
          }
        }
        pendingComments = [];
      }
    }
  }

  // 补齐 .env.example 中尚未出现在 .env 里的推荐项（默认未启用）
  for (const k of exampleOrder) {
    if (seenKeys.has(k)) continue;
    const doc = exampleDocs.get(k);
    entries.push({
      key: k,
      value: '',
      enabled: false,
      comment: doc?.comment || '',
      placeholder: doc?.exampleValue || '',
      isSecret: SECRET_KEY_RE.test(k),
      fromExample: true,
    });
  }

  return entries;
}

/**
 * 无损回写 .env 文本：保留原文件中所有注释行、空行与顺序，仅原地更新变更的键并在末尾追加新键
 */
export function applyEnvUpdates(existingRaw, items = []) {
  const eol = existingRaw.includes('\r\n') ? '\r\n' : '\n';
  const lines = existingRaw ? existingRaw.split(/\r?\n/) : [];
  const itemMap = new Map();
  for (const it of items) {
    const key = String(it?.key || '').trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    itemMap.set(key, {
      key,
      value: String(it?.value ?? ''),
      enabled: it?.enabled !== false && String(it?.value ?? '').length > 0,
      remove: it?.remove === true,
      comment: String(it?.comment || '').trim(),
    });
  }

  const handled = new Set();
  const nextLines = [];

  for (const line of lines) {
    const trimmed = line.trim();
    const activeMatch = trimmed.match(/^(export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    const commentedMatch = !activeMatch ? trimmed.match(/^#\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/) : null;
    const key = activeMatch ? activeMatch[2] : commentedMatch ? commentedMatch[1] : '';

    if (key && itemMap.has(key)) {
      const target = itemMap.get(key);
      if (handled.has(key)) {
        // 去掉文件内重复定义，避免覆盖混乱
        continue;
      }
      handled.add(key);
      if (target.remove) {
        continue;
      }
      if (target.enabled) {
        const prefix = activeMatch?.[1] || '';
        nextLines.push(`${prefix}${key}=${formatEnvValue(target.value)}`);
      } else {
        nextLines.push(`# ${key}=`);
      }
      continue;
    }
    nextLines.push(line);
  }

  // 追加原本不存在的新启用键
  const toAppend = [];
  for (const [key, target] of itemMap.entries()) {
    if (handled.has(key) || target.remove || !target.enabled) continue;
    if (target.comment) {
      toAppend.push(`# ${target.comment}`);
    }
    toAppend.push(`${key}=${formatEnvValue(target.value)}`);
  }

  if (toAppend.length > 0) {
    if (nextLines.length > 0 && nextLines[nextLines.length - 1].trim() !== '') {
      nextLines.push('');
    }
    nextLines.push(...toAppend);
  }

  const out = nextLines.join(eol).replace(/(?:\r?\n)+$/, '');
  return out ? `${out}${eol}` : '';
}

/** 安全解析 Bot 目录下的日记目录（防路径穿越） */
export function resolveBotDiaryDir(botDir, botConfig = {}) {
  const rel = String(botConfig?.paths?.diaryDir || 'tools/Diary').trim() || 'tools/Diary';
  const base = path.resolve(botDir);
  const full = path.resolve(base, rel);
  if (full !== base && !full.startsWith(base + path.sep)) {
    return path.join(base, 'tools', 'Diary');
  }
  return full;
}

export function listDiaryDays(diaryDir) {
  if (!fs.existsSync(diaryDir)) return [];
  const files = fs
    .readdirSync(diaryDir)
    .filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/i.test(f))
    .sort()
    .reverse();
  return files.map((fileName) => {
    const day = fileName.slice(0, 10);
    const fp = path.join(diaryDir, fileName);
    let content = '';
    let mtimeMs = 0;
    try {
      content = fs.readFileSync(fp, 'utf8');
      mtimeMs = fs.statSync(fp).mtimeMs;
    } catch {}
    const preview = content
      .replace(/^#.*$/gm, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80);
    return { day, fileName, length: content.length, preview, mtimeMs };
  });
}

export function getAffectionTierLabel(score) {
  const s = Number(score || 0);
  if (s >= 90) return '灵魂羁绊';
  if (s >= 78) return '亲密依赖';
  if (s >= 65) return '非常信任';
  if (s >= 50) return '熟悉友好';
  if (s >= 35) return '略显生疏';
  return '戒备冷淡';
}

export function getMoodTierLabel(value) {
  const v = Number(value || 0);
  if (v >= 50) return '超开心';
  if (v >= 15) return '心情不错';
  if (v > -15) return '平静';
  if (v > -45) return '有点低落';
  return '很难过';
}

