#!/usr/bin/env python3
"""视频/音频下载与分片抽帧脚本（供 src/watch-video.js 调用）。

严格遵守 4 条硬红线：
  1. 单段原始媒体（64kbps MP3 + 8~12 张关键帧）严格 <= 5.5MB（Base64 后 < 7.5MB 防 413）；
  2. 用 PIL 在每张关键帧左上角烧录「全局绝对时间码 [MM:SS]」（第 2 段从 [08:00] 起）并输出严格升序映射表；
  3. 音轨固定 64kbps MP3 保留人声与音乐高频细节；
  4. 单次窗口最多精看 16 分钟（2 段 × 8 分钟），超长返回 hasMore=True 与 nextStartSec。

用法：
  python scripts/watch_video.py --url <URL> --out-dir <DIR> [--start-sec 0] [--max-duration-sec 960] [--chunk-sec 480]
  python scripts/watch_video.py --local-file <PATH> --out-dir <DIR> [--start-sec 0] ...
"""
import argparse
import json
import math
import os
import re
import shutil
import subprocess
import sys
import time

MAX_RAW_CHUNK_BYTES = int(5.5 * 1024 * 1024)  # 5,767,168 bytes


def resolve_ffmpeg(custom=''):
    if custom and os.path.exists(custom):
        return custom
    if os.environ.get('FFMPEG_BIN') and os.path.exists(os.environ['FFMPEG_BIN']):
        return os.environ['FFMPEG_BIN']
    which = shutil.which('ffmpeg')
    if which:
        return which
    try:
        import imageio_ffmpeg
        p = imageio_ffmpeg.get_ffmpeg_exe()
        if p and os.path.exists(p):
            return p
    except Exception:
        pass
    # 兜底：若当前 Bot 使用精简嵌入式 Python（未装 imageio_ffmpeg），复用同机持久化 ffmpeg 垫片或常见路径
    import tempfile
    want_name = 'ffmpeg.exe' if os.name == 'nt' else 'ffmpeg'
    shim = os.path.join(tempfile.gettempdir(), 'chat-soul-bridge-ffbin', want_name)
    if os.path.exists(shim):
        return shim
    if os.name == 'nt':
        import glob
        for pat in (
            r'D:\Applio\env\Lib\site-packages\imageio_ffmpeg\binaries\ffmpeg*.exe',
            os.path.join(os.environ.get('LOCALAPPDATA', ''), 'Python', '**', 'imageio_ffmpeg', 'binaries', 'ffmpeg*.exe'),
        ):
            hits = glob.glob(pat, recursive=True)
            if hits and os.path.exists(hits[0]):
                return hits[0]
    return ''


def format_clock(sec):
    s = max(0, int(round(float(sec or 0))))
    h = s // 3600
    m = (s % 3600) // 60
    r = s % 60
    if h > 0:
        return f'{h}:{m:02d}:{r:02d}'
    return f'{m:02d}:{r:02d}'


def probe_media(ffmpeg_bin, path):
    proc = subprocess.run(
        [ffmpeg_bin, '-hide_banner', '-i', path],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding='utf-8',
        errors='replace',
        timeout=12,
    )
    info = (proc.stderr or '') + '\n' + (proc.stdout or '')
    dur = 0.0
    m = re.search(r'Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)', info)
    if m:
        dur = int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))
    has_video = bool(re.search(r'Stream\s+#\d+:\d+[^\n]*Video:', info))
    has_audio = bool(re.search(r'Stream\s+#\d+:\d+[^\n]*Audio:', info))
    return {'durationSec': dur, 'hasVideo': has_video, 'hasAudio': has_audio}


