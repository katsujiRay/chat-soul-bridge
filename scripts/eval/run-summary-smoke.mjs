#!/usr/bin/env node
/**
 * 摘要主语稳定性 3 场景 × 3 轮 × 3 变体 smoke 对照脚本（scripts/eval/run-summary-smoke.mjs）
 *
 * 对比三档（仅 smoke，不做统计显著性宣称）：
 *   - V0_BEFORE  : 改前旧转录（无别名表、原始 who_name、无时间钳制/分隔线/配图标记）+ 旧散文 prompt
 *   - V1_COMMIT1 : Commit 1 新转录（规范说话人 + 别名对照表 + 单调时间 + 时段分隔 + 配图标记）+ 旧散文 prompt
 *   - V2_COMMIT2 : Commit 1 新转录 + Commit 2 分号单行显式施事者 prompt（直接调 src/summary.js buildSummaryPrompt）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSummaryTranscript, buildSummaryPrompt, cleanSummaryOutput } from '../../src/summary.js';
import { cleanSpeakerName, buildTranscriptSpeakerIndex } from '../../src/identity.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

function parseArgs(argv) {
  const out = {
    fixtures: path.join(__dirname, 'summary-smoke', 'fixtures.json'),
    envFile: '',
    model: 'glm-4-flash',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    passes: 3,
    out: path.join(__dirname, 'summary-smoke', 'results-v1.json'),
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--fixtures') out.fixtures = argv[++i];
    else if (a === '--env-file') out.envFile = argv[++i];
    else if (a === '--model') out.model = argv[++i];
    else if (a === '--base-url') out.baseUrl = argv[++i];
    else if (a === '--passes') out.passes = Math.max(1, Number(argv[++i]) || 3);
    else if (a === '--out') out.out = argv[++i];
  }
  return out;
}

function loadEnvFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return;
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) {
      process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '').trim();
    }
  }
}

function formatShortTs(tsSec) {
  const d = new Date(Number(tsSec || 0) * 1000);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function legacyCleanSummaryOutput(raw, maxChars = 480) {
  let s = String(raw || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^["'「『【]+|["'」』】]+$/g, '')
    .replace(/^(?:摘要|总结|聊天摘要|近期聊天摘要)\s*[:：]\s*/i, '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  const cap = Math.max(120, Math.min(800, Number(maxChars) || 480));
  if (s.length > cap) {
    const cut = s.slice(0, cap);
    const lastEnd = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('！'), cut.lastIndexOf('？'), cut.lastIndexOf('；'));
    s = lastEnd >= Math.floor(cap * 0.6) ? cut.slice(0, lastEnd + 1).trim() : `${cut.slice(0, cap - 1).trim()}…`;
  }
  return s;
}

