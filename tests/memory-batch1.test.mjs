import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

import {
  formatMemoryPromptForChat,
  resolveMemoryInjectionMode,
} from '../src/memory.js';
import { formatLocalDay } from '../src/auto-recall.js';

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Assertion 1 (P0-1): private:<non-owner> never leaks memory.json, while owner/trusted/privateMemoryGroups work as designed', () => {
  const sampleMemories = {
    '主人忌口': { value: '不吃香菜', updatedAt: '2026-12-31 周四 08:00 早上' },
  };
  const policy = {
    ownerId: '10001',
    trustedGroups: ['80001'],
    privateMemoryGroups: ['80002'],
    memories: sampleMemories,
  };

  assert.equal(resolveMemoryInjectionMode('private:99999', policy), 'none');
  assert.equal(formatMemoryPromptForChat('private:99999', policy), '');

  assert.equal(resolveMemoryInjectionMode('private:10001', policy), 'full');
  assert.match(formatMemoryPromptForChat('private:10001', policy), /不吃香菜/);

  assert.equal(resolveMemoryInjectionMode('group:80001', policy), 'full');
  assert.match(formatMemoryPromptForChat('group:80001', policy), /不吃香菜/);

  assert.equal(resolveMemoryInjectionMode('group:80002', policy), 'masked');
  const masked = formatMemoryPromptForChat('group:80002', policy);
  assert.match(masked, /绝对禁止直接复述本小本本/);
  assert.match(masked, /不吃香菜/);

  assert.equal(resolveMemoryInjectionMode('group:89999', policy), 'none');
  assert.equal(formatMemoryPromptForChat('group:89999', policy), '');

  // Verify index.js actually delegates getSystemInstruction to formatMemoryPromptForChat
  const idxSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'index.js'), 'utf8');
  assert.match(idxSrc, /formatMemoryPromptForChat\(/);
});

