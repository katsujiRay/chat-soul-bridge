"""
Autonomous RVC Singing Pipeline Worker (scripts/sing_pipeline.py)

Pipeline:
  1. Resolve song source (YouTube / Bilibili UPOS / local library via configurable priority)
  2. Auto-locate chorus window (unless --start specified) + extract padded candidate clip
  3. Tier-1 Vocal/Instrumental separation via UVR-MDX-NET-Voc_FT.onnx (cached per song+segment+model fp)
  4. Snap cut start/end to natural vocal phrase silence valleys + preserve 0.30s lead-in breath
  5. Optional Tier-2 Karaoke separation via UVR_MDXNET_KARA_2.onnx (lead vs backing; ~10x cleaner than 1-stage)
  6. Optional De-Reverb (default OFF; only enable stronger models after verifying >= 6 dB inter-phrase pause decay; fail-open)
  7. Unified RMVPE full-clip voiced-median F0 auto-pitch estimation (with manual --pitch override)
  8. Applio RVC inference (RMVPE + ContentVec + RefineGAN 32k / HiFi-GAN, protect=0.33, clean_audio=False)
  9. Pre-polish dry envelope cross-correlation drift alignment (+-250ms)
 10. Real-time uncached Pedalboard studio polish (fail-open, fixed order):
       Highpass(90Hz) -> LowShelf(240Hz, role-configurable 0~+1.5dB) -> Peak(4200Hz, -1.5dB, Q=1.4; NO 7200Hz cut)
       -> Compressor(-18dB, 2.2:1, attack=15ms, release=120ms)
       -> Reverb(room=0.22, damp=0.48, wet=0.09 fast / 0.15 ballad, auto-detected or explicit --polish-genre)
       -> Limiter(-1.0dB)
     Note: 32k RefineGAN (16kHz Nyquist) sounds clean and balanced in full arrangements, while pure acapella
     or sparse arrangements may exhibit less 12-15kHz high-frequency airiness.
 11. Post-EQ active-RMS loudness matching + studio mix + smooth fade-in/out + 128k stereo MP3
"""
import argparse
import hashlib
import http.cookiejar
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import numpy as np
import soundfile as sf

BV_RE = re.compile(r"(BV[0-9A-Za-z]{10})")
YT_URL_RE = re.compile(r"(?:https?://)?(?:www\.|m\.|music\.)?(?:youtube\.com/(?:watch\?[^\s]*v=|shorts/|embed/)|youtu\.be/)([0-9A-Za-z_-]{11})", re.I)
URL_RE = re.compile(r"https?://\S+", re.I)
AUDIO_EXTS = (".wav", ".mp3", ".m4a", ".flac", ".ogg", ".opus")


def log(msg: str):
    print(f"[sing-worker] {msg}", file=sys.stderr, flush=True)


def run_ffmpeg(ffmpeg_exe: str, args: list[str]):
    cmd = [ffmpeg_exe, "-y", "-loglevel", "error", *args]
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        raise RuntimeError(f"ffmpeg failed ({res.returncode}): {res.stderr.strip()[:300]}")


def rms_val(x: np.ndarray) -> float:
    return float(np.sqrt(np.mean(x * x) + 1e-12))


def active_rms_val(x: np.ndarray, sr: int) -> float:
    """Compute active-frame RMS (above -18.4 dB of 95th percentile) so silence/reverb tails don't skew mix gain."""
    mono = x.mean(axis=1) if x.ndim == 2 else x
    env = compute_rms_envelope(mono, sr, hop_sec=0.02)
    if len(env) == 0:
        return rms_val(x)
    pk = float(np.percentile(env, 95)) + 1e-6
    mask = env >= pk * 0.12
    if int(np.sum(mask)) >= 5:
        return float(np.sqrt(np.mean(env[mask] ** 2) + 1e-12))
    return rms_val(x)


def classify_track_genre(inst_audio: np.ndarray, sr: int) -> tuple[str, dict]:
    """
    Transparent, deterministic fast-vs-ballad accompaniment classifier (~0.1s):
      - Resamples instrumental bed to 16 kHz mono and computes spectral-flux onset strength (librosa)
      - Ballads (e.g. Xiyan, Shadolisi): mean_oenv ~0.55-0.60, p90_oenv ~1.1-1.5
      - Fast/percussive/DJ tracks (e.g. Growl, Pipaqu): mean_oenv ~1.15-1.30, p90_oenv ~3.4-4.3
      - Classifies as 'fast' if p90_oenv >= 2.2 or mean_oenv >= 0.90, else 'ballad'.
    Can always be explicitly overridden via --polish-genre fast|ballad or --polish-reverb-wet.
    """
    mono = inst_audio.mean(axis=1) if inst_audio.ndim == 2 else inst_audio
    if len(mono) < sr // 2:
        return "ballad", {"p90_oenv": 0.0, "mean_oenv": 0.0, "rule": "short_fallback"}
    try:
        import librosa

        m16 = librosa.resample(mono.astype(np.float32), orig_sr=sr, target_sr=16000) if sr != 16000 else mono.astype(np.float32)
        oenv = librosa.onset.onset_strength(y=m16, sr=16000, hop_length=256)
        mean_oenv = float(np.mean(oenv))
        p90_oenv = float(np.percentile(oenv, 90))
        is_fast = (p90_oenv >= 2.2) or (mean_oenv >= 0.90)
        genre = "fast" if is_fast else "ballad"
        return genre, {
            "p90_oenv": round(p90_oenv, 2),
            "mean_oenv": round(mean_oenv, 2),
            "rule": "spectral_flux_oenv",
        }
    except Exception:
        # Fallback if librosa unavailable
        env = compute_rms_envelope(mono, sr, hop_sec=0.02)
        p95 = float(np.percentile(env, 95)) + 1e-6
        flux = np.maximum(0.0, np.diff(env))
        sharp = float(np.sum(flux >= p95 * 0.22)) / max(0.5, len(mono) / float(sr))
        genre = "fast" if sharp >= 2.2 else "ballad"
        return genre, {"sharp_onsets_per_sec": round(sharp, 2), "rule": "rms_flux_fallback"}


def apply_studio_polish(
    rvc_stereo: np.ndarray,
    sr: int,
    *,
    enabled: bool = True,
    low_shelf_db: float = 0.0,
    reverb_wet: float = 0.12,
    warnings: list[str] | None = None,
) -> tuple[np.ndarray, dict]:
    """
    Real-time uncached Pedalboard studio vocal polish chain (fail-open, fixed DSP order):
      1. HighpassFilter(90 Hz)
      2. LowShelfFilter(240 Hz, gain_db=low_shelf_db, Q=0.707)  [0~+0.5 dB girl/young; +1.0~+1.5 dB mature/male]
      3. PeakFilter(4200 Hz, -1.5 dB, Q=1.4)                    [NO 7200 Hz cut to protect 32k brightness]
      4. Compressor(-18 dB, ratio=2.2, attack=15 ms, release=120 ms)
      5. Reverb(room_size=0.22, damping=0.48, wet_level=reverb_wet, dry_level=1.0 - reverb_wet*0.45, width=0.80)
      6. Limiter(-1.0 dB, release=60 ms)
    """
    meta = {
        "enabled": bool(enabled),
        "engine": "bypass",
        "low_shelf_db": round(float(low_shelf_db), 2),
        "reverb_wet": round(float(reverb_wet), 3),
    }
    if not enabled:
        return rvc_stereo.astype(np.float32, copy=False), meta

    try:
        from pedalboard import (
            Compressor,
            HighpassFilter,
            Limiter,
            LowShelfFilter,
            PeakFilter,
            Pedalboard,
            Reverb,
        )

        wet = max(0.0, min(0.35, float(reverb_wet)))
        ls_db = max(-3.0, min(3.0, float(low_shelf_db)))
        plugins = [HighpassFilter(cutoff_frequency_hz=90.0)]
        if abs(ls_db) >= 0.05:
            plugins.append(LowShelfFilter(cutoff_frequency_hz=240.0, gain_db=ls_db, q=0.707))
        plugins.extend(
            [
                PeakFilter(cutoff_frequency_hz=4200.0, gain_db=-1.5, q=1.4),
                Compressor(threshold_db=-18.0, ratio=2.2, attack_ms=15.0, release_ms=120.0),
                Reverb(
                    room_size=0.22,
                    damping=0.48,
                    wet_level=wet,
                    dry_level=max(0.75, 1.0 - wet * 0.45),
                    width=0.80,
                ),
                Limiter(threshold_db=-1.0, release_ms=60.0),
            ]
        )
        board = Pedalboard(plugins)
        # pedalboard expects (channels, samples) float32
        x = np.ascontiguousarray(rvc_stereo.T, dtype=np.float32)
        y = board(x, sr)
        out = np.ascontiguousarray(y.T, dtype=np.float32)
        meta["engine"] = "pedalboard"
        meta["chain"] = (
            f"HP(90Hz)->LowShelf(240Hz,{ls_db:+.1f}dB)->Peak(4200Hz,-1.5dB,Q1.4)"
            f"->Comp(-18dB,2.2:1)->Reverb(room=0.22,damp=0.48,wet={wet:.2f})->Limiter(-1dB)"
        )
        return out, meta
    except Exception as exc:
        msg = f"Pedalboard polish fail-open (bypassed): {exc}"
        log(msg)
        if warnings is not None:
            warnings.append(msg)
        meta["engine"] = "fail_open_bypass"
        return rvc_stereo.astype(np.float32, copy=False), meta


def compute_rms_envelope(mono: np.ndarray, sr: int, hop_sec: float = 0.01) -> np.ndarray:
    hop = max(1, int(round(sr * hop_sec)))
    n_blocks = len(mono) // hop
    if n_blocks <= 0:
        return np.array([rms_val(mono)], dtype=np.float32)
    blocks = mono[: n_blocks * hop].reshape(n_blocks, hop)
    return np.sqrt(np.mean(blocks * blocks, axis=1) + 1e-12).astype(np.float32)


