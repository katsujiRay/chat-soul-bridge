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

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Metrics-1: startup write, cwd isolation, warm stats, slowQueries truncation, timeout flush, and unref exit', () => {
  const tmpDir = makeTmpDir('soul-metrics-');
  const dataStateDir = path.join(tmpDir, 'bot_data', 'state');
  const wrongCwdDir = path.join(tmpDir, 'wrong_cwd');
  fs.mkdirSync(dataStateDir, { recursive: true });
  fs.mkdirSync(wrongCwdDir, { recursive: true });

  // Pre-seed stale metrics file with an old PID to confirm startup immediately overwrites it
  const metricsFile = path.join(dataStateDir, 'memory-metrics.json');
  fs.writeFileSync(
    metricsFile,
    JSON.stringify({ schemaVersion: 1, pid: 999999, updatedAt: '2020-01-01T00:00:00.000Z' }),
    'utf8'
  );

  const mockReader = path.join(tmpDir, 'mock-metrics-reader.mjs');
  fs.writeFileSync(
    mockReader,
    `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const req = JSON.parse(line);
  const kw = String(req?.data?.keyword || '');
  if (kw.startsWith('HANG')) return;
  const delay = kw.startsWith('SLOW') ? 85 : 5;
  setTimeout(() => {
    process.stdout.write(JSON.stringify({ ok: true, reqId: req.reqId, items: [], returned: 0 }) + '\\n');
  }, delay);
});
`,
    'utf8'
  );

  const childCode = `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  configureMemoryDb,
  getMemoryMetricsPath,
  startMemoryMetricsPersistence,
  recallFromDb,
  closeMemoryDbProcesses,
} from ${JSON.stringify(pathToFileURL(path.join(REPO_ROOT, 'src', 'db.js')).href)};

process.chdir(${JSON.stringify(wrongCwdDir)});
configureMemoryDb({
  pythonBin: process.execPath,
  readerScriptPath: ${JSON.stringify(mockReader)},
  dbPath: ${JSON.stringify(path.join(dataStateDir, 'memory.db'))},
  readerTimeoutMs: 220,
  metricsDebounceMs: 60000,
  metricsHeartbeatMs: 60000,
  metricsStaleAfterMs: 120000,
  slowQueryThresholdMs: 50,
});

// 1. Startup immediately writes current PID next to memory.db (not cwd)
const boot = startMemoryMetricsPersistence();
assert.equal(boot.ok, true);
const mPath = getMemoryMetricsPath();
assert.equal(mPath, ${JSON.stringify(metricsFile)});
assert.equal(fs.existsSync(path.join(${JSON.stringify(wrongCwdDir)}, 'state', 'memory-metrics.json')), false);
const bootSnap = JSON.parse(fs.readFileSync(mPath, 'utf8'));
assert.equal(bootSnap.schemaVersion, 1);
assert.equal(bootSnap.pid, process.pid);
assert.equal(bootSnap.staleAfterMs, 120000);
assert.equal(bootSnap.windowSize, 200);

// 2. Cold call #1 + warm fast call + warm slow call (>120 char keyword) + timeout call
await recallFromDb({ keyword: 'COLD_FIRST' });
await recallFromDb({ keyword: 'FAST_WARM' });
const longKw = 'SLOW_' + 'x'.repeat(200);
await recallFromDb({ keyword: longKw });
const timeoutRes = await recallFromDb({ keyword: 'HANG_TIMEOUT' });
assert.equal(timeoutRes.ok, false);

// Timeout should have flushed immediately without waiting for 60s debounce
const afterTimeout = JSON.parse(fs.readFileSync(mPath, 'utf8'));
assert.equal(afterTimeout.reader.timeouts, 1);
assert.equal(afterTimeout.reader.totalCalls, 3);
assert.equal(afterTimeout.reader.warmSamples, 2);
assert.ok(afterTimeout.reader.coldStartMs !== null);
assert.equal(
  afterTimeout.reader.warmHistogram.le10 +
    afterTimeout.reader.warmHistogram.le25 +
    afterTimeout.reader.warmHistogram.le50 +
    afterTimeout.reader.warmHistogram.le100 +
    afterTimeout.reader.warmHistogram.le250 +
    afterTimeout.reader.warmHistogram.gt250,
  2
);
assert.ok(typeof afterTimeout.lastTimeoutAt === 'string' && afterTimeout.lastTimeoutAt.length > 10);
assert.match(afterTimeout.lastError || '', /timeout/i);
assert.ok(afterTimeout.slowQueries.length >= 2);
for (const sq of afterTimeout.slowQueries) {
  assert.ok(sq.query.length <= 120, 'slowQuery query must be truncated to <=120 chars, got ' + sq.query.length);
}

// 3. No leftover .tmp files
const leftovers = fs.readdirSync(${JSON.stringify(dataStateDir)}).filter((f) => f.includes('.tmp.'));
assert.equal(leftovers.length, 0);

// 4. Close reader, intentionally leave timers armed to verify .unref() lets process exit immediately
await closeMemoryDbProcesses();
console.log('METRICS_OK');
`;

  try {
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', childCode], {
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(res.status, 0, `Child failed: ${res.stderr || res.stdout}`);
    assert.match(res.stdout, /METRICS_OK/);

    // Static check: db.js reuses writeJsonAtomic from memory.js
    const dbSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'db.js'), 'utf8');
    assert.match(dbSrc, /import\s*\{\s*writeJsonAtomic\s*\}\s*from\s*['"]\.\/memory\.js['"]/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Metrics-2: armed debounce and heartbeat timers use .unref() and never block CLI exit', () => {
  const tmpDir = makeTmpDir('soul-metrics-unref-');
  const dbPath = path.join(tmpDir, 'state', 'memory.db');
  const childCode = `
import { configureMemoryDb, startMemoryMetricsPersistence } from ${JSON.stringify(pathToFileURL(path.join(REPO_ROOT, 'src', 'db.js')).href)};
configureMemoryDb({ dbPath: ${JSON.stringify(dbPath)}, metricsHeartbeatMs: 300000, metricsDebounceMs: 30000 });
startMemoryMetricsPersistence();
// Intentionally DO NOT call stopMemoryMetricsPersistence() — process must still exit immediately
console.log('UNREF_EXIT_OK');
`;
  try {
    const t0 = Date.now();
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', childCode], {
      encoding: 'utf8',
      timeout: 5000,
    });
    const elapsed = Date.now() - t0;
    assert.equal(res.status, 0, `Child failed: ${res.stderr || res.stdout}`);
    assert.match(res.stdout, /UNREF_EXIT_OK/);
    assert.ok(elapsed < 3000, `Process should exit immediately via .unref(), took ${elapsed}ms`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