test('Assertion 2 (P0-2): db.js --stdio drains >128KB stderr without deadlock, aligns 3 ops by reqId despite stray stdout, and logs warnings', async () => {
  const tmpDir = makeTmpDir('soul-db-proto-');
  const mockScript = path.join(tmpDir, 'mock-writer.mjs');
  fs.writeFileSync(
    mockScript,
    `
import readline from 'node:readline';
// Blast 160KB of stderr noise immediately to verify pipe draining prevents Windows deadlock
process.stderr.write('STDERR_NOISE_'.repeat(13000) + '\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const req = JSON.parse(line);
  // Emit stray non-JSON stdout and unknown reqId noise before real reply
  process.stdout.write('WARNING: stray debug print on stdout\\n');
  process.stdout.write(JSON.stringify({ ok: true, reqId: 999999, bogus: true }) + '\\n');
  process.stderr.write('PER_OP_STDERR_NOISE_' + req.reqId + '\\n');
  process.stdout.write(JSON.stringify({ ok: true, reqId: req.reqId, echoedText: req.data.text }) + '\\n');
});
`,
    'utf8'
  );

  // Run in isolated child process so db.js module singleton starts clean
  const childCode = `
import assert from 'node:assert/strict';
import { configureMemoryDb, saveChatMessageToDb, closeMemoryDbWriter } from ${JSON.stringify(pathToFileURL(path.join(REPO_ROOT, 'src', 'db.js')).href)};

const warns = [];
configureMemoryDb({
  pythonBin: process.execPath,
  writerScriptPath: ${JSON.stringify(mockScript)},
  dbPath: ${JSON.stringify(path.join(tmpDir, 'memory.db'))},
  onWarn: (m) => warns.push(m),
});

const p1 = saveChatMessageToDb({ scope: 'private', who: 10001, text: 'MSG_ONE_ALPHA' });
const p2 = saveChatMessageToDb({ scope: 'private', who: 10001, text: 'MSG_TWO_BETA' });
const p3 = saveChatMessageToDb({ scope: 'private', who: 10001, text: 'MSG_THREE_GAMMA' });
const [r1, r2, r3] = await Promise.all([p1, p2, p3]);

assert.equal(r1.ok, true);
assert.equal(r2.ok, true);
assert.equal(r3.ok, true);
assert.equal(r1.echoedText, 'MSG_ONE_ALPHA');
assert.equal(r2.echoedText, 'MSG_TWO_BETA');
assert.equal(r3.echoedText, 'MSG_THREE_GAMMA');
assert.ok(r1.reqId < r2.reqId && r2.reqId < r3.reqId, 'reqIds strictly ordered');
assert.ok(warns.some((w) => w.includes('[memory-db stderr]')), 'stderr warning logged');
assert.ok(warns.some((w) => w.includes('[memory-db proto]')), 'proto drop warning logged');
await closeMemoryDbWriter();
console.log('PROTO_OK', JSON.stringify({ reqIds: [r1.reqId, r2.reqId, r3.reqId], warnCount: warns.length }));
`;

  try {
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', childCode], {
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(res.status, 0, `Child failed: ${res.stderr || res.stdout}`);
    assert.match(res.stdout, /PROTO_OK/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Assertion 3 (P0-3): unified dataRoot beats cwd mismatch & auto-memory.js uses memory.js single atomic writer with zero .tmp residue', () => {
  // Static check: auto-memory.js must NOT directly writeFileSync/renameSync
  const autoMemSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'auto-memory.js'), 'utf8');
  assert.equal(/\bwriteFileSync\b|\brenameSync\b/.test(autoMemSrc), false, 'auto-memory.js should not write/rename directly');
  assert.match(autoMemSrc, /mergeMemoriesAtomic/);
  assert.match(autoMemSrc, /writeJsonAtomic/);

  const tmpWrongCwd = makeTmpDir('soul-wrong-cwd-');
  const tmpDataRoot = makeTmpDir('soul-data-root-');

  const childCode = `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { getMemoryDbPath } from ${JSON.stringify(pathToFileURL(path.join(REPO_ROOT, 'src', 'db.js')).href)};
import { getMemoryFilePath, saveMemory, mergeMemoriesAtomic, loadMemories } from ${JSON.stringify(pathToFileURL(path.join(REPO_ROOT, 'src', 'memory.js')).href)};
import { getContextDbPath, appendContextTurn, closeContextDb } from ${JSON.stringify(pathToFileURL(path.join(REPO_ROOT, 'src', 'context-db.js')).href)};

// Intentionally chdir away to wrong cwd AFTER runtime init to verify paths strictly follow dataRoot
process.chdir(${JSON.stringify(tmpWrongCwd)});

const dataRoot = ${JSON.stringify(tmpDataRoot)};
assert.equal(path.resolve(getMemoryDbPath()), path.resolve(path.join(dataRoot, 'state', 'memory.db')));
assert.equal(path.resolve(getMemoryFilePath()), path.resolve(path.join(dataRoot, 'state', 'memory.json')));
assert.equal(path.resolve(getContextDbPath()), path.resolve(path.join(dataRoot, 'state', 'context.db')));

saveMemory('k1', 'v1');
const merged = mergeMemoriesAtomic([{ key: 'k2', value: 'v2' }]);
assert.equal(merged.saved.length, 1);
const loaded = loadMemories();
assert.equal(loaded.k1.value, 'v1');
assert.equal(loaded.k2.value, 'v2');

appendContextTurn('private:10001', 'user', 'hello');
closeContextDb();

// Ensure wrong cwd has NO state directory created, and dataRoot/state has NO leftover .tmp files
assert.equal(fs.existsSync(path.join(${JSON.stringify(tmpWrongCwd)}, 'state')), false, 'wrong cwd must stay untouched');
const stateFiles = fs.readdirSync(path.join(dataRoot, 'state'));
assert.equal(stateFiles.some((f) => f.includes('.tmp')), false, 'no .tmp files left behind');
console.log('DATAROOT_OK', JSON.stringify(stateFiles.sort()));
`;

  try {
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', childCode], {
      cwd: tmpWrongCwd,
      env: { ...process.env, CHAT_BOT_DIR: tmpDataRoot },
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(res.status, 0, `Child failed: ${res.stderr || res.stdout}`);
    assert.match(res.stdout, /DATAROOT_OK/);
  } finally {
    fs.rmSync(tmpWrongCwd, { recursive: true, force: true });
    fs.rmSync(tmpDataRoot, { recursive: true, force: true });
  }
});

