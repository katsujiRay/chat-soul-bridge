/**
 * 多协议 AI 画图 / 文生图引擎（零写死模型与接口地址，全部由 config.json 的 imageGen 驱动）
 *
 * 支持三大通用协议：
 *   1. agy-cli：Google Antigravity CLI 内置 image-generator 子代理（免 API Key，支持带角色参考图保持外貌一致）；
 *   2. gemini ：Google Gemini 原生生图模型（@google/genai Interactions API v1beta，支持带角色参考图保持外貌一致）；
 *   3. openai ：标准 OpenAI 兼容 /images/generations（支持智谱免费 cogview-3-flash / 硅基流动 Kolors & FLUX / GPT Image / 兼容中转）。
 *
 * 返回统一的 { ok: true, data: '<base64>', mimeType: 'image/png', model }，
 * 由上层直接通过 OneBot base64:// 发送到聊天窗口，避免外链防盗链或超时失效。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GoogleGenAI } from '@google/genai';

function expandEnvString(val) {
  if (typeof val !== 'string') return '';
  return val.replace(/\$\{([A-Za-z0-9_]+)\}/g, (_, name) => process.env[name] || '').trim();
}

function resolveAgyBin(customBin = '') {
  const candidates = [
    customBin,
    process.env.AGY_BIN,
    process.platform === 'win32'
      ? path.join(os.homedir(), 'AppData', 'Local', 'agy', 'bin', 'agy.exe')
      : path.join(os.homedir(), '.local', 'bin', 'agy'),
  ].filter(Boolean);
  for (const cand of candidates) {
    if (fs.existsSync(cand)) return cand;
  }
  return process.platform === 'win32' ? 'agy.exe' : 'agy';
}

/** 从 config.imageGen 解析当前生效的生图提供商配置 */
export function resolveImageGenConfig(config) {
  const ig = config?.imageGen;
  if (!ig || ig.enabled !== true) {
    return { enabled: false };
  }
  const providers = ig.providers && typeof ig.providers === 'object' ? ig.providers : {};
  const activeName = String(ig.active || '').trim();
  const entry = providers[activeName];
  if (!entry) {
    return { enabled: false, error: `imageGen.active="${activeName}" 在 imageGen.providers 中不存在` };
  }

  const protocol = String(entry.protocol || activeName).trim().toLowerCase();
  if (protocol === 'agy-cli' || protocol === 'agy' || protocol === 'antigravity') {
    return {
      enabled: true,
      providerName: activeName,
      protocol: 'agy-cli',
      binPath: expandEnvString(entry.binPath || ''),
      model: String(entry.model || '').trim(),
      thinkingLevel: String(entry.thinkingLevel || 'low').trim(),
      timeoutMs: Math.max(30000, Number(entry.timeoutMs ?? 120000)),
      cooldownMs: Number(ig.cooldownMs ?? 30000),
    };
  }

  const envFallbackKey =
    process.env[`${activeName.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`] ||
    (protocol === 'gemini' ? process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY : '') ||
    (protocol === 'openai' ? process.env.OPENAI_API_KEY : '');

  const apiKey = expandEnvString(entry.apiKey) || envFallbackKey || '';
  const baseUrl = expandEnvString(entry.baseUrl) || '';
  const model = String(entry.model || '').trim();
  const fallbackModels = Array.isArray(entry.fallbackModels) ? entry.fallbackModels.filter(Boolean) : [];

  if (!model || !apiKey) {
    return { enabled: false, error: `请在 config.json 的 imageGen.providers.${activeName} 中配置 model 和 apiKey` };
  }

  return {
    enabled: true,
    providerName: activeName,
    protocol: protocol === 'google' ? 'gemini' : protocol,
    apiKey,
    baseUrl,
    model,
    fallbackModels,
    size: String(entry.size || '1024x1024'),
    cooldownMs: Number(ig.cooldownMs ?? 30000),
  };
}

