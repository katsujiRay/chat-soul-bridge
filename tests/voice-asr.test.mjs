import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

import {
  parseSenseVoiceResult,
  shouldSkipVoiceAsrForSender,
  transcribeIncomingVoice,
} from '../src/voice-asr.js';
import { resolveFfmpegBin } from '../src/video.js';

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('VoiceASR-1: parseSenseVoiceResult keeps real emotion/event whitelist (<|Laughter|><|Cry|><|HAPPY|>) and drops neutral/unknown tags', () => {
  const r1 = parseSenseVoiceResult('<|zh|><|HAPPY|><|Laughter|><|woitn|>今天奶茶太好喝了哈哈');
  assert.equal(r1.text, '今天奶茶太好喝了哈哈');
  assert.deepEqual(r1.tags, ['开心', '笑声']);
  assert.equal(r1.formatted, '[语音(语气: 开心/笑声)] 今天奶茶太好喝了哈哈');

  // Verify real <|Cry|> tag is parsed, while nonexistent/unknown tags (<|Sigh|>, <|Crying|>, <|UNKNOWN|>) are stripped
  const r2 = parseSenseVoiceResult('<|zh|><|SAD|><|Cry|><|Sigh|><|Crying|><|MYSTERY|>我的奶茶被压爆了');
  assert.equal(r2.text, '我的奶茶被压爆了');
  assert.deepEqual(r2.tags, ['难过', '哭泣']);
  assert.equal(r2.formatted, '[语音(语气: 难过/哭泣)] 我的奶茶被压爆了');

  // Neutral speech has no tone prefix
  const r3 = parseSenseVoiceResult('<|zh|><|NEUTRAL|><|Speech|>普通说话测试');
  assert.equal(r3.text, '普通说话测试');
  assert.deepEqual(r3.tags, []);
  assert.equal(r3.formatted, '[语音] 普通说话测试');
});

test('VoiceASR-2: shouldSkipVoiceAsrForSender skips self and known AI peer bots to prevent ASR on expired TTS', () => {
  assert.equal(shouldSkipVoiceAsrForSender({ senderId: '900001', selfId: '900001' }), true);
  assert.equal(
    shouldSkipVoiceAsrForSender({ senderId: '900002', selfId: '900001', speaker: { isAiBot: true } }),
    true
  );
  assert.equal(
    shouldSkipVoiceAsrForSender({
      senderId: '900002',
      selfId: '900001',
      speaker: { role: 'known', tag: '同群AI伙伴' },
    }),
    true
  );
  assert.equal(
    shouldSkipVoiceAsrForSender({
      senderId: '10001',
      selfId: '900001',
      speaker: { role: 'owner', isAiBot: false },
    }),
    false
  );
});