def burn_timestamp_badge(img_path, clock_label, max_width=512, quality=72):
    from PIL import Image, ImageDraw, ImageFont

    with Image.open(img_path) as im:
        im = im.convert('RGB')
        w, h = im.size
        longest = max(w, h)
        if longest > max_width:
            scale = max_width / float(longest)
            nw = max(2, int(round(w * scale)))
            nh = max(2, int(round(h * scale)))
            im = im.resize((nw, nh), Image.Resampling.LANCZOS)
            w, h = im.size

        draw = ImageDraw.Draw(im)
        badge_text = f'[{clock_label}]'
        try:
            font = ImageFont.load_default(size=22)
        except TypeError:
            font = ImageFont.load_default()
        bbox = draw.textbbox((0, 0), badge_text, font=font)
        tw = bbox[2] - bbox[0]
        th = bbox[3] - bbox[1]
        pad_x, pad_y = 8, 5
        draw.rectangle(
            [(8, 8), (8 + tw + pad_x * 2, 8 + th + pad_y * 2)],
            fill=(16, 16, 20),
        )
        draw.text((8 + pad_x, 8 + pad_y - bbox[1]), badge_text, fill=(255, 255, 255), font=font)
        im.save(img_path, format='JPEG', quality=quality, optimize=True)
    return os.path.getsize(img_path)


def ensure_ytdlp_ffmpeg_dir(ffmpeg_bin, out_dir):
    """yt-dlp 仅识别名为 ffmpeg.exe/ffmpeg 的可执行文件；imageio-ffmpeg 叫 ffmpeg-win-*.exe 时复用持久化临时目录垫片。"""
    if not ffmpeg_bin or not os.path.exists(ffmpeg_bin):
        return None
    want_name = 'ffmpeg.exe' if os.name == 'nt' else 'ffmpeg'
    if os.path.basename(ffmpeg_bin).lower() == want_name:
        return os.path.dirname(ffmpeg_bin)
    import tempfile
    shim_dir = os.path.join(tempfile.gettempdir(), 'chat-soul-bridge-ffbin')
    os.makedirs(shim_dir, exist_ok=True)
    shim_path = os.path.join(shim_dir, want_name)
    src_size = os.path.getsize(ffmpeg_bin)
    if not os.path.exists(shim_path) or os.path.getsize(shim_path) != src_size:
        tmp_shim = f'{shim_path}.{os.getpid()}.tmp'
        try:
            shutil.copy2(ffmpeg_bin, tmp_shim)
            os.replace(tmp_shim, shim_path)
        except Exception:
            try:
                if os.path.exists(tmp_shim):
                    os.remove(tmp_shim)
            except Exception:
                pass
            if not os.path.exists(shim_path):
                shutil.copy2(ffmpeg_bin, shim_path)
    return shim_dir


