"""Length-scaled clip planning, balanced batching, sparse-speech & source-range helpers.

Inspired by OpenShorts `clip_selection.py`:
- Short videos (<30 min) score compact windows without starving clip count.
- Long streams / podcasts (1–5 hours) scale candidate shortlist proportionally so moments
  are surfaced across the entire runtime instead of only the opening 15 minutes.
- Balanced batching (`score_batches`) prevents a tiny trailing batch of 1 window from
  skewing relative ranking.
- Sparse-speech guard detects music-only / mic-muted recordings (`<8` total words OR
  `<5` words/min) so the pipeline reports an explicit diagnostic rather than cutting noise.
- Optional `source_start` / `source_end` lets users clip only a chosen segment of a long source.
"""
from __future__ import annotations

import math
from typing import TypeVar

T = TypeVar("T")

MIN_SPEECH_WORDS = 8
MIN_SPEECH_WORDS_PER_MIN = 5.0
LONG_SECONDS_PER_CLIP = 300.0  # 1 extra floor clip per 5 minutes of long-form source
MAX_CLIPS_PER_JOB = 25


def is_speech_sparse(segments: list[dict], duration_seconds: float) -> tuple[bool, dict]:
    """Return `(sparse, stats)` when speech is absent or far too sparse for transcript clipping."""
    word_count = sum(len(str(s.get("text") or "").split()) for s in (segments or []))
    minutes = max(0.25, float(duration_seconds or 0.0) / 60.0)
    wpm = round(word_count / minutes, 2)
    sparse = word_count < MIN_SPEECH_WORDS or (duration_seconds >= 30.0 and wpm < MIN_SPEECH_WORDS_PER_MIN)
    return sparse, {"word_count": word_count, "words_per_min": wpm, "duration_seconds": round(float(duration_seconds or 0.0), 1)}


def length_floor(duration_seconds: float, *, max_clips: int = MAX_CLIPS_PER_JOB) -> int:
    """Minimum recommended clips for a source of `duration_seconds` when count isn't pinned."""
    dur = max(0.0, float(duration_seconds))
    if dur < 180:
        return 2
    if dur < 1800:
        return min(8, max(3, int(dur // 240) + 2))
    return min(max_clips, max(6, int(math.ceil(dur / LONG_SECONDS_PER_CLIP))))


def shortlist_target(duration_seconds: float, wanted: int) -> int:
    """Number of transcript windows to shortlist for detailed clip extraction."""
    dur = max(0.0, float(duration_seconds))
    if dur <= 1800:
        return min(10, max(3, int(dur // 90) + 2, wanted))
    return min(60, max(10, int(math.ceil(max(wanted, length_floor(dur)) * 5 / 3))))


def build_scoring_windows(
    duration_seconds: float,
    *,
    window_seconds: float = 420.0,
    overlap_seconds: float = 20.0,
    source_start: float | None = None,
    source_end: float | None = None,
) -> list[tuple[float, float]]:
    """Partition `[start, end]` into overlapping analysis windows."""
    start = max(0.0, float(source_start or 0.0))
    end = float(duration_seconds)
    if source_end is not None and float(source_end) > start + 10.0:
        end = min(end, float(source_end))
    if end <= start:
        return []
    win = max(60.0, float(window_seconds))
    step = max(30.0, win - max(0.0, float(overlap_seconds)))
    windows: list[tuple[float, float]] = []
    cursor = start
    while cursor < end:
        we = min(cursor + win, end)
        windows.append((round(cursor, 2), round(we, 2)))
        if we >= end:
            break
        cursor += step
    return windows


def score_batches(items: list[T], max_batch_size: int = 8) -> list[list[T]]:
    """Split `items` into near-equal batches so no trailing singleton batch exists."""
    n = len(items)
    if n == 0:
        return []
    cap = max(1, int(max_batch_size))
    num_batches = int(math.ceil(n / cap))
    base, extra = divmod(n, num_batches)
    batches: list[list[T]] = []
    idx = 0
    for b in range(num_batches):
        size = base + (1 if b < extra else 0)
        batches.append(items[idx : idx + size])
        idx += size
    return batches


def filter_segments_by_range(
    segments: list[dict],
    source_start: float | None = None,
    source_end: float | None = None,
) -> list[dict]:
    """Keep only transcript segments overlapping optional `[source_start, source_end]`."""
    if source_start is None and source_end is None:
        return segments
    lo = max(0.0, float(source_start or 0.0))
    hi = float(source_end) if source_end is not None else float("inf")
    if hi <= lo:
        return segments
    return [
        s for s in segments
        if float(s.get("end", 0.0)) > lo and float(s.get("start", 0.0)) < hi
    ]
