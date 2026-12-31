import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

import { dedupeCrossChatBlocks } from '../src/memory.js';
import { detectDailyEventIntent } from '../src/auto-recall.js';
import { ensureVectorsDb, pruneExpiredTimelineVectors } from '../src/semantic-recall.js';

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function findPythonBin() {
  for (const cand of [
    process.env.PYTHON_BIN,
    'D:\\Applio\\env\\Scripts\\python.exe',
    process.platform === 'win32' ? 'python' : 'python3',
  ].filter(Boolean)) {
    const r = spawnSync(cand, ['--version'], { encoding: 'utf8', timeout: 5000 });
    if (r.status === 0) return cand;
  }
  return '';
}

test('Batch2-1 (P2-8a): slow reader (350ms) never blocks concurrent writer queue', () => {
  const tmpDir = makeTmpDir('soul-rw-iso-');
  const mockWriter = path.join(tmpDir, 'mock-writer.mjs');
  const mockReader = path.join(tmpDir, 'mock-reader.mjs');

  fs.writeFileSync(
    mockWriter,
    `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const req = JSON.parse(line);
  process.stdout.write(JSON.stringify({ ok: true, reqId: req.reqId, op: req.op, ts: Date.now() }) + '\\n');
});
`,
    'utf8'
  );
  fs.writeFileSync(
    mockReader,
    `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const req = JSON.parse(line);
  setTimeout(() => {
    process.stdout.write(JSON.stringify({ ok: true, reqId: req.reqId, items: [{ text: 'slow_hit' }], returned: 1 }) + '\\n');
  }, 350);
});
`,
    'utf8'
  );

  const childCode = `
import assert from 'node:assert/strict';
import { configureMemoryDb, saveChatMessageToDb, recallFromDb, closeMemoryDbProcesses } from ${JSON.stringify(pathToFileURL(path.join(REPO_ROOT, 'src', 'db.js')).href)};

configureMemoryDb({
  pythonBin: process.execPath,
  writerScriptPath: ${JSON.stringify(mockWriter)},
  readerScriptPath: ${JSON.stringify(mockReader)},
  dbPath: ${JSON.stringify(path.join(tmpDir, 'memory.db'))},
});

// Warm up writer once so startup cost doesn't skew concurrency timing
await saveChatMessageToDb({ scope: 'private', who: 10001, text: 'warmup' });

const t0 = Date.now();
const readPromise = recallFromDb({ keyword: '慢查询' });
// Immediately fire 3 writes while reader is sleeping 350ms
const wStart = Date.now();
const [w1, w2, w3] = await Promise.all([
  saveChatMessageToDb({ scope: 'private', who: 10001, text: 'write_1' }),
  saveChatMessageToDb({ scope: 'private', who: 10001, text: 'write_2' }),
  saveChatMessageToDb({ scope: 'private', who: 10001, text: 'write_3' }),
]);
const writeElapsed = Date.now() - wStart;
const readRes = await readPromise;
const readElapsed = Date.now() - t0;

assert.equal(w1.ok && w2.ok && w3.ok, true);
assert.equal(readRes.ok, true);
assert.ok(writeElapsed < 150, '3 writes must finish <150ms without waiting for 350ms slow reader, got ' + writeElapsed + 'ms');
assert.ok(readElapsed >= 300, 'reader should have taken ~350ms, got ' + readElapsed + 'ms');
await closeMemoryDbProcesses();
console.log('RW_ISOLATION_OK', JSON.stringify({ writeElapsed, readElapsed }));
`;

  try {
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', childCode], {
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(res.status, 0, `Child failed: ${res.stderr || res.stdout}`);
    assert.match(res.stdout, /RW_ISOLATION_OK/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Batch2-2 (P2-8b): reader timeout kills hung reader and auto-respawns clean reader on next recall', () => {
  const tmpDir = makeTmpDir('soul-reader-timeout-');
  const mockReader = path.join(tmpDir, 'mock-hang-reader.mjs');
  const markerFile = path.join(tmpDir, 'spawn-count.txt');

  // First spawn hangs on "HANG_ME"; second spawn responds immediately with new pid
  fs.writeFileSync(
    mockReader,
    `
import fs from 'node:fs';
import readline from 'node:readline';
const marker = ${JSON.stringify(markerFile)};
const count = fs.existsSync(marker) ? Number(fs.readFileSync(marker, 'utf8')) + 1 : 1;
fs.writeFileSync(marker, String(count), 'utf8');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const req = JSON.parse(line);
  if (req.data?.keyword === 'HANG_ME') {
    // Deliberately never respond -> trigger reader timeout + kill
    return;
  }
  process.stdout.write(JSON.stringify({ ok: true, reqId: req.reqId, spawnCount: count, pid: process.pid, items: [] }) + '\\n');
});
`,
    'utf8'
  );

  const childCode = `
import assert from 'node:assert/strict';
import { configureMemoryDb, recallFromDb, closeMemoryDbProcesses } from ${JSON.stringify(pathToFileURL(path.join(REPO_ROOT, 'src', 'db.js')).href)};

const warns = [];
configureMemoryDb({
  pythonBin: process.execPath,
  readerScriptPath: ${JSON.stringify(mockReader)},
  readerTimeoutMs: 220,
  dbPath: ${JSON.stringify(path.join(tmpDir, 'memory.db'))},
  onWarn: (m) => warns.push(m),
});

const r1 = await recallFromDb({ keyword: 'HANG_ME' });
assert.equal(r1.ok, false);
assert.match(String(r1.error || ''), /timeout/i);

// Next recall must auto-respawn a fresh reader (spawnCount === 2) and succeed cleanly
const r2 = await recallFromDb({ keyword: 'NORMAL_QUERY' });
assert.equal(r2.ok, true);
assert.equal(r2.spawnCount, 2, 'must respawn fresh reader after timeout kill');
assert.ok(warns.some((w) => w.includes('响应超时')), 'timeout warning logged');
await closeMemoryDbProcesses();
console.log('READER_RESPAWN_OK', JSON.stringify({ r1Err: r1.error, spawnCount: r2.spawnCount }));
`;

  try {
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', childCode], {
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(res.status, 0, `Child failed: ${res.stderr || res.stdout}`);
    assert.match(res.stdout, /READER_RESPAWN_OK/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Batch2-3 (P2-8c): real Python diary migration/dedup (day, content_hash) + recall.py --stdio autocommit releases WAL snapshot', () => {
  const pyBin = findPythonBin();
  assert.ok(pyBin, 'Python runtime required for real memory-db.py / recall.py integration test');

  const tmpDir = makeTmpDir('soul-py-int-');
  const dbPath = path.join(tmpDir, 'legacy.db');

  // Create a legacy DB WITHOUT diary_chunk.content_hash column to verify idempotent ALTER TABLE migration
  const pyCode = `
import json, os, sqlite3, subprocess, sys
db_path = ${JSON.stringify(dbPath)}
mem_script = ${JSON.stringify(path.join(REPO_ROOT, 'scripts', 'memory-db.py'))}
rec_script = ${JSON.stringify(path.join(REPO_ROOT, 'scripts', 'recall.py'))}

# 1. Seed legacy schema without content_hash
con = sqlite3.connect(db_path)
con.executescript("""
CREATE TABLE diary_chunk (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  day TEXT NOT NULL,
  path TEXT NOT NULL DEFAULT 'state/diary.json',
  chunk_no INTEGER NOT NULL DEFAULT 1,
  text TEXT NOT NULL
);
CREATE VIRTUAL TABLE diary_fts USING fts5(tokens);
INSERT INTO diary_chunk (day, text) VALUES ('2026-12-29', '旧库里的日记');
""")
con.commit()
con.close()

env = {**os.environ, 'PYTHONIOENCODING': 'utf-8', 'RECALL_DB': db_path}

# 2. Run memory-db.py --stdio (migrates idempotently, ingests msg + diaries)
wp = subprocess.Popen([sys.executable, mem_script, '--stdio'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding='utf-8', env=env)
ops = [
  {'reqId': 1, 'op': 'ingest-msg', 'data': {'scope': 'private', 'who': 10001, 'text': '我超爱吃麻辣烫不加香菜'}},
  {'reqId': 2, 'op': 'ingest-diary', 'data': {'day': '2026-12-30', 'content': '今天好累'}},
  {'reqId': 3, 'op': 'ingest-diary', 'data': {'day': '2026-12-30', 'content': '今天好累'}},  # same day+content -> duplicate!
  {'reqId': 4, 'op': 'ingest-diary', 'data': {'day': '2026-12-31', 'content': '今天好累'}},  # diff day+same content -> keep!
]
for o in ops:
  wp.stdin.write(json.dumps(o, ensure_ascii=False) + '\\n')
wp.stdin.flush()
wp.stdin.close()
wlines = [json.loads(l) for l in wp.stdout.read().splitlines() if l.strip()]
wp.wait(timeout=8)
assert [x['reqId'] for x in wlines] == [1, 2, 3, 4], wlines
assert wlines[1].get('duplicate') is None, wlines[1]
assert wlines[2].get('duplicate') is True, wlines[2]
assert wlines[3].get('duplicate') is None, wlines[3]

# Verify DB row count for '今天好累' is strictly 2 (1 on Dec 30, 1 on Dec 31)
con = sqlite3.connect(db_path)
cnt = con.execute("SELECT COUNT(*) FROM diary_chunk WHERE text='今天好累'").fetchone()[0]
cols = {r[1] for r in con.execute("PRAGMA table_info(diary_chunk)").fetchall()}
con.close()
assert cnt == 2, f'Expected 2 diary rows across 2 days, got {cnt}'
assert 'content_hash' in cols, cols

# 3. Run recall.py --stdio: query msg + diary + ping (verify in_transaction == False so WAL checkpoint is never pinned!)
rp = subprocess.Popen([sys.executable, rec_script, '--stdio'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding='utf-8', env=env)
rops = [
  {'reqId': 11, 'op': 'recall', 'data': {'keyword': '麻辣烫', 'limit': 5}},
  {'reqId': 12, 'op': 'recall', 'data': {'keyword': '好累', 'source': 'diary', 'limit': 5}},
  {'reqId': 13, 'op': 'ping', 'data': {}},
]
for o in rops:
  rp.stdin.write(json.dumps(o, ensure_ascii=False) + '\\n')
rp.stdin.flush()
rp.stdin.close()
rlines = [json.loads(l) for l in rp.stdout.read().splitlines() if l.strip()]
rp.wait(timeout=8)
assert [x['reqId'] for x in rlines] == [11, 12, 13], rlines
assert rlines[0]['ok'] and rlines[0]['returned'] == 1, rlines[0]
assert rlines[1]['ok'] and rlines[1]['returned'] == 2, rlines[1]
assert rlines[2]['ok'] and rlines[2]['in_transaction'] is False, rlines[2]
print('PY_BATCH2_INT_OK', json.dumps({'diaryRows': cnt, 'msgHits': rlines[0]['returned'], 'diaryHits': rlines[1]['returned'], 'inTx': rlines[2]['in_transaction']}))
`;

  try {
    const res = spawnSync(pyBin, ['-c', pyCode], { encoding: 'utf8', timeout: 15000 });
    assert.equal(res.status, 0, `Python integration failed:\n${res.stderr}\n${res.stdout}`);
    assert.match(res.stdout, /PY_BATCH2_INT_OK/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Batch2-4 (P1-6): expired timeline vectors are pruned while today timeline & diary stay, and recall.py has zero vec-server dead code', () => {
  const recallSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'recall.py'), 'utf8');
  assert.equal(/vec-server\.py|8765|\bvector_rank\b/.test(recallSrc), false, 'recall.py must not keep dead vec-server code');

  const tmpDir = makeTmpDir('soul-vec-prune-');
  const vecPath = path.join(tmpDir, 'vectors.db');
  try {
    ensureVectorsDb(vecPath);
    const db = new DatabaseSync(vecPath);
    const dummyVec = Buffer.from(new Float32Array([1, 0, 0, 0]).buffer);
    const ins = db.prepare(
      `INSERT INTO mem_vec (source, ref_id, scope, group_id, who, who_name, is_self, ts, day, model, text, vec)
       VALUES (?, ?, ?, 0, 0, '', 0, ?, ?, 'BAAI/bge-m3', ?, ?)`
    );
    ins.run('timeline', 'old_1', 'timeline', 1700000000, '2026-12-30', '昨天大事记', dummyVec);
    ins.run('timeline', 'today_1', 'timeline', 1700086400, '2026-12-31', '今天大事记', dummyVec);
    ins.run('diary', 'd_1', 'diary', 1700000000, '2026-12-20', '十天前的珍贵日记', dummyVec);

    const pruned = pruneExpiredTimelineVectors(db, '2026-12-31');
    assert.equal(pruned, 1);
    const left = db
      .prepare('SELECT source, ref_id, day FROM mem_vec ORDER BY ref_id')
      .all()
      .map((r) => ({ source: r.source, ref_id: r.ref_id, day: r.day }));
    db.close();
    assert.deepEqual(left, [
      { source: 'diary', ref_id: 'd_1', day: '2026-12-20' },
      { source: 'timeline', ref_id: 'today_1', day: '2026-12-31' },
    ]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Batch2-5 (P1-5 + shopping cap): cross-chat dedup covers bridge + recall + crossHits and shopping uses 60d lookback cap', () => {
  const bridgeBlock =
    '\n【跨聊桥接】\n- [19:01 亲密群] 老大: 计划有变今晚不吃炸鸡改吃麻辣烫加宽粉';
  const recallBlock =
    '\n【脑海闪回（跨聊与历史联想）】\n' +
    '- [12-31 19:01 群聊] 老大: 计划有变今晚不吃炸鸡改吃麻辣烫加宽粉\n' +
    '- [12-28 20:10 私聊] 老大: 上周买的机械键盘明天到货快递单号发你了';
  const crossHits = [
    '19:01 老大: 计划有变今晚不吃炸鸡改吃麻辣烫加宽粉',
    '20:10 老大: 上周买的机械键盘明天到货快递单号发你了',
    '19:05 小明: 今晚九点准时开黑别放鸽子呀',
  ];

  const res = dedupeCrossChatBlocks({ bridgeBlock, recallBlock, crossHits });
  // Duplicate with bridge dropped from recallBlock; non-duplicate kept
  assert.doesNotMatch(res.recallBlock, /改吃麻辣烫/);
  assert.match(res.recallBlock, /机械键盘明天到货/);
  // Duplicates with bridge & recall dropped from crossHits; unique line kept
  assert.equal(res.crossHits.length, 1);
  assert.match(res.crossHits[0], /九点准时开黑/);

  // If ALL recallBlock bullets are duplicates of bridgeBlock, header must be dropped cleanly
  const allDupRes = dedupeCrossChatBlocks({
    bridgeBlock,
    recallBlock: '\n【脑海闪回】\n- [12-31 19:01 群聊] 老大: 计划有变今晚不吃炸鸡改吃麻辣烫加宽粉',
    crossHits: [],
  });
  assert.equal(allDupRes.recallBlock, '');

  // Shopping daily intent without explicit time word must default to 60-day lookback window (no unbounded full-table cold scan)
  const intent = detectDailyEventIntent('最近买了啥快递来着');
  assert.ok(intent && intent.name === 'shopping');
  assert.equal(intent.window.label, 'last_60d');
  assert.ok(intent.window.minTs > 0);
});