def find_local_library_song(query: str, cache_dir: Path) -> tuple[Path | None, str]:
    lib_dir = cache_dir / "library"
    if not lib_dir.is_dir():
        return None, ""
    q = query.strip()
    # Direct path check
    if os.path.isfile(q) and Path(q).suffix.lower() in AUDIO_EXTS:
        p = Path(q)
        return p, p.stem
    q_low = q.lower()
    best = None
    for f in sorted(lib_dir.iterdir()):
        if not f.is_file() or f.suffix.lower() not in AUDIO_EXTS:
            continue
        stem_low = f.stem.lower()
        if stem_low == q_low:
            return f, f.stem
        if q_low in stem_low or stem_low in q_low:
            if best is None or len(f.stem) < len(best.stem):
                best = f
    if best is not None:
        return best, best.stem
    return None, ""


def parse_bili_duration(raw) -> float:
    if isinstance(raw, (int, float)):
        return float(raw)
    s = str(raw or "").strip()
    if not s:
        return 0.0
    parts = s.split(":")
    try:
        if len(parts) == 2:
            return int(parts[0]) * 60 + float(parts[1])
        if len(parts) == 3:
            return int(parts[0]) * 3600 + int(parts[1]) * 60 + float(parts[2])
        return float(s)
    except Exception:
        return 0.0


def fetch_bilibili_session(cookies_file: str = ""):
    """
    Create a direct (no-proxy) requests.Session for Bilibili:
      1. Bypasses local HTTP/SOCKS proxy (trust_env=False) so domestic Bilibili API/CDN never stalls behind a foreign proxy.
      2. If cookies_file exists (Netscape cookies.txt or raw Cookie header line), load it first.
      3. Always top up missing buvid3/buvid4 from Bilibili anonymous SPI endpoint so search avoids HTTP 412.
    Returns (session, cookie_header_str, netscape_cookiefile_or_empty).
    """
    import requests

    s = requests.Session()
    s.trust_env = False
    s.headers.update(
        {
            "User-Agent": (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
            ),
            "Referer": "https://www.bilibili.com/",
            "Origin": "https://www.bilibili.com",
            "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
        }
    )

    netscape_path = ""
    raw_cookie_pairs = {}
    cf = Path(cookies_file).expanduser() if cookies_file else None
    if cf and cf.is_file() and cf.stat().st_size > 10:
        try:
            jar = http.cookiejar.MozillaCookieJar(str(cf))
            jar.load(ignore_discard=True, ignore_expires=True)
            for c in jar:
                s.cookies.set(c.name, c.value, domain=c.domain or ".bilibili.com", path=c.path or "/")
                raw_cookie_pairs[c.name] = c.value
            if raw_cookie_pairs:
                netscape_path = str(cf)
                log(f"Loaded Bilibili Netscape cookies file ({len(raw_cookie_pairs)} keys)")
        except Exception:
            # Fallback: allow a plain single-line `SESSDATA=...; buvid3=...` header file
            try:
                txt = cf.read_text(encoding="utf-8").strip().splitlines()[0].strip()
                txt = re.sub(r"^cookie\s*:\s*", "", txt, flags=re.I)
                for part in txt.split(";"):
                    if "=" in part:
                        k, v = part.split("=", 1)
                        k, v = k.strip(), v.strip()
                        if k and v:
                            s.cookies.set(k, v, domain=".bilibili.com")
                            raw_cookie_pairs[k] = v
                if raw_cookie_pairs:
                    log(f"Loaded Bilibili raw Cookie header file ({len(raw_cookie_pairs)} keys)")
            except Exception as exc:
                log(f"Bilibili cookies file parse warning (falling back to anonymous SPI): {exc}")

    # Top up buvid3/buvid4 via anonymous SPI if not already provided
    if "buvid3" not in raw_cookie_pairs:
        try:
            r0 = s.get("https://api.bilibili.com/x/frontend/finger/spi", timeout=10)
            if r0.status_code == 200:
                data = r0.json().get("data") or {}
                b3 = str(data.get("b_3") or "")
                b4 = str(data.get("b_4") or "")
                if b3:
                    s.cookies.set("buvid3", b3, domain=".bilibili.com")
                    raw_cookie_pairs["buvid3"] = b3
                if b4 and "buvid4" not in raw_cookie_pairs:
                    s.cookies.set("buvid4", b4, domain=".bilibili.com")
                    raw_cookie_pairs["buvid4"] = b4
        except Exception as exc:
            log(f"Bilibili SPI cookie fetch warning: {exc}")

    cookie_header = "; ".join(f"{k}={v}" for k, v in raw_cookie_pairs.items())
    return s, cookie_header, netscape_path


def search_bilibili_song(query: str, session) -> tuple[str, str, str]:
    """Search Bilibili video API with buvid3 cookie (avoids yt-dlp bilisearch HTTP 412)."""
    clean_q = re.sub(r"[《》「」『』【】\"']", " ", query).strip()
    search_terms = [f"{clean_q} 原唱", clean_q]
    items = []
    last_err = ""

    for kw in search_terms:
        try:
            r = session.get(
                "https://api.bilibili.com/x/web-interface/search/type",
                params={"search_type": "video", "keyword": kw, "page": 1},
                timeout=12,
            )
            if r.status_code != 200:
                last_err = f"HTTP {r.status_code}"
                continue
            j = r.json()
            if j.get("code") != 0:
                last_err = f"Bilibili API code={j.get('code')} msg={j.get('message')}"
                continue
            res = (j.get("data") or {}).get("result") or []
            if res:
                items = [x for x in res if isinstance(x, dict) and x.get("bvid")]
                if items:
                    break
        except Exception as exc:
            last_err = str(exc)

    if not items:
        raise RuntimeError(f"未在 B 站搜到歌曲「{query}」({last_err or '无结果'})")

    tag_re = re.compile(r"<[^>]+>")
    q_tokens = [t.lower() for t in re.split(r"\s+", clean_q) if len(t) >= 1]

    def score_item(it: dict) -> float:
        dur = parse_bili_duration(it.get("duration"))
        title = tag_re.sub("", str(it.get("title") or "")).strip()
        title_low = title.lower()
        sc = 0.0
        if 90 <= dur <= 420:
            sc += 55.0
        elif 50 <= dur <= 600:
            sc += 25.0
        else:
            sc -= 45.0
        # Reward title matching the user's song keywords
        for tok in q_tokens:
            if tok in title_low:
                sc += 18.0
        if any(k in title for k in ("原唱", "官方", "Official", "Official Music Video", "MV", "完整版", "主题曲", "纯享", "高音质", "Hi-Res", "无损")):
            sc += 18.0
        if any(
            k in title
            for k in (
                "合集", "串烧", "1小时", "循环", "教学", "钢琴", "纯音乐", "伴奏", "翻唱教学",
                "鬼畜", "伴奏版", "卡拉OK", "AI翻唱", "AI MV", "AI音乐", "大忽悠", "恶搞",
                "整活", "二创", "赵本山", "雷军", "丁真", "唢呐", "DJ版", "蹦野迪", "填词",
            )
        ):
            sc -= 60.0
        if "翻唱" in title and "原唱" not in title:
            sc -= 25.0
        views = float(it.get("play") or 0)
        if views > 0:
            sc += min(22.0, float(np.log10(views + 1.0)) * 3.2)
        return sc

    items.sort(key=score_item, reverse=True)
    pick = items[0]
    bvid = str(pick.get("bvid") or "").strip()
    title = tag_re.sub("", str(pick.get("title") or query)).strip()
    url = f"https://www.bilibili.com/video/{bvid}"
    log(f"Bilibili search matched: {bvid} ({pick.get('duration')}, play={pick.get('play')}) -> {title}")
    return bvid, title, url


def search_youtube_song(query: str) -> tuple[str, str, str]:
    """
    Search YouTube for official studio audio via yt-dlp flat search (fast, no cookies needed).
    Prefers '- Topic' / Official Audio / Official MV and filters out 1h loops, nightcore, karaoke, and parodies.
    """
    import yt_dlp

    clean_q = re.sub(r"[《》「」『』【】\"']", " ", query).strip()
    q_low = clean_q.lower()
    wants_live = any(k in q_low for k in ("live", "现场", "演唱会", "concert"))
    wants_cover = any(k in q_low for k in ("翻唱", "cover", "女版", "男版", "ai"))
    wants_dj = any(k in q_low for k in ("dj", "remix", "sped up", "1.15x", "1.2x", "nightcore"))

    search_queries = [f"ytsearch8:{clean_q} official audio", f"ytsearch8:{clean_q}"]
    entries = []
    last_err = ""

    flat_opts = {
        "quiet": True,
        "no_warnings": True,
        "extract_flat": "in_playlist",
        "noplaylist": True,
        "socket_timeout": 12,
    }
    for sq in search_queries:
        try:
            with yt_dlp.YoutubeDL(flat_opts) as ydl:
                info = ydl.extract_info(sq, download=False)
            cand = [e for e in ((info or {}).get("entries") or []) if isinstance(e, dict) and e.get("id")]
            if cand:
                entries = cand
                break
        except Exception as exc:
            last_err = str(exc)

    if not entries:
        raise RuntimeError(f"未在 YouTube 搜到歌曲「{query}」({last_err or '无结果'})")

    q_tokens = [t.lower() for t in re.split(r"\s+", clean_q) if len(t) >= 1]

    def score_yt(it: dict) -> float:
        dur = float(it.get("duration") or 0)
        title = str(it.get("title") or "").strip()
        channel = str(it.get("channel") or it.get("uploader") or "").strip()
        t_low = title.lower()
        c_low = channel.lower()
        sc = 0.0

        if 90 <= dur <= 420:
            sc += 55.0
        elif 50 <= dur <= 600:
            sc += 25.0
        elif dur > 0:
            sc -= 50.0

        for tok in q_tokens:
            if tok in t_low or tok in c_low:
                sc += 18.0

        if channel.endswith("- Topic") or " - topic" in c_low:
            sc += 34.0
        if any(k in t_low for k in ("official audio", "official music video", "official mv", "official video", "原唱", "完整版", "主题曲", "纯享", "高音质", "hi-res", "无损")):
            sc += 20.0
        if any(k in c_low for k in ("vevo", "official", "records", "music", "entertainment")):
            sc += 10.0

        bad_always = (
            "1 hour", "10 hour", "1小时", "循环", "合集", "串烧", "medley",
            "karaoke", "卡拉ok", "instrumental", "伴奏", "纯音乐", "off vocal",
            "piano", "钢琴", "guitar", "吉他", "tutorial", "教学", "reaction",
            "8d audio", "slowed", "reverb", "bass boosted", "鬼畜", "恶搞", "整活",
        )
        if any(k in t_low for k in bad_always):
            sc -= 65.0
        if not wants_dj and any(k in t_low for k in ("dj", "remix", "sped up", "nightcore", "mashup")):
            sc -= 55.0
        if not wants_live and any(k in t_low for k in ("live", "concert", "现场", "演唱会", "fancam")):
            sc -= 24.0
        if not wants_cover and any(k in t_low for k in ("cover", "翻唱", "ai cover", "ai翻唱")):
            sc -= 30.0

        views = float(it.get("view_count") or 0)
        if views > 0:
            sc += min(20.0, float(np.log10(views + 1.0)) * 2.8)
        return sc

    entries.sort(key=score_yt, reverse=True)
    pick = entries[0]
    vid = str(pick.get("id") or "").strip()
    title = str(pick.get("title") or query).strip()
    url = f"https://www.youtube.com/watch?v={vid}"
    log(
        f"YouTube search matched: {vid} (dur={pick.get('duration')}s, ch={pick.get('channel') or pick.get('uploader')}) -> {title}"
    )
    return f"yt_{vid}", title, url


