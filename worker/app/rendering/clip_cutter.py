from __future__ import annotations

import logging
import subprocess
from pathlib import Path

from app.config import CONFIG
from app.media.probe import MediaError

log = logging.getLogger(__name__)


def cut(source: Path, dest: Path, start: float, end: float) -> Path:
    """Lossless-ish stream copy for previews. Re-encoded path is used for final renders."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    duration = max(0.5, end - start)
    cmd = [
        CONFIG.ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
        "-ss", f"{start:.3f}", "-i", str(source), "-t", f"{duration:.3f}",
        "-c", "copy", "-avoid_negative_ts", "make_zero", str(dest),
    ]
    out = subprocess.run(cmd, capture_output=True, text=True, timeout=900)
    if out.returncode != 0 or not dest.exists():
        raise MediaError((out.stderr or "cut failed")[-600:])
    return dest
