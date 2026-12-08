"""Weighted 7-factor ranking + topic-diversity selection.

S = 0.22*hook + 0.16*clarity + 0.16*standalone + 0.15*value
  + 0.11*relevance + 0.10*emotion + 0.10*ending
(weights are normalised over whichever factors the model actually returned, so
legacy 6-factor payloads remain 100% compatible)
"""
from __future__ import annotations

import logging
import re

log = logging.getLogger(__name__)

WEIGHTS = {
    "hook": 0.22,
    "clarity": 0.16,
    "standalone": 0.16,
    "value": 0.15,
    "relevance": 0.11,
    "emotion": 0.10,
    "ending": 0.10,
}
STOP = set(
    "the a an and or but of to in on for with is are was were be been it this that these those you your i we they "
    "he she them his her our their as at by from not no so if then than too very can will just do does did have has "
    "had what when where who why how about into over under more most some any all one two".split()
)


def score_candidate(c: dict) -> tuple[float, dict]:
    scores = c.get("scores") or {}
    used = {k: float(scores.get(k, 0)) for k in WEIGHTS}
    weight_sum = sum(w for k, w in WEIGHTS.items() if k in scores) or 1.0
    total = sum(used[k] * WEIGHTS[k] for k in WEIGHTS) / weight_sum
    # Short clips are penalised because they rarely stand alone well.
    span = c["end"] - c["start"]
    duration_factor = 1.0
    if span < 12:
        duration_factor = 0.85
        total *= duration_factor
    detail = {
        **used,
        "duration_factor": duration_factor,
        "final": round(total, 3),
    }
    return round(total, 3), detail


def _keywords(text: str) -> set[str]:
    return {w for w in re.findall(r"[a-z']{4,}", text.lower()) if w not in STOP}


def select_best(candidates: list[dict], *, wanted: int, max_topic_similarity: float = 0.55) -> list[dict]:
    scored: list[dict] = []
    for c in candidates:
        total, detail = score_candidate(c)
        scored.append({**c, "score": total, "scores": {**(c.get("scores") or {}), **detail}})
    scored.sort(key=lambda x: -x["score"])

    chosen: list[dict] = []
    seen_topics: list[set[str]] = []
    for c in scored:
        if len(chosen) >= wanted:
            break
        kw = _keywords(f"{c.get('hook','')} {c.get('title','')} {c.get('transcript_excerpt','')}")
        similarity = 0.0
        if kw:
            similarity = max((len(kw & s) / len(kw | s) for s in seen_topics), default=0.0)
        if similarity > max_topic_similarity:
            log.info("dropping near-duplicate topic: %s", c.get("hook"))
            continue
        chosen.append(c)
        seen_topics.append(kw)

    # graceful top-up if diversity filtering was too aggressive
    if len(chosen) < wanted:
        for c in scored:
            if c in chosen or len(chosen) >= wanted:
                continue
            chosen.append(c)
    return chosen


def heuristic_candidates(segments: list[dict], *, min_d: float, max_d: float, wanted: int) -> list[dict]:
    """Fallback when no AI key is configured: pick dense, question/answer-heavy windows."""
    import math

    if not segments:
        return []
    duration = segments[-1]["end"]
    target = max(min_d, min(max_d, 45.0))
    out: list[dict] = []
    cursor = 0.0
    idx = 0
    while cursor + target <= duration and len(out) < wanted:
        window = [s for s in segments if s["end"] > cursor and s["start"] < cursor + target]
        if not window:
            cursor += target
            continue
        text = " ".join(s["text"] for s in window)
        words = len(text.split())
        density = words / max(1.0, window[-1]["end"] - window[0]["start"])
        bonus = 0.4 if re.search(r"\b(why|how|mistake|secret|never|always|biggest|lesson)\b", text, re.I) else 0.0
        base = min(10.0, 4 + density * 4 + bonus + min(1.5, math.log10(max(words, 1))))
        out.append({
            "start": round(window[0]["start"], 2),
            "end": round(window[-1]["end"], 2),
            "hook": (window[0]["text"][:70] or f"Moment {idx + 1}"),
            "title": (window[0]["text"][:60] or f"Clip {idx + 1}"),
            "reason": "Selected by the offline keyword/heuristic scorer",
            "category": "insight",
            "transcript_excerpt": text[:600],
            "scores": {"hook": base, "clarity": base, "standalone": base - 0.5,
                       "value": base, "relevance": base - 0.5, "emotion": base - 2, "ending": base - 1},
        })
        idx += 1
        cursor = window[-1]["end"] + 1.0
    return out


def silent_video_candidates(
    *,
    duration: float,
    min_d: float,
    max_d: float,
    wanted: int,
    scenes: list[float] | None = None,
    source_start: float | None = None,
    source_end: float | None = None,
) -> list[dict]:
    """Scene-aligned / evenly spread candidates for silent, gaming, music, or sparse-speech videos.

    Inspired by OpenShorts sparse-speech fallback — lets videos without speech still yield
    clean vertical clips at $0.00 cost instead of crashing with 'No speech detected'.
    """
    lo = max(0.0, float(source_start)) if source_start is not None else 0.0
    hi = min(float(duration), float(source_end)) if source_end is not None else float(duration)
    span = hi - lo
    if span < max(5.0, min(min_d, 10.0)):
        return []

    target = max(min(min_d, span), min(max_d, 30.0, span))
    count = max(1, min(int(wanted), max(1, int(span // max(10.0, target * 0.85)))))
    scene_pts = sorted(t for t in (scenes or []) if lo <= t <= hi - target)

    out: list[dict] = []
    step = (span - target) / max(1, count - 1) if count > 1 else 0.0
    for i in range(count):
        raw_s = lo + i * step
        # Snap gently onto a nearby visual scene cut within ±4s when available
        snapped = min(scene_pts, key=lambda t: abs(t - raw_s), default=raw_s)
        cs = round(snapped if abs(snapped - raw_s) <= 4.0 else raw_s, 2)
        ce = round(min(hi, cs + target), 2)
        if ce - cs < 5.0:
            continue
        out.append({
            "start": cs,
            "end": ce,
            "hook": f"Visual highlight {i + 1}",
            "title": f"Highlight {i + 1}",
            "reason": "Selected via sparse-speech visual/scene fallback (free mode)",
            "category": "visual",
            "transcript_excerpt": "",
            "scores": {
                "hook": 6.0, "clarity": 6.0, "standalone": 6.0,
                "value": 5.5, "relevance": 5.5, "emotion": 5.5, "ending": 5.5,
            },
        })
    return out