/** 根据 aspect_ratio 映射分辨率（SiliconFlow / 智谱 / 标准 OpenAI 分别适配支持尺寸） */
function aspectToSize(aspectRatio, fallbackSize = '1024x1024', vendor = 'openai') {
  const sfMap = {
    '1:1': '1024x1024',
    '16:9': '1024x576',
    '9:16': '576x1024',
    '4:3': '1024x768',
    '3:4': '768x1024',
  };
  const zhipuMap = {
    '1:1': '1024x1024',
    '16:9': '1344x768',
    '9:16': '768x1344',
    '4:3': '1152x864',
    '3:4': '864x1152',
  };
  const oaiMap = {
    '1:1': '1024x1024',
    '16:9': '1536x1024',
    '9:16': '1024x1536',
    '4:3': '1024x768',
    '3:4': '768x1024',
  };
  const map = vendor === 'siliconflow' ? sfMap : vendor === 'zhipu' ? zhipuMap : oaiMap;
  return map[String(aspectRatio || '').trim()] || fallbackSize;
}

/** 协议 1：Google Gemini 原生 Interactions API 生图（支持可选多模态参考图） */
async function generateWithGemini(cfg, { prompt, aspectRatio = '', referenceImages = [] }) {
  const ai = new GoogleGenAI({
    apiKey: cfg.apiKey,
    apiVersion: 'v1beta',
    ...(cfg.baseUrl ? { httpOptions: { baseUrl: cfg.baseUrl } } : {}),
  });

  const modelChain = [cfg.model, ...(cfg.fallbackModels || [])].filter(Boolean);
  let input;
  if (referenceImages.length > 0) {
    input = [
      {
        type: 'text',
        text: `请参考附图中的角色外观特征（发型、发色、瞳色、服饰风格）来绘制以下画面：\n${prompt}`,
      },
      ...referenceImages.map((img) => ({
        type: 'image',
        data: img.data,
        mime_type: img.mimeType || 'image/png',
      })),
    ];
  } else {
    input = prompt;
  }

  const validRatios = new Set(['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3']);
  const imageConfig = validRatios.has(String(aspectRatio || '').trim())
    ? { aspect_ratio: String(aspectRatio).trim() }
    : undefined;

  let lastErr;
  for (const targetModel of modelChain) {
    try {
      const res = await ai.interactions.create({
        model: targetModel,
        store: false,
        response_modalities: ['image'],
        input,
        ...(imageConfig ? { generation_config: { image_config: imageConfig } } : {}),
      });
      const outImg = res?.output_image;
      if (outImg?.data) {
        return {
          ok: true,
          data: outImg.data,
          mimeType: outImg.mime_type || 'image/png',
          model: targetModel,
        };
      }
      // 兼容从 steps 遍历提取图片
      for (const step of res?.steps || []) {
        if (step?.type === 'model_output' && Array.isArray(step.content)) {
          const hit = step.content.find((c) => c?.type === 'image' && c.data);
          if (hit) {
            return {
              ok: true,
              data: hit.data,
              mimeType: hit.mime_type || 'image/png',
              model: targetModel,
            };
          }
        }
      }
      lastErr = new Error(`模型 ${targetModel} 未返回图片数据`);
    } catch (err) {
      lastErr = err;
    }
  }
  return { ok: false, error: lastErr?.message || String(lastErr || 'Gemini 生图失败') };
}

/** 协议 2：OpenAI 兼容 /images/generations（支持智谱 / 硅基流动 / 标准 OpenAI，b64_json 与 url 自动下载转 base64） */
async function generateWithOpenAI(cfg, { prompt, aspectRatio = '' }) {
  if (!cfg.baseUrl) {
    return { ok: false, error: `请在 config.json 的 imageGen.providers.${cfg.providerName}.baseUrl 中配置生图接口地址` };
  }
  const trimmed = cfg.baseUrl.replace(/\/$/, '');
  const endpoint = trimmed.endsWith('/images/generations') ? trimmed : `${trimmed}/images/generations`;
  const modelChain = [cfg.model, ...(cfg.fallbackModels || [])].filter(Boolean);
  const isSiliconFlow =
    cfg.protocol === 'siliconflow' || /siliconflow\.(cn|com)/i.test(endpoint);
  const isZhipu =
    cfg.protocol === 'zhipu' || /bigmodel\.cn/i.test(endpoint);
  const vendor = isSiliconFlow ? 'siliconflow' : isZhipu ? 'zhipu' : 'openai';
  const size = aspectToSize(aspectRatio, cfg.size, vendor);

  let lastErr;
  for (const targetModel of modelChain) {
    try {
      const reqBody = isSiliconFlow
        ? {
            model: targetModel,
            prompt,
            image_size: size,
            batch_size: 1,
            num_inference_steps: 20,
            guidance_scale: 7.5,
          }
        : isZhipu
          ? {
              model: targetModel,
              prompt,
              size,
            }
          : {
              model: targetModel,
              prompt,
              n: 1,
              size,
            };
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cfg.apiKey}`,
        },
        body: JSON.stringify(reqBody),
        signal: AbortSignal.timeout(90000),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 260)}`);
      }
      const json = await res.json();
      const first = json?.data?.[0] || json?.images?.[0];
      if (!first) throw new Error('接口未返回图片数据');

      if (first.b64_json) {
        return { ok: true, data: first.b64_json, mimeType: 'image/png', model: targetModel };
      }
      if (first.url) {
        const dl = await fetch(first.url, { signal: AbortSignal.timeout(30000) });
        if (!dl.ok) throw new Error(`下载生成图片失败 HTTP ${dl.status}`);
        const mimeType = (dl.headers.get('content-type') || 'image/png').split(';')[0].trim();
        const buf = Buffer.from(await dl.arrayBuffer());
        if (buf.length === 0) throw new Error('下载的图片为空');
        return { ok: true, data: buf.toString('base64'), mimeType, model: targetModel };
      }
      throw new Error('返回结果缺少 b64_json 或 url');
    } catch (err) {
      lastErr = err;
    }
  }
  return { ok: false, error: lastErr?.message || String(lastErr || '生图接口调用失败') };
}