function buildOldPrompt(sc, { withCommit1Transcript = false } = {}) {
  const maxChars = 480;
  const targetCap = maxChars - 40;
  const sceneLabel = sc.isGroup ? '群聊' : '私聊';
  const cleanBot = cleanSpeakerName(sc.botName, '机器人');
  const cleanOwner = cleanSpeakerName(withCommit1Transcript ? sc.ownerTitle : sc.oldOwnerTitle || sc.ownerTitle, '主人');

  let transcript = '';
  let aliasSection = '';
  if (withCommit1Transcript) {
    const built = buildSummaryTranscript(sc.rows, {
      botName: cleanBot,
      ownerId: sc.ownerId,
      ownerTitle: cleanOwner,
      identity: sc.identity,
      mediaContextIds: new Set(sc.mediaContextIds || []),
    });
    transcript = built.transcript;
    aliasSection = built.aliasGuide ? `\n\n${built.aliasGuide}` : '';
  } else {
    transcript = sc.rows
      .map((r) => {
        const who = r.is_self
          ? cleanBot
          : sc.ownerId && String(r.who) === String(sc.ownerId)
            ? cleanOwner
            : cleanSpeakerName(r.who_name || r.who, '对方');
        const body = String(r.text || '').replace(/\s+/g, ' ').slice(0, 120);
        return `${formatShortTs(r.ts)} ${who}: ${body}`;
      })
      .join('\n');
  }

  return (
    `你是聊天记录整理助手。请根据下面【当前最新 ${sc.rows.length} 条${sceneLabel}记录】，用纯第三人称客观视角从零重写一份紧凑新鲜的中文脉络摘要，供角色「${cleanBot}」精准接上当下正在聊的话题。\n` +
    `要求：\n` +
    `1. 必须写明具体主语和对象：每一件事都要清楚写出是谁说的、问谁的、谁做的（直接使用记录里的人名，如「${cleanOwner}」「${cleanBot}」或具体群友昵称），严禁使用第一/第二人称“我”“你”，严禁直接照抄寒暄原句（如“早啊”“哈”）导致主语混淆；\n` +
    `2. 总字数严格控制在 ${Math.round(targetCap * 0.45)}~${targetCap} 字以内（宁精勿长，绝不超过 ${maxChars} 字），写成自然连贯的一段纯文本，不要分点列表、不要标题、不要引号；\n` +
    `3. 重点写【后半段最新正在聊的话题、最终确认的结论、关键细节与明确约定/安排】；若前面有口误、记混或已被纠正的误会，必须明确写出纠正后的真实结论，切勿把已作废的误会当成现状；\n` +
    `4. 严格忠于下面原文，不得脑补或编造未出现的信息。${aliasSection}\n\n` +
    `【近期对话记录（按时间从早到晚，共 ${sc.rows.length} 条）】\n${transcript}`
  );
}

function buildVariantPrompt(variant, sc) {
  if (variant === 'V0_BEFORE') return buildOldPrompt(sc, { withCommit1Transcript: false });
  if (variant === 'V1_COMMIT1') return buildOldPrompt(sc, { withCommit1Transcript: true });
  return buildSummaryPrompt({
    rows: sc.rows,
    isGroup: sc.isGroup,
    botName: sc.botName,
    ownerId: sc.ownerId,
    ownerTitle: sc.ownerTitle,
    identity: sc.identity,
    mediaContextIds: new Set(sc.mediaContextIds || []),
    maxChars: 480,
  });
}

function gradeSummary(text, sc, variant) {
  const a = sc.assertions;
  const pronounHits = (a.forbidPronouns || []).filter((p) => text.includes(p));
  const aliasLeaks = (a.forbidAliasSplitRegex || []).filter((pat) => new RegExp(pat).test(text));
  // V0_BEFORE 对老大的旧称呼可能是 oldOwnerTitle，仍统一按目标 ground truth 计分以客观衡量改进
  const missingCanonical = (a.requireCanonical || []).filter((name) => !text.includes(name));
  const missedFacts = (a.mustMatch || [])
    .filter((item) => !new RegExp(item.regex).test(text))
    .map((item) => item.label);
  const forbidHits = (a.mustNotMatch || [])
    .filter((item) => new RegExp(item.regex).test(text))
    .map((item) => item.label);
  const clausesCount = text ? text.split(/[；;]+/).filter(Boolean).length : 0;
  const maxClausesLimit = Number(a.maxClauses || 0);
  const clauseOverflow = maxClausesLimit > 0 && clausesCount > maxClausesLimit;
  const groupPronouns = (text.match(/他们|两人|双方|对方/g) || []);

  const ok =
    !clauseOverflow &&
    pronounHits.length === 0 &&
    aliasLeaks.length === 0 &&
    missingCanonical.length === 0 &&
    missedFacts.length === 0 &&
    forbidHits.length === 0;

  return {
    ok,
    variant,
    charLen: text.length,
    clausesCount,
    clauseOverflow,
    pronounLeak: pronounHits.length > 0,
    pronounHits,
    aliasLeak: aliasLeaks.length > 0,
    aliasLeaks,
    missingCanonical,
    missedFacts,
    forbidHits,
    groupPronounsCount: groupPronouns.length,
  };
}

