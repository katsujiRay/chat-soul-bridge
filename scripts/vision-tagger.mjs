#!/usr/bin/env node
/**
 * 独立多模态识图 / 表情包批量打标与整理脚本（scripts/vision-tagger.mjs）
 *
 * 特点：
 *   1. 零第三方依赖（Node 18+ 原生 fetch），默认调用智谱免费视觉模型 `glm-4v-flash`（兼容任意 OpenAI 视觉接口）；
 *   2. 严格无状态单图请求（1 张图 = 1 次独立请求），扫几百/几千张也绝不占满上下文；
 *   3. 温柔串行防限流（默认并发 1 + 间隔 1500ms + 429/超时指数退避重试 + 连续失败熔断），绝不压垮接口；
 *   4. 断点续跑：按图片内容 SHA-1 实时存盘至 `vision-tags.json` 与 `vision-tags.csv`（Excel 无乱码），中断重跑自动跳过已识别图片；
 *   5. 动图兼容：在仓库内运行时自动调用 `src/gif.js` 把 GIF 动图转成网格分镜 PNG，让模型看清动图动作与字幕；
 *   6. 安全重命名（可选）：默认只导出清单不改原图；满意后可加 `--rename`（支持 `--dry-run` 预览与 `--undo-rename` 一键还原）。
 *
 * 常用示例：
 *   # 单张图识图
 *   node scripts/vision-tagger.mjs "D:/memes/cat.jpg"
 *   node scripts/vision-tagger.mjs "D:/memes/cat.jpg" --prompt "提取图里的所有文字"
 *
 *   # 批量扫描表情包文件夹（安全只读，导出 vision-tags.json + vision-tags.csv，支持断点续跑）
 *   node scripts/vision-tagger.mjs "D:/memes"
 *   node scripts/vision-tagger.mjs "D:/memes" --limit 5              # 先试跑 5 张看效果
 *   node scripts/vision-tagger.mjs "D:/memes" --delay 2000           # 每张间隔 2 秒更温柔
 *   node scripts/vision-tagger.mjs "D:/memes" --rename --dry-run     # 预览自动重命名方案
 *   node scripts/vision-tagger.mjs "D:/memes" --rename               # 正式按识图结果安全重命名
 *   node scripts/vision-tagger.mjs "D:/memes" --undo-rename          # 一键撤销重命名还原原文件名
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp']);
const DEFAULT_BASE_URL = 'https://open.bigmodel.cn/api/paas/v4';
const DEFAULT_MODEL = 'glm-4v-flash';
const DEFAULT_DELAY_MS = 1500;
const DEFAULT_TIMEOUT_MS = 30000;
const MAX_RETRIES = 3;
const MAX_CONSECUTIVE_ERRORS = 5;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB 单图硬上限

const MEME_SYSTEM_PROMPT =
  '你是一个精准的中文表情包标注助手。请仔细观察图片（若是多格分镜图，请结合连续画面理解动图含义）与图内文字，严格只返回一个 JSON 对象，不要包含 Markdown 代码块或任何多余文字，格式如下：' +
  '{"name":"4到10字简短传神的中文文件名(不含符号)","tags":["情绪或适用场景标签1","标签2","标签3"],"text":"图里自带文字(没有就填空字符串)","desc":"不超过28字的客观画面简述"}';

const CAPTION_PROMPT =
  '请用简洁客观的中文描述这张图片的主要内容（人物/动作/表情/画面中的文字），控制在 40 字以内，直接输出描述本身。';

function printHelp() {
  console.log(`
独立识图 / 表情包批量打标脚本 (默认使用智谱免费 glm-4v-flash)

用法:
  node scripts/vision-tagger.mjs <图片路径或文件夹路径> [选项]

选项:
  --mode <meme|caption>   输出模式：文件夹默认 meme(结构化起名+标签)，单图默认 caption
  --prompt <文本>         自定义识图提示词（会覆盖默认提示词）
  --out <json路径>        指定结果 JSON 路径（默认在目标目录生成 vision-tags.json 与 .csv）
  --delay <毫秒>          批量模式下每张图间隔毫秒数（默认 1500，严格单并发串行）
  --timeout <毫秒>        单次请求超时时间（默认 30000）
  --limit <数量>          本次最多新识别几张（适合先试跑 3~5 张看效果，0=不限）
  --recursive             递归扫描子文件夹
  --force                 忽略断点缓存，强制重新识别所有图片
  --rename                根据已识别的 name+tags 安全重命名文件（需扫描完成后或二次运行生效）
  --rename-only           跳过新图识别，仅对 vision-tags.json 里已识别的图片执行重命名（可配 --dry-run 预览）
  --dry-run               配合 --rename 仅预览重命名结果，不实际改名
  --undo-rename           根据 vision-tags.json 撤销之前的重命名，还原原文件名
  --model <模型ID>        视觉模型 ID（默认 glm-4v-flash）
  --base-url <URL>        OpenAI 兼容接口地址（默认 https://open.bigmodel.cn/api/paas/v4）
  --api-key <Key>         显式传入 API Key（默认自动读取环境变量或 .env 中的 ZHIPU_API_KEY）
  --env <路径>            额外指定 .env 文件路径
  -h, --help              显示帮助
`);
}

function parseArgs(argv) {
  const opts = {
    target: '',
    mode: '',
    prompt: '',
    out: '',
    delay: DEFAULT_DELAY_MS,
    timeout: DEFAULT_TIMEOUT_MS,
    limit: 0,
    recursive: false,
    force: false,
    rename: false,
    renameOnly: false,
    dryRun: false,
    undoRename: false,
    model: DEFAULT_MODEL,
    baseUrl: DEFAULT_BASE_URL,
    apiKey: '',
    envPath: '',
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--mode') {
      opts.mode = String(argv[++i] || '').trim().toLowerCase();
    } else if (arg === '--prompt') {
      opts.prompt = String(argv[++i] || '').trim();
    } else if (arg === '--out') {
      opts.out = String(argv[++i] || '').trim();
    } else if (arg === '--delay') {
      opts.delay = Math.max(300, Number(argv[++i] || DEFAULT_DELAY_MS) || DEFAULT_DELAY_MS);
    } else if (arg === '--timeout') {
      opts.timeout = Math.max(5000, Number(argv[++i] || DEFAULT_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS);
    } else if (arg === '--limit') {
      opts.limit = Math.max(0, Number(argv[++i] || 0) || 0);
    } else if (arg === '--recursive' || arg === '-r') {
      opts.recursive = true;
    } else if (arg === '--force') {
      opts.force = true;
    } else if (arg === '--rename') {
      opts.rename = true;
    } else if (arg === '--rename-only') {
      opts.rename = true;
      opts.renameOnly = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--undo-rename') {
      opts.undoRename = true;
    } else if (arg === '--model') {
      opts.model = String(argv[++i] || DEFAULT_MODEL).trim() || DEFAULT_MODEL;
    } else if (arg === '--base-url') {
      opts.baseUrl = String(argv[++i] || DEFAULT_BASE_URL).trim() || DEFAULT_BASE_URL;
    } else if (arg === '--api-key') {
      opts.apiKey = String(argv[++i] || '').trim();
    } else if (arg === '--env') {
      opts.envPath = String(argv[++i] || '').trim();
    } else if (!arg.startsWith('-') && !opts.target) {
      opts.target = arg;
    }
  }
  return opts;
}

function loadEnvFile(envFile) {
  if (!envFile || !fs.existsSync(envFile)) return;
  try {
    const raw = fs.readFileSync(envFile, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const m = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
      if (!m) continue;
      const k = m[1];
      let v = m[2].trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
      }
      if (!process.env[k] && v) {
        process.env[k] = v;
      }
    }
  } catch {}
}

function resolveApiKey(opts) {
  if (opts.apiKey) return opts.apiKey;
  const candidates = [
    opts.envPath,
    path.resolve(process.cwd(), '.env'),
    path.resolve(REPO_ROOT, '.env'),
    path.resolve(__dirname, '.env'),
  ].filter(Boolean);
  const botsDir = path.resolve(REPO_ROOT, 'bots');
  if (fs.existsSync(botsDir)) {
    try {
      for (const ent of fs.readdirSync(botsDir, { withFileTypes: true })) {
        if (ent.isDirectory()) {
          candidates.push(path.join(botsDir, ent.name, '.env'));
        }
      }
    } catch {}
  }
  for (const p of candidates) loadEnvFile(p);
  return (
    process.env.VISION_API_KEY ||
    process.env.ZHIPU_API_KEY ||
    process.env.HELPER_LLM_API_KEY ||
    ''
  ).trim();
}

function detectMimeByMagic(buf, ext = '') {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buf.length >= 6 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    return 'image/gif';
  }
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) {
    return 'image/webp';
  }
  const e = String(ext || '').toLowerCase();
  if (e === '.png') return 'image/png';
  if (e === '.webp') return 'image/webp';
  if (e === '.gif') return 'image/gif';
  if (e === '.bmp') return 'image/bmp';
  return 'image/jpeg';
}

let gifHelperPromise = null;
async function loadGifNormalizer() {
  if (!gifHelperPromise) {
    gifHelperPromise = (async () => {
      const gifPath = path.resolve(REPO_ROOT, 'src', 'gif.js');
      if (!fs.existsSync(gifPath)) return null;
      try {
        const mod = await import(pathToFileURL(gifPath).href);
        return typeof mod.normalizeImagesForLlm === 'function' ? mod.normalizeImagesForLlm : null;
      } catch {
        return null;
      }
    })();
  }
  return gifHelperPromise;
}

async function prepareImageForVision(filePath) {
  const stat = fs.statSync(filePath);
  if (stat.size <= 0) throw new Error('文件为空');
  if (stat.size > MAX_IMAGE_BYTES) {
    throw new Error(`文件过大 (${(stat.size / 1024 / 1024).toFixed(1)} MB > 10 MB 上限)`);
  }
  const buf = fs.readFileSync(filePath);
  const sha1 = crypto.createHash('sha1').update(buf).digest('hex');
  const mimeType = detectMimeByMagic(buf, path.extname(filePath));
  let b64 = buf.toString('base64');
  let finalMime = mimeType;
  let gifNote = '';

  if (mimeType === 'image/gif') {
    const normalizeImagesForLlm = await loadGifNormalizer();
    if (normalizeImagesForLlm) {
      const res = normalizeImagesForLlm([{ data: b64, mimeType: 'image/gif' }]);
      if (res?.images?.[0]?.data) {
        b64 = res.images[0].data;
        finalMime = res.images[0].mimeType || 'image/png';
        if (Array.isArray(res.gifNotes) && res.gifNotes.length > 0) {
          gifNote = res.gifNotes.join(' ');
        }
      }
    }
  }

  return { sha1, b64, mimeType: finalMime, origMime: mimeType, size: stat.size, gifNote };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function parseMemeJson(rawText) {
  const s = String(rawText || '').trim();
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced ? fenced[1] : s).trim();
  const braceStart = candidate.indexOf('{');
  const braceEnd = candidate.lastIndexOf('}');
  if (braceStart >= 0 && braceEnd > braceStart) {
    try {
      const obj = JSON.parse(candidate.slice(braceStart, braceEnd + 1));
      const name = String(obj.name || '').trim().slice(0, 24);
      const tags = Array.isArray(obj.tags)
        ? obj.tags.map((t) => String(t || '').trim()).filter(Boolean).slice(0, 5)
        : String(obj.tags || '')
            .split(/[,，、\s]+/)
            .map((t) => t.trim())
            .filter(Boolean)
            .slice(0, 5);
      const text = String(obj.text || '').trim().slice(0, 80);
      const desc = String(obj.desc || obj.description || '').trim().slice(0, 80);
      if (name || desc) {
        return { name: name || desc.slice(0, 10), tags, text, desc: desc || name, raw: s };
      }
    } catch {}
  }
  const clean = s.replace(/\s+/g, ' ').replace(/^["'“”]+|["'“”]+$/g, '').trim();
  return { name: clean.slice(0, 12), tags: [], text: '', desc: clean.slice(0, 60), raw: s };
}

async function callVisionApi({ baseUrl, apiKey, model, b64, mimeType, prompt, timeoutMs }) {
  const trimmed = baseUrl.replace(/\/$/, '');
  const endpoint = trimmed.endsWith('/chat/completions') ? trimmed : `${trimmed}/chat/completions`;
  const body = {
    model,
    temperature: 0.2,
    max_tokens: 180,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          { type: 'image_url', image_url: { url: `data:${mimeType};base64,${b64}` } },
        ],
      },
    ],
  };

  let lastErr = null;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (res.status === 429 || res.status >= 500) {
        const errBody = (await res.text()).slice(0, 200);
        lastErr = new Error(`HTTP ${res.status}: ${errBody}`);
        const backoffMs = attempt === 1 ? 5000 : attempt === 2 ? 15000 : 30000;
        console.warn(`  [限流/服务抖动 HTTP ${res.status}] 自动退避 ${backoffMs / 1000}s 后重试 (${attempt}/${MAX_RETRIES})...`);
        await sleep(backoffMs);
        continue;
      }

      if (!res.ok) {
        const errBody = (await res.text()).slice(0, 300);
        throw new Error(`HTTP ${res.status}: ${errBody}`);
      }

      const data = await res.json();
      const content = String(data?.choices?.[0]?.message?.content ?? '').trim();
      if (!content) throw new Error('模型返回空内容');
      return content;
    } catch (err) {
      lastErr = err;
      const isAbortOrNet =
        err?.name === 'TimeoutError' ||
        err?.name === 'AbortError' ||
        /fetch failed|ECONNRESET|ETIMEDOUT|network/i.test(String(err?.message || ''));
      if (isAbortOrNet && attempt < MAX_RETRIES) {
        const backoffMs = attempt * 4000;
        console.warn(`  [网络/超时] ${backoffMs / 1000}s 后重试 (${attempt}/${MAX_RETRIES}): ${err?.message || err}`);
        await sleep(backoffMs);
        continue;
      }
      throw err;
    }
  }
  throw lastErr || new Error('视觉接口请求失败');
}

function listImagesInDir(dirPath, recursive = false) {
  const out = [];
  function walk(cur) {
    const entries = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        if (recursive && !ent.name.startsWith('.')) walk(full);
      } else if (ent.isFile() && IMAGE_EXTS.has(path.extname(ent.name).toLowerCase())) {
        out.push(full);
      }
    }
  }
  walk(dirPath);
  return out;
}

function csvEscape(val) {
  const s = String(val ?? '').replace(/\r?\n/g, ' ');
  return /[",]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function saveIndexFiles(jsonPath, db) {
  fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
  fs.writeFileSync(jsonPath, JSON.stringify(db, null, 2) + '\n', 'utf8');

  const csvPath = jsonPath.replace(/\.json$/i, '.csv');
  const rows = [['文件相对路径', '建议名称', '情绪/场景标签', '图内文字', '画面简述', '原文件名', '模型', '识别时间']];
  for (const item of Object.values(db.items || {})) {
    rows.push([
      item.relPath || '',
      item.name || '',
      Array.isArray(item.tags) ? item.tags.join(' / ') : '',
      item.text || '',
      item.desc || '',
      item.renamedFrom || item.relPath || '',
      item.model || '',
      item.updatedAt || '',
    ]);
  }
  const csvContent = '\uFEFF' + rows.map((r) => r.map(csvEscape).join(',')).join('\r\n') + '\r\n';
  fs.writeFileSync(csvPath, csvContent, 'utf8');
}

function sanitizeFilenamePart(s) {
  return String(s || '')
    .replace(/[\\/:*?"<>|\r\n\t]/g, '')
    .replace(/\s+/g, '')
    .replace(/[.。，,；;！!？?]+$/g, '')
    .trim();
}

function buildSafeTargetFilename(item, ext) {
  const baseName = sanitizeFilenamePart(item.name || item.desc || '表情包').slice(0, 16) || '表情包';
  const uniqTags = [];
  for (const t of Array.isArray(item.tags) ? item.tags : []) {
    const clean = sanitizeFilenamePart(t).slice(0, 8);
    if (clean && !baseName.includes(clean) && !uniqTags.includes(clean)) {
      uniqTags.push(clean);
      if (uniqTags.length >= 2) break;
    }
  }
  const stem = [baseName, ...uniqTags].join('_').slice(0, 42);
  return `${stem}${ext.toLowerCase()}`;
}

function runBatchRename(targetDir, jsonPath, db, { dryRun = false } = {}) {
  let renamed = 0;
  let skipped = 0;
  for (const item of Object.values(db.items || {})) {
    if (!item?.relPath || !item?.name) {
      skipped++;
      continue;
    }
    const curAbs = path.resolve(targetDir, item.relPath);
    if (!fs.existsSync(curAbs)) {
      skipped++;
      continue;
    }
    const dir = path.dirname(curAbs);
    const ext = path.extname(curAbs);
    const desiredName = buildSafeTargetFilename(item, ext);
    if (path.basename(curAbs) === desiredName) {
      skipped++;
      continue;
    }
    let finalName = desiredName;
    let finalAbs = path.join(dir, finalName);
    let idx = 2;
    while (fs.existsSync(finalAbs) && finalAbs.toLowerCase() !== curAbs.toLowerCase()) {
      const stem = desiredName.slice(0, desiredName.length - ext.length);
      finalName = `${stem}_${idx}${ext}`;
      finalAbs = path.join(dir, finalName);
      idx++;
    }
    const newRel = path.relative(targetDir, finalAbs).replace(/\\/g, '/');
    if (dryRun) {
      console.log(`[预览改名] ${item.relPath}  -->  ${newRel}`);
      renamed++;
    } else {
      fs.renameSync(curAbs, finalAbs);
      if (!item.renamedFrom) item.renamedFrom = item.relPath;
      item.relPath = newRel;
      console.log(`[已改名] ${item.renamedFrom}  -->  ${newRel}`);
      renamed++;
    }
  }
  if (!dryRun && renamed > 0) {
    saveIndexFiles(jsonPath, db);
  }
  console.log(`\n重命名${dryRun ? '预览' : ''}完成：处理 ${renamed} 张，跳过 ${skipped} 张。`);
}

function runUndoRename(targetDir, jsonPath, db) {
  let restored = 0;
  for (const item of Object.values(db.items || {})) {
    if (!item?.renamedFrom || !item?.relPath || item.renamedFrom === item.relPath) continue;
    const curAbs = path.resolve(targetDir, item.relPath);
    const origAbs = path.resolve(targetDir, item.renamedFrom);
    if (!fs.existsSync(curAbs) || fs.existsSync(origAbs)) continue;
    fs.renameSync(curAbs, origAbs);
    console.log(`[已还原] ${item.relPath}  -->  ${item.renamedFrom}`);
    item.relPath = item.renamedFrom;
    delete item.renamedFrom;
    restored++;
  }
  if (restored > 0) saveIndexFiles(jsonPath, db);
  console.log(`\n撤销重命名完成：共还原 ${restored} 张。`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.target) {
    printHelp();
    process.exit(opts.help ? 0 : 1);
  }

  const targetAbs = path.resolve(opts.target);
  if (!fs.existsSync(targetAbs)) {
    console.error(`错误：找不到路径 ${targetAbs}`);
    process.exit(1);
  }

  const st = fs.statSync(targetAbs);

  // 撤销重命名无需调用 API Key
  if (opts.undoRename) {
    if (!st.isDirectory()) {
      console.error('错误：--undo-rename 只能用于文件夹路径');
      process.exit(1);
    }
    const jsonPath = opts.out ? path.resolve(opts.out) : path.join(targetAbs, 'vision-tags.json');
    if (!fs.existsSync(jsonPath)) {
      console.error(`错误：找不到索引文件 ${jsonPath}`);
      process.exit(1);
    }
    const db = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    runUndoRename(targetAbs, jsonPath, db);
    return;
  }

  // 纯单图模式
  if (st.isFile()) {
    const apiKey = resolveApiKey(opts);
    if (!apiKey) {
      console.error('错误：未找到 API Key，请通过 --api-key 传入或在 .env / 环境变量中设置 ZHIPU_API_KEY');
      process.exit(1);
    }
    const mode = opts.mode || (opts.prompt ? 'caption' : 'meme');
    const img = await prepareImageForVision(targetAbs);
    const basePrompt = opts.prompt || (mode === 'meme' ? MEME_SYSTEM_PROMPT : CAPTION_PROMPT);
    const fullPrompt = img.gifNote ? `${basePrompt}\n${img.gifNote}` : basePrompt;

    const t0 = Date.now();
    const raw = await callVisionApi({
      baseUrl: opts.baseUrl,
      apiKey,
      model: opts.model,
      b64: img.b64,
      mimeType: img.mimeType,
      prompt: fullPrompt,
      timeoutMs: opts.timeout,
    });
    const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
    if (mode === 'meme' && !opts.prompt) {
      const parsed = parseMemeJson(raw);
      console.log(JSON.stringify({ file: path.basename(targetAbs), elapsedSec: Number(elapsed), ...parsed }, null, 2));
    } else {
      console.log(raw);
    }
    return;
  }

  // 文件夹批量模式
  const jsonPath = opts.out ? path.resolve(opts.out) : path.join(targetAbs, 'vision-tags.json');
  const db = fs.existsSync(jsonPath)
    ? JSON.parse(fs.readFileSync(jsonPath, 'utf8'))
    : { version: 1, model: opts.model, items: {} };
  if (!db.items || typeof db.items !== 'object') db.items = {};

  const files = listImagesInDir(targetAbs, opts.recursive);
  if (files.length === 0) {
    console.log(`目录内未找到图片文件：${targetAbs}`);
    return;
  }

  // 如果只是执行重命名且所有图都已在索引里，先检查待识图数量
  const pending = [];
  for (const f of files) {
    const relPath = path.relative(targetAbs, f).replace(/\\/g, '/');
    const buf = fs.readFileSync(f);
    const sha1 = crypto.createHash('sha1').update(buf).digest('hex');
    const existing = db.items[sha1];
    if (!opts.force && existing && (existing.name || existing.desc)) {
      if (existing.relPath !== relPath) existing.relPath = relPath;
      continue;
    }
    pending.push({ absPath: f, relPath, sha1 });
  }

  console.log(
    `扫描目录：${targetAbs}\n共发现 ${files.length} 张图片 | 已缓存跳过 ${files.length - pending.length} 张 | 待识别 ${pending.length} 张`
  );

  if (pending.length > 0 && !opts.renameOnly) {
    const apiKey = resolveApiKey(opts);
    if (!apiKey) {
      console.error('错误：未找到 API Key，请通过 --api-key 传入或在 .env / 环境变量中设置 ZHIPU_API_KEY');
      process.exit(1);
    }
    const mode = opts.mode || 'meme';
    const basePrompt = opts.prompt || (mode === 'meme' ? MEME_SYSTEM_PROMPT : CAPTION_PROMPT);
    const runList = opts.limit > 0 ? pending.slice(0, opts.limit) : pending;

    console.log(
      `模型：${opts.model} | 严格单并发串行 | 每张间隔 ${opts.delay}ms | 本次计划处理 ${runList.length} 张（每张即时存盘支持断点续跑）\n`
    );

    let okCount = 0;
    let failCount = 0;
    let consecutiveErrors = 0;

    for (let i = 0; i < runList.length; i++) {
      const task = runList[i];
      const prefix = `[${i + 1}/${runList.length}]`;
      try {
        const img = await prepareImageForVision(task.absPath);
        const fullPrompt = img.gifNote ? `${basePrompt}\n${img.gifNote}` : basePrompt;
        const t0 = Date.now();
        const raw = await callVisionApi({
          baseUrl: opts.baseUrl,
          apiKey,
          model: opts.model,
          b64: img.b64,
          mimeType: img.mimeType,
          prompt: fullPrompt,
          timeoutMs: opts.timeout,
        });
        const sec = ((Date.now() - t0) / 1000).toFixed(1);
        const parsed = mode === 'meme' && !opts.prompt
          ? parseMemeJson(raw)
          : { name: raw.slice(0, 14), tags: [], text: '', desc: raw.slice(0, 80), raw };

        db.items[task.sha1] = {
          relPath: task.relPath,
          sha1: task.sha1,
          origMime: img.origMime,
          name: parsed.name,
          tags: parsed.tags,
          text: parsed.text,
          desc: parsed.desc,
          model: opts.model,
          updatedAt: new Date().toISOString(),
        };
        saveIndexFiles(jsonPath, db);

        okCount++;
        consecutiveErrors = 0;
        const tagStr = parsed.tags.length ? ` [${parsed.tags.join('/')}]` : '';
        console.log(`${prefix} OK (${sec}s) ${task.relPath} => ${parsed.name}${tagStr}`);
      } catch (err) {
        failCount++;
        consecutiveErrors++;
        console.error(`${prefix} FAIL ${task.relPath}: ${err?.message || err}`);
        if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
          console.error(`\n连续失败 ${MAX_CONSECUTIVE_ERRORS} 次，已自动熔断停止并保留当前进度！`);
          break;
        }
      }

      if (i + 1 < runList.length) {
        await sleep(opts.delay);
      }
    }

    console.log(
      `\n本次识别结束：成功 ${okCount} 张，失败 ${failCount} 张。\n清单已保存：\n  JSON: ${jsonPath}\n  CSV : ${jsonPath.replace(/\.json$/i, '.csv')}`
    );
  } else {
    saveIndexFiles(jsonPath, db);
  }

  if (opts.rename) {
    console.log('');
    runBatchRename(targetAbs, jsonPath, db, { dryRun: opts.dryRun });
  }
}

main().catch((err) => {
  console.error('运行异常:', err?.message || err);
  process.exit(1);
});
