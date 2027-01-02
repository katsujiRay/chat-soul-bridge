import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  cleanSpeakerName,
  resolveCanonicalSpeakerName,
  buildTranscriptSpeakerIndex,
  normalizeSummaryAliases,
} from '../src/identity.js';
import {
  buildSummaryTranscript,
  buildSummaryPrompt,
  cleanSummaryOutput,
  formatCompactRawDigest,
  findRecentImageCaptionRowIds,
  refreshChatSummary,
  buildSummaryContext,
} from '../src/summary.js';
import { buildDiaryPrompt } from '../src/diary.js';

test('SummaryTranscript-1: canonical speaker normalization & BiDi stripping stay aligned across summary, raw digest, and diary', () => {
  const identity = {
    ownerTitle: '老大',
    ownerAliases: ['主人'],
    selfAliases: ['大肥鱼', '本鱼'],
    aiBots: {
      '20001': { name: '星野铃音', aliases: ['铃音', '猫猫', '本喵'] },
    },
  };
  const baseTs = Math.floor(new Date('2027-01-02T18:50:00+08:00').getTime() / 1000);
  const rows = [
    { id: 1, scope: 'group', group_id: 9001, who: 10001, who_name: 'Lee("\u2067\u2067 ("\u2067\u202d', is_self: 0, text: '开喝百香果', ts: baseTs },
    { id: 2, scope: 'group', group_id: 9001, who: 20001, who_name: '铃音', is_self: 0, text: '快替本喵多吸两口', ts: baseTs + 15 },
    { id: 3, scope: 'group', group_id: 9001, who: 20002, who_name: '余白', is_self: 1, text: '本鱼也想喝', ts: baseTs + 25 },
  ];

  assert.equal(cleanSpeakerName('Lee("\u2067\u2067 ("\u2067\u202d'), 'Lee(" ("');
  assert.equal(resolveCanonicalSpeakerName(rows[0], { botName: '余白', ownerId: 10001, ownerTitle: '老大', identity }), '老大');
  assert.equal(resolveCanonicalSpeakerName(rows[1], { botName: '余白', ownerId: 10001, ownerTitle: '老大', identity }), '星野铃音');
  assert.equal(resolveCanonicalSpeakerName(rows[2], { botName: '余白', ownerId: 10001, ownerTitle: '老大', identity }), '余白');

  const { transcript, aliasGuide } = buildSummaryTranscript(rows, {
    botName: '余白',
    ownerId: 10001,
    ownerTitle: '老大',
    identity,
  });
  assert.match(transcript, /老大: 开喝百香果/);
  assert.match(transcript, /星野铃音: 快替本喵多吸两口/);
  assert.match(transcript, /余白: 本鱼也想喝/);
  assert.match(aliasGuide, /星野铃音 = .*猫猫/);
  assert.match(aliasGuide, /余白 = .*大肥鱼/);
  assert.match(aliasGuide, /老大 = 主人/);

  const rawDigest = formatCompactRawDigest(rows, {
    botName: '余白',
    ownerId: 10001,
    ownerTitle: '老大',
    identity,
  });
  assert.match(rawDigest, /老大: 开喝百香果/);
  assert.match(rawDigest, /星野铃音: 快替本喵多吸两口/);
  assert.match(rawDigest, /余白: 本鱼也想喝/);
  assert.doesNotMatch(rawDigest, /主人:|机器人:|我:/);

  const diaryPrompt = buildDiaryPrompt({
    day: '2027-01-02',
    weekday: '周六',
    botName: '余白',
    ownerId: 10001,
    ownerTitle: '老大',
    identity,
    rows,
    totalCount: 3,
  });
  assert.match(diaryPrompt, /\[18:50 亲密小群\] 老大: 开喝百香果/);
  assert.match(diaryPrompt, /\[18:50 亲密小群\] 星野铃音: 快替本喵多吸两口/);
  assert.match(diaryPrompt, /人物同一性对照/);
  assert.doesNotMatch(diaryPrompt, /\u2067|\u202d/);
});

