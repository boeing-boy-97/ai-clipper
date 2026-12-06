"""Import a YouTube video the user has attested they have the rights to use.

Legal note: downloading YouTube media is only appropriate for content you own or are
licensed to process. The API requires `rights_confirmed: true` before a source row can
be created (see backend/routes/source.routes.ts), and that attestation is auditable.
Set YOUTUBE_DOWNLOAD_ENABLED=false to disable this path entirely.
"""
from __future__ import annotations

import logging
from pathlib import Path

from app.config import CONFIG

log = logging.getLogger(__name__)


class ImportError_(RuntimeError):
    def __init__(self, message: str, retryable: bool = True) -> None:
        super().__init__(message)
        self.retryable = retryable


def download_youtube(video_id: str, dest_dir: Path, *, on_progress=None) -> Path:
    if not CONFIG.youtube_download_enabled:
        raise ImportError_("YouTube import is disabled on this worker", retryable=False)
    if not video_id:
        raise ImportError_("Missing YouTube video id", retryable=False)

    try:
        from yt_dlp import YoutubeDL
        from yt_dlp.utils import DownloadError
    except ImportError as exc:  # pragma: no cover
        raise ImportError_("yt-dlp is not installed in this worker image", retryable=False) from exc

    dest_dir.mkdir(parents=True, exist_ok=True)
    out_tmpl = str(dest_dir / "%(id)s.%(ext)s")

    def hook(d: dict) -> None:
        if d.get("status") == "downloading" and on_progress:
            total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
            done = d.get("downloaded_bytes") or 0
            if total:
                on_progress(min(0.99, done / total))

    opts = {
        "format": (
            f"bestvideo[height<={CONFIG.youtube_max_height}][ext=mp4]+bestaudio[ext=m4a]/"
            f"best[height<={CONFIG.youtube_max_height}][ext=mp4]/best"
        ),
        "merge_output_format": "mp4",
        "outtmpl": out_tmpl,
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "retries": 3,
        "fragment_retries": 3,
        "socket_timeout": 30,
        "progress_hooks": [hook],
        "restrictfilenames": True,
    }

    url = f"https://www.youtube.com/watch?v={video_id}"
    try:
        with YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=True)
            path = Path(ydl.prepare_filename(info))
            if path.suffix != ".mp4":
                mp4 = path.with_suffix(".mp4")
                if mp4.exists():
                    path = mp4
    except DownloadError as exc:
        msg = str(exc)
        fatal = any(k in msg.lower() for k in ("private video", "members-only", "unavailable", "removed", "age"))
        raise ImportError_(msg[:500], retryable=not fatal) from exc

    if not path.exists():
        candidates = list(dest_dir.glob("*.mp4")) + list(dest_dir.glob("*.mkv")) + list(dest_dir.glob("*.webm"))
        if not candidates:
            raise ImportError_("YouTube import produced no media file")
        path = max(candidates, key=lambda p: p.stat().st_size)

    log.info("imported YouTube %s -> %s (%.1f MB)", video_id, path.name, path.stat().st_size / 1024 / 1024)
    return path