def download_url(
    url,
    out_dir,
    ffmpeg_bin,
    start_sec,
    max_duration_sec,
    timeout_sec,
    cookies_file='',
    cookies_from_browser='',
):
    import yt_dlp

    t0 = time.perf_counter()
    ff_dir = ensure_ytdlp_ffmpeg_dir(ffmpeg_bin, out_dir)
    if ff_dir:
        os.environ['PATH'] = ff_dir + os.pathsep + os.environ.get('PATH', '')

    is_bili = bool(re.search(r'(?:bilibili\.com|b23\.tv)', str(url or ''), re.I))
    http_headers = {
        'User-Agent': (
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) '
            'AppleWebKit/537.36 (KHTML, like Gecko) '
            'Chrome/131.0.0.0 Safari/537.36'
        ),
    }
    if is_bili:
        http_headers['Referer'] = 'https://www.bilibili.com/'

    out_tmpl = os.path.join(out_dir, 'source.%(ext)s')
    dl_opts = {
        'quiet': True,
        'no_warnings': True,
        'noprogress': True,
        'noplaylist': True,
        'outtmpl': out_tmpl,
        'ffmpeg_location': ff_dir or ffmpeg_bin or None,
        'socket_timeout': min(15, max(5, int(timeout_sec))),
        'retries': 3,
        'fragment_retries': 3,
        'sleep_interval_requests': 1,
        'http_headers': http_headers,
        # 优先拿低清 360p/480p 轻量流 + >=64kbps 音轨（同时覆盖横屏 height<=480 与手机竖屏 width<=480，如 360x640/480x854）；
        # 有视频流时绝不降级成纯音频 bestaudio，只有纯音频歌曲才回退到 bestaudio
        'format': (
            'bestvideo[height<=360]+worstaudio[abr>=64]/'
            'bestvideo[height<=360]+bestaudio/'
            'bestvideo[height<=480]+worstaudio[abr>=64]/'
            'bestvideo[height<=480]+bestaudio/'
            'bestvideo[width<=360]+worstaudio[abr>=64]/'
            'bestvideo[width<=360]+bestaudio/'
            'bestvideo[width<=480]+worstaudio[abr>=64]/'
            'bestvideo[width<=480]+bestaudio/'
            'worstvideo+worstaudio[abr>=64]/'
            'worstvideo+bestaudio/'
            'best[height<=480]/best[width<=480]/'
            'best/bestaudio'
        ),
        'merge_output_format': 'mp4',
    }
    clean_cookie_file = str(cookies_file or '').strip()
    clean_browser = str(cookies_from_browser or '').strip()
    if clean_cookie_file and os.path.exists(clean_cookie_file):
        dl_opts['cookiefile'] = clean_cookie_file
    elif clean_browser:
        parts = tuple(p.strip() for p in clean_browser.split(':', 1) if p.strip())
        if parts:
            dl_opts['cookiesfrombrowser'] = parts

    title = ''
    uploader = ''
    meta_dur = 0.0
    webpage_url = url
    sliced_offset = 0.0

    # 单次提取元信息并在同一 YoutubeDL 实例上直接 process_ie_result 下载，省去第二次元信息 API 请求（B站风控压力减半）
    with yt_dlp.YoutubeDL(dl_opts) as ydl:
        info = ydl.extract_info(url, download=False)
        if info:
            title = str(info.get('title') or '').strip()
            uploader = str(info.get('uploader') or info.get('channel') or '').strip()
            meta_dur = float(info.get('duration') or 0.0)
            webpage_url = str(info.get('webpage_url') or url).strip()
        if meta_dur <= 2700:
            if info:
                ydl.process_ie_result(info, download=True)
            else:
                ydl.download([url])

    # B站 DASH 走 ffmpeg 远程切段极慢；仅对 >45 分钟超长视频才启用 download_ranges，45 分钟内已通过上方单次会话拉取完毕
    if meta_dur > 2700:
        win_end = min(meta_dur, start_sec + max_duration_sec + 5)
        try:
            slice_opts = dict(dl_opts)
            slice_opts['download_ranges'] = yt_dlp.utils.download_range_func(None, [(start_sec, win_end)])
            slice_opts['force_keyframes_at_cuts'] = False
            with yt_dlp.YoutubeDL(slice_opts) as ydl:
                ydl.download([url])
            sliced_offset = float(start_sec)
        except Exception as exc:
            print(f'[watch_video] ranged download fallback to full: {exc}', file=sys.stderr)
            for fn in os.listdir(out_dir):
                if fn.startswith('source.'):
                    try:
                        os.remove(os.path.join(out_dir, fn))
                    except Exception:
                        pass
            with yt_dlp.YoutubeDL(dl_opts) as ydl:
                ydl.download([url])
            sliced_offset = 0.0

    downloaded = ''
    for fn in sorted(os.listdir(out_dir)):
        if fn.startswith('source.') and not fn.endswith('.part') and not fn.endswith('.ytdl'):
            downloaded = os.path.join(out_dir, fn)
            break
    if not downloaded or not os.path.exists(downloaded):
        raise RuntimeError('yt-dlp finished without producing media file')

    return {
        'localPath': downloaded,
        'title': title,
        'uploader': uploader,
        'metaDurationSec': meta_dur,
        'webpageUrl': webpage_url,
        'slicedOffsetSec': sliced_offset,
        'downloadMs': round((time.perf_counter() - t0) * 1000.0, 1),
    }