def _score_bili_cdn_url(u: str) -> tuple[int, str]:
    """Rank Bilibili CDN URLs so official UPOS mirrors always win over flaky PCDN (mcdn/szbdyd)."""
    low = str(u or "").lower()
    if any(bad in low for bad in ("mcdn.bilivideo", "szbdyd.com", "pcdn")):
        return (3, low)
    if "upos-sz-mirror" in low or "upos-hz-mirror" in low:
        return (0, low)
    if "upos-" in low or "bilivideo.com" in low or "bilivideo.cn" in low:
        return (1, low)
    return (2, low)


def download_bilibili_audio_direct(bvid: str, session, dst_path: Path) -> tuple[str, Path]:
    """
    Download Bilibili DASH audio directly via Bilibili playurl API,
    strictly preferring official UPOS CDN mirrors over flaky mcdn/PCDN nodes (and bypassing foreign proxy).
    Returns (title, downloaded_audio_path).
    """
    vr = session.get(
        "https://api.bilibili.com/x/web-interface/view",
        params={"bvid": bvid},
        timeout=10,
    )
    vr.raise_for_status()
    vj = vr.json()
    if vj.get("code") != 0:
        raise RuntimeError(f"Bilibili view API error: {vj.get('code')} {vj.get('message')}")
    vdata = vj.get("data") or {}
    cid = vdata.get("cid")
    title = str(vdata.get("title") or bvid).strip()
    if not cid:
        raise RuntimeError(f"Bilibili view API missing cid for {bvid}")

    pr = session.get(
        "https://api.bilibili.com/x/player/playurl",
        params={"bvid": bvid, "cid": cid, "fnval": 16, "qn": 80, "fourk": 1},
        timeout=10,
    )
    pr.raise_for_status()
    pj = pr.json()
    if pj.get("code") != 0:
        raise RuntimeError(f"Bilibili playurl API error: {pj.get('code')} {pj.get('message')}")
    dash = ((pj.get("data") or {}).get("dash") or {})
    audio_tracks = [a for a in (dash.get("audio") or []) if isinstance(a, dict)]
    if not audio_tracks:
        raise RuntimeError(f"Bilibili playurl returned no DASH audio tracks for {bvid}")

    # Sort audio tracks by highest bandwidth/quality first (e.g. 30280 > 30232 > 30216)
    audio_tracks.sort(key=lambda a: (int(a.get("bandwidth") or 0), int(a.get("id") or 0)), reverse=True)

    cand_urls = []
    seen = set()
    for tr in audio_tracks:
        urls = []
        for k in ("baseUrl", "base_url"):
            if tr.get(k):
                urls.append(str(tr[k]))
        for k in ("backupUrl", "backup_url"):
            bu = tr.get(k)
            if isinstance(bu, list):
                urls.extend(str(x) for x in bu if x)
        for u in urls:
            if u and u not in seen:
                seen.add(u)
                cand_urls.append(u)

    cand_urls.sort(key=_score_bili_cdn_url)
    if not cand_urls:
        raise RuntimeError(f"No downloadable Bilibili audio URLs for {bvid}")

    last_err = ""
    for idx, u in enumerate(cand_urls[:8]):
        host = re.sub(r"^https?://([^/]+).*$", r"\1", u)
        tier = _score_bili_cdn_url(u)[0]
        try:
            log(f"Bilibili direct CDN attempt #{idx + 1} (tier={tier}, host={host}) ...")
            with session.get(u, stream=True, timeout=(8, 15)) as resp:
                if resp.status_code not in (200, 206):
                    last_err = f"HTTP {resp.status_code} ({host})"
                    continue
                total = 0
                with open(dst_path, "wb") as f:
                    for chunk in resp.iter_content(chunk_size=131072):
                        if chunk:
                            f.write(chunk)
                            total += len(chunk)
                if total > 10000:
                    log(f"Bilibili direct download OK: {total / 1024:.1f} KiB via {host}")
                    return title, dst_path
                last_err = f"file too small ({total}B) from {host}"
        except Exception as exc:
            last_err = f"{host}: {exc}"
            try:
                dst_path.unlink(missing_ok=True)
            except Exception:
                pass

    raise RuntimeError(f"Bilibili direct UPOS download failed ({last_err})")


def _download_with_ytdlp(
    url: str,
    src_dir: Path,
    ffmpeg_exe: str,
    raw_wav: Path,
    *,
    http_headers: dict | None = None,
    netscape_cookiefile: str = "",
    bypass_proxy: bool = False,
) -> str:
    """Download pure bestaudio stream via yt-dlp and decode to 44.1kHz stereo WAV."""
    import yt_dlp

    tmp_tpl = str(src_dir / "dl.%(ext)s")
    dl_opts = {
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "format": "bestaudio[ext=m4a]/bestaudio/best",
        "outtmpl": tmp_tpl,
        "socket_timeout": 20,
        "retries": 2,
        "fragment_retries": 2,
    }
    if http_headers:
        dl_opts["http_headers"] = http_headers
    if netscape_cookiefile:
        dl_opts["cookiefile"] = netscape_cookiefile
    if bypass_proxy:
        dl_opts["proxy"] = ""

    fetched_title = ""
    with yt_dlp.YoutubeDL(dl_opts) as ydl:
        info = ydl.extract_info(url, download=True)
        if isinstance(info, dict) and info.get("title"):
            fetched_title = str(info["title"]).strip()

    dl_files = [
        f
        for f in sorted(src_dir.glob("dl.*"), key=lambda p: p.stat().st_mtime, reverse=True)
        if f.is_file() and f.stat().st_size > 1000 and not f.name.endswith(".part")
    ]
    if not dl_files:
        raise RuntimeError(f"yt-dlp 下载完成但未生成有效音频文件: {url}")

    run_ffmpeg(ffmpeg_exe, ["-i", str(dl_files[0]), "-ar", "44100", "-ac", "2", "-c:a", "pcm_s16le", str(raw_wav)])
    for f in src_dir.glob("dl.*"):
        try:
            f.unlink(missing_ok=True)
        except Exception:
            pass
    return fetched_title


def _finalize_cached_source(src_id: str, title: str, url: str, cache_dir: Path) -> tuple[Path, Path, bool, str]:
    src_dir = cache_dir / "sources" / src_id
    raw_wav = src_dir / "raw.wav"
    meta_path = src_dir / "source_meta.json"
    if raw_wav.exists() and raw_wav.stat().st_size > 10000:
        if meta_path.exists():
            try:
                m = json.loads(meta_path.read_text(encoding="utf-8"))
                title = m.get("title") or title
            except Exception:
                pass
        log(f"Reusing cached source {src_id}: {title}")
        return src_dir, raw_wav, True, title
    src_dir.mkdir(parents=True, exist_ok=True)
    return src_dir, raw_wav, False, title


def _resolve_local_source(query: str, cache_dir: Path, ffmpeg_exe: str) -> tuple[str, str, Path] | None:
    q_clean = re.sub(r"^local\s*[:：]\s*", "", query.strip(), flags=re.I)
    local_path, local_title = find_local_library_song(q_clean, cache_dir)
    if local_path is None:
        return None
    h = hashlib.sha1(f"local:{local_path.name}:{local_path.stat().st_size}".encode("utf-8")).hexdigest()[:12]
    src_id = f"local_{h}"
    src_dir = cache_dir / "sources" / src_id
    src_dir.mkdir(parents=True, exist_ok=True)
    raw_wav = src_dir / "raw.wav"
    if not raw_wav.exists():
        run_ffmpeg(ffmpeg_exe, ["-i", str(local_path), "-ar", "44100", "-ac", "2", "-c:a", "pcm_s16le", str(raw_wav)])
    log(f"Local library matched: {local_path.name}")
    return src_id, local_title, raw_wav


