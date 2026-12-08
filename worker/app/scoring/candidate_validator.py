"""AI timestamps are suggestions — this module turns them into legal edit points."""
from __future__ import annotations

import logging

from app.media.scene_detector import snap_to_scene

log = logging.getLogger(__name__)


def _snap_to_boundaries(
    candidate: dict,
    segments: list[dict],
    tolerance: float = 8.0,
    scenes: list[float] | None = None,
) -> dict:
    if not segments:
        return candidate
    start = float(candidate["start"])
    end = float(candidate["end"])

    best_start, best_delta = start, tolerance + 1
    for seg in segments:
        delta = abs(seg["start"] - start)
        if delta < best_delta:
            best_start, best_delta = seg["start"], delta
    if best_delta <= tolerance:
        start = max(0.0, best_start - 0.35)  # tiny lead-in so the hook is not clipped

    best_end, best_delta = end, tolerance + 1
    for seg in segments:
        delta = abs(seg["end"] - end)
        if delta < best_delta:
            best_end, best_delta = seg["end"], delta
    if best_delta <= tolerance:
        end = best_end + 0.35

    # Gently pull edges onto nearby hard visual scene cuts when safe (< 1.2s from sentence boundary)
    if scenes:
        snapped_s = snap_to_scene(start, scenes, max_delta=1.2)
        snapped_e = snap_to_scene(end, scenes, max_delta=1.2)
        if snapped_e > snapped_s + 3.0:
            start, end = max(0.0, snapped_s), snapped_e

    candidate = {**candidate, "start": round(start, 2), "end": round(end, 2)}
    return candidate


def validate(candidates: list[dict], *, segments: list[dict], duration: float,
             min_duration: float, max_duration: float, hard_max: float = 195.0,
             scenes: list[float] | None = None,
             allow_sparse_speech: bool = False) -> tuple[list[dict], list[dict]]:
    """Returns (valid, rejected). Rejections are kept for debugging/analytics."""
    valid: list[dict] = []
    rejected: list[dict] = []

    def reject(c: dict, why: str) -> None:
        rejected.append({**c, "rejected_reason": why})

    for raw in candidates:
        try:
            start = float(raw.get("start"))
            end = float(raw.get("end"))
        except (TypeError, ValueError):
            reject(raw, "non-numeric timestamps")
            continue

        if start >= duration or end <= 0 or end <= start:
            reject(raw, "timestamps out of media bounds")
            continue

        c = _snap_to_boundaries({**raw, "start": start, "end": end}, segments, scenes=scenes)
        start, end = c["start"], c["end"]

        if start < 0:
            reject(c, "negative start")
            continue
        if end > duration:
            end = min(end, duration - 0.5)
        span = end - start
        if span <= 3:
            reject(c, "clip too short")
            continue
        if span > hard_max:
            reject(c, f"clip exceeds hard max ({hard_max:.0f}s)")
            continue
        if span < min_duration * 0.75:
            reject(c, "below requested duration")
            continue
        if span > max_duration * 1.35:
            reject(c, "above requested duration")
            continue

        excerpt = " ".join(s["text"] for s in segments if s["end"] > start and s["start"] < end)
        if not allow_sparse_speech and len(excerpt.split()) < 12:
            reject(c, "too little speech in range")
            continue

        c.update({
            "start": round(start, 2),
            "end": round(end, 2),
            "transcript_excerpt": (raw.get("transcript_excerpt") or excerpt)[:1200],
        })
        valid.append(c)

    # overlap suppression: keep the higher-scoring of two overlapping candidates
    valid.sort(key=lambda x: -_raw_score(x))
    kept: list[dict] = []
    for c in valid:
        if any(_overlap(c, k) > 0.45 for k in kept):
            reject(c, "overlaps a stronger candidate")
            continue
        kept.append(c)

    log.info("validator: %d valid, %d rejected", len(kept), len(rejected))
    return kept, rejected


def _overlap(a: dict, b: dict) -> float:
    inter = max(0.0, min(a["end"], b["end"]) - max(a["start"], b["start"]))
    shorter = min(a["end"] - a["start"], b["end"] - b["start"]) or 1
    return inter / shorter


def _raw_score(c: dict) -> float:
    scores = c.get("scores") or {}
    try:
        return sum(float(v) for v in scores.values() if isinstance(v, (int, float)))
    except Exception:
        return 0.0
