import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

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

test('RecallQuery-1: query_terms skips redundant unigrams, decompose_query keeps mixed short words but splits delimited terms', () => {
  const pyBin = findPythonBin();
  assert.ok(pyBin, 'Python runtime required for recall.py unit test');

  const pyCode = `
import sys, os, json, tempfile, sqlite3
sys.path.insert(0, ${JSON.stringify(path.join(REPO_ROOT, 'scripts'))})
import recall
import importlib.util

# 1. query_terms unit checks
assert recall.query_terms('猫猫') == ['猫猫'], recall.query_terms('猫猫')
assert recall.query_terms('麻辣烫') == ['麻辣', '辣烫'], recall.query_terms('麻辣烫')
assert recall.query_terms('猫') == ['猫'], recall.query_terms('猫')
assert recall.query_terms('B站') == ['B站'], recall.query_terms('B站')
assert recall.query_terms('C盘') == ['C盘'], recall.query_terms('C盘')
assert recall.query_terms('A股') == ['A股'], recall.query_terms('A股')
assert recall.query_terms('好好好') == ['好好'], recall.query_terms('好好好')

# 2. decompose_query unit checks (strict no-delimiter rule)
assert recall.decompose_query('B站') == ['B站'], recall.decompose_query('B站')
assert recall.decompose_query('C盘') == ['C盘'], recall.decompose_query('C盘')
assert recall.decompose_query('A股') == ['A股'], recall.decompose_query('A股')
assert recall.decompose_query('猫 狗') == ['猫', '狗'], recall.decompose_query('猫 狗')
assert recall.decompose_query('猫、狗') == ['猫', '狗'], recall.decompose_query('猫、狗')
assert recall.decompose_query('猫的狗') == ['猫', '狗'], recall.decompose_query('猫的狗')
assert recall.decompose_query('RVC模型') == ['RVC', '模型'], recall.decompose_query('RVC模型')

# 3. fts_eligible checks
assert recall.fts_eligible('猫猫') is True
assert recall.fts_eligible('B站') is True
assert recall.fts_eligible('C盘') is True
assert recall.fts_eligible('A股') is True
assert recall.fts_eligible('4060') is False
assert recall.fts_eligible('YouTube') is False
assert recall.fts_eligible('猫 狗') is False

# 4. End-to-end check on real SQLite DB (both msg_fts and diary_fts)
spec = importlib.util.spec_from_file_location('memdb', ${JSON.stringify(path.join(REPO_ROOT, 'scripts', 'memory-db.py'))})
memdb = importlib.util.module_from_spec(spec)
spec.loader.exec_module(memdb)

with tempfile.TemporaryDirectory() as td:
    db_path = os.path.join(td, 'memory.db')
    wcon = memdb.open_db(db_path)
    msgs = [
        ('m1', '今天猫猫去B站看了一个视频'),
        ('m2', '我电脑C盘空间快满了，买了RTX4060Ti显卡'),
        ('m3', '今天A股大涨，晚上吃麻辣烫'),
        ('m4', '家里养了一只猫和一只狗'),
        ('m5', 'about banana nothing related'),
    ]
    for idx, (mid, txt) in enumerate(msgs):
        memdb.ingest_msg(wcon, {
            'scope': 'private', 'who': 10001, 'message_id': mid,
            'text': txt, 'weight': 0.8, 'tier': 'core', 'ts': 1798800000 + idx * 60,
        })
    memdb.ingest_diary(wcon, {'day': '2027-01-02', 'content': '今天去B站刷视频顺便清理C盘，猫猫很开心'})
    wcon.close()

    rcon = recall.open_readonly_db(db_path)
    r_b = recall.execute_recall(rcon, {'keyword': 'B站', 'source': 'all', 'limit': 5})
    assert r_b['ok'] and r_b['returned'] == 1 and 'B站' in r_b['items'][0]['text'], r_b
    assert r_b.get('diaryHits', 0) == 1, r_b

    r_c = recall.execute_recall(rcon, {'keyword': 'C盘', 'source': 'diary', 'limit': 5})
    assert r_c['ok'] and r_c['returned'] == 1 and 'C盘' in r_c['items'][0]['text'], r_c

    r_a = recall.execute_recall(rcon, {'keyword': 'A股', 'source': 'chat', 'limit': 5})
    assert r_a['ok'] and r_a['returned'] == 1 and 'A股' in r_a['items'][0]['text'], r_a

    r_mm = recall.execute_recall(rcon, {'keyword': '猫猫', 'source': 'chat', 'limit': 5})
    assert r_mm['ok'] and r_mm['returned'] == 1 and '猫猫' in r_mm['items'][0]['text'], r_mm

    r_cg = recall.execute_recall(rcon, {'keyword': '猫 狗', 'source': 'chat', 'limit': 5})
    assert r_cg['ok'] and any('狗' in it['text'] for it in r_cg['items']), r_cg

    # Pure ASCII substring must still hit via LIKE
    r_gpu = recall.execute_recall(rcon, {'keyword': '4060', 'source': 'chat', 'limit': 5})
    assert r_gpu['ok'] and r_gpu['returned'] == 1 and 'RTX4060Ti' in r_gpu['items'][0]['text'], r_gpu

    rcon.close()

print('RECALL_QUERY_OK')
`;

  const res = spawnSync(pyBin, ['-c', pyCode], { encoding: 'utf8', timeout: 15000 });
  assert.equal(res.status, 0, `Python test failed: ${res.stderr || res.stdout}`);
  assert.match(res.stdout, /RECALL_QUERY_OK/);
});
