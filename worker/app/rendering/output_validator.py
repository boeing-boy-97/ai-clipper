"""Never hand a broken MP4 to a customer — probe video, audio & dimensions before upload."""
from __future__ import annotations

import logging
from pathlib import Path

from app.media.probe import MediaError, probe

log = logging.getLogger(__name__)


def validate_output(
    path: Path,
    *,
    expected_width: int,
    expected_height: int,
    expected_duration: float,
    tolerance: float = 1.5,
    require_audio: bool = False,
    srt_path: Path | None = None,
    require_captions: bool = False,
) -> dict:
    if not path.exists():
        raise MediaError("Rendered file does not exist")
    if path.stat().st_size < 10_000:
        raise MediaError("Rendered file is suspiciously small")

    info = probe(path)
    if abs(info.width - expected_width) > 2 or abs(info.height - expected_height) > 2:
        raise MediaError(
            f"Wrong dimensions: got {info.width}x{info.height}, expected {expected_width}x{expected_height}"
        )
    if expected_height > 0 and info.height > 0:
        expected_ratio = expected_width / expected_height
        actual_ratio = info.width / info.height
        if abs(actual_ratio - expected_ratio) > 0.03:
            raise MediaError(
                f"Wrong aspect ratio: got {actual_ratio:.3f}, expected {expected_ratio:.3f}"
            )
    if abs(info.duration_seconds - expected_duration) > tolerance:
        raise MediaError(
            f"Wrong duration: got {info.duration_seconds}s, expected ~{expected_duration}s"
        )
    if info.duration_seconds <= 1:
        raise MediaError("Rendered clip is too short")
    if not info.video_codec:
        raise MediaError("Rendered clip is missing a valid video stream")
    fps = getattr(info, "frame_rate", None)
    if fps is not None and fps <= 0:
        raise MediaError("Rendered clip has invalid frame rate (0 fps)")
    if require_audio and not info.has_audio:
        raise MediaError("Rendered clip lost its audio stream")
    if require_captions and (srt_path is None or not srt_path.exists() or srt_path.stat().st_size == 0):
        raise MediaError("Rendered clip is missing requested subtitle file")
    return info.as_dict()
