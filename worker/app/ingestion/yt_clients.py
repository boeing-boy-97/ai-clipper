"""YouTube URL allowlist checks, live-stream guards, and atomic JSON helpers.

Inspired by OpenShorts `yt_clients.py` & `jsonfile.py`. Rejects non-single-video
YouTube pages (playlists, search pages, channels, @handles, hashtags, feeds) and
on-air/upcoming live streams up front so the worker never wastes bandwidth or hits
rate limits trying to paginate a feed.
"""
from __future__ import annotations

import json
import os
import tempfile
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

LIVE_NOT_READY = frozenset({"is_live", "is_upcoming", "post_live"})
_SINGLE_VIDEO_PREFIXES = frozenset({"shorts", "live", "embed", "v", "e", "clip"})
_NOT_ONE_VIDEO = {
    "results": "a search results page, not a video",
    "playlist": "a playlist, not a video — open one video inside it and paste that link",
    "hashtag": "a hashtag page, not a video — open one video and paste that link",
    "channel": "a channel page, not a video",
    "c": "a channel page, not a video",
    "user": "a channel page, not a video",
    "feed": "a YouTube feed page with no single video",
    "gaming": "a YouTube category page, not a video",
    "music": "a YouTube music hub page, not a video",
    "podcasts": "a YouTube podcasts hub page, not a video",
    "playables": "a YouTube playables page, not a video",
}

_RATE_LIMIT_MARKERS = (
    "rate-limited by youtube",
    "too many requests",
    "http error 429",
    "quota exceeded",
)


def live_not_ready(info: dict[str, Any] | None) -> bool:
    """True when yt-dlp metadata describes an on-air, upcoming, or still-processing live stream."""
    if not isinstance(info, dict):
        return False
    return bool(info.get("is_live")) or str(info.get("live_status") or "") in LIVE_NOT_READY


def is_rate_limit_error(message: str) -> bool:
    low = (message or "").lower()
    return any(marker in low for marker in _RATE_LIMIT_MARKERS)


def youtube_non_video_reason(url: str) -> str | None:
    """Return a clear user-facing rejection reason if a YouTube URL is not a single video, else None."""
    try:
        parts = urlparse((url or "").strip())
    except ValueError:
        return "an invalid URL"
    host = (parts.hostname or "").lower()
    if host == "youtu.be":
        return None if parts.path.strip("/") else "a youtu.be link without a video ID"
    if not (host == "youtube.com" or host.endswith(".youtube.com") or host == "youtube-nocookie.com"):
        return None
    segments = [seg for seg in (parts.path.rstrip("/") or "/").split("/") if seg]
    if not segments:
        return "a YouTube homepage link with no video ID"
    first = segments[0].lower()
    if first in {"watch", "watch_popup"}:
        return None if parse_qs(parts.query).get("v") else "a watch page without a video ID (?v=...)"
    if first in _SINGLE_VIDEO_PREFIXES:
        return None if len(segments) > 1 else f"a /{first} link without a video ID"
    if first.startswith("@") or first in _NOT_ONE_VIDEO:
        return _NOT_ONE_VIDEO.get(first, "a channel page, not a single video")
    return "a YouTube page that is not a single video — open the video and paste its watch link"


def write_json_atomic(path: Path | str, data: Any, **dump_kwargs: Any) -> Path:
    """Atomically write JSON via sibling temp file + `os.replace` so readers never see partial writes."""
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(target.parent), prefix=f".{target.name}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, ensure_ascii=False, **dump_kwargs)
        try:
            mode = os.stat(target).st_mode & 0o777
        except FileNotFoundError:
            mode = 0o644
        os.chmod(tmp, mode)
        os.replace(tmp, target)
    except BaseException:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise
    return target
