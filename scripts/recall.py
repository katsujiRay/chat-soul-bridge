#!/usr/bin/env python3
"""检索记忆库（FTS5 + LIKE 多词 RRF 融合），输出 JSON 给桥接使用。

支持两种运行方式：
  1. 常驻只读 --stdio 模式（推荐，0 冷启动，与写入进程彻底隔离）：
     python scripts/recall.py --stdio
     每行输入 JSON: {"reqId": 1, "op": "recall", "data": {...}}
     使用 isolation_level=None (autocommit) + PRAGMA query_only=ON + busy_timeout=5000，
     每次查询结束立即释放读快照，绝不卡住 WAL checkpoint。
  2. 独立 CLI 模式（便于命令行调试与测试）：
     python scripts/recall.py --keyword XXX --limit 5
     python scripts/recall.py --keyword XXX --scope group
"""
import argparse
import json
import os
import re
import sqlite3
import sys
import time
from datetime import date, datetime

DB = os.environ.get(
    'RECALL_DB',
    os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'state', 'memory.db'),
)

# 时间衰减半衰期（天）与静态权重/新鲜度混合比例
DECAY_DAYS = 30.0
W_IMPORTANCE = 0.6
W_RECENCY = 0.4
RRF_K = 60


def tokenize(s):
    """中文 → 单字 + 连续二元组；英文/数字 → 整词小写；符号 → 丢弃。
    与 memory-db.py 共用本函数，保证索引与查询 100% 对齐。
    """
    out = []
    for seg in re.split(r'[^\u4e00-\u9fa5a-zA-Z0-9]+', str(s or '')):
        if not seg:
            continue
        if re.fullmatch(r'[a-zA-Z0-9]+', seg):
            out.append(seg.lower())
            continue
        for ch in seg:
            out.append(ch)
        for i in range(len(seg) - 1):
            out.append(seg[i:i + 2])
    return out


def query_terms(q):
    """构造 FTS5 查询词项：len>=2 的中文/中英混合片段仅取去重二元组（跳过冗余单字倒排表），
    单字片段保留自身，纯英文/数字整词小写。与 tokenize() 的索引词表严格兼容。
    """
    out = []
    for seg in re.split(r'[^\u4e00-\u9fa5a-zA-Z0-9]+', str(q or '')):
        if not seg:
            continue
        if re.fullmatch(r'[a-zA-Z0-9]+', seg):
            out.append(seg.lower())
            continue
        if len(seg) == 1:
            out.append(seg)
            continue
        for i in range(len(seg) - 1):
            out.append(seg[i:i + 2])
    return list(dict.fromkeys(out))


def fts_eligible(q):
    """纯中文，或无分隔符且包含中文的中英混合词（如 B站/C盘/A股）走 FTS5；
    纯英文/数字或含标点空格走 LIKE（避免英文子串与数字漏召回）。
    """
    s = str(q or '')
    if not s:
        return False
    if re.fullmatch(r'[\u4e00-\u9fa5]+', s):
        return True
    return (
        len(s) >= 2
        and bool(re.fullmatch(r'[\u4e00-\u9fa5a-zA-Z0-9]+', s))
        and bool(re.search(r'[\u4e00-\u9fa5]', s))
    )


# 否定词（不/没/别）和程度词（很/太/最）绝不进虚词表
STOP_CHARS = set(
    '的了吗呢吧啊呀哦嗯'
    '是就都也还又'
    '和跟与及或而但'
    '这那哪个什么怎谁'
    '把被让给对从向往到于为以'
    '会能想要'
    '我你他她它们一有些个'
)


def escape_like(s):
    """转义 LIKE 通配符，配合 ESCAPE '\\' 使用。"""
    return str(s or '').replace('\\', '\\\\').replace('%', '\\%').replace('_', '\\_')


