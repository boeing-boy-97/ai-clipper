from __future__ import annotations

from pathlib import Path

from app.config import CONFIG
from app.media.probe import _run


def make_thumbnail(video: Path, out: Path, at_seconds: float = 1.0) -> Path:
    """Grab a representative frame (used for the dashboard card)."""
    out.parent.mkdir(parents=True, exist_ok=True)
    _run([
        CONFIG.ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
        "-ss", f"{max(0.0, at_seconds):.2f}", "-i", str(video),
        "-frames:v", "1", "-vf", "scale=540:-2", "-q:v", "3", str(out),
    ], timeout=180)
    return out
