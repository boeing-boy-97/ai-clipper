"""Smart face-aware auto Y-placement for hook banners.

Inspired by OpenShorts `hook_placement.py`. Instead of blindly stamping hooks
at a fixed 20% top band (often right across a speaker's forehead), scores
candidate vertical positions between top/bottom platform UI safe zones, dodging
known bottom & seam caption bands and minimizing overlap with expanded head boxes.
"""
from __future__ import annotations

from typing import Sequence

TOP_MARGIN = 0.06
BOTTOM_UI = 0.80
DEFAULT_HOOK_Y = 0.14
BOTTOM_CAPTIONS = (0.70, 0.88)
SEAM_CAPTIONS = (0.42, 0.58)
MOVE_PENALTY = 0.05
STEP = 0.01


def head_box(face: tuple[float, float, float, float]) -> tuple[float, float, float, float]:
    """Grow a normalized `(x0, y0, x1, y1)` face box upward to include forehead & hair."""
    x0, y0, x1, y1 = face
    w = max(0.0, x1 - x0)
    h = max(0.0, y1 - y0)
    return (
        max(0.0, x0 - 0.15 * w),
        max(0.0, y0 - 0.55 * h),
        min(1.0, x1 + 0.15 * w),
        min(1.0, y1 + 0.20 * h),
    )


def _overlap_share(rect: tuple[float, float, float, float], box: tuple[float, float, float, float]) -> float:
    ix = min(rect[2], box[2]) - max(rect[0], box[0])
    iy = min(rect[3], box[3]) - max(rect[1], box[1])
    if ix <= 0 or iy <= 0:
        return 0.0
    area = (box[2] - box[0]) * (box[3] - box[1])
    return (ix * iy) / area if area > 0 else 0.0


def face_cost(
    rect: tuple[float, float, float, float],
    frames: Sequence[Sequence[tuple[float, float, float, float]]],
) -> float:
    """Mean normalized head-box coverage across sampled frames."""
    if not frames:
        return 0.0
    total = 0.0
    for faces in frames:
        total += sum(_overlap_share(rect, head_box(f)) for f in (faces or ()))
    return total / len(frames)


def caption_bands(layout_mode: str, *, has_captions: bool = True) -> list[tuple[float, float]]:
    if not has_captions:
        return []
    mode = (layout_mode or "crop").strip().lower()
    if mode in {"split", "screencast", "panel"}:
        return [SEAM_CAPTIONS]
    return [BOTTOM_CAPTIONS]


def choose_hook_y(
    frames: Sequence[Sequence[tuple[float, float, float, float]]],
    *,
    hook_height: float = 0.11,
    hook_x_span: tuple[float, float] = (0.08, 0.92),
    layout_mode: str = "crop",
    has_captions: bool = True,
    preferred_y: float = DEFAULT_HOOK_Y,
) -> float:
    """Choose the best top fraction `y0` for the hook banner, avoiding faces & caption bands."""
    hh = max(0.05, min(0.28, float(hook_height)))
    bands = caption_bands(layout_mode, has_captions=has_captions)
    hi = max(TOP_MARGIN, BOTTOM_UI - hh)

    best_y = max(TOP_MARGIN, min(hi, preferred_y))
    best_score = float("inf")
    steps = max(1, int(round((hi - TOP_MARGIN) / STEP)))
    for i in range(steps + 1):
        y0 = round(TOP_MARGIN + i * STEP, 4)
        y1 = y0 + hh
        if any(not (y1 <= b0 or y0 >= b1) for b0, b1 in bands):
            continue
        rect = (hook_x_span[0], y0, hook_x_span[1], y1)
        score = face_cost(rect, frames) + MOVE_PENALTY * abs(y0 - preferred_y)
        if score < best_score:
            best_score = score
            best_y = y0
    return round(best_y, 4)


def choose_margin_v(
    frame_height: int,
    frames: Sequence[Sequence[tuple[float, float, float, float]]] = (),
    *,
    layout_mode: str = "crop",
    has_captions: bool = True,
) -> int:
    """Return ASS top-aligned `MarginV` pixels for the hook style."""
    if not frames:
        # Screencast puts slides at top, so hug the top margin lightly; default is 13%
        frac = 0.065 if layout_mode == "screencast" else 0.13
        return max(48, int(round(frame_height * frac)))
    y0 = choose_hook_y(frames, layout_mode=layout_mode, has_captions=has_captions)
    return max(48, int(round(frame_height * y0)))