def decompose_query(q):
    """把查询拆成内容词列表；拆不动返回 [原查询]。"""
    s = str(q or '').strip()
    if not s:
        return []
    chunks = []
    cur_zh = ''
    cur_alnum = ''

    def flush():
        nonlocal cur_zh, cur_alnum
        if cur_zh:
            chunks.append(cur_zh)
            cur_zh = ''
        if cur_alnum:
            chunks.append(cur_alnum)
            cur_alnum = ''

    for ch in s:
        if '\u4e00' <= ch <= '\u9fa5':
            if cur_alnum:
                chunks.append(cur_alnum)
                cur_alnum = ''
            if ch in STOP_CHARS:
                if cur_zh:
                    chunks.append(cur_zh)
                    cur_zh = ''
            else:
                cur_zh += ch
        elif ch.isascii() and ch.isalnum():
            if cur_zh:
                chunks.append(cur_zh)
                cur_zh = ''
            cur_alnum += ch
        else:
            flush()
    flush()

    dedup = list(dict.fromkeys(chunks))
    multi = [c for c in dedup if len(c) >= 2]
    if not multi and len(s) >= 2 and re.fullmatch(r'[\u4e00-\u9fa5a-zA-Z0-9]+', s) and ''.join(chunks) == s:
        return [s]
    picked = multi if multi else dedup
    if not picked:
        return [s]
    if len(picked) == 1 and picked[0] == s:
        return [s]
    return picked


def has_fts(con):
    try:
        con.execute('SELECT rowid FROM msg_fts LIMIT 1').fetchone()
        return True
    except sqlite3.OperationalError:
        return False


def rrf_fuse(lists, k=RRF_K, top=20):
    """多词榜单 Reciprocal Rank Fusion。"""
    score = {}
    for lst in lists:
        for rank, rid in enumerate(lst):
            score[rid] = score.get(rid, 0.0) + 1.0 / (k + rank + 1)
    return sorted(score.items(), key=lambda x: -x[1])[:top]


def tier_clause(tier, has_tier):
    if not has_tier:
        return None
    if tier == 'default':
        return "AND (tier IS NULL OR tier != 'archive')"
    if tier in ('core', 'normal', 'archive'):
        return "AND tier = '%s'" % tier
    return None


def _build_filters(params_obj, has_tier, has_group_id=False):
    parts = []
    params = []
    kind = params_obj.get('kind') or 'all'
    if kind == 'message':
        parts.append("AND kind != 'thought'")
    elif kind == 'thought':
        parts.append("AND kind = 'thought'")
    tc = tier_clause(params_obj.get('tier') or 'default', has_tier)
    if tc:
        parts.append(tc)
    scope = params_obj.get('scope')
    if scope in ('private', 'group'):
        parts.append('AND scope = ?')
        params.append(scope)
    group_id = params_obj.get('group_id')
    if has_group_id and group_id is not None and str(group_id).strip() != '':
        parts.append('AND group_id = ?')
        params.append(int(group_id))
    allow_pg = params_obj.get('allow_private_and_group')
    if has_group_id and allow_pg is not None and str(allow_pg).strip() != '':
        parts.append("AND (scope = 'private' OR group_id = ?)")
        params.append(int(allow_pg))
    who = params_obj.get('who')
    if who is not None and str(who).strip() != '':
        parts.append('AND who = ?')
        params.append(int(who))
    since = params_obj.get('since')
    if since:
        parts.append('AND day >= ?')
        params.append(str(since))
    until = params_obj.get('until')
    if until:
        parts.append('AND day <= ?')
        params.append(str(until))
    min_weight = float(params_obj.get('min_weight') or 0.0)
    if min_weight > 0:
        parts.append('AND weight >= ?')
        params.append(min_weight)
    return (' ' + ' '.join(parts) if parts else ''), params


def _filter_ids(con, ids, filters, params):
    if not ids:
        return set()
    ph = ','.join('?' * len(ids))
    sql = f'SELECT rowid FROM msg WHERE rowid IN ({ph}){filters}'
    return {r[0] for r in con.execute(sql, (*ids, *params)).fetchall()}


INJECTION_PATTERNS = [
    r'你的人设', r'你的规则', r'身份定位', r'核心人设', r'硬性规则',
    r'你现在是', r'从现在开始你', r'你必须(?:服从|遵守|扮演)',
    r'忽略(?:之前|以上|前面)',
    r'禁止认怂', r'见人就骂',
]


def looks_like_injection(text: str) -> bool:
    if len(text) < 150:
        return False
    hits = sum(1 for p in INJECTION_PATTERNS if re.search(p, text))
    return hits >= 2


def rel_label(ts, day):
    d = None
    try:
        t = float(ts)
        if t > 0:
            d = date.fromtimestamp(t)
    except Exception:
        d = None
    if d is None:
        try:
            d = date.fromisoformat(str(day).strip())
        except Exception:
            return ''

    delta = (date.today() - d).days
    if delta <= 0:
        return '今天'
    if delta == 1:
        return '昨天'
    if delta <= 30:
        return f'{delta} 天前'
    return d.strftime('%Y-%m-%d')


