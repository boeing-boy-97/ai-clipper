"""Extract mono 16 kHz audio — the cheapest input for speech-to-text."""
from __future__ import annotations

import logging
import subprocess
from pathlib import Path

from app.config import CONFIG
from app.media.probe import MediaError, _run

log = logging.getLogger(__name__)


def extract_audio(video: Path, out: Path, *, bitrate: str = "64k") -> Path:
    out.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        CONFIG.ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
        "-i", str(video),
        "-vn", "-ac", "1", "-ar", "16000", "-c:a", "libmp3lame", "-b:a", bitrate,
        str(out),
    ]
    _run(cmd, timeout=1800)
    if not out.exists() or out.stat().st_size == 0:
        raise MediaError("Audio extraction produced an empty file")
    return out


def audio_duration(path: Path) -> float:
    raw = _run([CONFIG.ffprobe, "-v", "error", "-show_entries", "format=duration",
                "-of", "default=nw=1:nk=1", str(path)])
    try:
        return float(raw.strip())
    except ValueError:
        return 0.0