def _download_bilibili_source(
    bvid: str, chosen_title: str, chosen_url: str, cache_dir: Path, ffmpeg_exe: str, session, bili_cookie_header: str, netscape_cookiefile: str
) -> tuple[str, str, Path]:
    src_id = bvid
    src_dir, raw_wav, hit, title = _finalize_cached_source(src_id, chosen_title, chosen_url, cache_dir)
    if hit:
        return src_id, title, raw_wav

    meta_path = src_dir / "source_meta.json"
    dl_m4s = src_dir / "dl.m4s"
    try:
        try:
            direct_title, audio_file = download_bilibili_audio_direct(bvid, session, dl_m4s)
            if direct_title:
                title = direct_title
            run_ffmpeg(ffmpeg_exe, ["-i", str(audio_file), "-ar", "44100", "-ac", "2", "-c:a", "pcm_s16le", str(raw_wav)])
            dl_m4s.unlink(missing_ok=True)
        except Exception as direct_err:
            log(f"Bilibili UPOS direct fallback to yt-dlp (no-proxy): {direct_err}")
            http_headers = {
                "User-Agent": (
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
                ),
                "Referer": "https://www.bilibili.com/",
            }
            if bili_cookie_header:
                http_headers["Cookie"] = bili_cookie_header
            yt_title = _download_with_ytdlp(
                chosen_url,
                src_dir,
                ffmpeg_exe,
                raw_wav,
                http_headers=http_headers,
                netscape_cookiefile=netscape_cookiefile,
                bypass_proxy=True,
            )
            if yt_title:
                title = yt_title

        meta_path.write_text(
            json.dumps({"source_id": src_id, "title": title, "url": chosen_url, "provider": "bilibili"}, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        return src_id, title, raw_wav
    except Exception:
        for f in src_dir.glob("dl.*"):
            try:
                f.unlink(missing_ok=True)
            except Exception:
                pass
        if not raw_wav.exists():
            try:
                src_dir.rmdir()
            except Exception:
                pass
        raise


def _download_youtube_source(src_id: str, chosen_title: str, chosen_url: str, cache_dir: Path, ffmpeg_exe: str) -> tuple[str, str, Path]:
    src_dir, raw_wav, hit, title = _finalize_cached_source(src_id, chosen_title, chosen_url, cache_dir)
    if hit:
        return src_id, title, raw_wav

    meta_path = src_dir / "source_meta.json"
    try:
        log(f"Downloading YouTube pure audio {src_id} ({title}) ...")
        yt_title = _download_with_ytdlp(chosen_url, src_dir, ffmpeg_exe, raw_wav, bypass_proxy=False)
        if yt_title:
            title = yt_title
        meta_path.write_text(
            json.dumps({"source_id": src_id, "title": title, "url": chosen_url, "provider": "youtube"}, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        return src_id, title, raw_wav
    except Exception:
        for f in src_dir.glob("dl.*"):
            try:
                f.unlink(missing_ok=True)
            except Exception:
                pass
        if not raw_wav.exists():
            try:
                src_dir.rmdir()
            except Exception:
                pass
        raise


def resolve_and_download_source(
    query: str,
    cache_dir: Path,
    ffmpeg_dir: str,
    cookies_file: str = "",
    source_priority: str = "youtube_first",
) -> tuple[str, str, Path]:
    """
    Resolve & download song audio to 44.1kHz stereo WAV.
    - Explicit file path / `local:...` -> local library immediately
    - Explicit YouTube URL -> YouTube pure audio (bestaudio)
    - Explicit Bilibili BV / URL / b23.tv -> Bilibili official UPOS direct CDN (anti-PCDN, no-proxy)
    - Explicit other URL -> yt-dlp pure audio
    - Plain song title -> follows source_priority:
        * youtube_first (default): YouTube -> Bilibili (UPOS) -> Local library
        * bilibili_first: Bilibili (UPOS) -> YouTube -> Local library
        * local_first: Local library -> YouTube -> Bilibili (UPOS)
    """
    ffmpeg_exe = os.path.join(ffmpeg_dir, "ffmpeg.exe") if os.name == "nt" else os.path.join(ffmpeg_dir, "ffmpeg")
    q = query.strip()

    # 0. Explicit local file path or `local:` prefix always resolves directly
    if os.path.isfile(q) or re.match(r"^local\s*[:：]", q, re.I):
        loc = _resolve_local_source(q, cache_dir, ffmpeg_exe)
        if loc is not None:
            return loc

    # 1. Explicit YouTube URL
    yt_m = YT_URL_RE.search(q)
    if yt_m:
        vid = yt_m.group(1)
        return _download_youtube_source(f"yt_{vid}", q, f"https://www.youtube.com/watch?v={vid}", cache_dir, ffmpeg_exe)

    # 2. Explicit Bilibili BV or URL (including b23.tv short links)
    bv_m = BV_RE.search(q)
    url_m = URL_RE.search(q)
    if bv_m or (url_m and any(d in url_m.group(0).lower() for d in ("bilibili.com", "b23.tv"))):
        session, bili_cookie_header, netscape_cookiefile = fetch_bilibili_session(cookies_file)
        if bv_m:
            bvid = bv_m.group(1)
            chosen_url = f"https://www.bilibili.com/video/{bvid}"
        else:
            raw_url = url_m.group(0).rstrip(".,!?;:）)】》'\"")
            if "b23.tv" in raw_url.lower():
                try:
                    rr = session.get(raw_url, allow_redirects=True, timeout=10)
                    if rr.url:
                        raw_url = rr.url
                except Exception as exc:
                    log(f"b23.tv redirect resolve warning: {exc}")
            bv_u = BV_RE.search(raw_url)
            if not bv_u:
                raise RuntimeError(f"无法从 B 站链接提取 BV 号: {raw_url}")
            bvid = bv_u.group(1)
            chosen_url = f"https://www.bilibili.com/video/{bvid}"
        return _download_bilibili_source(
            bvid, q, chosen_url, cache_dir, ffmpeg_exe, session, bili_cookie_header, netscape_cookiefile
        )

    # 3. Other direct URL (e.g., SoundCloud)
    if url_m:
        raw_url = url_m.group(0).rstrip(".,!?;:）)】》'\"")
        src_id = "url_" + hashlib.sha1(raw_url.encode("utf-8")).hexdigest()[:12]
        return _download_youtube_source(src_id, q, raw_url, cache_dir, ffmpeg_exe)

    # 4. Plain song query: route according to source_priority
    prio = str(source_priority or "youtube_first").strip().lower()
    if prio == "bilibili_first":
        order = ("bilibili", "youtube", "local")
    elif prio == "local_first":
        order = ("local", "youtube", "bilibili")
    else:
        order = ("youtube", "bilibili", "local")

    errors = []
    for provider in order:
        if provider == "local":
            loc = _resolve_local_source(q, cache_dir, ffmpeg_exe)
            if loc is not None:
                return loc
            errors.append("local: 未匹配到本地曲库")
        elif provider == "youtube":
            try:
                yt_id, yt_title, yt_url = search_youtube_song(q)
                return _download_youtube_source(yt_id, yt_title, yt_url, cache_dir, ffmpeg_exe)
            except Exception as exc:
                log(f"YouTube provider failed for '{q}', trying next source: {exc}")
                errors.append(f"youtube: {exc}")
        elif provider == "bilibili":
            try:
                session, bili_cookie_header, netscape_cookiefile = fetch_bilibili_session(cookies_file)
                bvid, b_title, b_url = search_bilibili_song(q, session)
                return _download_bilibili_source(
                    bvid, b_title, b_url, cache_dir, ffmpeg_exe, session, bili_cookie_header, netscape_cookiefile
                )
            except Exception as exc:
                log(f"Bilibili provider failed for '{q}', trying next source: {exc}")
                errors.append(f"bilibili: {exc}")

    raise RuntimeError(f"所有音乐源均未能获取歌曲「{q}」: " + " | ".join(errors))


def find_auto_chorus_start(raw_wav: Path, target_dur: float) -> tuple[float, float]:
    """Locate the first strong chorus energy window while skipping pure instrumental intro/outro."""
    audio, sr = sf.read(str(raw_wav), dtype="float32")
    mono = audio.mean(axis=1) if audio.ndim == 2 else audio
    total_dur = len(mono) / sr
    if total_dur <= target_dur + 4.0:
        return 0.0, total_dur

    # 100ms RMS envelope
    env = compute_rms_envelope(mono, sr, hop_sec=0.1)
    win_frames = max(10, int(round(target_dur / 0.1)))
    if len(env) <= win_frames:
        return 0.0, total_dur

    # Cumulative sum for fast moving average energy
    csum = np.concatenate([[0.0], np.cumsum(env, dtype=np.float64)])
    win_energy = (csum[win_frames:] - csum[:-win_frames]) / win_frames

    # Search mainly in 15%..68% of song (first/main chorus, usually cleanest solo vocal before final dense outro)
    lo = int(round(len(win_energy) * 0.14))
    hi = max(lo + 1, int(round(len(win_energy) * 0.68)))
    sub = win_energy[lo:hi]
    best_idx = lo + int(np.argmax(sub))
    # Back up slightly (2.5s) to prefer catching chorus lead-in phrase
    cand_start = max(0.0, best_idx * 0.1 - 2.5)
    cand_start = min(cand_start, max(0.0, total_dur - target_dur))
    return cand_start, total_dur


def snap_to_vocal_phrases(vocals_wav: Path, offset_in_pad: float, target_dur: float) -> tuple[float, float]:
    """
    Snap start/end to real vocal phrase boundaries (silence valleys in separated vocals),
    preserving 0.30s lead-in breath before the first sung syllable and 0.45s tail reverb/breath.
    """
    audio, sr = sf.read(str(vocals_wav), dtype="float32")
    mono = audio.mean(axis=1) if audio.ndim == 2 else audio
    pad_dur = len(mono) / sr
    if pad_dur <= target_dur + 0.5:
        return 0.0, pad_dur

    env = compute_rms_envelope(mono, sr, hop_sec=0.01)
    peak_env = float(np.percentile(env, 95)) + 1e-6
    db = 20.0 * np.log10(env / peak_env + 1e-6)
    # Voiced frame mask (> -26 dB relative to vocal 95th percentile)
    voiced = db > -26.0

    # Find vocal phrase onsets: transition from >=120ms silence to >=150ms voiced
    onsets = []
    offsets = []
    n = len(voiced)
    i = 0
    while i < n:
        if voiced[i]:
            j = i
            while j < n and voiced[j]:
                j += 1
            if j - i >= 15:  # >= 150ms voiced
                # Check preceding silence >= 120ms (or start of clip)
                sil_before = 0
                k = i - 1
                while k >= 0 and not voiced[k] and sil_before < 25:
                    sil_before += 1
                    k -= 1
                if i == 0 or sil_before >= 12:
                    onsets.append(i * 0.01)
                offsets.append(j * 0.01)
            i = j
        else:
            i += 1

    # Snap start to nearest phrase onset within [offset_in_pad - 4.0, offset_in_pad + 4.5]
    cand_starts = [t for t in onsets if offset_in_pad - 4.0 <= t <= offset_in_pad + 4.5]
    if cand_starts:
        best_onset = min(cand_starts, key=lambda t: abs(t - offset_in_pad))
        # Preserve 0.30s lead-in breath before phrase onset!
        cut_start = max(0.0, best_onset - 0.30)
    else:
        # Fallback: lowest-energy valley near offset_in_pad
        c = int(round(offset_in_pad / 0.01))
        lo = max(0, c - 250)
        hi = min(len(env) - 1, c + 250)
        best_v = lo + int(np.argmin(env[lo : hi + 1]))
        cut_start = max(0.0, best_v * 0.01)

    desired_end = min(pad_dur, cut_start + target_dur)
    # Snap end to a phrase offset within [desired_end - 4.0, desired_end + 4.5]
    cand_ends = [t for t in offsets if desired_end - 4.0 <= t <= min(pad_dur - 0.2, desired_end + 4.5)]
    if cand_ends:
        best_offset = min(cand_ends, key=lambda t: abs(t - desired_end))
        # Preserve 0.45s vocal tail/breath/reverb!
        cut_end = min(pad_dur, best_offset + 0.45)
    else:
        c = int(round(desired_end / 0.01))
        lo = max(int(round((cut_start + 12.0) / 0.01)), c - 250)
        hi = min(len(env) - 1, c + 250)
        if lo < hi:
            best_v = lo + int(np.argmin(env[lo : hi + 1]))
            cut_end = min(pad_dur, best_v * 0.01)
        else:
            cut_end = desired_end

    if cut_end - cut_start < 12.0:
        cut_start = max(0.0, min(offset_in_pad, pad_dur - target_dur))
        cut_end = min(pad_dur, cut_start + target_dur)

    return cut_start, cut_end


def _nanmedian_filter_1d(arr: np.ndarray, valid_mask: np.ndarray, k: int = 5) -> np.ndarray:
    """
    Time-axis 1D sliding nanmedian filter: keeps unvoiced/masked frames as NaN so
    temporally non-adjacent voiced segments separated by silence/breath NEVER bleed into each other.
    Returns only the filtered values at positions where `valid_mask` is True.
    """
    n = len(arr)
    if n == 0 or not np.any(valid_mask):
        return np.array([], dtype=np.float64)
    if k <= 1:
        return arr[valid_mask].astype(np.float64)
    work = np.where(valid_mask, arr.astype(np.float64), np.nan)
    pad = k // 2
    padded = np.pad(work, (pad, pad), mode="constant", constant_values=np.nan)
    out = np.empty(n, dtype=np.float64)
    for i in range(n):
        if valid_mask[i]:
            win = padded[i : i + k]
            finite = win[np.isfinite(win)]
            out[i] = float(np.median(finite)) if len(finite) > 0 else float(work[i])
        else:
            out[i] = np.nan
    return out[valid_mask]


def _select_uniform_voiced_segments(mono: np.ndarray, sr: int, win_sec: float = 4.0, max_segs: int = 5) -> list[np.ndarray]:
    """
    Sample up to `max_segs` uniformly-spaced windows across the clip (filtering out silence-only windows).
    Avoids top-RMS-only selection bias (which skews F0 high toward belted chorus peaks).
    """
    win_n = int(round(win_sec * sr))
    if len(mono) <= win_n * max_segs:
        return [mono]
    global_env = compute_rms_envelope(mono, sr, hop_sec=0.1)
    global_p95 = float(np.percentile(global_env, 95)) + 1e-6
    starts = np.linspace(0, max(0, len(mono) - win_n), num=max_segs + 2, dtype=int)
    picked = []
    for st in starts:
        seg = mono[st : st + win_n]
        if rms_val(seg) >= global_p95 * 0.25:
            picked.append(seg)
            if len(picked) >= max_segs:
                break
    return picked or [mono[: win_n * max_segs]]


def _log_hist_mode_hz(vals: np.ndarray) -> float:
    """0.5-semitone histogram mode on absolute log2 frequency (diagnostic reference)."""
    st = 12.0 * np.log2(vals / 55.0)
    lo = max(0.0, float(np.floor(np.min(st))) - 0.5)
    hi = float(np.ceil(np.max(st))) + 1.0
    bins = np.arange(lo, hi, 0.5)
    if len(bins) < 2:
        return float(np.median(vals))
    hist, edges = np.histogram(st, bins=bins)
    idx = int(np.argmax(hist))
    peak_st = 0.5 * (edges[idx] + edges[idx + 1])
    return float(55.0 * (2.0 ** (peak_st / 12.0)))


def _model_file_fingerprint(uvr_dir: Path, model_filename: str) -> str:
    """Content/stat-based fingerprint (size + mtime + header sha1) so swapped same-name weights never collide."""
    name = str(model_filename or "").strip()
    if not name:
        return ""
    p = uvr_dir / name
    if p.is_file():
        try:
            st = p.stat()
            h = hashlib.sha1()
            h.update(f"{name}|{st.st_size}|{int(st.st_mtime)}".encode("utf-8"))
            with open(p, "rb") as f:
                h.update(f.read(65536))
            return h.hexdigest()[:8]
        except Exception:
            pass
    return hashlib.sha1(name.encode("utf-8")).hexdigest()[:8]


def estimate_auto_pitch(
    vocals_wav: Path,
    target_f0_hz: float = 355.0,
    applio_dir: Path | None = None,
) -> tuple[int, dict]:
    """
    Unified-metric F0 auto-pitch estimation on pure lead vocals:
      - Primary extractor: Applio's neural RMVPE (`rvc/models/predictors/rmvpe.pt`) on the FULL clip
        (~0.3s on CUDA, zero segment-sampling bias, 100% consistent with RVC's own F0 predictor and
        immune to librosa.pyin's upper-octave doubling bias). Falls back to librosa.pyin if RMVPE is absent.
      - Unified metric: BOTH `f_source` and `target_f0_hz` use **voiced median F0** on frames passing
        (voiced & rms >= 0.28 * p95) after 5-frame median filtering. (`mode_hz` is logged for diagnostics.)
      - Cross-check: runs librosa.yin on uniformly-spaced voiced windows only as a consistency indicator.
      - Deliberate conservative hysteresis: shift +12 only if delta_st >= 6.5 (prefers staying at original key
        over risking shrill +12 falsetto on borderline alto/high-tenor tracks), -12 only if <= -7.5, else 0.
    """
    import librosa

    t_target = float(target_f0_hz) if (target_f0_hz and float(target_f0_hz) > 80.0) else 355.0
    audio, sr = sf.read(str(vocals_wav), dtype="float32")
    mono = audio.mean(axis=1) if audio.ndim == 2 else audio
    if sr != 16000:
        mono = librosa.resample(mono, orig_sr=sr, target_sr=16000)
        sr = 16000

    rms_full = librosa.feature.rms(y=mono, frame_length=1024, hop_length=160)[0]
    peak_rms = float(np.percentile(rms_full, 95)) + 1e-6

    extractor = "rmvpe"
    primary_vals = np.array([], dtype=np.float64)

    rmvpe_pt = (applio_dir / "rvc" / "models" / "predictors" / "rmvpe.pt") if applio_dir else None
    if rmvpe_pt and rmvpe_pt.is_file():
        prev_cwd = os.getcwd()
        try:
            import torch
            os.chdir(str(applio_dir))
            if str(applio_dir) not in sys.path:
                sys.path.insert(0, str(applio_dir))
            from rvc.lib.predictors.RMVPE import RMVPE0Predictor

            dev = "cuda" if torch.cuda.is_available() else "cpu"
            pred = RMVPE0Predictor(str(rmvpe_pt), device=dev)
            f0_raw = np.asarray(pred.infer_from_audio(mono, thred=0.03), dtype=np.float64)
            n = min(len(f0_raw), len(rms_full))
            f0_raw, r_aln = f0_raw[:n], rms_full[:n]
            mask = (f0_raw > 50.0) & (f0_raw < 900.0) & (r_aln >= peak_rms * 0.28)
            if np.sum(mask) >= 12:
                primary_vals = _nanmedian_filter_1d(f0_raw, mask, k=5)
        except Exception as exc:
            log(f"RMVPE F0 fallback to pYIN: {exc}")
        finally:
            os.chdir(prev_cwd)

    if len(primary_vals) < 12:
        extractor = "pyin_fallback"
        segs = _select_uniform_voiced_segments(mono, sr, win_sec=4.0, max_segs=5)
        chunks = []
        for seg in segs:
            r_seg = librosa.feature.rms(y=seg, frame_length=1024, hop_length=256)[0]
            f0_p, vflag, vprob = librosa.pyin(seg, fmin=65, fmax=650, sr=sr, frame_length=1024, hop_length=256)
            n = min(len(r_seg), len(f0_p))
            r_seg, f0_p, vflag, vprob = r_seg[:n], f0_p[:n], vflag[:n], vprob[:n]
            pk = float(np.percentile(r_seg, 95)) + 1e-6
            m = vflag & (vprob >= 0.45) & (r_seg >= pk * 0.28) & np.isfinite(f0_p) & (f0_p > 65) & (f0_p < 650)
            if np.sum(m) >= 8:
                chunks.append(_nanmedian_filter_1d(f0_p, m, k=5))
        if chunks:
            primary_vals = np.concatenate(chunks)

    if len(primary_vals) < 10:
        return 0, {
            "extractor": extractor,
            "metric": "voiced_median_hz",
            "source_f0_hz": 0.0,
            "source_mode_hz": 0.0,
            "target_f0_hz": round(t_target, 1),
            "delta_st": 0.0,
            "confidence": "insufficient_voiced",
            "voiced_frames": 0,
        }

    src_med = float(np.median(primary_vals))
    src_mode = _log_hist_mode_hz(primary_vals)
    src_p20 = float(np.percentile(primary_vals, 20))
    src_p80 = float(np.percentile(primary_vals, 80))

    delta_st = float(12.0 * np.log2(t_target / max(src_med, 1.0)))
    # Conservative hysteresis: +6.5/-7.5 (intentionally prefers staying at original key over shrill +12 shifts)
    if delta_st >= 6.5:
        pitch_used = 12
    elif delta_st <= -7.5:
        pitch_used = -12
    else:
        pitch_used = 0

    diag = {
        "extractor": extractor,
        "metric": "voiced_median_hz",
        "source_f0_hz": round(src_med, 1),
        "source_p20_hz": round(src_p20, 1),
        "source_p80_hz": round(src_p80, 1),
        "source_mode_hz": round(src_mode, 1),
        "target_f0_hz": round(t_target, 1),
        "delta_st": round(delta_st, 2),
        "confidence": "high",
        "voiced_frames": int(len(primary_vals)),
    }
    return pitch_used, diag


def separate_stems(pad_wav: Path, out_dir: Path, uvr_model: str, uvr_dir: Path) -> tuple[Path, Path]:
    from audio_separator.separator import Separator

    out_dir.mkdir(parents=True, exist_ok=True)
    sep = Separator(
        output_dir=str(out_dir),
        output_format="wav",
        model_file_dir=str(uvr_dir),
    )
    sep.load_model(model_filename=uvr_model)
    out_files = sep.separate(str(pad_wav))
    voc_path = None
    inst_path = None
    for f in out_files:
        p = Path(f) if os.path.isabs(f) else out_dir / f
        low = p.name.lower()
        if "(vocals)" in low:
            voc_path = p
        elif "(instrumental)" in low:
            inst_path = p
    if not voc_path or not inst_path:
        raise RuntimeError(f"UVR 分离输出不完整: {out_files}")
    return voc_path, inst_path


def run_rvc_inference(
    applio_dir: Path,
    in_wav: Path,
    out_wav: Path,
    pth_path: Path,
    index_path: str,
    pitch: int,
    index_rate: float,
    protect: float,
    volume_envelope: float = 0.25,
):
    prev_cwd = os.getcwd()
    os.chdir(str(applio_dir))
    if str(applio_dir) not in sys.path:
        sys.path.insert(0, str(applio_dir))
    try:
        import core

        core.run_infer_script(
            pitch=int(pitch),
            index_rate=float(index_rate),
            volume_envelope=float(volume_envelope),
            protect=float(protect),
            f0_method="rmvpe",
            input_path=str(in_wav),
            output_path=str(out_wav),
            pth_path=str(pth_path),
            index_path=str(index_path or ""),
            split_audio=False,
            f0_autotune=False,
            f0_autotune_strength=1.0,
            proposed_pitch=False,
            proposed_pitch_threshold=155.0,
            clean_audio=False,
            clean_strength=0.5,
            export_format="WAV",
            embedder_model="contentvec",
            embedder_model_custom=None,
            formant_shifting=False,
            formant_qfrency=1.0,
            formant_timbre=1.0,
            sid=0,
            post_process=False,
        )
    finally:
        os.chdir(prev_cwd)

    if not out_wav.exists() or out_wav.stat().st_size < 1000:
        raise RuntimeError("RVC 推理未生成有效输出音频")


def align_vocal_drift(orig_v: np.ndarray, rvc_v: np.ndarray, sr: int, max_lag_ms: float = 250.0) -> tuple[np.ndarray, float]:
    """
    Align RVC output vocal to original vocal via FFT cross-correlation of 5ms RMS envelopes.
    Fixes micro time-drift / padding latency introduced by RVC inference.
    """
    orig_m = orig_v.mean(axis=1) if orig_v.ndim == 2 else orig_v
    rvc_m = rvc_v.mean(axis=1) if rvc_v.ndim == 2 else rvc_v

    hop_sec = 0.005  # 5ms resolution
    e1 = compute_rms_envelope(orig_m, sr, hop_sec=hop_sec)
    e2 = compute_rms_envelope(rvc_m, sr, hop_sec=hop_sec)
    n = min(len(e1), len(e2))
    if n < 40:
        return rvc_v, 0.0

    a = e1[:n] - float(np.mean(e1[:n]))
    b = e2[:n] - float(np.mean(e2[:n]))
    max_lag_frames = int(round((max_lag_ms / 1000.0) / hop_sec))
    max_lag_frames = min(max_lag_frames, n // 4)

    # Direct normalized correlation over [-max_lag_frames, +max_lag_frames]
    # lag > 0 means rvc_v is delayed relative to orig_v (need to shift rvc_v left by lag)
    best_lag = 0
    best_score = -1e18
    for lag in range(-max_lag_frames, max_lag_frames + 1):
        if lag >= 0:
            s = float(np.dot(a[: n - lag], b[lag:]))
        else:
            k = -lag
            s = float(np.dot(a[k:], b[: n - k]))
        if s > best_score:
            best_score = s
            best_lag = lag

    lag_ms = best_lag * hop_sec * 1000.0
    lag_samples = int(round((lag_ms / 1000.0) * sr))
    if lag_samples == 0:
        return rvc_v, 0.0

    out = np.zeros_like(rvc_v)
    L = len(rvc_v)
    if lag_samples > 0:
        # rvc is late -> shift left
        if lag_samples < L:
            out[: L - lag_samples] = rvc_v[lag_samples:]
    else:
        # rvc is early -> shift right
        shift = -lag_samples
        if shift < L:
            out[shift:] = rvc_v[: L - shift]
    return out, lag_ms


def separate_dereverb_stem(voc_wav: Path, out_dir: Path, dereverb_model: str, uvr_dir: Path) -> Path:
    """Run optional UVR de-reverb model and return the dry/no-reverb output stem."""
    from audio_separator.separator import Separator

    out_dir.mkdir(parents=True, exist_ok=True)
    sep = Separator(
        output_dir=str(out_dir),
        output_format="wav",
        model_file_dir=str(uvr_dir),
    )
    sep.load_model(model_filename=dereverb_model)
    out_files = sep.separate(str(voc_wav))
    dry_path = None
    for f in out_files:
        p = Path(f) if os.path.isabs(f) else out_dir / f
        low = p.name.lower()
        if any(k in low for k in ("(no reverb)", "(noreverb)", "(dry)", "(no_reverb)")):
            dry_path = p
            break
    if not dry_path:
        raise RuntimeError(f"De-reverb 分离未找到无混响干声轨: {out_files}")
    return dry_path


def mix_and_encode_mp3(
    orig_voc_path: Path,
    rvc_voc_path: Path,
    inst_path: Path,
    out_mp3_path: Path,
    ffmpeg_exe: str,
    *,
    polish_enabled: bool = True,
    polish_genre: str = "auto",
    polish_low_shelf_db: float = 0.0,
    polish_reverb_wet: float = -1.0,
    warnings: list[str] | None = None,
) -> tuple[float, float, dict]:
    orig_v, _ = sf.read(str(orig_voc_path), dtype="float32")
    inst, sr_i = sf.read(str(inst_path), dtype="float32")

    with tempfile.TemporaryDirectory(prefix="sing_mix_") as tmp_dir:
        tmp_rvc_rs = Path(tmp_dir) / "rvc_44k.wav"
        tmp_mix = Path(tmp_dir) / "mixed.wav"
        # Clean resample of RVC output (32k/40k -> instrumental sr_i stereo, NO aecho!)
        af_args = ["-af", "highpass=f=90"] if not polish_enabled else []
        run_ffmpeg(
            ffmpeg_exe,
            [
                "-i",
                str(rvc_voc_path),
                "-ar",
                str(sr_i),
                "-ac",
                "2",
                *af_args,
                "-c:a",
                "pcm_s16le",
                str(tmp_rvc_rs),
            ],
        )
        rvc_raw, _ = sf.read(str(tmp_rvc_rs), dtype="float32")

        if inst.ndim == 1:
            inst = np.stack([inst, inst], axis=1)
        if rvc_raw.ndim == 1:
            rvc_raw = np.stack([rvc_raw, rvc_raw], axis=1)
        if orig_v.ndim == 1:
            orig_v = np.stack([orig_v, orig_v], axis=1)

        n = min(len(inst), len(rvc_raw), len(orig_v))
        inst = inst[:n]
        rvc_raw = rvc_raw[:n]
        orig_v = orig_v[:n]

        # 1. Align RVC dry vocal drift BEFORE reverb polish so tails never smear cross-correlation
        rvc_aligned, align_ms = align_vocal_drift(orig_v, rvc_raw, sr_i, max_lag_ms=250.0)

        # 2. Resolve polish genre & reverb wet (explicit override beats auto-classifier)
        req_genre = str(polish_genre or "auto").strip().lower()
        auto_genre, genre_diag = classify_track_genre(inst, sr_i)
        eff_genre = req_genre if req_genre in ("fast", "ballad") else auto_genre
        default_wet = 0.09 if eff_genre == "fast" else 0.15
        eff_wet = float(polish_reverb_wet) if (polish_reverb_wet is not None and float(polish_reverb_wet) >= 0.0) else default_wet

        # 3. Real-time uncached Pedalboard studio polish (fail-open)
        rvc_polished, polish_meta = apply_studio_polish(
            rvc_aligned,
            sr_i,
            enabled=polish_enabled,
            low_shelf_db=polish_low_shelf_db,
            reverb_wet=eff_wet,
            warnings=warnings,
        )
        polish_meta["requested_genre"] = req_genre
        polish_meta["effective_genre"] = eff_genre
        polish_meta["genre_diag"] = genre_diag
        log(
            f"Studio polish ({polish_meta['engine']}): genre={eff_genre} (req={req_genre}, "
            f"p90_oenv={genre_diag.get('p90_oenv')}, mean_oenv={genre_diag.get('mean_oenv')}), "
            f"low_shelf={polish_low_shelf_db:+.1f}dB, wet={eff_wet:.2f}"
        )

        # 4. Post-EQ active-RMS loudness matching (prevents EQ/reverb from shifting vocal/bed balance)
        orig_act_rms = active_rms_val(orig_v, sr_i)
        rvc_act_rms = active_rms_val(rvc_polished, sr_i)
        gain = (orig_act_rms / max(rvc_act_rms, 1e-6)) * 1.08
        gain = min(max(gain, 0.35), 3.5)
        polish_meta["mix_gain"] = round(gain, 3)
        mixed = inst * 0.92 + rvc_polished * gain

        # 5. Smooth fade-in (0.6s) + fade-out (1.5s)
        fade_in_n = min(int(round(0.6 * sr_i)), n // 6)
        fade_out_n = min(int(round(1.5 * sr_i)), n // 4)
        if fade_in_n > 0:
            ramp_in = np.linspace(0.0, 1.0, fade_in_n, dtype=np.float32)[:, None]
            mixed[:fade_in_n] *= ramp_in
        if fade_out_n > 0:
            ramp_out = np.linspace(1.0, 0.0, fade_out_n, dtype=np.float32)[:, None]
            mixed[-fade_out_n:] *= ramp_out

        # 6. Soft peak limiter (zero digital clipping)
        peak = float(np.max(np.abs(mixed)))
        if peak > 0.95:
            mixed = mixed * (0.95 / peak)

        sf.write(str(tmp_mix), mixed, sr_i, subtype="PCM_16")
        out_mp3_path.parent.mkdir(parents=True, exist_ok=True)
        run_ffmpeg(
            ffmpeg_exe,
            [
                "-i",
                str(tmp_mix),
                "-c:a",
                "libmp3lame",
                "-b:a",
                "128k",
                str(out_mp3_path),
            ],
        )
        return n / sr_i, align_ms, polish_meta


def main():
    parser = argparse.ArgumentParser(description="Autonomous RVC Singing Cover Pipeline")
    parser.add_argument("--query", required=True, help="Song title, Bilibili URL/BV, or local filename")
    parser.add_argument("--applio-dir", required=True, help="Path to Applio root directory")
    parser.add_argument("--pth-path", required=True, help="Path to RVC .pth model")
    parser.add_argument("--index-path", default="", help="Path to RVC .index file")
    parser.add_argument("--cache-dir", required=True, help="Shared song cache directory")
    parser.add_argument("--out-mp3", required=True, help="Output MP3 file path")
    parser.add_argument("--start", type=float, default=-1.0, help="Optional start seconds (<0 for auto chorus)")
    parser.add_argument("--dur", type=float, default=35.0, help="Target duration seconds (15..55)")
    parser.add_argument("--pitch", default="auto", help="'auto' or integer semitones (-12..12)")
    parser.add_argument("--index-rate", type=float, default=0.35)
    parser.add_argument("--volume-envelope", type=float, default=0.25)
    parser.add_argument("--protect", type=float, default=0.33)
    parser.add_argument("--uvr-model", default="UVR-MDX-NET-Voc_FT.onnx")
    parser.add_argument("--karaoke-model", default="UVR_MDXNET_KARA_2.onnx", help="Optional lead/backing separator model (empty to disable)")
    parser.add_argument(
        "--dereverb-model",
        default="",
        help="Optional pre-RVC de-reverb model (default OFF; only enable stronger models verified to drop inter-phrase pause tail >= 6 dB; fail-open)",
    )
    parser.add_argument("--backing-gain", type=float, default=0.82, help="Backing vocal mix gain when karaoke separation is enabled")
    parser.add_argument("--target-f0-hz", type=float, default=355.0, help="Target voice model RMVPE voiced-median F0 (Hz) for auto-pitch")
    parser.add_argument("--polish-enabled", default="true", help="Enable real-time uncached Pedalboard studio polish ('true'/'false')")
    parser.add_argument("--polish-genre", default="auto", choices=["auto", "fast", "ballad"], help="Reverb wet preset: auto-detected from accompaniment or explicit fast/ballad")
    parser.add_argument("--polish-low-shelf-db", type=float, default=0.0, help="LowShelf 240Hz dB (0~+0.5 girl/young, +1.0~+1.5 mature/male)")
    parser.add_argument("--polish-reverb-wet", type=float, default=-1.0, help="Optional manual reverb wet override (0..0.35; <0 uses genre default 0.09/0.15)")
    parser.add_argument("--uvr-dir", default="")
    parser.add_argument("--cookies-file", default="", help="Optional Netscape cookies.txt or raw Cookie line")
    parser.add_argument(
        "--source-priority",
        default="youtube_first",
        choices=["youtube_first", "bilibili_first", "local_first"],
        help="Search source fallback order for plain song queries",
    )
    args = parser.parse_args()

    t0 = time.time()
    applio_dir = Path(args.applio_dir).resolve()
    cache_dir = Path(args.cache_dir).resolve()
    cache_dir.mkdir(parents=True, exist_ok=True)
    pth_path = Path(args.pth_path).resolve()
    if not pth_path.exists():
        raise FileNotFoundError(f"RVC 模型文件不存在: {pth_path}")

    uvr_dir = Path(args.uvr_dir).resolve() if args.uvr_dir else (applio_dir / "rvc" / "models" / "uvr")
    ffmpeg_exe = str(applio_dir / ("ffmpeg.exe" if os.name == "nt" else "ffmpeg"))
    if not os.path.exists(ffmpeg_exe):
        ffmpeg_exe = shutil.which("ffmpeg") or "ffmpeg"
    ffmpeg_dir = os.path.dirname(ffmpeg_exe) or str(applio_dir)

    # Ensure ffmpeg is on PATH for audio-separator / pydub / yt-dlp
    os.environ["PATH"] = f"{ffmpeg_dir}{os.pathsep}{os.environ.get('PATH', '')}"

    target_dur = max(15.0, min(55.0, float(args.dur)))

    # 1. Resolve & download/locate source audio
    src_id, title, raw_wav = resolve_and_download_source(
        args.query, cache_dir, ffmpeg_dir, args.cookies_file, args.source_priority
    )

    # 2. Check Tier-1 segment stem cache (fingerprinted by UVR model file content/stat; preserves legacy hit for default model)
    start_key = "auto" if args.start < 0 else f"s{int(round(args.start))}"
    uvr_fp = _model_file_fingerprint(uvr_dir, args.uvr_model)
    seg_key = f"{src_id}_{start_key}_d{int(round(target_dur))}_u{uvr_fp}"
    legacy_seg_dir = cache_dir / "stems" / f"{src_id}_{start_key}_d{int(round(target_dur))}"
    seg_dir = cache_dir / "stems" / seg_key
    if (
        not (seg_dir / "vocals.wav").exists()
        and args.uvr_model == "UVR-MDX-NET-Voc_FT.onnx"
        and (legacy_seg_dir / "vocals.wav").exists()
        and (legacy_seg_dir / "instrumental.wav").exists()
    ):
        seg_dir = legacy_seg_dir
        seg_key = legacy_seg_dir.name
    voc_final = seg_dir / "vocals.wav"
    inst_final = seg_dir / "instrumental.wav"
    seg_meta_path = seg_dir / "meta.json"

    cache_hit = False
    if voc_final.exists() and inst_final.exists() and voc_final.stat().st_size > 10000:
        cache_hit = True
        log(f"Stem cache HIT: {seg_key}")
    else:
        seg_dir.mkdir(parents=True, exist_ok=True)
        if args.start < 0:
            cand_start, total_dur = find_auto_chorus_start(raw_wav, target_dur)
        else:
            info = sf.info(str(raw_wav))
            total_dur = info.duration
            cand_start = max(0.0, min(float(args.start), max(0.0, total_dur - 15.0)))

        pad_before = 5.0
        pad_after = 5.0
        pad_start = max(0.0, cand_start - pad_before)
        pad_end = min(total_dur, cand_start + target_dur + pad_after)
        offset_in_pad = cand_start - pad_start

        log(f"Extracting padded window [{pad_start:.1f}s..{pad_end:.1f}s] for UVR separation...")
        with tempfile.TemporaryDirectory(prefix="sing_uvr_") as tmp_uvr:
            tmp_uvr_path = Path(tmp_uvr)
            pad_wav = tmp_uvr_path / "pad.wav"
            run_ffmpeg(
                ffmpeg_exe,
                [
                    "-ss",
                    f"{pad_start:.3f}",
                    "-to",
                    f"{pad_end:.3f}",
                    "-i",
                    str(raw_wav),
                    "-ar",
                    "44100",
                    "-ac",
                    "2",
                    "-c:a",
                    "pcm_s16le",
                    str(pad_wav),
                ],
            )
            voc_pad, inst_pad = separate_stems(pad_wav, tmp_uvr_path, args.uvr_model, uvr_dir)
            cut_s, cut_e = snap_to_vocal_phrases(voc_pad, offset_in_pad, target_dur)
            log(f"Phrase-aligned cut inside pad: [{cut_s:.2f}s..{cut_e:.2f}s] (len={cut_e - cut_s:.2f}s)")

            run_ffmpeg(
                ffmpeg_exe,
                ["-ss", f"{cut_s:.3f}", "-to", f"{cut_e:.3f}", "-i", str(voc_pad), "-c:a", "pcm_s16le", str(voc_final)],
            )
            run_ffmpeg(
                ffmpeg_exe,
                ["-ss", f"{cut_s:.3f}", "-to", f"{cut_e:.3f}", "-i", str(inst_pad), "-c:a", "pcm_s16le", str(inst_final)],
            )
            seg_meta_path.write_text(
                json.dumps(
                    {
                        "source_id": src_id,
                        "title": title,
                        "uvr_model": args.uvr_model,
                        "uvr_fp": _model_file_fingerprint(uvr_dir, args.uvr_model),
                        "abs_start": round(pad_start + cut_s, 2),
                        "abs_end": round(pad_start + cut_e, 2),
                        "duration": round(cut_e - cut_s, 2),
                    },
                    ensure_ascii=False,
                    indent=2,
                ),
                encoding="utf-8",
            )

    # 2.5 Optional Tier-2 Karaoke separation (lead vs backing vocals, cached in isolated model-fingerprinted subfolder)
    karaoke_model = str(args.karaoke_model or "").strip()
    backing_gain = max(0.0, min(1.5, float(args.backing_gain)))
    voc_for_rvc = voc_final
    bed_for_mix = inst_final
    kara_cache_hit = False
    tmp_bed_dir = None

    if karaoke_model:
        kara_fp = _model_file_fingerprint(uvr_dir, karaoke_model)
        kara_dir = seg_dir / f"kara_{kara_fp}"
        lead_wav = kara_dir / "lead.wav"
        backing_wav = kara_dir / "backing.wav"
        if lead_wav.exists() and backing_wav.exists() and lead_wav.stat().st_size > 10000:
            kara_cache_hit = True
            log(f"Karaoke cache HIT: {kara_dir.name} ({karaoke_model})")
        else:
            kara_dir.mkdir(parents=True, exist_ok=True)
            log(f"Running Tier-2 Karaoke separation ({karaoke_model}) on vocals...")
            with tempfile.TemporaryDirectory(prefix="sing_kara_") as tmp_kara:
                t_k = time.time()
                lead_tmp, back_tmp = separate_stems(voc_final, Path(tmp_kara), karaoke_model, uvr_dir)
                shutil.copy2(str(lead_tmp), str(lead_wav))
                shutil.copy2(str(back_tmp), str(backing_wav))
                log(f"Karaoke separation finished in {time.time() - t_k:.1f}s")
            # Re-verify fingerprint after download if model wasn't present on disk beforehand
            new_fp = _model_file_fingerprint(uvr_dir, karaoke_model)
            if new_fp and new_fp != kara_fp:
                target_kara_dir = seg_dir / f"kara_{new_fp}"
                if not target_kara_dir.exists():
                    kara_dir.rename(target_kara_dir)
                    lead_wav = target_kara_dir / "lead.wav"
                    backing_wav = target_kara_dir / "backing.wav"

        voc_for_rvc = lead_wav
        # Mix backing vocals into instrumental bed while keeping RVC loudness matched strictly to lead_wav
        tmp_bed_dir = tempfile.TemporaryDirectory(prefix="sing_bed_")
        bed_wav = Path(tmp_bed_dir.name) / "inst_plus_backing.wav"
        inst_a, sr_i = sf.read(str(inst_final), dtype="float32")
        back_a, _ = sf.read(str(backing_wav), dtype="float32")
        if inst_a.ndim == 1:
            inst_a = np.stack([inst_a, inst_a], axis=1)
        if back_a.ndim == 1:
            back_a = np.stack([back_a, back_a], axis=1)
        n_bed = min(len(inst_a), len(back_a))
        bed = inst_a[:n_bed] + back_a[:n_bed] * backing_gain
        pk = float(np.max(np.abs(bed)))
        if pk > 0.98:
            bed = bed * (0.98 / pk)
        sf.write(str(bed_wav), bed, sr_i, subtype="PCM_16")
        bed_for_mix = bed_wav

    warnings_list: list[str] = []

    # 2.8 Optional De-Reverb (default OFF; fail-open with warning propagation)
    # Gate note: Reverb_HQ_By_FoxJoy only removed ~0.1% energy (-1.15 dB pause decay) at 12.9s cold cost
    # (6.3s load + 6.6s infer). Only enable a stronger de-reverb model after verifying >= 6 dB pause decay.
    dereverb_model = str(args.dereverb_model or "").strip()
    dereverb_cache_hit = False
    if dereverb_model:
        try:
            dr_fp = _model_file_fingerprint(uvr_dir, dereverb_model)
            src_tag = f"k{_model_file_fingerprint(uvr_dir, karaoke_model)}" if karaoke_model else "raw"
            dr_dir = seg_dir / f"derev_{src_tag}_{dr_fp}"
            dr_wav = dr_dir / "lead_derev.wav"
            if dr_wav.exists() and dr_wav.stat().st_size > 10000:
                dereverb_cache_hit = True
                log(f"De-reverb cache HIT: {dr_dir.name} ({dereverb_model})")
            else:
                dr_dir.mkdir(parents=True, exist_ok=True)
                log(f"Running optional De-reverb ({dereverb_model}) on lead vocal...")
                with tempfile.TemporaryDirectory(prefix="sing_derev_") as tmp_dr:
                    t_dr = time.time()
                    dry_tmp = separate_dereverb_stem(voc_for_rvc, Path(tmp_dr), dereverb_model, uvr_dir)
                    shutil.copy2(str(dry_tmp), str(dr_wav))
                    log(f"De-reverb finished in {time.time() - t_dr:.1f}s")
            voc_for_rvc = dr_wav
        except Exception as dr_exc:
            warn_msg = f"De-reverb fail-open ({dereverb_model}): {dr_exc}"
            log(warn_msg)
            warnings_list.append(warn_msg)

    polish_enabled = str(args.polish_enabled or "true").strip().lower() not in ("0", "false", "no", "off")

    try:
        # 3. Resolve pitch (manual override vs RMVPE full-clip voiced-median on pure lead vocals)
        pitch_arg = str(args.pitch or "auto").strip().lower()
        pitch_diag = {}
        detected_f0 = 0.0
        if pitch_arg == "auto" or pitch_arg == "":
            pitch_used, pitch_diag = estimate_auto_pitch(
                voc_for_rvc, target_f0_hz=args.target_f0_hz, applio_dir=applio_dir
            )
            detected_f0 = float(pitch_diag.get("source_f0_hz") or 0.0)
            log(
                f"Auto pitch ({pitch_diag.get('extractor')}): src_med={detected_f0:.1f}Hz "
                f"[p20={pitch_diag.get('source_p20_hz')}, p80={pitch_diag.get('source_p80_hz')}, "
                f"mode={pitch_diag.get('source_mode_hz')}Hz] vs target={pitch_diag.get('target_f0_hz')}Hz -> "
                f"delta={pitch_diag.get('delta_st'):+.2f}st -> pitch={pitch_used:+d}"
            )
        else:
            pitch_used = max(-12, min(12, int(round(float(pitch_arg)))))
            log(f"Manual pitch override: pitch={pitch_used:+d}")

        # 4. Run Applio RVC inference (always fresh with live model/protect/index_rate; never serves stale RVC cache)
        with tempfile.TemporaryDirectory(prefix="sing_rvc_") as tmp_rvc:
            rvc_out = Path(tmp_rvc) / "rvc_out.wav"
            t_rvc = time.time()
            run_rvc_inference(
                applio_dir=applio_dir,
                in_wav=voc_for_rvc,
                out_wav=rvc_out,
                pth_path=pth_path,
                index_path=args.index_path,
                pitch=pitch_used,
                index_rate=args.index_rate,
                protect=args.protect,
                volume_envelope=args.volume_envelope,
            )
            rvc_sec = time.time() - t_rvc
            log(f"RVC inference finished in {rvc_sec:.2f}s")

            # 5. Align drift + real-time Pedalboard polish + active-RMS mix + smooth fade + MP3
            out_mp3 = Path(args.out_mp3).resolve()
            final_dur, align_ms, polish_meta = mix_and_encode_mp3(
                voc_for_rvc,
                rvc_out,
                bed_for_mix,
                out_mp3,
                ffmpeg_exe,
                polish_enabled=polish_enabled,
                polish_genre=args.polish_genre,
                polish_low_shelf_db=args.polish_low_shelf_db,
                polish_reverb_wet=args.polish_reverb_wet,
                warnings=warnings_list,
            )
    finally:
        if tmp_bed_dir is not None:
            tmp_bed_dir.cleanup()

    result = {
        "ok": True,
        "source_id": src_id,
        "title": title,
        "duration_sec": round(final_dur, 2),
        "pitch_used": pitch_used,
        "detected_f0_hz": round(detected_f0, 1),
        "pitch_diag": pitch_diag,
        "karaoke_model": karaoke_model,
        "karaoke_cache_hit": kara_cache_hit,
        "dereverb_model": dereverb_model,
        "dereverb_cache_hit": dereverb_cache_hit,
        "polish": polish_meta,
        "warnings": warnings_list,
        "align_ms": round(align_ms, 1),
        "cache_hit": cache_hit,
        "rvc_sec": round(rvc_sec, 2),
        "elapsed_sec": round(time.time() - t0, 2),
        "out_mp3": str(out_mp3),
    }
    print("SING_RESULT_JSON:" + json.dumps(result, ensure_ascii=True), flush=True)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        err = {"ok": False, "error": str(exc)}
        print("SING_RESULT_JSON:" + json.dumps(err, ensure_ascii=True), flush=True)
        sys.exit(1)