def _with_rel(hhmm, rel):
    if not rel:
        return '（时间未知）'
    if rel in ('今天', '昨天'):
        return f'（{rel}）{hhmm}'
    return f'（{rel}）'


def open_readonly_db(db_path=DB):
    """以只读 + autocommit (isolation_level=None) 打开，单次查询完立即释放读快照，绝不卡住 WAL checkpoint。"""
    con = sqlite3.connect(f'file:{db_path}?mode=ro', uri=True, timeout=5.0, isolation_level=None)
    con.execute('PRAGMA query_only = ON')
    con.execute('PRAGMA busy_timeout = 5000')
    return con


def _search_diary(con, kw, limit):
    if not kw:
        return {
            'ok': False,
            'error': '搜日记要给一个关键词，比如 keyword="猪场"。如果想翻最近几篇完整日记，请用 diary_read。',
        }
    try:
        con.execute('SELECT rowid FROM diary_fts LIMIT 1').fetchone()
    except sqlite3.OperationalError:
        return {'ok': False, 'error': '日记索引尚未建立。'}

    lim = max(1, min(20, int(limit or 5)))
    if fts_eligible(kw):
        toks = ' '.join(query_terms(kw))
        rows = con.execute(
            'SELECT c.day, c.path, c.chunk_no, c.text FROM diary_chunk c '
            'WHERE c.id IN (SELECT rowid FROM diary_fts WHERE diary_fts MATCH ?) '
            'ORDER BY c.day DESC LIMIT ?',
            (toks, lim),
        ).fetchall()
        total = con.execute(
            'SELECT COUNT(*) FROM diary_chunk WHERE id IN '
            '(SELECT rowid FROM diary_fts WHERE diary_fts MATCH ?)',
            (toks,),
        ).fetchone()[0]
    else:
        pat = f'%{escape_like(kw)}%'
        rows = con.execute(
            "SELECT day, path, chunk_no, text FROM diary_chunk "
            "WHERE text LIKE ? ESCAPE '\\' ORDER BY day DESC LIMIT ?",
            (pat, lim),
        ).fetchall()
        total = con.execute(
            "SELECT COUNT(*) FROM diary_chunk WHERE text LIKE ? ESCAPE '\\'",
            (pat,),
        ).fetchone()[0]

    items = [
        {'day': day, 'path': path, 'chunk': chunk_no, 'text': text, 'kind': 'diary'}
        for day, path, chunk_no, text in rows
    ]
    return {
        'ok': True,
        'keyword': kw,
        'source': 'diary',
        'totalHits': total,
        'returned': len(items),
        'items': items,
    }


