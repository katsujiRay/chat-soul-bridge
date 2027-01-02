import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

import {
  WATCH_VIDEO_LIMITS,
  buildChunkOmniMessages,
  buildWebFetchMediaRedirectGuard,
  formatClock,
  mergeChunkResults,
  normalizeMediaUrlForCache,
  planVideoChunks,
  watchVideo,
} from '../src/watch-video.js';
import { TOOL_BUCKETS, resetRouterCooldowns, routeToolsForTurn } from '../src/tool-router.js';

function loadBuildToolsFromSource() {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'src', 'tools.js'), 'utf8');
  const start = src.indexOf('export function buildTools(');
  const end = src.indexOf('export function createToolExecutor(');
  const chunk = src
    .slice(start, end)
    .replace(/export function buildTools/g, 'function buildTools')
    .replace(/export function selectToolsForContext/g, 'function selectToolsForContext');
  return new Function(`${chunk}\nreturn { buildTools, selectToolsForContext };`)();
}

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

test('WatchVideo-1: planVideoChunks enforces 16m cap (max 2 chunks x 8m) with accurate nextStartSec and global clocks', () => {
  const shortPlan = planVideoChunks({ totalDurationSec: 320, startSec: 0 });
  assert.equal(shortPlan.chunks.length, 1);
  assert.equal(shortPlan.chunks[0].startClock, '00:00');
  assert.equal(shortPlan.chunks[0].endClock, '05:20');
  assert.equal(shortPlan.hasMore, false);
  assert.equal(shortPlan.nextStartSec, null);

  const longPlan = planVideoChunks({ totalDurationSec: 1800, startSec: 0 });
  assert.equal(longPlan.chunks.length, 2);
  assert.equal(longPlan.chunks[0].startClock, '00:00');
  assert.equal(longPlan.chunks[0].endClock, '08:00');
  assert.equal(longPlan.chunks[1].startClock, '08:00');
  assert.equal(longPlan.chunks[1].endClock, '16:00');
  assert.equal(longPlan.hasMore, true);
  assert.equal(longPlan.nextStartSec, 960);

  // Resume from next_start_sec=960
  const resumePlan = planVideoChunks({ totalDurationSec: 1800, startSec: 960 });
  assert.equal(resumePlan.chunks.length, 2);
  assert.equal(resumePlan.chunks[0].startClock, '16:00');
  assert.equal(resumePlan.chunks[1].startClock, '24:00');
  assert.equal(resumePlan.chunks[1].endClock, '30:00');
  assert.equal(resumePlan.hasMore, false);
  assert.equal(resumePlan.nextStartSec, null);

  assert.equal(formatClock(3665), '1:01:05');
});

test('WatchVideo-2: mergeChunkResults handles full success, partial timeout (points next_start_sec to failed chunk), and all-fail', () => {
  const chunks = [
    { chunkIndex: 0, startSec: 0, endSec: 480, startClock: '00:00', endClock: '08:00' },
    { chunkIndex: 1, startSec: 480, endSec: 960, startClock: '08:00', endClock: '16:00' },
  ];

  // Partial success: chunk 0 OK, chunk 1 timed out -> return chunk 0 + truncated=true + next_start_sec=480
  const partial = mergeChunkResults({
    chunks,
    results: [
      { ok: true, notes: '[01:20] 开头介绍了主题' },
      { ok: false, error: 'Omni 推理超时 (40s)' },
    ],
    totalDurationSec: 960,
    hasMoreAfterWindow: false,
    windowNextStartSec: null,
  });
  assert.equal(partial.ok, true);
  assert.equal(partial.partial, true);
  assert.equal(partial.truncated, true);
  assert.equal(partial.next_start_sec, 480);
  assert.match(partial.summary, /开头介绍了主题/);
  assert.match(partial.summary, /start_sec=480/);

  // Full success on longer video -> truncated=true, next_start_sec=960
  const fullTrunc = mergeChunkResults({
    chunks,
    results: [
      { ok: true, notes: '第一段笔记' },
      { ok: true, notes: '第二段笔记' },
    ],
    totalDurationSec: 1500,
    hasMoreAfterWindow: true,
    windowNextStartSec: 960,
  });
  assert.equal(fullTrunc.ok, true);
  assert.equal(fullTrunc.partial, false);
  assert.equal(fullTrunc.truncated, true);
  assert.equal(fullTrunc.next_start_sec, 960);

  // All fail
  const allFail = mergeChunkResults({
    chunks,
    results: [
      { ok: false, error: 'timeout 1' },
      { ok: false, error: 'timeout 2' },
    ],
  });
  assert.equal(allFail.ok, false);
});

