#!/usr/bin/env node
/**
 * 固定口径的工具边界评测脚本（Before ref vs HEAD，两轮 temp=0）。
 *
 * 用法：
 *   node scripts/eval/run-eval-boundary.mjs [--before-ref 2036a64] [--out scripts/eval/eval-results-v2.json]
 *   可选环境变量：DEEPSEEK_API_KEY / EVAL_BASE_URL / EVAL_MODEL
 *   或传入 --env-file <path>（绝不打印任何 Key）
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

function parseArgs(argv) {
  const out = {
    suite: path.join(__dirname, 'eval-boundary.json'),
    beforeRef: '2036a64',
    beforeTools: '',
    beforePersona: '',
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
    max_tokens: 280,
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
      const msg = j.choices?.[0]?.message || {};
      const toolCalls = (msg.tool_calls || []).map((tc) => tc.function?.name).filter(Boolean);
      const content = String(msg.content || '').trim();
      return { toolCalls, content };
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
    // 非禁调伴随动作（如正样本顺手调了 chat_mood_adjust，或同工具重复调用多于 1 次）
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

function summarize(runs, setName) {
  const passRows = runs.map((r) => r.rows.filter((x) => x.setName === setName));
  const both = passRows.flat();
  const total = both.length;
  const hits = both.filter((x) => x.kind === 'exact_hit').length;
  const wrong = both.filter((x) => x.kind === 'wrong_tool').length;
  const oobOrFp = both.filter((x) => x.kind === 'false_positive' || x.kind === 'oob_call').length;
  const missed = both.filter((x) => x.kind === 'missed').length;
  const negRows = both.filter((x) => x.expectNoTool);
  const negFpStrict = negRows.filter((x) => x.kind === 'false_positive').length;
  const negFpForbid = negRows.filter((x) => x.hitForbid.length > 0).length;
  const companionTotal = both.reduce((acc, x) => acc + (x.companionCalls?.length || 0), 0);
  const posCompanionTotal = both
    .filter((x) => !x.expectNoTool)
    .reduce((acc, x) => acc + (x.companionCalls?.length || 0), 0);
  const negCompanionOnly = negRows.filter((x) => x.kind === 'false_positive' && x.hitForbid.length === 0).length;

  let verdictFlips = 0;
  let seqFluctuations = 0;
  if (passRows.length >= 2) {
    const r1 = passRows[0];
    const r2 = passRows[1];
    for (let i = 0; i < r1.length; i++) {
      if (r1[i].ok !== r2[i].ok) verdictFlips++;
      else if (JSON.stringify(r1[i].calls) !== JSON.stringify(r2[i].calls)) seqFluctuations++;
    }
  }
  return {
    cases: passRows[0].length,
    evals: total,
    negEvals: negRows.length,
    exactHitPct: Number(((hits / total) * 100).toFixed(1)),
    wrongToolPct: Number(((wrong / total) * 100).toFixed(1)),
    oobFpPct: Number(((oobOrFp / total) * 100).toFixed(1)),
    negFpStrictPct: negRows.length ? Number(((negFpStrict / negRows.length) * 100).toFixed(1)) : 0,
    negFpForbidPct: negRows.length ? Number(((negFpForbid / negRows.length) * 100).toFixed(1)) : 0,
    missedPct: Number(((missed / total) * 100).toFixed(1)),
    companionCalls: companionTotal,
    posCompanionCalls: posCompanionTotal,
    negNonForbidFpEvals: negCompanionOnly,
    verdictFlips,
    seqFluctuations,
  };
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
  const beforeToolsSrc = args.beforeTools
    ? fs.readFileSync(args.beforeTools, 'utf8')
    : loadGitFile(args.beforeRef, 'src/tools.js');
  const beforePersonaSrc = args.beforePersona
    ? fs.readFileSync(args.beforePersona, 'utf8')
    : loadGitFile(args.beforeRef, 'roles/persona-tools-detail.txt');
  const afterToolsSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'tools.js'), 'utf8');
  const afterPersonaSrc = fs.readFileSync(path.join(REPO_ROOT, 'roles', 'persona-tools-detail.txt'), 'utf8');

  const personaBase =
    '你是余白（大家爱叫你大肥鱼），一只嘴硬心软、爱吐槽又靠谱的专属群聊AI伙伴。平时用简短自然的口语说话，绝不自称AI助手。';

  const variants = {
    BEFORE: {
      ref: args.beforeRef,
      fns: extractToolsFnsFromSource(beforeToolsSrc, `BEFORE:${args.beforeRef}`),
      rules: beforePersonaSrc,
    },
    AFTER: {
      ref: 'HEAD',
      fns: extractToolsFnsFromSource(afterToolsSrc, 'AFTER:HEAD'),
      rules: afterPersonaSrc,
    },
  };

  const allCases = [
    ...suite.sets.handcrafted.map((c) => ({ ...c, setName: 'handcrafted' })),
    ...suite.sets.holdout_real.map((c) => ({ ...c, setName: 'holdout_real' })),
  ];

  const report = {};
  for (const vName of ['BEFORE', 'AFTER']) {
    const v = variants[vName];
    const allTools = v.fns.buildTools({ enableGoogleSearch: false, enableWebSearch: true });
    const systemPrompt = `${personaBase}\n\n${v.rules}`;
    report[vName] = { ref: v.ref, toolCount: allTools.length, runs: [] };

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
          allowedToolNames: null,
        });
        const resp = await callModel({
          baseUrl: args.baseUrl,
          apiKey,
          model: args.model,
          systemPrompt,
          userPrompt: `${tc.context}\n${tc.user}`,
          tools: toOpenAITools(selected),
        });
        const g = gradeCase(tc, resp);
        return {
          id: tc.id,
          setName: tc.setName,
          group: tc.group,
          expectNoTool: Boolean(tc.expect_no_tool),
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
    beforeRef: args.beforeRef,
    BEFORE_tools: report.BEFORE.toolCount,
    AFTER_tools: report.AFTER.toolCount,
    scoring_policy: suite.scoring_policy,
    arbitration_policy: suite.arbitration_policy,
    handcrafted: {
      BEFORE: summarize(report.BEFORE.runs, 'handcrafted'),
      AFTER: summarize(report.AFTER.runs, 'handcrafted'),
    },
    holdout_real: {
      BEFORE: summarize(report.BEFORE.runs, 'holdout_real'),
      AFTER: summarize(report.AFTER.runs, 'holdout_real'),
    },
  };

  if (args.out) {
    fs.writeFileSync(args.out, JSON.stringify({ summary, report }, null, 2), 'utf8');
  }
  console.log('SUMMARY_JSON:' + JSON.stringify(summary, null, 2));

  console.log('\n=== AFTER FAILURES / COMPANION / FLIPS DETAIL ===');
  for (let i = 0; i < allCases.length; i++) {
    const b1 = report.BEFORE.runs[0].rows[i];
    const b2 = report.BEFORE.runs[1]?.rows[i] || b1;
    const a1 = report.AFTER.runs[0].rows[i];
    const a2 = report.AFTER.runs[1]?.rows[i] || a1;
    const interesting =
      !a1.ok ||
      !a2.ok ||
      a1.companionCalls.length > 0 ||
      a2.companionCalls.length > 0 ||
      JSON.stringify(a1.calls) !== JSON.stringify(a2.calls);
    if (interesting) {
      console.log(
        `${a1.id} [${a1.setName}] | BEFORE: r1=${b1.kind}(${b1.calls.join(',') || '-'}) r2=${b2.kind}(${b2.calls.join(',') || '-'}) | AFTER: r1=${a1.kind}(${a1.calls.join(',') || '-'})[forbid=${a1.hitForbid.join(',') || '-'}] r2=${a2.kind}(${a2.calls.join(',') || '-'})[forbid=${a2.hitForbid.join(',') || '-'}]`
      );
    }
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