def extract_chunk_media(
    ffmpeg_bin,
    media_path,
    has_video,
    has_audio,
    out_dir,
    chunk_index,
    global_start_sec,
    global_end_sec,
    file_offset_sec,
    max_raw_bytes=MAX_RAW_CHUNK_BYTES,
):
    chunk_dur = max(1.0, float(global_end_sec) - float(global_start_sec))
    local_start = max(0.0, float(global_start_sec) - float(file_offset_sec))

    audio_path = os.path.join(out_dir, f'chunk_{chunk_index}.mp3')
    audio_bytes = 0
    if has_audio:
        subprocess.run(
            [
                ffmpeg_bin, '-y', '-hide_banner', '-loglevel', 'error',
                '-ss', f'{local_start:.2f}',
                '-i', media_path,
                '-t', f'{chunk_dur:.2f}',
                '-vn', '-ac', '1', '-ar', '24000', '-b:a', '64k',
                audio_path,
            ],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            timeout=30,
        )
        if os.path.exists(audio_path):
            audio_bytes = os.path.getsize(audio_path)

    frames = []
    if has_video:
        target_frames = min(12, max(8, int(round(chunk_dur / 45.0))))
        if chunk_dur < 16:
            target_frames = max(4, min(8, int(math.ceil(chunk_dur / 2.0))))
        for i in range(target_frames):
            frac = (i + 0.5) / float(target_frames)
            g_sec = global_start_sec + frac * chunk_dur
            l_sec = local_start + frac * chunk_dur
            clock = format_clock(g_sec)
            fpath = os.path.join(out_dir, f'chunk_{chunk_index}_f{i + 1:02d}.jpg')
            proc = subprocess.run(
                [
                    ffmpeg_bin, '-y', '-hide_banner', '-loglevel', 'error',
                    '-ss', f'{l_sec:.2f}',
                    '-i', media_path,
                    '-frames:v', '1',
                    '-q:v', '4',
                    fpath,
                ],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                timeout=15,
            )
            if proc.returncode == 0 and os.path.exists(fpath) and os.path.getsize(fpath) > 0:
                fbytes = burn_timestamp_badge(fpath, clock, max_width=512, quality=72)
                frames.append({
                    'index': len(frames) + 1,
                    'globalSec': round(g_sec, 1),
                    'clock': clock,
                    'path': fpath,
                    'bytes': fbytes,
                })

    # 严格 5.5MB 原始媒体硬红线守卫（防 Base64 膨胀后 413）
    def total_bytes():
        return audio_bytes + sum(f['bytes'] for f in frames)

    if frames and total_bytes() > max_raw_bytes:
        for qual, mw in [(56, 448), (44, 384)]:
            if total_bytes() <= max_raw_bytes:
                break
            for f in frames:
                f['bytes'] = burn_timestamp_badge(f['path'], f['clock'], max_width=mw, quality=qual)

    while len(frames) > 8 and total_bytes() > max_raw_bytes:
        # 均匀减帧但保持升序
        drop_idx = len(frames) // 2
        removed = frames.pop(drop_idx)
        try:
            os.remove(removed['path'])
        except Exception:
            pass
    for idx, f in enumerate(frames):
        f['index'] = idx + 1

    return {
        'chunkIndex': chunk_index,
        'startSec': round(float(global_start_sec), 1),
        'endSec': round(float(global_end_sec), 1),
        'startClock': format_clock(global_start_sec),
        'endClock': format_clock(global_end_sec),
        'audioPath': audio_path if audio_bytes > 0 else '',
        'audioBytes': audio_bytes,
        'frames': frames,
        'totalRawBytes': total_bytes(),
    }