test('WatchVideo-3: buildChunkOmniMessages includes ascending global timestamp map, audio, frames, and anti-hallucination rule', () => {
  const msgs = buildChunkOmniMessages({
    title: '测试视频',
    totalDurationSec: 720,
    chunk: {
      startClock: '08:00',
      endClock: '12:00',
      audioBase64: 'AAAA',
      frames: [
        { clock: '08:30', base64: 'BBBB' },
        { clock: '10:00', base64: 'CCCC' },
      ],
    },
  });
  assert.equal(msgs.length, 1);
  const parts = msgs[0].content;
  assert.equal(parts[0].type, 'input_audio');
  assert.equal(parts[1].type, 'image_url');
  assert.equal(parts[2].type, 'image_url');
  const txt = parts[3].text;
  assert.match(txt, /图1 = \[08:30\]，图2 = \[10:00\]/);
  assert.match(txt, /稀疏截图仅作场景参考，别脑补/);
  assert.match(txt, /禁止从 00:00 重新计时/);
  assert.match(txt, /发色、耳朵（猫耳\/人耳）、发饰/);
  assert.doesNotMatch(txt, /已知角色外观参考/);

  const msgsWithHints = buildChunkOmniMessages({
    title: '测试视频',
    totalDurationSec: 60,
    chunk: { startClock: '00:00', endClock: '01:00', audioBase64: 'AAAA', frames: [] },
    characterHints: ['角色A：蓝发、小鲸鱼尾', '角色B：紫发、猫耳、四角星发饰'],
  });
  const hintTxt = msgsWithHints[0].content[1].text;
  assert.match(hintTxt, /已知角色外观参考/);
  assert.match(hintTxt, /- 角色A：蓝发、小鲸鱼尾/);
  assert.match(hintTxt, /- 角色B：紫发、猫耳、四角星发饰/);
});

