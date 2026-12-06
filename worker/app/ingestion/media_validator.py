"""Cheap sanity checks applied to a landed file before we spend money on AI."""
from __future__ import annotations

from pathlib import Path

from app.config import CONFIG
from app.media.probe import MediaError, probe


def validate_landed_file(path: Path) -> dict:
    if not path.exists():
        raise MediaError("Media file is missing after import")
    size_mb = path.stat().st_size / 1024 / 1024
    if size_mb < 0.05:
        raise MediaError("Media file is essentially empty")
    if size_mb > CONFIG.max_video_size_mb:
        raise MediaError(f"Media file is {size_mb:.0f} MB, above the {CONFIG.max_video_size_mb} MB limit")
    info = probe(path)
    if not info.has_audio:
        raise MediaError("This video has no audio track, so it cannot be transcribed")
    return info.as_dict()