test('SummaryTranscript-2: uid-keyed alias index prevents cross-uid nickname collisions from merging distinct speakers', () => {
  const identity = {
    ownerTitle: '老大',
    selfAliases: ['猫猫', '本喵'],
    aiBots: {
      '20002': { name: '大肥鱼', aliases: ['余白', '本鱼'] },
    },
  };
  const baseTs = Math.floor(new Date('2027-01-02T19:00:00+08:00').getTime() / 1000);
  const rows = [
    { id: 1, who: 20001, who_name: '星野铃音', is_self: 1, text: '本喵上线啦', ts: baseTs },
    // 陌生群友恰好叫“猫猫”（与 selfAliases 冲突）
    { id: 2, who: 881234, who_name: '猫猫', is_self: 0, text: '路过打个招呼', ts: baseTs + 10 },
    // 另一位陌生群友也叫“猫猫”（不同 uid 撞规范名）
    { id: 3, who: 995678, who_name: '猫猫', is_self: 0, text: '我也路过', ts: baseTs + 20 },
  ];

  const { getDisplayName, aliasGuide } = buildTranscriptSpeakerIndex(rows, {
    botName: '星野铃音',
    ownerId: 10001,
    ownerTitle: '老大',
    identity,
  });

  // 1) 同名陌生群友按 uid 短后缀精确消歧，绝不合并
  const nameA = getDisplayName(rows[1]);
  const nameB = getDisplayName(rows[2]);
  assert.equal(nameA, '猫猫');
  assert.equal(nameB, '猫猫(5678)');

  // 2) “猫猫”跨实体冲突，绝不能写进星野铃音的别名映射；未冲突的“本喵”仍保留
  assert.match(aliasGuide, /星野铃音 = 本喵/);
  assert.doesNotMatch(aliasGuide, /星野铃音 = .*猫猫/);
});

test('SummaryTranscript-3: monotonic displayTs clamping (causal order, <1min diff) and >=20min gap divider', () => {
  // 语义约定：展示时间以因果顺序为准，可能与真实 ts 相差 < 1 分钟，且不改写原始 row.ts
  const t190206 = Math.floor(new Date('2027-01-02T19:02:06+08:00').getTime() / 1000);
  const t190158 = t190206 - 8; // 本地时钟慢 8 秒，跨分钟回跳到 19:01:58
  const t194306 = t190206 + 41 * 60; // 间隔 41 分钟进入新时段

  const rows = [
    { id: 10, who: 10001, who_name: '老大', is_self: 0, text: '刚发了一张贺图', ts: t190206 },
    { id: 11, who: 20002, who_name: '余白', is_self: 1, text: '这图也太坏了', ts: t190158 },
    { id: 12, who: 30001, who_name: '路人甲', is_self: 0, text: '一堆垃圾', ts: t194306 },
  ];

  const { transcript, displayTimestamps } = buildSummaryTranscript(rows, {
    botName: '余白',
    ownerId: 10001,
    ownerTitle: '老大',
    gapMinutes: 20,
  });

  // 原始 row.ts 未被修改
  assert.equal(rows[1].ts, t190158);
  // 展示时间严格单调非减（跨分钟回跳被钳制到 19:02）
  assert.equal(displayTimestamps[0], t190206);
  assert.equal(displayTimestamps[1], t190206);
  assert.equal(displayTimestamps[2], t194306);
  assert.match(transcript, /01-02 19:02 老大: 刚发了一张贺图\n01-02 19:02 余白: 这图也太坏了/);
  assert.match(transcript, /---（间隔 41 分钟，新时段）---/);
});