test('WatchVideo-4: dual-bot shared atomic cache skips partial results, caches complete results, and strips tracking params', async () => {
  const tmpDir = makeTmpDir('soul-watch-cache-');
  const cacheDir = path.join(tmpDir, 'shared');
  try {
    let omniCalls = 0;
    const mockPrep = async () => ({
      ok: true,
      title: '演示视频',
      totalDurationSec: 600,
      windowStartSec: 0,
      windowEndSec: 600,
      hasMore: false,
      nextStartSec: null,
      downloadMs: 1200,
      chunks: [
        {
          chunkIndex: 0,
          startSec: 0,
          endSec: 480,
          startClock: '00:00',
          endClock: '08:00',
          audioBase64: 'AAAA',
          frames: [{ clock: '02:00', base64: 'BBBB' }],
          totalRawBytes: 120000,
        },
        {
          chunkIndex: 1,
          startSec: 480,
          endSec: 600,
          startClock: '08:00',
          endClock: '10:00',
          audioBase64: 'AAAA',
          frames: [{ clock: '09:00', base64: 'CCCC' }],
          totalRawBytes: 90000,
        },
      ],
    });

    // 1. Partial run (chunk 1 fails) must NOT populate cache
    const rPartial = await watchVideo({
      url: 'https://www.bilibili.com/video/BV1test123?vd_source=aaa',
      watchConfig: { cacheDir, biliPacingMs: 0 },
      prepareFn: mockPrep,
      omniCallFn: async ({ chunk }) => {
        omniCalls += 1;
        if (chunk.chunkIndex === 0) return { ok: true, notes: '前半段清晰' };
        return { ok: false, error: 'timeout' };
      },
    });
    assert.equal(rPartial.ok, true);
    assert.equal(rPartial.partial, true);
    assert.equal(rPartial.next_start_sec, 480);
    const cacheEntriesAfterPartial = fs.existsSync(cacheDir)
      ? fs.readdirSync(cacheDir).filter((f) => f.endsWith('.json') && !f.startsWith('_'))
      : [];
    assert.equal(cacheEntriesAfterPartial.length, 0);

    // 2. Full success writes atomic shared cache; second bot with different vd_source hits cache (0 extra calls)
    omniCalls = 0;
    const rFull1 = await watchVideo({
      url: 'https://www.bilibili.com/video/BV1test123?vd_source=botA',
      watchConfig: { cacheDir, biliPacingMs: 0 },
      prepareFn: mockPrep,
      omniCallFn: async ({ chunk }) => {
        omniCalls += 1;
        return { ok: true, notes: `段${chunk.chunkIndex}完整笔记` };
      },
    });
    assert.equal(rFull1.ok, true);
    assert.equal(rFull1.fromCache, false);
    assert.equal(rFull1.truncated, false);
    assert.equal(omniCalls, 2);

    const rFull2 = await watchVideo({
      url: 'https://www.bilibili.com/video/BV1test123?vd_source=botB',
      watchConfig: { cacheDir },
      prepareFn: mockPrep,
      omniCallFn: async () => {
        omniCalls += 1;
        return { ok: true, notes: 'should not run' };
      },
    });
    assert.equal(rFull2.ok, true);
    assert.equal(rFull2.fromCache, true);
    assert.equal(omniCalls, 2);
    assert.equal(
      normalizeMediaUrlForCache('https://www.bilibili.com/video/BV1test123?vd_source=123&p=2'),
      'https://www.bilibili.com/video/BV1test123?p=2'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('WatchVideo-5: heavy=true gate excludes watch_video from helperLlm routing and protects H24 singing URLs', async () => {
  assert.equal(TOOL_BUCKETS.video.heavy, true);
  const { buildTools } = loadBuildToolsFromSource();
  assert.ok(buildTools().some((t) => t.name === 'watch_video'));

  resetRouterCooldowns();
  let seenPrompt = '';
  const mockHelper = {
    quickText: async (prompt) => {
      seenPrompt = prompt;
      // Even if helper tries to output "video", heavy gate must strip it
      return 'video';
    },
  };

  // Casual video mention without URL: MUST NOT activate video bucket
  const rCasual = await routeToolsForTurn({
    chatKey: 'group:test1',
    rawText: '我昨天看了一个特别搞笑的视频',
    isGroup: true,
    isTrustedGroup: true,
    helperClient: mockHelper,
  });
  assert.equal(seenPrompt.includes('- video:'), false, 'heavy bucket must not appear in helperLlm menu');
  assert.equal(rCasual.activeBuckets.includes('video'), false);

  // Singing URL request (H24 + 唱首/唱个/唱一下): MUST NOT activate video bucket
  for (const singText of [
    '【《琵琶曲》翻唱】 https://www.bilibili.com/video/BV1abc123 来试试翻唱这首',
    '你唱首歌 https://www.bilibili.com/video/BV1abc123',
    '帮我唱一下这个 https://b23.tv/abc123',
  ]) {
    const rSing = await routeToolsForTurn({
      chatKey: 'group:test2',
      rawText: singText,
      isGroup: true,
      isTrustedGroup: true,
      helperClient: mockHelper,
    });
    assert.equal(rSing.hardBuckets.includes('video'), false, `should not route singing request: ${singText}`);
    assert.equal(rSing.activeBuckets.includes('video'), false);
  }

  // Explicit watch video URL request (Bilibili + direct .mp4 via unified regex): DOES activate video hard bucket
  for (const watchText of [
    '帮我看看这个视频讲了啥 https://www.bilibili.com/video/BV1abc123',
    '帮我听听这个音频 https://example.com/demo.mp3',
  ]) {
    const rWatch = await routeToolsForTurn({
      chatKey: 'group:test3',
      rawText: watchText,
      isGroup: true,
      isTrustedGroup: true,
      helperClient: mockHelper,
    });
    assert.equal(rWatch.hardBuckets.includes('video'), true, `should route media URL: ${watchText}`);
    assert.match(rWatch.nudgeHint, /watch_video/);
  }

  // Config toggle enableWatchVideo=false disables video bucket completely
  const rOff = await routeToolsForTurn({
    chatKey: 'group:test4',
    rawText: '帮我看看这个视频 https://www.bilibili.com/video/BV1abc123',
    isGroup: true,
    isTrustedGroup: true,
    enableWatchVideo: false,
    helperClient: mockHelper,
  });
  assert.equal(rOff.activeBuckets.includes('video'), false);
});

test('WatchVideo-6: scripts/watch_video.py enforces 5.5MB budget and burns ascending global [MM:SS] on real 10-min synthetic video', (t) => {
  const pyBin = findPythonBin();
  if (!pyBin) {
    t.skip('Python runtime unavailable');
    return;
  }
  // Check PIL + imageio_ffmpeg/ffmpeg availability
  const check = spawnSync(pyBin, ['-c', 'import PIL; import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())'], {
    encoding: 'utf8',
    timeout: 8000,
  });
  if (check.status !== 0) {
    t.skip('PIL or imageio_ffmpeg unavailable locally');
    return;
  }
  const ffBin = check.stdout.trim();
  const tmpDir = makeTmpDir('soul-watch-py-');
  const synthVideo = path.join(tmpDir, 'synth_540s.mp4');
  const outDir = path.join(tmpDir, 'chunks');

  try {
    // Generate a 9-minute (540s) lightweight 1fps synthetic colorbars + sine audio mp4 (~1.5s to encode!)
    execFileSync(
      ffBin,
      [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'testsrc=duration=540:size=320x180:rate=1',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=540:sample_rate=24000',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'stillimage', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '48k', '-shortest',
        synthVideo,
      ],
      { timeout: 25000, windowsHide: true }
    );

    const res = spawnSync(
      pyBin,
      [
        path.join(REPO_ROOT, 'scripts', 'watch_video.py'),
        '--local-file', synthVideo,
        '--out-dir', outDir,
        '--start-sec', '0',
        '--max-duration-sec', '960',
        '--chunk-sec', '480',
        '--ffmpeg', ffBin,
      ],
      { encoding: 'utf8', timeout: 30000 }
    );
    assert.equal(res.status, 0, `watch_video.py failed: ${res.stderr || res.stdout}`);
    const data = JSON.parse(res.stdout.trim().split(/\r?\n/).pop());
    assert.equal(data.ok, true);
    assert.equal(data.chunks.length, 2);
    assert.equal(data.chunks[0].startClock, '00:00');
    assert.equal(data.chunks[0].endClock, '08:00');
    assert.equal(data.chunks[1].startClock, '08:00');
    assert.equal(data.chunks[1].endClock, '09:00');
    for (const c of data.chunks) {
      assert.ok(c.totalRawBytes <= WATCH_VIDEO_LIMITS.maxRawChunkBytes, `chunk ${c.chunkIndex} exceeded 5.5MB: ${c.totalRawBytes}`);
      assert.ok(c.frames.length >= 8 && c.frames.length <= 12, `expected 8~12 frames, got ${c.frames.length}`);
      // Strict ascending global timestamps
      for (let i = 1; i < c.frames.length; i++) {
        assert.ok(c.frames[i].globalSec > c.frames[i - 1].globalSec);
      }
      assert.ok(fs.existsSync(c.audioPath) && c.audioBytes > 1000);
    }
    // Chunk 2 first frame must be >= 480s (global timeline, NOT reset to 00:00!)
    assert.ok(data.chunks[1].frames[0].globalSec >= 480, `chunk 2 frame must be >=480s, got ${data.chunks[1].frames[0].globalSec}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('WatchVideo-7: bare media URL routes to video bucket and web_fetch media guard redirects to watch_video', async () => {
  resetRouterCooldowns();
  const resBare = await routeToolsForTurn({
    chatKey: 'test:bare-bili',
    rawText: 'https://www.bilibili.com/video/BV15X3n6mEWy?vd_source=822a3476bc60ce4d04b4b3ecb165c5d7',
    images: [],
    isGroup: false,
    isOwnerPrivate: true,
    routerConfig: { enabled: true, dynamicFilter: false, nudgeEnabled: true },
  });
  assert.deepEqual(resBare.activeBuckets, ['video']);

  const guardBili = buildWebFetchMediaRedirectGuard(
    'https://www.bilibili.com/video/BV15X3n6mEWy?vd_source=822a3476bc60ce4d04b4b3ecb165c5d7'
  );
  assert.equal(guardBili?.ok, false);
  assert.equal(guardBili?.suggestedTool, 'watch_video');
  assert.equal(
    buildWebFetchMediaRedirectGuard('https://www.bilibili.com/video/BV15X3n6mEWy', { enableWatchVideo: false }),
    null
  );
  assert.equal(buildWebFetchMediaRedirectGuard('https://github.com/katsujiRay/chat-soul-bridge'), null);

  // Portrait/vertical video format guard: width<=360/480 & worstvideo must precede bestaudio fallback
  const pySrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'watch_video.py'), 'utf8');
  const idxWidth = pySrc.indexOf('bestvideo[width<=360]');
  const idxWorst = pySrc.indexOf('worstvideo+bestaudio');
  const idxBestAudioOnly = pySrc.indexOf("'best/bestaudio'");
  assert.ok(idxWidth > 0 && idxWorst > idxWidth && idxBestAudioOnly > idxWorst, 'vertical video formats must precede bestaudio fallback');
});

test('WatchVideo-8: cross-bot single-flight lock deduplicates concurrent calls, 412 breaker protects Bilibili only, and single-pass cookies args exist', async () => {
  const tmpDir = makeTmpDir('soul-watch-resilience-');
  try {
    // 1) Concurrent dual-bot single-flight lock: 2 simultaneous calls on same BV -> only 1 prepare + 1 omni
    let prepareCalls = 0;
    let omniCalls = 0;
    let seenCookiesFile = '';
    const sharedPrepare = async ({ cookiesFile }) => {
      prepareCalls += 1;
      seenCookiesFile = cookiesFile;
      await new Promise((r) => setTimeout(r, 120));
      return {
        ok: true,
        title: '双Bot并发测试',
        totalDurationSec: 30,
        windowStartSec: 0,
        windowEndSec: 30,
        hasMore: false,
        nextStartSec: null,
        chunks: [{ chunkIndex: 0, startSec: 0, endSec: 30, startClock: '00:00', endClock: '00:30', audioBase64: 'QQ==', frames: [] }],
      };
    };
    const sharedOmni = async () => {
      omniCalls += 1;
      await new Promise((r) => setTimeout(r, 80));
      return { ok: true, notes: '[00:05] 画面流畅', latencyMs: 80 };
    };
    const cfg = {
      cacheDir: tmpDir,
      lockPollMs: 30,
      biliPacingMs: 0,
      biliCooldownMs: 60000,
      cookiesFile: 'C:\\fake\\bili_cookies.txt',
    };
    const [r1, r2] = await Promise.all([
      watchVideo({
        url: 'https://www.bilibili.com/video/BV1singleflight?vd_source=aaa',
        watchConfig: cfg,
        prepareFn: sharedPrepare,
        omniCallFn: sharedOmni,
      }),
      watchVideo({
        url: 'https://www.bilibili.com/video/BV1singleflight',
        watchConfig: cfg,
        prepareFn: sharedPrepare,
        omniCallFn: sharedOmni,
      }),
    ]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(prepareCalls, 1, 'single-flight lock must deduplicate concurrent prepare calls');
    assert.equal(omniCalls, 1, 'single-flight lock must deduplicate concurrent omni calls');
    assert.equal(seenCookiesFile, 'C:\\fake\\bili_cookies.txt');
    const waitedCount = [r1, r2].filter((r) => r.fromCache && r.waitedForPeer).length;
    assert.equal(waitedCount, 1, 'peer caller should hit shared cache after waiting for lock');
    // Lock file must be cleaned up
    const remainingLocks = fs.readdirSync(tmpDir).filter((f) => f.endsWith('.lock'));
    assert.equal(remainingLocks.length, 0, 'in-flight lock must be unlinked in finally');

    // 2) Bilibili 412 breaker: trips cooldown on 412, blocks subsequent Bilibili with 0 prepare calls, but does NOT block YouTube
    let bili412PrepareCalls = 0;
    const r412 = await watchVideo({
      url: 'https://www.bilibili.com/video/BV1rateLimitHit1',
      watchConfig: { cacheDir: tmpDir, biliPacingMs: 0, biliCooldownMs: 60000 },
      prepareFn: async () => {
        bili412PrepareCalls += 1;
        return { ok: false, error: 'ERROR: [BiliBili] Unable to download webpage: HTTP Error 412: Precondition Failed' };
      },
      omniCallFn: sharedOmni,
    });
    assert.equal(r412.ok, false);
    assert.equal(r412.rateLimited, true);
    assert.equal(bili412PrepareCalls, 1);

    // Immediate second Bilibili link must short-circuit with 0 prepare calls
    const rBlocked = await watchVideo({
      url: 'https://www.bilibili.com/video/BV1rateLimitHit2',
      watchConfig: { cacheDir: tmpDir, biliPacingMs: 0, biliCooldownMs: 60000 },
      prepareFn: async () => {
        bili412PrepareCalls += 1;
        return { ok: false, error: 'should not be called during cooldown' };
      },
      omniCallFn: sharedOmni,
    });
    assert.equal(rBlocked.ok, false);
    assert.equal(rBlocked.rateLimited, true);
    assert.equal(bili412PrepareCalls, 1, 'cooldown breaker must prevent hitting Bilibili during cooldown');

    // YouTube link must NOT be blocked by Bilibili cooldown
    let ytPrepareCalls = 0;
    const rYt = await watchVideo({
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      watchConfig: { cacheDir: tmpDir, biliPacingMs: 0, biliCooldownMs: 60000 },
      prepareFn: async () => {
        ytPrepareCalls += 1;
        return {
          ok: true,
          title: 'YT不受B站熔断影响',
          totalDurationSec: 20,
          windowStartSec: 0,
          windowEndSec: 20,
          hasMore: false,
          nextStartSec: null,
          chunks: [{ chunkIndex: 0, startSec: 0, endSec: 20, startClock: '00:00', endClock: '00:20', audioBase64: 'QQ==', frames: [] }],
        };
      },
      omniCallFn: async () => ({ ok: true, notes: '[00:03] 正常播放', latencyMs: 10 }),
    });
    assert.equal(rYt.ok, true);
    assert.equal(ytPrepareCalls, 1);

    // 3) Python script single-pass + cookies flags guard
    const pySrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'watch_video.py'), 'utf8');
    assert.match(pySrc, /process_ie_result\(info,\s*download=True\)/);
    assert.match(pySrc, /--cookies-file/);
    assert.match(pySrc, /--cookies-from-browser/);
    assert.match(pySrc, /sleep_interval_requests/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
