#!/usr/bin/env python3
"""固定口径的记忆库常驻检索压测脚本（用于周检基线复现与改前后回归对照）。

固定口径（不可随意改动，以保证跨周可比）：
  - 协议：真实 `scripts/recall.py --stdio` 子进程 JSON 行协议（含序列化/反序列化与管道往返）
  - 查询集：固定 23 词（19 组群聊高频/普通/英数/混合词 + 1 条日记 + 2 条短混合词 + 1 条空格双单字）
  - 预热：1 次 `ping` + 1 次预热查询（不计入热查统计；首条 `ping` 记为冷启耗时）
  - 轮次：热查连续 3 轮，每词取 3 轮中位数，再计算 23 词的 p50 / p95 / max
  - limit：固定 20

用法：
  python scripts/eval/bench-recall.py --db path/to/memory.db
  python scripts/eval/bench-recall.py --db path/to/memory.db --compare path/to/old_recall.py
"""
import argparse
import json
import os
import statistics
import subprocess
import sys
import time

DEFAULT_RECALL_SCRIPT = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    'recall.py',
)

FIXED_QUERIES = [
    ('麻辣烫', 'chat'),
    ('显卡', 'chat'),
    ('日记', 'chat'),
    ('唱歌', 'chat'),
    ('额度', 'chat'),
    ('周四', 'chat'),
    ('猫猫', 'chat'),
    ('火锅', 'chat'),
    ('快递', 'chat'),
    ('夜班', 'chat'),
    ('防抖', 'chat'),
    ('电音', 'chat'),
    ('香菜', 'chat'),
    ('饺子', 'chat'),
    ('待办', 'chat'),
    ('4060', 'chat'),
    ('B站', 'chat'),
    ('YouTube', 'chat'),
    ('新年', 'chat'),
    ('好累', 'diary'),
    ('C盘', 'chat'),
    ('A股', 'chat'),
    ('猫 狗', 'chat'),
]
FIXED_LIMIT = 20
FIXED_ROUNDS = 3


def pct(arr, q):
    s = sorted(arr)
    return s[min(len(s) - 1, int(len(s) * q))]


def item_sig(it):
    if it.get('kind') == 'diary':
        return (it.get('day'), it.get('chunk'), str(it.get('text') or '')[:40])
    return (it.get('day'), it.get('messageId') or '', str(it.get('text') or '')[:40])


def run_stdio_bench(script_path, db_path, py_bin=sys.executable):
    env = os.environ.copy()
    env['PYTHONIOENCODING'] = 'utf-8'
    env['RECALL_DB'] = os.path.abspath(db_path)

    t_spawn = time.perf_counter()
    proc = subprocess.Popen(
        [py_bin, script_path, '--stdio'],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding='utf-8',
        env=env,
    )
    req_id = 0

    def call(op, data):
        nonlocal req_id
        req_id += 1
        t0 = time.perf_counter()
        proc.stdin.write(json.dumps({'reqId': req_id, 'op': op, 'data': data}, ensure_ascii=False) + '\n')
        proc.stdin.flush()
        line = proc.stdout.readline()
        dt = (time.perf_counter() - t0) * 1000.0
        if not line:
            raise RuntimeError(f'{script_path} EOF on op={op}, stderr={proc.stderr.read()[:300]}')
        return json.loads(line), dt

    try:
        ping_res, _ = call('ping', {})
        cold_ms = (time.perf_counter() - t_spawn) * 1000.0
        # 固定 1 次预热查询
        call('recall', {'keyword': '测试', 'source': 'chat', 'limit': 5})

        per_query_ms = {kw: [] for kw, _ in FIXED_QUERIES}
        last_items = {}
        for _ in range(FIXED_ROUNDS):
            for kw, src in FIXED_QUERIES:
                res, dt = call('recall', {'keyword': kw, 'source': src, 'limit': FIXED_LIMIT})
                per_query_ms[kw].append(dt)
                last_items[kw] = [item_sig(x) for x in res.get('items', [])]

        ping_after, _ = call('ping', {})
    finally:
        try:
            proc.stdin.close()
        except Exception:
            pass
        proc.wait(timeout=5)

    medians = {kw: statistics.median(per_query_ms[kw]) for kw, _ in FIXED_QUERIES}
    all_meds = [medians[kw] for kw, _ in FIXED_QUERIES]
    return {
        'script': script_path,
        'coldSpawnPingMs': round(cold_ms, 2),
        'inTransactionAfter': ping_after.get('in_transaction'),
        'p50Ms': round(pct(all_meds, 0.5), 2),
        'p95Ms': round(pct(all_meds, 0.95), 2),
        'maxMs': round(max(all_meds), 2),
        'medians': medians,
        'items': last_items,
    }


def main():
    sys.stdout.reconfigure(encoding='utf-8')
    ap = argparse.ArgumentParser(description='固定 23 词常驻 --stdio 压测脚本')
    ap.add_argument('--db', required=True, help='state/memory.db 路径')
    ap.add_argument('--script', default=DEFAULT_RECALL_SCRIPT, help='待测 recall.py 路径')
    ap.add_argument('--compare', default='', help='可选：旧版 recall.py 路径，用于输出改前后重合度与位次分析')
    args = ap.parse_args()

    cur = run_stdio_bench(args.script, args.db)
    print(
        f"[BENCH --stdio | 23q x {FIXED_ROUNDS}r median | limit={FIXED_LIMIT}] "
        f"cold={cur['coldSpawnPingMs']}ms | p50={cur['p50Ms']}ms | p95={cur['p95Ms']}ms | max={cur['maxMs']}ms | "
        f"in_tx={cur['inTransactionAfter']}"
    )

    if not args.compare:
        for kw, src in FIXED_QUERIES:
            print(f"  {kw:10s} ({src:5s}): {cur['medians'][kw]:6.2f}ms  hits={len(cur['items'][kw])}")
        return

    old = run_stdio_bench(args.compare, args.db)
    print(
        f"[COMPARE OLD   | 23q x {FIXED_ROUNDS}r median | limit={FIXED_LIMIT}] "
        f"cold={old['coldSpawnPingMs']}ms | p50={old['p50Ms']}ms | p95={old['p95Ms']}ms | max={old['maxMs']}ms"
    )
    print(f"{'query':10s} {'src':5s} | {'old_ms':>7s} {'new_ms':>7s} | {'overlap(|AnB|/min)':>20s} | dropped_ranks(1-based)")
    print('-' * 84)
    non_mixed_ratios = []
    for kw, src in FIXED_QUERIES:
        ol = old['items'][kw]
        nl = cur['items'][kw]
        so, sn = set(ol), set(nl)
        denom = min(len(so), len(sn))
        ov = len(so & sn)
        ratio = (ov / denom) if denom > 0 else (1.0 if len(so) == len(sn) else 0.0)
        dropped_ranks = [idx + 1 for idx, sig in enumerate(ol) if sig not in sn]
        if kw not in ('B站', 'C盘', 'A股'):
            non_mixed_ratios.append(ratio)
        print(
            f"{kw:10s} {src:5s} | {old['medians'][kw]:7.2f} {cur['medians'][kw]:7.2f} | "
            f"{ov:2d}/{denom:<2d} ({ratio*100:5.1f}%) [{len(so)}->{len(sn)}] | {dropped_ranks}"
        )
    avg_ov = sum(non_mixed_ratios) / len(non_mixed_ratios) * 100.0
    print('-' * 84)
    print(f"Non-mixed 20q avg |A∩B|/min(|A|,|B|): {avg_ov:.1f}%")


if __name__ == '__main__':
    main()