function guessMimeByExt(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  return 'image/png';
}

function extractImagePathsFromText(text) {
  const found = [];
  const raw = String(text || '');
  const patterns = [
    /file:\/\/\/([A-Za-z]:\/[^\s"'`<>()[\]]+\.(?:png|jpe?g|webp))/gi,
    /([A-Za-z]:[\\/][^\s"'`<>()[\]*?]+\.(?:png|jpe?g|webp))/gi,
    /(\/(?:tmp|var|home|Users|root|opt|mnt)[^\s"'`<>()[\]]+\.(?:png|jpe?g|webp))/gi,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(raw))) {
      const p = m[1].replace(/^file:\/\/\//i, '').trim();
      if (p && !found.includes(p)) found.push(p);
    }
  }
  return found;
}

/** 协议 3：Google Antigravity CLI 内置 image-generator 子代理生图（免 API Key，支持角色参考图） */
async function generateWithAgyCli(cfg, { prompt, aspectRatio = '', referenceImages = [] }) {
  const agyBin = resolveAgyBin(cfg.binPath || '');
  const tmpBase = path.join(os.tmpdir(), 'soul-agy-img');
  const outDir = path.join(tmpBase, `run_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`);
  fs.mkdirSync(outDir, { recursive: true });

  const refPaths = [];
  try {
    for (let i = 0; i < Math.min(3, (referenceImages || []).length); i++) {
      const img = referenceImages[i];
      if (!img?.data) continue;
      const ext = img.mimeType === 'image/jpeg' ? '.jpg' : img.mimeType === 'image/webp' ? '.webp' : '.png';
      const p = path.join(outDir, `ref_${i + 1}${ext}`);
      fs.writeFileSync(p, Buffer.from(img.data, 'base64'));
      refPaths.push(p);
    }

    const targetOut = path.join(outDir, 'output.png');
    const ratioNote = aspectRatio ? `\nAspect ratio: ${aspectRatio}` : '';
    const refNote =
      refPaths.length > 0
        ? `\nCharacter reference image file(s) (preserve appearance, hair, eye color, and outfit): ${refPaths.join(' , ')}`
        : '';
    const brief =
      `Use your built-in image-generator subagent (invoke_subagent with TypeName="image-generator") to generate 1 high-quality image matching the prompt below.` +
      `\nSave or copy the final generated image to: ${targetOut}` +
      `\nDo NOT create any code files. In your final response, output ONLY the exact absolute file path to the generated image.` +
      `\nPrompt: ${prompt}${ratioNote}${refNote}`;

    const args = [
      '-p',
      brief,
      '--output-format',
      'json',
      '--disable-slash-commands',
      '--dangerously-skip-permissions',
      '--add-dir',
      outDir,
    ];
    if (cfg.model) args.push('--model', cfg.model);
    if (cfg.thinkingLevel) args.push('--effort', cfg.thinkingLevel);

    const timeoutMs = Math.max(30000, Number(cfg.timeoutMs ?? 120000));
    const execRes = await new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      const proc = spawn(agyBin, args, {
        cwd: outDir,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(agyBin),
      });
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          proc.kill();
        } catch {}
        resolve({ ok: false, error: `Antigravity 画图超时（>${Math.round(timeoutMs / 1000)}s）`, stdout, stderr });
      }, timeoutMs);

      proc.stdout.on('data', (chunk) => {
        stdout += String(chunk);
        if (stdout.includes('Authentication required') && !settled) {
          settled = true;
          clearTimeout(timer);
          try {
            proc.kill();
          } catch {}
          resolve({
            ok: false,
            error: '本机 agy CLI 尚未登录，请先在终端运行一次 agy 完成账号登录',
            stdout,
            stderr,
          });
        }
      });
      proc.stderr.on('data', (chunk) => {
        stderr += String(chunk);
      });
      proc.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok: false, error: `启动 agy CLI 失败: ${err.message}`, stdout, stderr });
      });
      proc.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok: code === 0, code, stdout, stderr });
      });
    });

    if (!execRes.ok && execRes.error) {
      return { ok: false, error: execRes.error };
    }

    // 1. 优先检查 outDir 下直接产出的图片（排除 ref_ 输入参考图）
    const refSet = new Set(refPaths.map((p) => path.resolve(p).toLowerCase()));
    let generatedPath = '';
    if (fs.existsSync(targetOut) && fs.statSync(targetOut).size > 0) {
      generatedPath = targetOut;
    } else {
      const localImgs = fs
        .readdirSync(outDir)
        .filter((f) => /\.(png|jpe?g|webp)$/i.test(f) && !f.startsWith('ref_'))
        .map((f) => path.join(outDir, f))
        .filter((p) => fs.statSync(p).size > 0)
        .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
      if (localImgs.length > 0) generatedPath = localImgs[0];
    }

    // 2. 从 agy JSON/文本输出中提取生成的图片绝对路径（image-generator 通常保存在 artifact 目录）
    if (!generatedPath) {
      let respText = execRes.stdout || '';
      try {
        const parsed = JSON.parse(respText.trim());
        respText = String(parsed?.response || parsed?.result?.response || respText);
      } catch {}
      const candidates = extractImagePathsFromText(`${respText}\n${execRes.stdout || ''}`);
      for (const cand of candidates) {
        const resolved = path.resolve(cand);
        if (refSet.has(resolved.toLowerCase())) continue;
        if (fs.existsSync(resolved) && fs.statSync(resolved).size > 0) {
          generatedPath = resolved;
          break;
        }
      }
    }

    if (!generatedPath) {
      const detail = (execRes.stderr || execRes.stdout || '').trim().slice(0, 200);
      return { ok: false, error: `Antigravity 未返回有效图片文件${detail ? `: ${detail}` : ''}` };
    }

    const buf = fs.readFileSync(generatedPath);
    if (buf.length === 0) {
      return { ok: false, error: 'Antigravity 生成的图片文件为空' };
    }
    return {
      ok: true,
      data: buf.toString('base64'),
      mimeType: guessMimeByExt(generatedPath),
      model: cfg.model ? `agy-cli/${cfg.model}` : 'agy-image-generator',
    };
  } catch (err) {
    return { ok: false, error: err?.message || String(err || 'Antigravity 生图失败') };
  } finally {
    try {
      fs.rmSync(outDir, { recursive: true, force: true });
    } catch {}
  }
}

/** 统一文生图入口 */
export async function generateImage(imageGenConfig, { prompt, aspectRatio = '', referenceImages = [] }) {
  if (!imageGenConfig?.enabled) {
    return { ok: false, error: imageGenConfig?.error || '未启用 imageGen 生图功能' };
  }
  const cleanPrompt = String(prompt || '').trim();
  if (!cleanPrompt) {
    return { ok: false, error: 'prompt 画面描述不能为空' };
  }
  if (imageGenConfig.protocol === 'agy-cli') {
    return generateWithAgyCli(imageGenConfig, { prompt: cleanPrompt, aspectRatio, referenceImages });
  }
  if (imageGenConfig.protocol === 'gemini') {
    return generateWithGemini(imageGenConfig, { prompt: cleanPrompt, aspectRatio, referenceImages });
  }
  return generateWithOpenAI(imageGenConfig, { prompt: cleanPrompt, aspectRatio });
}
