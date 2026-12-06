"""FFprobe inspection + media validation."""
from __future__ import annotations

import json
import logging
import subprocess
from dataclasses import dataclass, asdict
from pathlib import Path

from app.config import CONFIG

log = logging.getLogger(__name__)


class MediaError(RuntimeError):
    """Raised for unusable media — not retryable."""


@dataclass
class MediaInfo:
    duration_seconds: float
    width: int
    height: int
    frame_rate: float
    video_codec: str
    audio_codec: str | None
    has_audio: bool
    size_bytes: int

    def as_dict(self) -> dict:
        return asdict(self)


def _run(cmd: list[str], timeout: int = 120) -> str:
    try:
        out = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, check=False)
    except subprocess.TimeoutExpired as exc:
        raise MediaError(f"Command timed out: {cmd[0]}") from exc
    except FileNotFoundError as exc:
        # A missing binary is a deployment error, not a media error. Without this the pipeline
        # recorded `internal_error`, which is retried three times and then blamed on the video.
        raise MediaError(
            f"{cmd[0]} is not installed or not on PATH. Set FFMPEG_BIN/FFPROBE_BIN or install it."
        ) from exc
    if out.returncode != 0:
        raise MediaError((out.stderr or out.stdout or "ffprobe failed")[-800:])
    return out.stdout


def probe(path: Path) -> MediaInfo:
    if not path.exists() or path.stat().st_size == 0:
        raise MediaError("Source file is missing or empty")
    raw = _run([
        CONFIG.ffprobe, "-v", "error", "-print_format", "json",
        "-show_format", "-show_streams", str(path),
    ])
    data = json.loads(raw or "{}")
    streams = data.get("streams", [])
    video = next((s for s in streams if s.get("codec_type") == "video"), None)
    audio = next((s for s in streams if s.get("codec_type") == "audio"), None)
    if not video:
        raise MediaError("No video stream found in the file")

    duration = float(data.get("format", {}).get("duration") or video.get("duration") or 0)
    if duration <= 1:
        raise MediaError("Video duration is too short to process")
    if duration > CONFIG.max_video_duration:
        raise MediaError(f"Video is longer than the {CONFIG.max_video_duration}s limit")

    fr_raw = video.get("avg_frame_rate") or "30/1"
    try:
        num, den = fr_raw.split("/")
        fps = float(num) / float(den) if float(den) else 30.0
    except Exception:
        fps = 30.0

    size = path.stat().st_size
    if size > CONFIG.max_video_size_mb * 1024 * 1024:
        raise MediaError(f"File exceeds the {CONFIG.max_video_size_mb} MB limit")

    return MediaInfo(
        duration_seconds=round(duration, 2),
        width=int(video.get("width") or 0),
        height=int(video.get("height") or 0),
        frame_rate=round(fps or 30.0, 3),
        video_codec=video.get("codec_name") or "unknown",
        audio_codec=audio.get("codec_name") if audio else None,
        has_audio=audio is not None,
        size_bytes=size,
    )
