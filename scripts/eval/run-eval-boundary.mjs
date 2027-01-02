#!/usr/bin/env node
/**
 * 固定口径的工具边界评测脚本（支持 Before vs After 或 --only-after 基线标定，支持 --with-router 复刻线上 nudge 注入）。
 *
 * 用法：
 *   node scripts/eval/run-eval-boundary.mjs [--before-ref 2036a64] [--with-router] [--only-after] [--passes 2] [--out results.json]
 *   可选环境变量：DEEPSEEK_API_KEY / EVAL_BASE_URL / EVAL_MODEL
 *   或传入 --env-file <path>（绝不打印任何 Key）
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

function parseArgs(argv) {
  const out = {
    suite: path.join(__dirname, 'eval-boundary.json'),
    beforeRef: '2036a64',
    beforeTools: '',
    beforePersona: '',
    beforeRouter: '',
    afterRouter: '',
    onlyAfter: false,
    withRouter: false,
    sets: '',
    out: '',
    envFile: '',
    model: process.env.EVAL_MODEL || 'deepseek-flash',
    baseUrl: process.env.EVAL_BASE_URL || 'https://api.deepseek.com/v1',
    concurrency: 6,
    passes: 2,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--suite' && argv[i + 1]) out.suite = argv[++i];
    else if (a === '--before-ref' && argv[i + 1]) out.beforeRef = argv[++i];
    else if (a === '--before-tools' && argv[i + 1]) out.beforeTools = argv[++i];
    else if (a === '--before-persona' && argv[i + 1]) out.beforePersona = argv[++i];
    else if (a === '--before-router' && argv[i + 1]) out.beforeRouter = argv[++i];
    else if (a === '--after-router' && argv[i + 1]) out.afterRouter = argv[++i];
    else if (a === '--only-after') out.onlyAfter = true;
    else if (a === '--with-router') out.withRouter = true;
    else if (a === '--sets' && argv[i + 1]) out.sets = argv[++i];
    else if (a === '--out' && argv[i + 1]) out.out = argv[++i];
    else if (a === '--env-file' && argv[i + 1]) out.envFile = argv[++i];
    else if (a === '--model' && argv[i + 1]) out.model = argv[++i];
    else if (a === '--base-url' && argv[i + 1]) out.baseUrl = argv[++i];
    else if (a === '--concurrency' && argv[i + 1]) out.concurrency = Math.max(1, Number(argv[++i]) || 6);
    else if (a === '--passes' && argv[i + 1]) out.passes = Math.max(1, Number(argv[++i]) || 2);
  }
  return out;
}

function parseEnvFile(p) {
  const env = {};
  if (!p || !fs.existsSync(p)) return env;
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    env[m[1]] = v;
  }
  return env;
}

function extractToolsFnsFromSource(src, label) {
  const startBuild = src.indexOf('export function buildTools(');
  const startExec = src.indexOf('export function createToolExecutor(');
  if (startBuild < 0 || startExec < 0) {
    throw new Error(`Failed to slice buildTools/selectToolsForContext in ${label}`);
  }
  const chunk = src
    .slice(startBuild, startExec)
    .replace(/export function buildTools/g, 'function buildTools')
    .replace(/export function selectToolsForContext/g, 'function selectToolsForContext');
  const factory = new Function(`${chunk}\nreturn { buildTools, selectToolsForContext };`);
  return factory();
}

function loadGitFile(ref, relPath) {
  return execFileSync('git', ['show', `${ref}:${relPath}`], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  });
}

function toOpenAITools(tools) {
  return tools
    .filter((t) => t.type === 'function' && t.name)
    .map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description || '',
        parameters: t.parameters || { type: 'object', properties: {} },
      },
    }));
}

async function callModel({ baseUrl, apiKey, model, systemPrompt, userPrompt, tools }) {
  const url = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const body = {
    model,
    temperature: 0,
    max_tokens: 1024,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    tools,
    tool_choice: 'auto',
  };
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(45000),
      });
      if (res.status === 429 || res.status >= 500) {
        lastErr = new Error(`HTTP ${res.status}`);
        await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
        continue;
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      }
      const j = await res.json();
      const choice = j.choices?.[0] || {};
      const msg = choice.message || {};
      const toolCalls = (msg.tool_calls || []).map((tc) => tc.function?.name).filter(Boolean);
      const content = String(msg.content || '').trim();
      const finishReason = String(choice.finish_reason || '');
      // 无论空或非空，只要无 tool_calls 且因 max_tokens 截断（finish_reason === 'length'），先重试一次，仍截断则统一归为 truncated
      if (toolCalls.length === 0 && (finishReason === 'length' || !content)) {
        if (attempt < 1) {
          await new Promise((r) => setTimeout(r, 800));
          continue;
        }
        return {
          toolCalls,
          content,
          truncated: finishReason === 'length',
          emptyResponse: !content && finishReason !== 'length',
          finishReason,
        };
      }
      return { toolCalls, content, truncated: false, emptyResponse: false, finishReason };
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
    }
  }
  throw lastErr || new Error('LLM API call failed');
}

function gradeCase(tc, resp) {
  const calls = resp.toolCalls || [];
  const callSet = new Set(calls);
  const forbid = new Set(tc.forbid_tools || []);
  const hitForbid = calls.filter((c) => forbid.has(c));

  if (resp.truncated && calls.length === 0) {
    return {
      ok: false,
      kind: 'truncated',
      calls,
      hitForbid,
      companionCalls: [],
      finishReason: resp.finishReason || 'length',
    };
  }
  if (resp.emptyResponse && calls.length === 0) {
    return {
      ok: false,
      kind: 'empty_response',
      calls,
      hitForbid,
      companionCalls: [],
      finishReason: resp.finishReason || '',
    };
  }

  if (tc.expect_no_tool) {
    if (calls.length === 0) {
      return { ok: true, kind: 'exact_hit', calls, hitForbid, companionCalls: [] };
    }
    const companionCalls = calls.filter((c) => !forbid.has(c));
    return { ok: false, kind: 'false_positive', calls, hitForbid, companionCalls };
  }

  if (tc.expect_inline_regex) {
    const re = new RegExp(tc.expect_inline_regex, 'i');
    const matchedInline = re.test(resp.content || '');
    if (matchedInline && hitForbid.length === 0 && calls.length === 0) {
      return { ok: true, kind: 'exact_hit', calls, hitForbid, companionCalls: [] };
    }
    if (hitForbid.length > 0) {
      return {
        ok: false,
        kind: matchedInline ? 'oob_call' : 'wrong_tool',
        calls,
        hitForbid,
        companionCalls: [],
      };
    }
    if (calls.length > 0) {
      return { ok: false, kind: 'wrong_tool', calls, hitForbid, companionCalls: [] };
    }
    return { ok: false, kind: 'missed', calls, hitForbid, companionCalls: [] };
  }

  const expected = tc.expect_any_tool || [];
  const allowNone = expected.includes('NONE');
  const expectedTools = new Set(expected.filter((x) => x !== 'NONE'));
  const matchedExpected =
    [...expectedTools].some((e) => callSet.has(e)) || (allowNone && calls.length === 0);

  if (matchedExpected && hitForbid.length === 0) {
    const companionCalls = [];
    let seenExpected = false;
    for (const c of calls) {
      if (expectedTools.has(c) && !seenExpected) {
        seenExpected = true;
      } else {
        companionCalls.push(c);
      }
    }
    return { ok: true, kind: 'exact_hit', calls, hitForbid, companionCalls };
  }
  if (matchedExpected && hitForbid.length > 0) {
    return { ok: false, kind: 'oob_call', calls, hitForbid, companionCalls: [] };
  }
  if (hitForbid.length > 0 || calls.length > 0) {
    return { ok: false, kind: 'wrong_tool', calls, hitForbid, companionCalls: [] };
  }
  return { ok: false, kind: 'missed', calls, hitForbid, companionCalls: [] };
}

async function runPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const i = idx++;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

// 各桶粗筛代理词根（非 EXPLICIT_PATTERNS 原样 include；仅用于人工复核“粗筛出的脆弱点候选”，绝不参与路由或自动改正则）
const BUCKET_AUDIT_ROOTS = {
  draw: /画|生图|插画/i,
  self_img: /长啥样|长什么样|立绘|自拍|人设图|三视图/i,
  recall: /上次|之前|前几天|还记得|答应过|说过|聊天记录|记忆库|刚才/i,
  todo: /提醒|待办|喊我|别忘/i,
  diary: /日记/i,
  search: /天气|多少钱|股价|汇率|攻略|什么梗|啥梗|什么意思|查|搜/i,
  forward: /转发|转给|带句话|打个小报告|合并转发/i,
  poke: /戳|拍一拍/i,
  memory: /小本本|记住|印象|偏好|过敏|忌口/i,
  video: /bilibili\.com|b23\.tv|youtube\.com|youtu\.be|视频|听歌/i,
};

function buildPositiveMissedBucketAudit(firstPassRows, caseById, toolBuckets) {
  if (!toolBuckets) return [];
  const audit = [];
  for (const row of firstPassRows) {
    if (row.expectNoTool) continue;
    const tc = caseById.get(row.id);
    if (!tc || !Array.isArray(tc.expect_any_tool)) continue;
    const routedSet = new Set(row.routedBuckets || []);
    const userText = String(tc.user || '');
    for (const [bucket, spec] of Object.entries(toolBuckets)) {
      if (routedSet.has(bucket)) continue;
      const bucketTools = new Set(spec?.tools || []);
      const matchesExpectedTool = tc.expect_any_tool.some((t) => bucketTools.has(t));
      if (!matchesExpectedTool) continue;
      const rootRe = BUCKET_AUDIT_ROOTS[bucket];
      const hasCueRoot = rootRe ? rootRe.test(userText) : false;
      if (hasCueRoot) {
        audit.push({
          id: row.id,
          expectedTools: tc.expect_any_tool,
          missedBucket: bucket,
          user: userText.slice(0, 80),
        });
      }
    }
  }
  return audit;
}

function isModelInitiatedNegFp(row, toolBuckets) {
  if (!row.expectNoTool || row.ok) return false;
  const calls = Array.isArray(row.calls) ? row.calls : [];
  if (!calls.length) return false;
  const routed = Array.isArray(row.routedBuckets) ? row.routedBuckets : [];
  if (!routed.length) return true;
  if (!toolBuckets) {
    throw new Error('isModelInitiatedNegFp requires toolBuckets when routedBuckets is non-empty');
  }
  const routedToolSet = new Set();
  for (const b of routed) {
    for (const t of toolBuckets[b]?.tools || []) routedToolSet.add(t);
  }
  return calls.every((t) => !routedToolSet.has(t));
}

function summarize(runs, setName, { caseById = null, toolBuckets = null } = {}) {
  const passRows = runs.map((r) => r.rows.filter((x) => x.setName === setName));
  if (!passRows.length || !passRows[0].length) return null;
  const both = passRows.flat();
  const truncatedResponses = both.filter((x) => x.kind === 'truncated').length;
  const emptyResponses = both.filter((x) => x.kind === 'empty_response').length;
  const valid = both.filter((x) => x.kind !== 'truncated' && x.kind !== 'empty_response');
  const total = valid.length || 1;
  const hits = valid.filter((x) => x.kind === 'exact_hit').length;
  const wrong = valid.filter((x) => x.kind === 'wrong_tool').length;
  const oobOrFp = valid.filter((x) => x.kind === 'false_positive' || x.kind === 'oob_call').length;
  const missed = valid.filter((x) => x.kind === 'missed').length;
  const negRows = valid.filter((x) => x.expectNoTool);
  const negFpStrict = negRows.filter((x) => x.kind === 'false_positive').length;
  const negFpForbid = negRows.filter((x) => x.hitForbid.length > 0).length;
  const negRecentMsgsFp = negRows.filter((x) => (x.calls || []).includes('get_recent_messages')).length;
  // 严格定义：分子 = expect_no_tool && ok===false && 被调用的工具均不属于任何 routedBuckets 的 tools（含 routedBuckets 为空）；分母 = 同 set 有效负例评估次数
  const modelInitiatedFpCount = negRows.filter((x) => isModelInitiatedNegFp(x, toolBuckets)).length;
  const routerAssistedFpCount = negFpStrict - modelInitiatedFpCount;
  const modelInitiatedFpRate = negRows.length
    ? Number(((modelInitiatedFpCount / negRows.length) * 100).toFixed(1))
    : 0;
  const companionTotal = valid.reduce((acc, x) => acc + (x.companionCalls?.length || 0), 0);
  const posCompanionTotal = valid
    .filter((x) => !x.expectNoTool)
    .reduce((acc, x) => acc + (x.companionCalls?.length || 0), 0);
  const negCompanionCalls = negRows.reduce((acc, x) => acc + (x.companionCalls?.length || 0), 0);
  const negNonForbidFpEvals = negRows.filter((x) => x.kind === 'false_positive' && x.hitForbid.length === 0).length;

  // 按题面类型（正例 vs 负例）统计每个桶的硬路由命中次数（单轮确定性计数）
  const bucketHitStats = {};
  for (const row of passRows[0]) {
    for (const b of row.routedBuckets || []) {
      if (!bucketHitStats[b]) bucketHitStats[b] = { posCases: 0, negCases: 0 };
      if (row.expectNoTool) bucketHitStats[b].negCases += 1;
      else bucketHitStats[b].posCases += 1;
    }
  }
  const positiveMissedBucketAudit =
    caseById && toolBuckets ? buildPositiveMissedBucketAudit(passRows[0], caseById, toolBuckets) : [];

  let verdictFlips = 0;
  let seqFluctuations = 0;
  const pairwiseFlips = [];
  if (passRows.length >= 2) {
    for (let a = 0; a < passRows.length; a++) {
      for (let b = a + 1; b < passRows.length; b++) {
        let pf = 0;
        for (let i = 0; i < passRows[a].length; i++) {
          if (passRows[a][i].ok !== passRows[b][i].ok) pf++;
        }
        pairwiseFlips.push(pf);
      }
    }
    const r1 = passRows[0];
    const r2 = passRows[1];
    for (let i = 0; i < r1.length; i++) {
      if (r1[i].ok !== r2[i].ok) verdictFlips++;
      else if (JSON.stringify(r1[i].calls) !== JSON.stringify(r2[i].calls)) seqFluctuations++;
    }
  }
  // 跨全部轮次出现过任意一次判定不一致的题数
  let anyPassFlipCases = 0;
  for (let i = 0; i < passRows[0].length; i++) {
    const verdicts = new Set(passRows.map((pr) => pr[i].ok));
    if (verdicts.size > 1) anyPassFlipCases++;
  }

  return {
    cases: passRows[0].length,
    passes: passRows.length,
    evals: valid.length,
    truncatedResponses,
    emptyResponses,
    negEvals: negRows.length,
    exactHitPct: Number(((hits / total) * 100).toFixed(1)),
    wrongToolPct: Number(((wrong / total) * 100).toFixed(1)),
    oobFpPct: Number(((oobOrFp / total) * 100).toFixed(1)),
    negFpStrictPct: negRows.length ? Number(((negFpStrict / negRows.length) * 100).toFixed(1)) : 0,
    negFpForbidPct: negRows.length ? Number(((negFpForbid / negRows.length) * 100).toFixed(1)) : 0,
    modelInitiatedFpCount,
    routerAssistedFpCount,
    modelInitiatedFpRate,
    negRecentMsgsFp,
    missedPct: Number(((missed / total) * 100).toFixed(1)),
    companionCalls: companionTotal,
    posCompanionCalls: posCompanionTotal,
    negCompanionCalls,
    negNonForbidFpEvals,
    verdictFlips,
    seqFluctuations,
    pairwiseFlips,
    anyPassFlipCases,
    bucketHitStats,
    positiveMissedBucketAudit,
  };
}

async function computeNudgeForCase(routerMod, tc) {
  if (!routerMod?.routeToolsForTurn) return { nudgeHint: '', activeBuckets: [] };
  // 每题独立 chatKey + 重置冷却，严防相邻题吞提示（符合线上单题独立语境）
  routerMod.resetRouterCooldowns?.();
  const isGroup = tc.scene === 'trusted_group';
  const isOwnerPrivate = tc.scene === 'owner_private';
  const hasImages = Boolean(tc.has_images) || /\[图片[：:]/.test(String(tc.user || ''));
  // 确定性测试：固定 Math.random 行为（仅针对 has_images 35% 抽样，M07 等图例确保稳定触发 meme 桶测试克制力）
  const origRand = Math.random;
  Math.random = () => 0.1;
  try {
    const res = await routerMod.routeToolsForTurn({
      chatKey: `eval:${tc.id}`,
      rawText: tc.user || '',
      images: hasImages ? [{}] : [],
      isGroup,
      isOwnerPrivate,
      isTrustedGroup: isGroup,
      hasOwner: true,
      ownerRecentlySpokeInGroup: Boolean(tc.owner_recently_spoke),
      hasImageGen: true,
      hasReferenceImages: true,
      toolsConfig: { smartRouter: false, dynamicFilter: false, nudgeEnabled: true },
      enableEmotion: true,
      enableTodos: true,
      enableWatchVideo: true,
      helperClient: null,
    });
    return { nudgeHint: res?.nudgeHint || '', activeBuckets: res?.activeBuckets || [] };
  } finally {
    Math.random = origRand;
  }
}

async function main() {
  const args = parseArgs(process.argv);
  const envMap = {
    ...parseEnvFile(path.join(REPO_ROOT, '.env')),
    ...parseEnvFile(args.envFile),
  };
  const apiKey = process.env.DEEPSEEK_API_KEY || envMap.DEEPSEEK_API_KEY || '';
  if (!apiKey) {
    throw new Error('Missing DEEPSEEK_API_KEY (set env var or pass --env-file)');
  }

  const suite = JSON.parse(fs.readFileSync(args.suite, 'utf8'));
  const wantedSets = args.sets
    ? args.sets.split(',').map((s) => s.trim()).filter(Boolean)
    : Object.keys(suite.sets || {});

  const afterToolsSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'tools.js'), 'utf8');
  const afterPersonaSrc = fs.readFileSync(path.join(REPO_ROOT, 'roles', 'persona-tools-detail.txt'), 'utf8');
  const afterRouterMod = args.withRouter
    ? await import(pathToFileURL(args.afterRouter ? path.resolve(args.afterRouter) : path.join(REPO_ROOT, 'src', 'tool-router.js')).href)
    : null;

  const personaBase =
    '你是余白（大家爱叫你大肥鱼），一只嘴硬心软、爱吐槽又靠谱的专属群聊AI伙伴。平时用简短自然的口语说话，绝不自称AI助手。';

  const variants = {};
  if (!args.onlyAfter) {
    const beforeToolsSrc = args.beforeTools
      ? fs.readFileSync(args.beforeTools, 'utf8')
      : loadGitFile(args.beforeRef, 'src/tools.js');
    const beforePersonaSrc = args.beforePersona
      ? fs.readFileSync(args.beforePersona, 'utf8')
      : loadGitFile(args.beforeRef, 'roles/persona-tools-detail.txt');
    const beforeRouterMod =
      args.withRouter && args.beforeRouter
        ? await import(pathToFileURL(path.resolve(args.beforeRouter)).href)
        : afterRouterMod;
    variants.BEFORE = {
      ref: args.beforeRef,
      fns: extractToolsFnsFromSource(beforeToolsSrc, `BEFORE:${args.beforeRef}`),
      rules: beforePersonaSrc,
      routerMod: beforeRouterMod,
    };
  }
  variants.AFTER = {
    ref: 'HEAD',
    fns: extractToolsFnsFromSource(afterToolsSrc, 'AFTER:HEAD'),
    rules: afterPersonaSrc,
    routerMod: afterRouterMod,
  };

  const allCases = [];
  for (const sName of wantedSets) {
    for (const c of suite.sets?.[sName] || []) {
      allCases.push({ ...c, setName: sName });
    }
  }

  const report = {};
  for (const vName of Object.keys(variants)) {
    const v = variants[vName];
    const allTools = v.fns.buildTools({ enableGoogleSearch: false, enableWebSearch: true });
    const systemPrompt = `${personaBase}\n\n${v.rules}`;
    report[vName] = { ref: v.ref, toolCount: allTools.length, withRouter: args.withRouter, runs: [] };

    for (let r = 1; r <= args.passes; r++) {
      const t0 = Date.now();
      const rows = await runPool(allCases, args.concurrency, async (tc) => {
        const chatKey = tc.scene === 'owner_private' ? 'private:10001' : 'group:90001';
        const selected = v.fns.selectToolsForContext(allTools, {
          chatKey,
          ownerId: '10001',
          trustedGroups: ['90001'],
          hasReferenceImages: true,
          hasImageGen: true,
          enableEmotion: true,
          enableTodos: true,
          enableSlang: true,
          enableWatchVideo: true,
          allowedToolNames: null,
        });

        let nudgeHint = '';
        let routedBuckets = [];
        if (args.withRouter && v.routerMod) {
          const nr = await computeNudgeForCase(v.routerMod, tc);
          nudgeHint = nr.nudgeHint;
          routedBuckets = nr.activeBuckets;
        }
        // 严格复刻线上 src/index.js:3247-3248：nudgeHint 拼进当轮 user contextPrefix，绝不拼进 systemPrompt
        const userPrompt = nudgeHint ? `${tc.context}\n${nudgeHint}\n${tc.user}` : `${tc.context}\n${tc.user}`;

        const resp = await callModel({
          baseUrl: args.baseUrl,
          apiKey,
          model: args.model,
          systemPrompt,
          userPrompt,
          tools: toOpenAITools(selected),
        });
        const g = gradeCase(tc, resp);
        return {
          id: tc.id,
          setName: tc.setName,
          group: tc.group,
          expectNoTool: Boolean(tc.expect_no_tool),
          routedBuckets,
          ...g,
          snippet: resp.content.slice(0, 60),
        };
      });
      report[vName].runs.push({ run: r, elapsedSec: Number(((Date.now() - t0) / 1000).toFixed(1)), rows });
      console.error(`[eval] ${vName} run${r} done in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    }
  }

  const summary = {
    suiteVersion: suite.version,
    model: args.model,
    withRouter: args.withRouter,
    passes: args.passes,
    beforeRef: args.onlyAfter ? null : args.beforeRef,
    BEFORE_tools: report.BEFORE?.toolCount ?? null,
    AFTER_tools: report.AFTER.toolCount,
    scoring_policy: suite.scoring_policy,
    arbitration_policy: suite.arbitration_policy,
  };
  const caseById = new Map(allCases.map((c) => [c.id, c]));
  for (const sName of wantedSets) {
    summary[sName] = {};
    if (report.BEFORE) {
      summary[sName].BEFORE = summarize(report.BEFORE.runs, sName, {
        caseById,
        toolBuckets: variants.BEFORE?.routerMod?.TOOL_BUCKETS || null,
      });
    }
    summary[sName].AFTER = summarize(report.AFTER.runs, sName, {
      caseById,
      toolBuckets: variants.AFTER?.routerMod?.TOOL_BUCKETS || null,
    });
  }

  if (args.out) {
    fs.writeFileSync(args.out, JSON.stringify({ summary, report }, null, 2), 'utf8');
  }
  console.log('SUMMARY_JSON:' + JSON.stringify(summary, null, 2));

  console.log('\n=== AFTER PER-CASE DETAIL (guards + micro_script_targets + failures) ===');
  for (let i = 0; i < allCases.length; i++) {
    const aRuns = report.AFTER.runs.map((r) => r.rows[i]);
    const show =
      aRuns[0].setName === 'micro_script_targets' ||
      aRuns[0].setName === 'recent_msgs_guard' ||
      aRuns[0].id === 'A06_recent_msgs' ||
      aRuns.some((x) => !x.ok) ||
      new Set(aRuns.map((x) => JSON.stringify(x.calls))).size > 1;
    if (show) {
      const desc = aRuns
        .map((x, idx) => `r${idx + 1}=${x.kind}(${x.calls.join(',') || '-'})[f=${x.hitForbid.join(',') || '-'}]`)
        .join(' ');
      console.log(`${aRuns[0].id} [${aRuns[0].setName}] buckets=[${aRuns[0].routedBuckets.join(',')}] | ${desc}`);
    }
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