test('VoiceASR-3: OneBot get_record(mp3) + dual-bot shared atomic cache + fail-open on HTTP 500', async () => {
  const tmpDir = makeTmpDir('soul-voice-test-');
  const cacheDir = path.join(tmpDir, 'shared-cache');
  const fakeMp3 = path.join(tmpDir, 'sample.mp3');
  const fakeMp3Fail = path.join(tmpDir, 'sample_fail.mp3');
  fs.writeFileSync(fakeMp3, Buffer.alloc(2048, 0x41));
  fs.writeFileSync(fakeMp3Fail, Buffer.alloc(2048, 0x42));

  try {
    let getRecordCalls = 0;
    let apiCalls = 0;
    const mockSendOneBot = async (action, params) => {
      if (action === 'get_record') {
        getRecordCalls += 1;
        assert.equal(params.out_format, 'mp3');
        return { data: { file: params.file === 'voice_fail_500.amr' ? fakeMp3Fail : fakeMp3 } };
      }
      return {};
    };
    const mockFetchOk = async () => {
      apiCalls += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({ text: '<|zh|><|HAPPY|><|Laughter|>老大下班啦' }),
      };
    };

    // Pass 1 (Bot A): cache miss -> calls get_record + API -> writes atomic cache
    const res1 = await transcribeIncomingVoice(
      { file: 'voice_abc123.amr' },
      {
        videoConfig: { asr: { apiKey: 'test-key-not-secret', model: 'FunAudioLLM/SenseVoiceSmall' } },
        voiceAsrConfig: { cacheDir },
        sendOneBot: mockSendOneBot,
        fetchImpl: mockFetchOk,
        ffmpegBin: null,
      }
    );
    assert.equal(res1.ok, true);
    assert.equal(res1.fromCache, false);
    assert.equal(res1.formatted, '[语音(语气: 开心/笑声)] 老大下班啦');
    assert.equal(getRecordCalls, 1);
    assert.equal(apiCalls, 1);

    // No leftover .tmp files in shared cache dir
    const tmpResidue = fs.readdirSync(cacheDir).filter((f) => f.includes('.tmp.'));
    assert.equal(tmpResidue.length, 0);

    // Pass 2 (Bot B): same file -> 0ms shared cache hit, zero extra API/OneBot calls
    const res2 = await transcribeIncomingVoice(
      { file: 'voice_abc123.amr' },
      {
        videoConfig: { asr: { apiKey: 'test-key-not-secret' } },
        voiceAsrConfig: { cacheDir },
        sendOneBot: mockSendOneBot,
        fetchImpl: mockFetchOk,
        ffmpegBin: null,
      }
    );
    assert.equal(res2.ok, true);
    assert.equal(res2.fromCache, true);
    assert.equal(res2.formatted, '[语音(语气: 开心/笑声)] 老大下班啦');
    assert.equal(getRecordCalls, 1);
    assert.equal(apiCalls, 1);

    // Pass 3: HTTP 500 fail-open gracefully returns { ok: false } without throwing
    const resErr = await transcribeIncomingVoice(
      { file: 'voice_fail_500.amr' },
      {
        videoConfig: { asr: { apiKey: 'test-key-not-secret' } },
        voiceAsrConfig: { cacheDir },
        sendOneBot: mockSendOneBot,
        fetchImpl: async () => ({ ok: false, status: 500, text: async () => 'server error' }),
        ffmpegBin: null,
      }
    );
    assert.equal(resErr.ok, false);
    assert.match(resErr.error || '', /HTTP 500/);

    // Static check: voice-asr.js reuses writeJsonAtomic from memory.js
    const src = fs.readFileSync(path.join(REPO_ROOT, 'src', 'voice-asr.js'), 'utf8');
    assert.match(src, /import\s*\{\s*writeJsonAtomic\s*\}\s*from\s*['"]\.\/memory\.js['"]/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('VoiceASR-4: long voice (>60s) splits into 2 chunks and preserves chunk 1 on chunk 2 timeout', async (t) => {
  const ffmpegBin = resolveFfmpegBin();
  if (!ffmpegBin) {
    t.skip('ffmpeg not available on local test runner');
    return;
  }

  const tmpDir = makeTmpDir('soul-voice-long-');
  const cacheDir = path.join(tmpDir, 'cache');
  const longWav = path.join(tmpDir, 'long_75s.mp3');
  try {
    // Generate a tiny 75-second silent MP3 via ffmpeg (<120KB, takes <0.3s)
    execFileSync(
      ffmpegBin,
      ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', '75', '-b:a', '16k', longWav],
      { timeout: 10000, windowsHide: true }
    );

    const seenChunks = [];
    const res = await transcribeIncomingVoice(
      { file: 'long_75s.mp3', path: longWav },
      {
        videoConfig: { asr: { apiKey: 'test-key' } },
        voiceAsrConfig: { cacheDir, segmentSec: 60, maxAudioSec: 120, perSegmentTimeoutMs: 5000, totalTimeoutMs: 12000 },
        ffmpegBin,
        transcribeChunkFn: async ({ chunkIndex, totalChunks }) => {
          seenChunks.push({ chunkIndex, totalChunks });
          if (chunkIndex === 0) {
            return { ok: true, rawText: '<|zh|><|NEUTRAL|><|Speech|>前半段说完了重点' };
          }
          return { ok: false, error: 'timeout' };
        },
      }
    );

    assert.equal(seenChunks.length, 2);
    assert.equal(seenChunks[0].totalChunks, 2);
    assert.equal(res.ok, true);
    assert.equal(res.partial, true);
    assert.match(res.text, /前半段说完了重点/);
    assert.match(res.text, /后半段转写超时未听完/);
    // Partial result must NOT poison the shared cache
    assert.equal(fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir).length : 0, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