test('SummaryTranscript-4: image-caption annotation reads SQLite without polluting rows.length or lastHumanTs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'summary-transcript-test-'));
  const dbPath = path.join(tmpDir, 'memory.db');
  const sumPath = path.join(tmpDir, 'summaries.json');
  try {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE msg (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope TEXT,
        group_id INTEGER,
        who INTEGER,
        who_name TEXT,
        is_self INTEGER,
        kind TEXT,
        text TEXT,
        ts INTEGER
      );
    `);

    const nowSec = Math.floor(Date.now() / 1000);
    const tEarly = nowSec - 45 * 60;
    const tImg = nowSec - 120;
    const tCaption = nowSec - 115;

    const ins = db.prepare(
      `INSERT INTO msg (scope, group_id, who, who_name, is_self, kind, text, ts) VALUES (?, ?, ?, ?, ?, 'message', ?, ?)`
    );
    // 群里先有 Bot 发言，再隔 43 分钟群友发 [图片] + 短配文；最后再加一条孤立的 [图片]（绝不能抬高 lastHumanTs）
    ins.run('group', 9706, 20002, '余白', 1, '收到朋友分享的合集正在循环播放，真好听', tEarly);
    ins.run('group', 9706, 30001, '群友甲', 0, '[图片]', tImg);
    const captionId = Number(ins.run('group', 9706, 30001, '群友甲', 0, '一堆垃圾', tCaption).lastInsertRowid);
    ins.run('group', 9706, 30002, '群友乙', 0, '[图片]', nowSec - 10);
    db.close();

    // 1) findRecentImageCaptionRowIds 仅标注配图短文，不改动 rows
    const textRows = [
      { id: 1, who: 20002, who_name: '余白', is_self: 1, text: '收到朋友分享的合集正在循环播放，真好听', ts: tEarly },
      { id: captionId, who: 30001, who_name: '群友甲', is_self: 0, text: '一堆垃圾', ts: tCaption },
    ];
    const matched = findRecentImageCaptionRowIds('group:9706', textRows, { memoryDbPath: dbPath });
    assert.equal(matched.has(captionId), true);
    assert.equal(matched.has(1), false);

    // 2) refreshChatSummary 实跑：验证 prompt 收到分隔线 + （配图发言），且 lastHumanMsgTs 严格等于文本发言 tCaption（而非孤立图片 nowSec-10）
    let capturedPrompt = '';
    const res = await refreshChatSummary({
      chatKey: 'group:9706',
      helperClient: {
        quickText: async (prompt) => {
          capturedPrompt = prompt;
          return '余白提到在循环播放合集；43分钟后群友甲配图吐槽是一堆垃圾。';
        },
      },
      summaryConfig: {
        enabled: true,
        minGroupMessages: 1,
        shortRawMaxMessages: 0,
      },
      botName: '余白',
      ownerId: 10001,
      ownerTitle: '老大',
      identity: { ownerTitle: '老大', selfAliases: ['大肥鱼', '本鱼'] },
      memoryDbPath: dbPath,
      summaryFilePath: sumPath,
      force: true,
    });

    assert.equal(res.ok, true);
    assert.equal(res.updated, true);
    assert.equal(res.sourceCount, 2, 'rows.length must exclude [图片] placeholders');
    assert.match(capturedPrompt, /---（间隔 43 分钟，新时段）---/);
    assert.match(capturedPrompt, /群友甲（配图发言）: 一堆垃圾/);

    const saved = JSON.parse(fs.readFileSync(sumPath, 'utf8'));
    assert.equal(saved['group:9706'].lastHumanMsgTs, tCaption, 'trailing standalone [图片] must not bump lastHumanMsgTs');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SummaryTranscript-5: buildSummaryContext reviving_raw branch (no prior summaries.json) resolves aiBots & ownerTitle via identity', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'summary-revive-test-'));
  const dbPath = path.join(tmpDir, 'memory.db');
  const sumPath = path.join(tmpDir, 'summaries.json');
  try {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE msg (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope TEXT,
        group_id INTEGER,
        who INTEGER,
        who_name TEXT,
        is_self INTEGER,
        kind TEXT,
        text TEXT,
        ts INTEGER
      );
    `);
    const nowSec = Math.floor(Date.now() / 1000);
    const ins = db.prepare(
      `INSERT INTO msg (scope, group_id, who, who_name, is_self, kind, text, ts) VALUES (?, ?, ?, ?, ?, 'message', ?, ?)`
    );
    ins.run('group', 8801, 10001, 'Lee("\u2067', 0, '刚到家准备吃晚饭', nowSec - 60);
    ins.run('group', 8801, 20001, '大肥鱼吃白饭', 0, '本鱼也在等开饭', nowSec - 40);
    ins.run('group', 8801, 20002, '星野铃音', 1, '本喵先去盛饭啦', nowSec - 20);
    db.close();

    // 刻意不写 summaries.json，强制走 buildSummaryContext 中尚无记录的 reviving_raw 分支（:983）
    const ctx = buildSummaryContext({
      chatKey: 'private:10001',
      ownerId: 10001,
      ownerTitle: '老大',
      botName: '星野铃音',
      identity: {
        ownerTitle: '老大',
        aiBots: { '20001': { name: '大肥鱼', aliases: ['余白', '本鱼'] } },
      },
      trustedGroups: [8801],
      summaryConfig: { enabled: true, includeCrossChatSummary: true, maxCrossChatGroups: 2 },
      memoryDbPath: dbPath,
      summaryFilePath: sumPath,
    });

    assert.match(ctx.promptBlock, /刚活跃原话/);
    assert.match(ctx.promptBlock, /「星野铃音」即你自己；/);
    assert.match(ctx.promptBlock, /老大: 刚到家准备吃晚饭/);
    assert.match(ctx.promptBlock, /大肥鱼: 本鱼也在等开饭/);
    assert.match(ctx.promptBlock, /星野铃音: 本喵先去盛饭啦/);
    assert.doesNotMatch(ctx.promptBlock, /大肥鱼吃白饭|主人:|我:/);

    // 验证 buildSummaryPrompt 使用分号单行显式施事者格式且注入别名表
    const prompt = buildSummaryPrompt({
      rows: [
        { id: 1, who: 10001, who_name: 'Lee', is_self: 0, text: '刚到家', ts: nowSec - 60 },
        { id: 2, who: 20001, who_name: '大肥鱼吃白饭', is_self: 0, text: '本鱼也在等开饭', ts: nowSec - 40 },
        { id: 3, who: 20002, who_name: '星野铃音', is_self: 1, text: '本喵先去盛饭', ts: nowSec - 20 },
      ],
      isGroup: true,
      botName: '星野铃音',
      ownerId: 10001,
      ownerTitle: '老大',
      identity: {
        ownerTitle: '老大',
        selfAliases: ['猫猫', '本喵'],
        aiBots: { '20001': { name: '大肥鱼', aliases: ['余白', '本鱼'] } },
      },
    });
    assert.match(prompt, /1~3 条用中文分号「；」分隔的单行事件短句/);
    assert.match(prompt, /严格按下方【人物同一性对照】/);

    // 当 aliasGuide 为空（无别名且非主人/无冲突别名）时，prompt 不引用不存在的【人物同一性对照】
    const noAliasPrompt = buildSummaryPrompt({
      rows: [
        { id: 1, who: 30001, who_name: '群友甲', is_self: 0, text: '今晚吃面', ts: nowSec - 60 },
        { id: 2, who: 30002, who_name: '群友乙', is_self: 0, text: '好呀', ts: nowSec - 40 },
      ],
      isGroup: true,
      botName: '星野铃音',
      ownerId: 10001,
      ownerTitle: '老大',
      identity: {},
    });
    assert.doesNotMatch(noAliasPrompt, /严格按下方【人物同一性对照】/);
    assert.match(noAliasPrompt, /1~3 条用中文分号「；」分隔的单行事件短句/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SummaryTranscript-6: cleanSummaryOutput trims clauses to tail maxClauses, normalizes standalone aliases safely, keeps quotes, and strips trailing period', () => {
  const identity = {
    ownerTitle: '老大',
    ownerAliases: ['主人'],
    selfAliases: ['大肥鱼', '大肥鱼吃白饭', '本鱼'],
    aiBots: {
      '20001': { name: '星野铃音', aliases: ['铃音', '猫猫', '本喵'] },
    },
  };
  const baseTs = Math.floor(new Date('2027-01-02T20:00:00+08:00').getTime() / 1000);
  const rows = [
    { id: 1, who: 10001, who_name: 'Lee', is_self: 0, text: '测试', ts: baseTs },
    { id: 2, who: 20001, who_name: '铃音', is_self: 0, text: '本喵在线', ts: baseTs + 10 },
    { id: 3, who: 20002, who_name: '余白', is_self: 1, text: '本鱼在线', ts: baseTs + 20 },
  ];
  const aliasIndex = buildTranscriptSpeakerIndex(rows, {
    botName: '余白',
    ownerId: 10001,
    ownerTitle: '老大',
    identity,
  });

  // 构造 16 条分句的高密度输出（含孤立别名「铃音」「本鱼」「本喵」、已有规范名「星野铃音」、直接引语「“猫猫你负责抱屏幕”」与句末「。」）
  const raw16 = [
    '旧事1：主人打招呼',
    '旧事2：铃音回应',
    '旧事3：本鱼插话',
    '旧事4：铃音说笑',
    '旧事5：老大喝奶茶',
    '旧事6：本鱼要西梅汁',
    '旧事7：铃音反驳',
    '旧事8：老大笑出声',
    '新事9：星野铃音与余白联手，说“猫猫你负责抱屏幕”',
    '新事10：铃音表示本喵比本鱼快一步冒泡',
    '新事11：老大展示工作版大肥鱼截图',
    '新事12：铃音调侃反差笑死',
    '新事13：本鱼表示下班只负责端盆吃瓜',
    '新事14：星野铃音表示端盆吃瓜也提供情绪价值',
    '新事15：老大测试在线状态',
    '新事16：铃音询问老大升级了什么新绝活。',
  ].join('；');

  const cleaned = cleanSummaryOutput(raw16, 480, { maxClauses: 8, aliasIndex });
  const parts = cleaned.split('；');

  // 1) 严格保留最新后 8 条，丢弃旧事 1~8
  assert.equal(parts.length, 8);
  assert.match(parts[0], /^新事9：/);
  assert.match(parts[7], /^新事16：/);
  assert.doesNotMatch(cleaned, /旧事1|旧事8/);

  // 2) 孤立别名归一且绝不把「星野铃音」重复替换成「星野星野铃音」
  assert.doesNotMatch(cleaned, /星野星野铃音/);
  assert.doesNotMatch(cleaned, /(?<!星野)铃音/);
  assert.doesNotMatch(cleaned, /本鱼|本喵|大肥鱼/);
  assert.match(cleaned, /新事10：星野铃音表示星野铃音比余白快一步冒泡/);
  assert.match(cleaned, /新事11：老大展示工作版余白截图/);
  assert.match(cleaned, /新事13：余白表示下班只负责端盆吃瓜/);

  // 3) 直接引语原样保留，不被替换
  assert.match(cleaned, /“猫猫你负责抱屏幕”/);

  // 4) 句末冗余「。」已清理，且二次执行幂等
  assert.equal(cleaned.endsWith('。'), false);
  assert.equal(normalizeSummaryAliases(cleaned, aliasIndex), cleaned);
  assert.equal(cleanSummaryOutput(cleaned, 480, { maxClauses: 8, aliasIndex }), cleaned);

  // 5) botName 退回占位值（空 / 机器人 / Bot / 我）时自动跳过 selfAliases，绝不把「星野铃音」误替换成「星野机器人」
  for (const badBotName of ['', '机器人', 'Bot', '我']) {
    const fallbackIdx = buildTranscriptSpeakerIndex(
      [{ id: 1, who: 20001, who_name: '星野铃音', is_self: 1, text: '测试', ts: baseTs }],
      {
        botName: badBotName,
        ownerId: 10001,
        ownerTitle: '老大',
        identity: { selfAliases: ['铃音', '猫猫', '本喵'] },
      }
    );
    assert.equal(fallbackIdx.safeAliasPairs.length, 0);
    assert.equal(
      cleanSummaryOutput('星野铃音表示猫猫今天很开心。', 480, { maxClauses: 8, aliasIndex: fallbackIdx }),
      '星野铃音表示猫猫今天很开心'
    );
  }
});