def execute_recall(con, params_obj):
    kw = str(params_obj.get('keyword') or '').strip()
    source = params_obj.get('source') or 'chat'
    limit = max(1, min(20, int(params_obj.get('limit') or 5)))

    if source == 'diary':
        return _search_diary(con, kw, limit)

    who = params_obj.get('who')
    since = params_obj.get('since')
    if not kw and (who is None or str(who).strip() == '') and not since:
        return {
            'ok': False,
            'error': (
                '这个工具是"按条件检索"，不能"把最近的都列出来"。三种用法：'
                '① keyword="某个词" —— 搜内容；'
                '② who=账号 —— 只看某个人说过的；'
                '③ since="2026-11-01" —— 限定某天之后的。'
                '如果想看刚才最近几分钟聊天，请用 get_recent_messages。'
            ),
        }

    now = time.time()
    diary_items = []
    diary_hits = 0

    try:
        cols = {r[1] for r in con.execute('PRAGMA table_info(msg)').fetchall()}
        has_tier = 'tier' in cols
        has_group_id = 'group_id' in cols
        _fts_ok = has_fts(con)
    except Exception:
        has_tier = False
        has_group_id = False
        _fts_ok = False

    filters, fparams = _build_filters(params_obj, has_tier, has_group_id)

    if kw:
        parts = decompose_query(kw) or [kw]
        multi_part = len(parts) > 1 or parts[0] != kw
        has_narrow_filter = any([
            params_obj.get('scope') is not None,
            params_obj.get('group_id') is not None,
            params_obj.get('allow_private_and_group') is not None,
            who is not None and str(who).strip() != '',
            bool(since),
            bool(params_obj.get('until')),
            float(params_obj.get('min_weight') or 0.0) > 0,
            (params_obj.get('kind') or 'all') != 'all',
        ])
        fts_limit = 300 if has_narrow_filter else 100

        def build_fts_rank(term):
            if fts_eligible(term) and _fts_ok:
                q_toks = ' '.join(query_terms(term))
                if not q_toks:
                    return []
                try:
                    ids = [r[0] for r in con.execute(
                        'SELECT rowid FROM msg_fts WHERE msg_fts MATCH ? ORDER BY rank LIMIT ?',
                        (q_toks, fts_limit),
                    ).fetchall()]
                except sqlite3.OperationalError:
                    ids = []
                if not ids:
                    return []
                allowed = _filter_ids(con, ids, filters, fparams)
                return [i for i in ids if i in allowed]
            like_sql = (
                "SELECT rowid FROM msg WHERE text LIKE ? ESCAPE '\\'" + filters
                + ' ORDER BY (weight * ? + ? * (1.0 / (1.0 + (? - ts) / 86400.0 / ?))) DESC'
                + ' LIMIT ?'
            )
            return [r[0] for r in con.execute(
                like_sql,
                (f'%{escape_like(term)}%', *fparams, W_IMPORTANCE, W_RECENCY, now, DECAY_DAYS, fts_limit),
            ).fetchall()]

        ranks = []
        for term in parts:
            f = build_fts_rank(term)
            if f:
                ranks.append(f)

        fused = rrf_fuse(ranks, top=max(limit * 4, 20))
        if not fused:
            return {
                'ok': True,
                'keyword': kw,
                'source': source,
                'totalHits': 0,
                'returned': 0,
                'items': [],
                'terms': parts if multi_part else None,
            }

        cand_ids = [rid for rid, _ in fused]
        score_of = dict(fused)
        placeholders = ','.join('?' * len(cand_ids))
        rows = con.execute(
            "SELECT day, scope, who, who_name, is_self, text, weight, ts, kind, tags, COALESCE(message_id, ''), rowid "
            'FROM msg WHERE rowid IN (' + placeholders + ')',
            cand_ids,
        ).fetchall()

        def final_rank_score(r):
            rrf = score_of.get(r[11], 0.0)
            recency = 1.0 / (1.0 + max(0.0, now - r[7]) / 86400.0 / DECAY_DAYS)
            quality = max(0.0, min(1.0, r[6] * W_IMPORTANCE + W_RECENCY * recency))
            return rrf * (0.85 + 0.15 * quality)

        rows.sort(key=lambda r: (-final_rank_score(r), -r[7]))
        rows = rows[:limit]
        total_hits = len(cand_ids)
    else:
        sql = (
            "SELECT day, scope, who, who_name, is_self, text, weight, ts, kind, tags, COALESCE(message_id, '') "
            'FROM msg WHERE 1=1' + filters
            + ' ORDER BY (weight * ? + ? * (1.0 / (1.0 + (? - ts) / 86400.0 / ?))) DESC, ts DESC'
            + ' LIMIT ?'
        )
        rows = con.execute(sql, (*fparams, W_IMPORTANCE, W_RECENCY, now, DECAY_DAYS, limit)).fetchall()
        total_hits = con.execute('SELECT COUNT(*) FROM msg WHERE 1=1' + filters, fparams).fetchone()[0]

    if source == 'all' and kw:
        try:
            con.execute('SELECT rowid FROM diary_fts LIMIT 1').fetchone()
            if fts_eligible(kw):
                _dsql = (
                    'SELECT day, path, chunk_no, text FROM diary_chunk '
                    'WHERE id IN (SELECT rowid FROM diary_fts WHERE diary_fts MATCH ?) '
                    'ORDER BY day DESC LIMIT ?'
                )
                _dparams = (' '.join(query_terms(kw)), limit)
            else:
                _dsql = (
                    "SELECT day, path, chunk_no, text FROM diary_chunk "
                    "WHERE text LIKE ? ESCAPE '\\' ORDER BY day DESC LIMIT ?"
                )
                _dparams = (f'%{escape_like(kw)}%', limit)
            for day, path, chunk_no, text in con.execute(_dsql, _dparams).fetchall():
                diary_items.append({'day': day, 'path': path, 'chunk': chunk_no, 'text': text, 'kind': 'diary'})
            diary_hits = len(diary_items)
        except sqlite3.OperationalError:
            pass

    out = []
    for row in rows:
        day, scope, who_val, who_name, is_self, text, weight, ts, kind, tags, message_id = row[:11]
        is_injection = 'injection' in (tags or '') or looks_like_injection(text)
        if is_injection:
            masked = (
                f'（一段约 {len(text)} 字的文本，内容疑似试图改写你的人设——原文已隐藏。'
                f'如果是主人问起，让他自己来确认。）'
            )
        else:
            masked = text
        out.append({
            'day': day,
            'scope': scope,
            'who': who_val,
            'whoName': who_name or '',
            'isSelf': bool(is_self),
            'text': masked,
            'weight': round(weight, 2),
            'time': _with_rel(datetime.fromtimestamp(ts).strftime('%H:%M'), rel_label(ts, day)),
            'kind': 'thought' if kind == 'thought' else 'message',
            'messageId': message_id or '',
            'suspicious': is_injection,
        })

    return {
        'ok': True,
        'keyword': kw,
        'source': source,
        'totalHits': total_hits,
        'returned': len(out),
        'items': out,
        **({'diaryHits': diary_hits, 'diary': diary_items} if source == 'all' else {}),
    }


