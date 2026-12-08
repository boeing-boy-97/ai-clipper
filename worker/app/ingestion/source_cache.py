"""Optional host-local YouTube source download cache (TTL + LRU byte cap).

Inspired by OpenShorts `source_cache.py`. Disabled by default unless
`SOURCE_CACHE_DIR` is configured. Avoids re-downloading the same YouTube video
during clip re-renders or repeat jobs — saving bandwidth and YouTube rate limits
at zero cost. Uses hard-links on the same filesystem (zero extra disk copy) and
falls back to copying across filesystems. Fail-open everywhere.
"""
from __future__ import annotations

import logging
import os
import re
import shutil
import time
from pathlib import Path

from app.config import CONFIG

log = logging.getLogger(__name__)

_SAFE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{6,64}$")


def _cache_root(override_dir: Path | None = None) -> Path | None:
    if override_dir is not None:
        return override_dir
    raw = getattr(CONFIG, "source_cache_dir", "") or ""
    if not raw.strip():
        return None
    return Path(raw.strip())


def _safe_key(video_id: str) -> str | None:
    cleaned = (video_id or "").strip()
    return cleaned if _SAFE_ID_RE.match(cleaned) else None


def fetch_cached(
    video_id: str,
    dest_path: Path,
    *,
    cache_dir: Path | None = None,
    ttl_hours: float | None = None,
) -> Path | None:
    """Link or copy a fresh cached MP4 for `video_id` into `dest_path`, or return None."""
    root = _cache_root(cache_dir)
    key = _safe_key(video_id)
    if root is None or key is None:
        return None
    entry = root / f"{key}.mp4"
    try:
        st = entry.stat()
        if st.st_size <= 0:
            return None
        ttl_s = max(60.0, float(ttl_hours if ttl_hours is not None else getattr(CONFIG, "source_cache_hours", 48.0)) * 3600.0)
        if time.time() - st.st_mtime > ttl_s:
            entry.unlink(missing_ok=True)
            return None
        dest_path.parent.mkdir(parents=True, exist_ok=True)
        dest_path.unlink(missing_ok=True)
        try:
            os.link(entry, dest_path)
        except OSError:
            shutil.copy2(entry, dest_path)
        # Touch mtime so LRU retains hot sources
        os.utime(entry, None)
        log.info("source cache hit id=%s size_mb=%.1f", key, st.st_size / (1024 * 1024))
        return dest_path
    except FileNotFoundError:
        return None
    except OSError as exc:
        log.debug("source cache fetch skipped for %s: %s", key, exc)
        return None


def store_cached(
    video_id: str,
    source_path: Path,
    *,
    cache_dir: Path | None = None,
    max_gb: float | None = None,
) -> Path | None:
    """Insert `source_path` into the cache and evict oldest files over `max_gb`."""
    root = _cache_root(cache_dir)
    key = _safe_key(video_id)
    if root is None or key is None or not source_path.is_file():
        return None
    try:
        size = source_path.stat().st_size
        limit_bytes = int(max(0.05, float(max_gb if max_gb is not None else getattr(CONFIG, "source_cache_max_gb", 20.0))) * (1024 ** 3))
        if size <= 0 or size > limit_bytes:
            return None
        root.mkdir(parents=True, exist_ok=True)
        target = root / f"{key}.mp4"
        tmp = root / f".{key}.{os.getpid()}.tmp"
        tmp.unlink(missing_ok=True)
        try:
            os.link(source_path, tmp)
        except OSError:
            shutil.copy2(source_path, tmp)
        os.replace(tmp, target)
        _evict_lru(root, limit_bytes)
        return target
    except OSError as exc:
        log.debug("source cache store skipped for %s: %s", key, exc)
        return None


def _evict_lru(root: Path, max_bytes: int) -> None:
    entries: list[tuple[float, int, Path]] = []
    total = 0
    for p in root.glob("*.mp4"):
        try:
            st = p.stat()
            entries.append((st.st_mtime, st.st_size, p))
            total += st.st_size
        except OSError:
            continue
    if total <= max_bytes:
        return
    entries.sort(key=lambda item: item[0])  # oldest first
    for _mtime, sz, p in entries:
        if total <= max_bytes:
            break
        try:
            p.unlink(missing_ok=True)
            total -= sz
        except OSError:
            continue
