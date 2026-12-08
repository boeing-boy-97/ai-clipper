"""Central FFmpeg video-encoder selector with free local GPU auto-detection.

Inspired by OpenShorts `ffmpeg_utils.py`. Defaults to `x264` (`libx264`) for exact
deterministic compatibility on CPU containers (Railway/Render/Docker), while unlocking
free hardware acceleration (`h264_nvenc`, `h264_videotoolbox`, `h264_vaapi`) when a
self-hosted user sets `FFMPEG_ENCODER=auto` (or names an encoder explicitly).
"""
from __future__ import annotations

import logging
import subprocess
import threading

log = logging.getLogger(__name__)

_lock = threading.Lock()
_cached_encoders: dict[str, bool] = {}

SAFE_ENCODERS = frozenset({"x264", "nvenc", "videotoolbox", "vaapi", "auto"})

_X264_DEFAULT = [
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
    "-profile:v", "high", "-pix_fmt", "yuv420p", "-r", "30",
]

_HW_PROFILES: dict[str, tuple[str, list[str]]] = {
    "nvenc": (
        "h264_nvenc",
        ["-c:v", "h264_nvenc", "-preset", "p4", "-rc", "vbr", "-cq", "28", "-b:v", "0", "-pix_fmt", "yuv420p", "-r", "30"],
    ),
    "videotoolbox": (
        "h264_videotoolbox",
        ["-c:v", "h264_videotoolbox", "-q:v", "65", "-pix_fmt", "yuv420p", "-r", "30"],
    ),
    "vaapi": (
        "h264_vaapi",
        ["-c:v", "h264_vaapi", "-qp", "24", "-r", "30"],
    ),
}


def reset_encoder_cache() -> None:
    with _lock:
        _cached_encoders.clear()


def probe_encoder(codec: str, ffmpeg_bin: str = "ffmpeg") -> bool:
    """Return True if `ffmpeg_bin` can encode a 1-frame dummy stream using `codec`."""
    key = f"{ffmpeg_bin}:{codec}"
    with _lock:
        if key in _cached_encoders:
            return _cached_encoders[key]
    ok = False
    try:
        proc = subprocess.run(
            [
                ffmpeg_bin, "-hide_banner", "-loglevel", "error",
                "-f", "lavfi", "-i", "color=c=black:s=128x128:d=0.04:r=25",
                "-frames:v", "1", "-c:v", codec, "-f", "null", "-",
            ],
            capture_output=True,
            timeout=10,
        )
        ok = proc.returncode == 0
    except (OSError, subprocess.SubprocessError):
        ok = False
    with _lock:
        _cached_encoders[key] = ok
    return ok


def video_encode_args(mode: str = "x264", *, ffmpeg_bin: str = "ffmpeg") -> list[str]:
    """Return validated FFmpeg video encode arguments, always falling back safely to `libx264`."""
    choice = (mode or "x264").strip().lower()
    if choice not in SAFE_ENCODERS or choice == "x264":
        return list(_X264_DEFAULT)

    order = ("nvenc", "videotoolbox", "vaapi") if choice == "auto" else (choice,)
    for name in order:
        codec, args = _HW_PROFILES[name]
        if probe_encoder(codec, ffmpeg_bin=ffmpeg_bin):
            return list(args)
    if choice != "auto":
        log.warning("FFMPEG_ENCODER=%s unavailable on this host — falling back to libx264", choice)
    return list(_X264_DEFAULT)
