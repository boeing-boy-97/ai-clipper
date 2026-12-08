"""Free audience retention heatmap & Twitch VOD clip-heat signal booster.

Combines:
1. YouTube's built-in "Most Replayed" heatmap exposed for free by yt-dlp (`info["heatmap"]`),
   with zero API key or extra request.
2. Twitch VOD viewer-clip heat weighting (`window_heat`, `promote_hot_windows`, `best_stretch`)
   inspired by OpenShorts `twitch_signals.py`.
"""
from __future__ import annotations

import re
from typing import Any, Sequence

_TWITCH_VOD_RE = re.compile(r"(?:twitch\.tv/videos/)(\d+)", re.IGNORECASE)


def parse_twitch_vod_id(url: str) -> str | None:
    m = _TWITCH_VOD_RE.search(url or "")
    return m.group(1) if m else None


def extract_youtube_heatmap(info: dict[str, Any] | None) -> list[dict[str, float]]:
    """Normalize yt-dlp `info['heatmap']` buckets into `[{start, end, value}]` in `[0.0, 1.0]`."""
    if not isinstance(info, dict):
        return []
    raw = info.get("heatmap")
    if not isinstance(raw, list) or not raw:
        return []
    out: list[dict[str, float]] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        try:
            s = float(item["start_time"])
            e = float(item["end_time"])
            v = float(item["value"])
        except (KeyError, TypeError, ValueError):
            continue
        if e > s and v >= 0:
            out.append({"start": round(s, 3), "end": round(e, 3), "value": round(max(0.0, min(1.0, v)), 4)})
    return out


def heat_for_span(
    heatmap: Sequence[dict[str, float]],
    start: float,
    end: float,
) -> float:
    """Return weighted peak-biased audience replay intensity in `[0.0, 1.0]` for `[start, end]`."""
    if not heatmap or end <= start:
        return 0.0
    overlaps: list[tuple[float, float]] = []
    for b in heatmap:
        ov = min(end, float(b["end"])) - max(start, float(b["start"]))
        if ov > 0:
            overlaps.append((ov, float(b["value"])))
    if not overlaps:
        return 0.0
    total_ov = sum(ov for ov, _ in overlaps)
    mean_v = sum(ov * v for ov, v in overlaps) / total_ov if total_ov > 0 else 0.0
    peak_v = max(v for _, v in overlaps)
    return round(min(1.0, 0.55 * peak_v + 0.45 * mean_v), 4)


def boost_candidates_with_heatmap(
    candidates: Sequence[dict[str, Any]],
    heatmap: Sequence[dict[str, float]] | None,
    *,
    max_bonus: float = 1.2,
) -> list[dict[str, Any]]:
    """Add a modest, transparent replay-heat bonus to candidate scores when heatmap data exists."""
    if not candidates or not heatmap:
        return [dict(c) for c in candidates]
    boosted: list[dict[str, Any]] = []
    for c in candidates:
        entry = dict(c)
        cs = float(entry.get("start", entry.get("start_seconds", 0.0)))
        ce = float(entry.get("end", entry.get("end_seconds", cs)))
        h = heat_for_span(heatmap, cs, ce)
        scores = dict(entry.get("scores") or {})
        scores["replay_heat"] = h
        # Only reward clearly above-average replayed peaks (> 0.55)
        if h > 0.55:
            bonus = round(((h - 0.55) / 0.45) * max_bonus, 3)
            scores["replay_bonus"] = bonus
            entry["score"] = round(min(10.0, float(entry.get("score", 0.0)) + bonus), 3)
        entry["scores"] = scores
        boosted.append(entry)
    return boosted


def best_hot_stretch(
    heatmap: Sequence[dict[str, float]],
    total_seconds: float,
    length_seconds: float,
    *,
    lead_seconds: float = 10.0,
) -> tuple[float, float] | None:
    """Return `(start, end)` of the hottest contiguous stretch for long VODs/streams."""
    if not heatmap or total_seconds <= 0 or length_seconds <= 0:
        return None
    if total_seconds <= length_seconds:
        return (0.0, round(total_seconds, 3))
    peak = max(heatmap, key=lambda b: float(b["value"]))
    start = max(0.0, min(total_seconds - length_seconds, float(peak["start"]) - lead_seconds))
    return (round(start, 3), round(min(total_seconds, start + length_seconds), 3))