async function callZhipu({ apiKey, baseUrl, model, prompt }) {
  const url = `${baseUrl.replace(/\/$/, '')}/chat/completions`;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        max_tokens: 720,
        messages: [{ role: 'user', content: prompt }],
      }),
    });
    if (res.status === 429 || res.status >= 500) {
      await new Promise((r) => setTimeout(r, 1200 * attempt));
      continue;
    }
    const json = await res.json();
    return json?.choices?.[0]?.message?.content || '';
  }
  throw new Error('Zhipu API failed after retries');
}

async function main() {
  const args = parseArgs(process.argv);
  loadEnvFile(args.envFile || path.join(REPO_ROOT, '.env'));
  const apiKey = process.env.ZHIPU_API_KEY || '';
  if (!apiKey) {
    throw new Error('Missing ZHIPU_API_KEY (pass --env-file or set env)');
  }

  const fixtures = JSON.parse(fs.readFileSync(args.fixtures, 'utf8'));
  const variants = ['V0_BEFORE', 'V1_COMMIT1', 'V2_COMMIT2'];
  const runs = [];

  for (const variant of variants) {
    for (let pass = 1; pass <= args.passes; pass++) {
      for (const sc of fixtures.scenarios) {
        const prompt = buildVariantPrompt(variant, sc);
        const t0 = Date.now();
        const rawText = await callZhipu({ apiKey, baseUrl: args.baseUrl, model: args.model, prompt });
        const ms = Date.now() - t0;
        const rawCleaned = legacyCleanSummaryOutput(rawText, 480);
        const text =
          variant === 'V2_COMMIT2'
            ? cleanSummaryOutput(rawText, 480, {
                maxClauses: 8,
                aliasIndex: buildTranscriptSpeakerIndex(sc.rows, {
                  botName: sc.botName,
                  ownerId: sc.ownerId,
                  ownerTitle: sc.ownerTitle,
                  identity: sc.identity,
                }),
              })
            : rawCleaned;
        const rawGrade = gradeSummary(rawCleaned, sc, `${variant}:raw`);
        const grade = gradeSummary(text, sc, variant);
        runs.push({
          variant,
          pass,
          scenarioId: sc.id,
          ms,
          rawText: rawCleaned,
          rawOk: rawGrade.ok,
          rawClausesCount: rawGrade.clausesCount,
          rawAliasLeaks: rawGrade.aliasLeaks,
          text,
          ...grade,
        });
        console.log(
          `[${variant} p${pass} ${sc.id}] ok=${grade.ok} len=${grade.charLen} pronoun=${grade.pronounHits.join(',')} alias=${grade.aliasLeaks.join(',')} missCanon=${grade.missingCanonical.join(',')} missFact=${grade.missedFacts.length} forbid=${grade.forbidHits.length} grpPron=${grade.groupPronounsCount}`
        );
      }
    }
  }

  const summary = {};
  for (const variant of variants) {
    const vRows = runs.filter((r) => r.variant === variant);
    const total = vRows.length || 1;
    summary[variant] = {
      evals: vRows.length,
      allPassCount: vRows.filter((r) => r.ok).length,
      allPassPct: Number(((vRows.filter((r) => r.ok).length / total) * 100).toFixed(1)),
      pronounLeakCount: vRows.filter((r) => r.pronounLeak).length,
      aliasLeakCount: vRows.filter((r) => r.aliasLeak).length,
      missingCanonicalCount: vRows.filter((r) => r.missingCanonical.length > 0).length,
      missedFactEvals: vRows.filter((r) => r.missedFacts.length > 0).length,
      forbidHitEvals: vRows.filter((r) => r.forbidHits.length > 0).length,
      totalGroupPronouns: vRows.reduce((acc, r) => acc + r.groupPronounsCount, 0),
      avgCharLen: Math.round(vRows.reduce((acc, r) => acc + r.charLen, 0) / total),
    };
  }

  const output = {
    kind: 'smoke_3x3x3_not_statistical_significance',
    model: args.model,
    passes: args.passes,
    scenarios: fixtures.scenarios.map((s) => s.id),
    summary,
    runs,
  };
  fs.mkdirSync(path.dirname(args.out), { recursive: true });
  fs.writeFileSync(args.out, `${JSON.stringify(output, null, 2)}\n`, 'utf8');
  console.log('\n=== SMOKE SUMMARY ===');
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
