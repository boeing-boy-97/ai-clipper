"""Authorised YouTube media importer (opt-in; requires YOUTUBE_DOWNLOAD_ENABLED=true)."""
from __future__ import annotations

import base64
import logging
import os
import re
from pathlib import Path
from typing import Callable, Optional

from app.ai.heatmap_signals import extract_youtube_heatmap
from app.config import CONFIG
from app.ingestion.source_cache import fetch_cached, store_cached
from app.ingestion.yt_clients import is_rate_limit_error, live_not_ready, write_json_atomic

log = logging.getLogger(__name__)

_YOUTUBE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")

_FATAL_ERROR_MARKERS = (
    "private video",
    "members-only",
    "join this channel",
    "video unavailable",
    "has been removed",
    "copyright",
    "sign in to confirm your age",
    "not a valid url",
    "incomplete youtube id",
    "account associated with this video has been terminated",
    "live event will begin",
    "premieres in",
    "unsupported url",
    "this video is not available",
)


class ImportError_(Exception):
    def __init__(self, message: str, retryable: bool = False) -> None:
        super().__init__(message)
        self.retryable = retryable


def _prepare_cookie_file(dest_dir: Path) -> tuple[Optional[Path], bool]:
    """Return `(cookie_path, should_delete)` when authorized creator cookies are configured."""
    if CONFIG.youtube_cookies_file:
        p = Path(CONFIG.youtube_cookies_file)
        if p.is_file():
            return p, False
        log.warning("YOUTUBE_COOKIES_FILE is set but file does not exist")
    if CONFIG.youtube_cookies_b64:
        try:
            raw = base64.b64decode(CONFIG.youtube_cookies_b64, validate=True)
            cookie_path = dest_dir / ".yt-cookies.txt"
            fd = os.open(cookie_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            try:
                os.write(fd, raw)
            finally:
                os.close(fd)
            return cookie_path, True
        except Exception:  # noqa: BLE001 — never log cookie bytes
            raise ImportError_(
                "YOUTUBE_COOKIES_B64 is not valid base64 — fix or remove the env var",
                retryable=False,
            )
    return None, False


def download_youtube(
    video_id: str,
    dest_dir: Path,
    on_progress: Optional[Callable[[float], None]] = None,
) -> Path:
    """Download a verified creator-owned/authorized YouTube video using yt-dlp."""
    if not CONFIG.youtube_download_enabled:
        raise ImportError_(
            "YouTube download is disabled on the worker. Set YOUTUBE_DOWNLOAD_ENABLED=true "
            "on ai-clipper-worker (matching ai-clipper-api), or upload the video file directly.",
            retryable=False,
        )

    cleaned_id = (video_id or "").strip()
    if not _YOUTUBE_ID_RE.match(cleaned_id):
        raise ImportError_(
            f"Invalid YouTube video ID {cleaned_id!r} — expected an 11-character video identifier.",
            retryable=False,
        )

    import yt_dlp  # imported lazily so uploads never load yt-dlp

    dest_dir.mkdir(parents=True, exist_ok=True)
    cached = fetch_cached(cleaned_id, dest_dir / "source.mp4")
    if cached is not None:
        if on_progress:
            on_progress(1.0)
        return cached

    template = str(dest_dir / "source.%(ext)s")
    max_h = CONFIG.youtube_max_height
    url = f"https://www.youtube.com/watch?v={cleaned_id}"

    def hook(d: dict) -> None:
        if d.get("status") == "downloading" and on_progress:
            total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
            done = d.get("downloaded_bytes") or 0
            if total > 0:
                on_progress(min(1.0, done / total))

    cookie_path, delete_cookie = _prepare_cookie_file(dest_dir)
    opts: dict = {
        "format": f"bv*[height<={max_h}][ext=mp4]+ba[ext=m4a]/b[height<={max_h}][ext=mp4]/bv*[height<={max_h}]+ba/b",
        "merge_output_format": "mp4",
        "outtmpl": template,
        "noplaylist": True,
        "quiet": True,
        "no_warnings": True,
        "retries": 3,
        "fragment_retries": 3,
        "socket_timeout": 30,
        "progress_hooks": [hook],
        "max_filesize": CONFIG.max_video_size_mb * 1024 * 1024,
    }
    if cookie_path is not None:
        opts["cookiefile"] = str(cookie_path)

    log.info("downloading authorized YouTube video id=%s max_height=%d cookies=%s", cleaned_id, max_h, bool(cookie_path))
    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=False)
            if not info:
                raise ImportError_("YouTube returned no stream metadata for this video.", retryable=False)
            if live_not_ready(info):
                raise ImportError_(
                    "This video is a live stream that is still on air or processing. "
                    "Try again once the stream has ended and YouTube finishes converting it to VOD.",
                    retryable=False,
                )
            heatmap = extract_youtube_heatmap(info)
            if heatmap:
                try:
                    write_json_atomic(dest_dir / "source.heatmap.json", heatmap)
                except OSError:
                    pass
            info = ydl.extract_info(url, download=True) or info
            filename = ydl.prepare_filename(info)
            mp4 = Path(filename).with_suffix(".mp4")
            result = mp4 if mp4.exists() else Path(filename)
            if not result.exists() or result.stat().st_size == 0:
                raise ImportError_("Downloaded YouTube file is missing or empty.", retryable=True)
            store_cached(cleaned_id, result)
            log.info(
                "downloaded YouTube video id=%s size_mb=%.1f heatmap_buckets=%d",
                cleaned_id,
                result.stat().st_size / (1024 * 1024),
                len(heatmap),
            )
            return result
    except yt_dlp.utils.DownloadError as exc:
        msg = str(exc)
        low = msg.lower()
        if is_rate_limit_error(msg):
            raise ImportError_(
                "YouTube temporarily rate-limited downloads from this host. Will retry automatically after cooldown.",
                retryable=True,
            ) from exc
        fatal = any(marker in low for marker in _FATAL_ERROR_MARKERS)
        if "sign in to confirm you're not a bot" in low or "confirm you\u2019re not a bot" in low:
            raise ImportError_(
                "YouTube blocked the datacenter download with a bot check. Configure YOUTUBE_COOKIES_B64 "
                "on the worker for authorized videos, or upload the video file directly.",
                retryable=False,
            ) from exc
        raise ImportError_(f"YouTube import failed: {msg[:350]}", retryable=not fatal) from exc
    finally:
        if delete_cookie and cookie_path is not None:
            try:
                cookie_path.unlink(missing_ok=True)
            except OSError:
                pass
