"""Lightweight FFmpeg scene-boundary detector for cleaner clip cut points.

Uses FFmpeg's built-in `select=gt(scene,T),showinfo` filter so no ML/GPU runtime
or extra RAM is required. Always fails open to `[]` if a video has no sharp cuts
or FFmpeg exceeds the safety timeout.
"""
from __future__ import annotations

import logging
import re
import subprocess
from pathlib import Path

from app.config import CONFIG

log = logging.getLogger(__name__)

_PTS_TIME_RE = re.compile(r"pts_time:\s*([0-9]+(?:\.[0-9]+)?)")


def parse_scene_timestamps(stderr_text: str) -> list[float]:
    """Extract sorted, deduplicated scene cut timestamps (seconds) from FFmpeg showinfo output."""
    found: list[float] = []
    for match in _PTS_TIME_RE.finditer(stderr_text or ""):
        try:
            t = round(float(match.group(1)), 3)
        except ValueError:
            continue
        if t > 0.0 and (not found or t - found[-1] >= 0.4):
            found.append(t)
    return found


def detect_scenes(
    video: Path,
    *,
    threshold: float = 0.32,
    max_duration: float = 3600.0,
    timeout: int = 120,
    max_cuts: int = 500,
) -> list[float]:
    """Return sorted scene-change timestamps (seconds). Returns `[]` on error/timeout."""
    threshold = max(0.05, min(0.9, float(threshold)))
    cmd = [
        CONFIG.ffmpeg,
        "-hide_banner",
        "-loglevel",
        "info",
        "-i",
        str(video),
        "-t",
        f"{max(1.0, float(max_duration)):.1f}",
        "-vf",
        f"scale=320:-2,select='gt(scene,{threshold:.2f})',showinfo",
        "-an",
        "-f",
        "null",
        "-",
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, check=False)
    except (OSError, subprocess.TimeoutExpired) as exc:
        log.warning("scene detection skipped for %s: %s", video.name, exc)
        return []
    cuts = parse_scene_timestamps(proc.stderr)[:max_cuts]
    log.info("scene detection found %d cut(s) in %s (threshold=%.2f)", len(cuts), video.name, threshold)
    return cuts


def snap_to_scene(timestamp: float, scenes: list[float], *, max_delta: float = 1.6) -> float:
    """Snap `timestamp` to the closest scene boundary within `max_delta` seconds."""
    if not scenes or max_delta <= 0:
        return timestamp
    best = timestamp
    best_dist = max_delta + 1.0
    for cut in scenes:
        dist = abs(cut - timestamp)
        if dist < best_dist:
            best = cut
            best_dist = dist
    return round(best, 2) if best_dist <= max_delta else timestamp