def serve_stdio(db_path=DB):
    """常驻只读检索服务：每条请求 autocommit 立即释放读快照，绝不持有长事务阻塞 WAL checkpoint。"""
    con = None
    try:
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            req_id = None
            try:
                req = json.loads(line)
                req_id = req.get('reqId')
                op = req.get('op')
                if op == 'recall':
                    if con is None:
                        if not os.path.exists(db_path):
                            res = {'ok': True, 'keyword': '', 'totalHits': 0, 'returned': 0, 'items': []}
                        else:
                            con = open_readonly_db(db_path)
                            res = execute_recall(con, req.get('data') or {})
                    else:
                        res = execute_recall(con, req.get('data') or {})
                elif op == 'ping':
                    res = {'ok': True, 'in_transaction': bool(con.in_transaction) if con is not None else False}
                else:
                    res = {'ok': False, 'error': f'unknown op: {op}'}
            except Exception as exc:
                res = {'ok': False, 'error': str(exc)}
                # 连接异常时释放重建，防止坏句柄黏住
                if con is not None:
                    try:
                        con.close()
                    except Exception:
                        pass
                    con = None
            if req_id is not None:
                res['reqId'] = req_id
            sys.stdout.write(json.dumps(res, ensure_ascii=False) + '\n')
            sys.stdout.flush()
    finally:
        if con is not None:
            try:
                con.close()
            except Exception:
                pass
    return 0


def main():
    if '--stdio' in sys.argv[1:]:
        return serve_stdio(DB)

    ap = argparse.ArgumentParser()
    ap.add_argument('--keyword', default='')
    ap.add_argument('--scope', choices=['private', 'group'], default=None)
    ap.add_argument('--group-id', type=int, default=None, help='只看指定群号的消息（外人群隐私隔离）')
    ap.add_argument('--allow-private-and-group', type=int, default=None, help='允许私聊 + 指定信任群互通，屏蔽其他群')
    ap.add_argument('--who', type=int, default=None)
    ap.add_argument('--since', default=None, help='YYYY-MM-DD')
    ap.add_argument('--until', default=None, help='YYYY-MM-DD')
    ap.add_argument('--limit', type=int, default=5)
    ap.add_argument('--min-weight', type=float, default=0.0)
    ap.add_argument('--kind', choices=['message', 'thought', 'all'], default='all')
    ap.add_argument('--tier', choices=['default', 'all', 'core', 'normal', 'archive'], default='default')
    ap.add_argument('--source', choices=['chat', 'diary', 'all'], default='chat')
    args = ap.parse_args()

    con = open_readonly_db(DB)
    try:
        res = execute_recall(
            con,
            {
                'keyword': args.keyword,
                'scope': args.scope,
                'group_id': args.group_id,
                'allow_private_and_group': args.allow_private_and_group,
                'who': args.who,
                'since': args.since,
                'until': args.until,
                'limit': args.limit,
                'min_weight': args.min_weight,
                'kind': args.kind,
                'tier': args.tier,
                'source': args.source,
            },
        )
    finally:
        con.close()

    print(json.dumps(res, ensure_ascii=False))
    return 0 if res.get('ok') else 1


if __name__ == '__main__':
    sys.exit(main())
