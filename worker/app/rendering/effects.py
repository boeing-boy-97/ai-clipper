"""Allowlisted FFmpeg video effects, color grades, burned-subtitle trim & audio mastering.

Every filter is compiled strictly from validated enums and clamped floats — arbitrary
user or LLM filter strings are never interpolated into FFmpeg invocations.
"""
from __future__ import annotations

import math

# Curated color-grade presets tuned for mobile Shorts / Reels / TikTok playback.
COLOR_GRADES: dict[str, str] = {
    "none": "",
    "vibrant": "eq=contrast=1.08:saturation=1.24:brightness=0.02,unsharp=3:3:0.35:3:3:0.0",
    "cinema": "eq=contrast=1.12:saturation=0.90:brightness=-0.02,colorbalance=rs=-0.03:gs=0.0:bs=0.05:rh=0.04:gh=0.01:bh=-0.03,vignette=PI/6",
    "warm": "eq=contrast=1.05:saturation=1.10:brightness=0.02,colorbalance=rs=0.05:gs=0.02:bs=-0.05:rh=0.04:gh=0.02:bh=-0.03",
    "crisp": "eq=contrast=1.10:saturation=1.06:gamma=1.02,unsharp=5:5:0.55:5:5:0.0",
    "bw": "hue=s=0,eq=contrast=1.18:brightness=-0.01,vignette=PI/5",
}

SAFE_COLOR_GRADES = frozenset(COLOR_GRADES.keys())
SAFE_WATERMARK_POSITIONS = frozenset({"top_left", "top_right", "bottom_left", "bottom_right"})

# Never trim more than 25% off the bottom of a source frame (matches OpenShorts HIGHEST_BAND=0.75).
MAX_SUBTITLE_TRIM_RATIO = 0.25


def clamp_subtitle_trim(ratio: float | None) -> float:
    if ratio is None:
        return 0.0
    try:
        v = float(ratio)
    except (TypeError, ValueError):
        return 0.0
    if not math.isfinite(v) or v <= 0.0:
        return 0.0
    return round(min(MAX_SUBTITLE_TRIM_RATIO, v), 4)


def subtitle_trim_filter(trim_ratio: float | None) -> str:
    """Crop an existing burned-in subtitle band off the bottom while preserving top-left origin."""
    r = clamp_subtitle_trim(trim_ratio)
    if r < 0.01:
        return ""
    keep = round(1.0 - r, 4)
    return f"crop=iw:trunc(ih*{keep:.4f}/2)*2:0:0"


def color_grade_filter(grade: str | None) -> str:
    key = (grade or "none").strip().lower()
    return COLOR_GRADES.get(key, "")


def fade_edges_filter(duration_seconds: float, *, enabled: bool = False, fade_s: float = 0.25) -> str:
    """Optional subtle video fade-in / fade-out so jump clips feel finished."""
    if not enabled or duration_seconds <= fade_s * 3:
        return ""
    out_start = round(max(0.0, duration_seconds - fade_s), 3)
    return f"fade=t=in:st=0:d={fade_s:.2f},fade=t=out:st={out_start:.3f}:d={fade_s:.2f}"


def audio_master_filter(*, normalize: bool = True, target_lufs: float = -16.0, fade_edges: bool = False, duration_seconds: float = 0.0) -> str:
    """Broadcast loudness normalization (`loudnorm`) + optional micro audio fades."""
    parts: list[str] = []
    if normalize:
        lufs = min(-10.0, max(-24.0, float(target_lufs)))
        if lufs == -16.0:
            parts.append("loudnorm=I=-16:TP=-1.5:LRA=11")
        else:
            parts.append(f"loudnorm=I={lufs:.1f}:TP=-1.5:LRA=11")
    if fade_edges and duration_seconds > 1.0:
        out_start = round(max(0.0, duration_seconds - 0.18), 3)
        parts.append(f"afade=t=in:st=0:d=0.12,afade=t=out:st={out_start:.3f}:d=0.18")
    return ",".join(parts)