test('Assertion 4 (P1-4): formatLocalDay returns local date at 00:30 Asia/Shanghai instead of UTC previous day', () => {
  // 2026-12-30T16:30:00Z === 2026-12-31 00:30:00 UTC+8 (Asia/Shanghai)
  const utcMidnight30 = new Date('2026-12-30T16:30:00.000Z');
  // Explicit offset (+480 min) works identically on UTC CI runners and UTC+8 dev hosts
  assert.equal(formatLocalDay(utcMidnight30, 480), '2026-12-31');
  assert.equal(formatLocalDay(new Date(utcMidnight30.getTime() - 3 * 86400 * 1000), 480), '2026-12-28');

  // Also test native TZ=Asia/Shanghai in child process without passing tzOffsetMinutes
  const tzRes = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import assert from 'node:assert/strict';
       import { formatLocalDay } from ${JSON.stringify(pathToFileURL(path.join(REPO_ROOT, 'src', 'auto-recall.js')).href)};
       const d = new Date('2026-12-30T16:30:00.000Z');
       assert.equal(formatLocalDay(d), '2026-12-31');
       console.log('TZ_OK', formatLocalDay(d));`,
    ],
    {
      env: { ...process.env, TZ: 'Asia/Shanghai' },
      encoding: 'utf8',
      timeout: 10000,
    }
  );
  assert.equal(tzRes.status, 0, `TZ child failed: ${tzRes.stderr || tzRes.stdout}`);
  assert.match(tzRes.stdout, /TZ_OK 2026-12-31/);
});

test('Assertion 5 (P1-7): context.db sets busy_timeout=5000 on active connection and merges consecutive same-role turns', () => {
  const tmpDataRoot = makeTmpDir('soul-ctx-');
  const childCode = `
import assert from 'node:assert/strict';
import {
  appendContextTurn,
  closeContextDb,
  getContextDbBusyTimeout,
  loadContextMessages,
} from ${JSON.stringify(pathToFileURL(path.join(REPO_ROOT, 'src', 'context-db.js')).href)};

const nowSec = Math.floor(Date.now() / 1000);
appendContextTurn('private:10001', 'user', '第一句', 20, nowSec - 30);
appendContextTurn('private:10001', 'user', '第二句', 20, nowSec - 20);
appendContextTurn('private:10001', 'model', '收到回复', 20, nowSec - 10);

const busyTimeout = getContextDbBusyTimeout();
assert.equal(busyTimeout, 5000, 'busy_timeout must be 5000 on active connection');

const msgs = loadContextMessages('private:10001', 20, nowSec);
assert.equal(msgs.length, 2, 'consecutive user messages must merge into 1');
assert.deepEqual(msgs, [
  { role: 'user', text: '第一句\\n第二句' },
  { role: 'model', text: '收到回复' },
]);
closeContextDb();
console.log('CTX_OK', JSON.stringify({ busyTimeout, count: msgs.length, roles: msgs.map((m) => m.role) }));
`;

  try {
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', childCode], {
      env: { ...process.env, CHAT_BOT_DIR: tmpDataRoot },
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(res.status, 0, `Child failed: ${res.stderr || res.stdout}`);
    assert.match(res.stdout, /CTX_OK/);
  } finally {
    fs.rmSync(tmpDataRoot, { recursive: true, force: true });
  }
});