def main():
    sys.stdout.reconfigure(encoding='utf-8')
    ap = argparse.ArgumentParser(description='下载并分片抽帧（带全局时间码烧录与 5.5MB 硬红线）')
    ap.add_argument('--url', default='')
    ap.add_argument('--local-file', default='')
    ap.add_argument('--out-dir', required=True)
    ap.add_argument('--start-sec', type=float, default=0.0)
    ap.add_argument('--max-duration-sec', type=float, default=960.0)
    ap.add_argument('--chunk-sec', type=float, default=480.0)
    ap.add_argument('--download-timeout-sec', type=float, default=25.0)
    ap.add_argument('--ffmpeg', default='')
    ap.add_argument('--cookies-file', default='')
    ap.add_argument('--cookies-from-browser', default='')
    args = ap.parse_args()

    os.makedirs(args.out_dir, exist_ok=True)
    ffmpeg_bin = resolve_ffmpeg(args.ffmpeg)
    if not ffmpeg_bin:
        print(json.dumps({'ok': False, 'error': 'ffmpeg not found'}, ensure_ascii=False))
        return

    try:
        if args.local_file:
            local_path = args.local_file
            title = os.path.basename(local_path)
            uploader = ''
            webpage_url = ''
            meta_dur = 0.0
            sliced_offset = 0.0
            download_ms = 0.0
        else:
            if not args.url:
                raise RuntimeError('Either --url or --local-file is required')
            dl = download_url(
                args.url, args.out_dir, ffmpeg_bin,
                args.start_sec, args.max_duration_sec, args.download_timeout_sec,
                cookies_file=args.cookies_file,
                cookies_from_browser=args.cookies_from_browser,
            )
            local_path = dl['localPath']
            title = dl['title']
            uploader = dl['uploader']
            webpage_url = dl['webpageUrl']
            meta_dur = dl['metaDurationSec']
            sliced_offset = dl['slicedOffsetSec']
            download_ms = dl['downloadMs']

        probe = probe_media(ffmpeg_bin, local_path)
        total_dur = meta_dur if meta_dur > 0 else (sliced_offset + probe['durationSec'])
        if total_dur <= 0:
            total_dur = probe['durationSec'] or 60.0

        start_sec = max(0.0, float(args.start_sec))
        if start_sec >= total_dur:
            print(json.dumps({
                'ok': False,
                'error': f'start_sec ({int(start_sec)}s) 已超过视频总时长 ({int(total_dur)}s)',
            }, ensure_ascii=False))
            return

        win_end = min(total_dur, start_sec + max(30.0, float(args.max_duration_sec)))
        chunk_sec = max(60.0, min(480.0, float(args.chunk_sec)))

        chunks = []
        cursor = start_sec
        idx = 0
        while cursor < win_end - 0.5 and idx < 2:
            c_end = min(win_end, cursor + chunk_sec)
            chunks.append(extract_chunk_media(
                ffmpeg_bin=ffmpeg_bin,
                media_path=local_path,
                has_video=probe['hasVideo'],
                has_audio=probe['hasAudio'],
                out_dir=args.out_dir,
                chunk_index=idx,
                global_start_sec=cursor,
                global_end_sec=c_end,
                file_offset_sec=sliced_offset,
            ))
            cursor = c_end
            idx += 1

        has_more = (total_dur - win_end) > 3.0
        print(json.dumps({
            'ok': True,
            'title': title,
            'uploader': uploader,
            'webpageUrl': webpage_url,
            'totalDurationSec': round(total_dur, 1),
            'windowStartSec': round(start_sec, 1),
            'windowEndSec': round(win_end, 1),
            'hasMore': has_more,
            'nextStartSec': int(round(win_end)) if has_more else None,
            'downloadMs': download_ms,
            'hasVideo': probe['hasVideo'],
            'hasAudio': probe['hasAudio'],
            'chunks': chunks,
        }, ensure_ascii=False))
    except Exception as exc:
        print(json.dumps({'ok': False, 'error': str(exc)}, ensure_ascii=False))


if __name__ == '__main__':
    main()
