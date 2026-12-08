"""Lightweight active-speaker attribution from mouth movement + FFmpeg audio RMS.

Inspired by OpenShorts `active_speaker.py`. Answers whether two faces in a wide
two-shot are genuinely taking turns speaking (worth `split` layout) or one person
sits silent while the other holds the floor (better as single `crop`). Pure math
is stdlib-only so it runs on lean free CPU containers without PyTorch/diarization.
"""
from __future__ import annotations

import array
import math
import subprocess
from pathlib import Path
from typing import Sequence

WINDOW_SECONDS = 0.4
AUDIO_FLOOR = 0.18
MIN_MARGIN = 0.15
MIN_SHARE = 0.20


def mouth_region(
    box: tuple[float, float, float, float],
    frame_w: int,
    frame_h: int,
    *,
    scale: float = 1.0,
) -> tuple[int, int, int, int]:
    """Return `(x0, y0, x1, y1)` pixel box centered on the lower jaw / mouth region."""
    s = scale if scale > 0 else 1.0
    x, y, w, h = (v / s for v in box)
    cx = x + w / 2.0
    my = y + h * 0.72
    hw = w * 0.36
    hh = h * 0.22
    x0 = int(max(0, min(cx - hw, frame_w - 1)))
    x1 = int(max(x0 + 1, min(cx + hw, frame_w)))
    y0 = int(max(0, min(my - hh, frame_h - 1)))
    y1 = int(max(y0 + 1, min(my + hh, frame_h)))
    return x0, y0, x1, y1


def audio_envelope(
    video_path: Path | str,
    start_s: float,
    duration_s: float,
    *,
    window_s: float = WINDOW_SECONDS,
    ffmpeg_bin: str = "ffmpeg",
) -> list[float]:
    """Per-window normalized RMS audio energy (`[0.0, 1.0]`). Stdlib `array` — no numpy required."""
    if duration_s <= 0:
        return []
    try:
        raw = subprocess.run(
            [
                ffmpeg_bin, "-v", "error",
                "-ss", f"{max(0.0, start_s):.4f}",
                "-t", f"{duration_s:.4f}",
                "-i", str(video_path),
                "-vn", "-ac", "1", "-ar", "8000", "-f", "s16le", "-",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=90,
        ).stdout
    except (OSError, subprocess.SubprocessError):
        return []
    if not raw or len(raw) < 2:
        return []
    # Trim odd trailing byte if present
    samples = array.array("h")
    samples.frombytes(raw[: len(raw) - (len(raw) % 2)])
    per_win = max(1, int(8000 * window_s))
    n_win = len(samples) // per_win
    if n_win < 1:
        return []
    rms_vals: list[float] = []
    for i in range(n_win):
        chunk = samples[i * per_win : (i + 1) * per_win]
        mean_sq = sum(v * v for v in chunk) / per_win
        rms_vals.append(math.sqrt(mean_sq))
    peak = max(rms_vals) if rms_vals else 0.0
    return [round(v / peak, 4) for v in rms_vals] if peak > 0 else [0.0] * n_win


def normalise_activity(activity: Sequence[float]) -> list[float]:
    """Rescale one speaker's mouth motion onto its own `[0, 1]` range to remove lighting bias."""
    if not activity:
        return []
    lo = min(activity)
    hi = max(activity)
    span = hi - lo
    if span <= 1e-9:
        return [0.0 for _ in activity]
    return [round((v - lo) / span, 4) for v in activity]


def attribute_windows(
    left_activity: Sequence[float],
    right_activity: Sequence[float],
    audio_env: Sequence[float] | None = None,
    *,
    audio_floor: float = AUDIO_FLOOR,
    min_margin: float = MIN_MARGIN,
) -> list[int | None]:
    """Return per-window winning speaker index (`0` = left, `1` = right, `None` = unclear/silent)."""
    n = min(len(left_activity), len(right_activity))
    if n == 0:
        return []
    ln = normalise_activity(left_activity[:n])
    rn = normalise_activity(right_activity[:n])
    winners: list[int | None] = []
    for i in range(n):
        if audio_env and i < len(audio_env) and audio_env[i] < audio_floor:
            winners.append(None)
            continue
        total = ln[i] + rn[i]
        if total <= 1e-6:
            winners.append(None)
            continue
        diff = (ln[i] - rn[i]) / total
        if diff >= min_margin:
            winners.append(0)
        elif -diff >= min_margin:
            winners.append(1)
        else:
            winners.append(None)
    return winners


def speaker_shares(winners: Sequence[int | None]) -> tuple[float, float, int]:
    """Return `(left_share, right_share, attributed_count)`."""
    l_cnt = sum(1 for w in winners if w == 0)
    r_cnt = sum(1 for w in winners if w == 1)
    total = l_cnt + r_cnt
    if total == 0:
        return 0.0, 0.0, 0
    return round(l_cnt / total, 4), round(r_cnt / total, 4), total


def is_conversation(winners: Sequence[int | None], *, min_share: float = MIN_SHARE, min_votes: int = 3) -> bool:
    """True when both speakers actively hold at least `min_share` of attributed speech windows."""
    ls, rs, votes = speaker_shares(winners)
    return votes >= min_votes and ls >= min_share and rs >= min_share


def hold_speaker(winners: Sequence[int | None], *, min_hold: int = 3) -> list[int]:
    """Hysteresis smoothing so brief nods/blinks do not cause frantic camera cuts."""
    out: list[int] = []
    current = next((w for w in winners if w is not None), 0)
    pending: int | None = None
    streak = 0
    for w in winners:
        if w is None or w == current:
            pending = None
            streak = 0
            out.append(current)
            continue
        if w == pending:
            streak += 1
        else:
            pending = w
            streak = 1
        if streak >= max(1, min_hold):
            current = w
            pending = None
            streak = 0
        out.append(current)
    return out
