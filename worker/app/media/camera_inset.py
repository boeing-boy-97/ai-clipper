"""Webcam inset corner detector for OBS / Loom / Zoom screen recordings.

Inspired by OpenShorts `camera_inset.py`. Separates a true corner-anchored webcam
overlay (small, horizontally off-center, pinned to the same corner across frames)
from a centered presenter walking around in a room. Pure geometry helpers are
stdlib-only; optional OpenCV frame sampling fails open to `bottom_right`.
"""
from __future__ import annotations

import statistics
from pathlib import Path
from typing import Sequence

CORNER_MARGIN = 0.22
MAX_SUBJECT_HEIGHT = 0.36
MIN_HORIZONTAL_OFFSET = 0.18
MAX_CENTER_SPREAD = 0.06


def nearest_corner(box: tuple[float, float, float, float], frame_w: float, frame_h: float) -> str:
    """Return `top_left | top_right | bottom_left | bottom_right` for `(x, y, w, h)`."""
    x, y, w, h = box
    cx = x + w / 2.0
    cy = y + h / 2.0
    horiz = "left" if cx < frame_w / 2.0 else "right"
    vert = "top" if cy < frame_h / 2.0 else "bottom"
    return f"{vert}_{horiz}"


def is_cornered(
    box: tuple[float, float, float, float],
    frame_w: float,
    frame_h: float,
    *,
    margin: float = CORNER_MARGIN,
) -> bool:
    """True when `(x, y, w, h)` is small, off-center horizontally, and near an edge."""
    if frame_w <= 0 or frame_h <= 0:
        return False
    x, y, w, h = box
    if w <= 0 or h <= 0 or h > frame_h * MAX_SUBJECT_HEIGHT:
        return False
    cx_norm = (x + w / 2.0) / frame_w
    if abs(cx_norm - 0.5) < MIN_HORIZONTAL_OFFSET:
        return False
    near_edge = (
        x <= frame_w * margin
        or (x + w) >= frame_w * (1.0 - margin)
        or y <= frame_h * margin
        or (y + h) >= frame_h * (1.0 - margin)
    )
    return near_edge


def pick_stable_corner(
    frame_boxes: Sequence[Sequence[tuple[float, float, float, float]]],
    frame_w: float,
    frame_h: float,
    *,
    default: str = "bottom_right",
) -> str | None:
    """Return the pinned webcam corner name across frames, or None if no stable inset exists."""
    hits: list[tuple[str, float, float]] = []
    for boxes in frame_boxes:
        cornered = [b for b in boxes if is_cornered(b, frame_w, frame_h)]
        if not cornered:
            continue
        # Prefer the largest cornered face
        best = max(cornered, key=lambda b: b[2] * b[3])
        c_name = nearest_corner(best, frame_w, frame_h)
        cx = (best[0] + best[2] / 2.0) / frame_w
        cy = (best[1] + best[3] / 2.0) / frame_h
        hits.append((c_name, cx, cy))
    if len(hits) < 2:
        return None
    counts: dict[str, list[tuple[float, float]]] = {}
    for name, cx, cy in hits:
        counts.setdefault(name, []).append((cx, cy))
    winner, pts = max(counts.items(), key=lambda kv: len(kv[1]))
    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    if (max(xs) - min(xs)) > MAX_CENTER_SPREAD * 2.5 or (max(ys) - min(ys)) > MAX_CENTER_SPREAD * 2.5:
        return default if len(pts) >= 3 else None
    if statistics.pstdev(xs) > MAX_CENTER_SPREAD:
        return None
    return winner


def detect_speaker_corner(
    video: Path,
    start: float,
    end: float,
    *,
    sample_count: int = 6,
    fallback: str = "bottom_right",
) -> str:
    """Auto-detect OBS/Loom presenter webcam corner when optional OpenCV is installed."""
    try:
        import cv2  # type: ignore
    except ImportError:
        return fallback
    cascade_path = getattr(getattr(cv2, "data", None), "haarcascades", "") + "haarcascade_frontalface_default.xml"
    cascade = cv2.CascadeClassifier(cascade_path)
    if cascade.empty():
        return fallback
    cap = cv2.VideoCapture(str(video))
    if not cap.isOpened():
        return fallback
    frame_boxes: list[list[tuple[float, float, float, float]]] = []
    fw, fh = 0.0, 0.0
    try:
        span = max(0.5, float(end) - float(start))
        steps = max(2, min(8, int(sample_count)))
        for i in range(steps):
            cap.set(cv2.CAP_PROP_POS_MSEC, (float(start) + span * ((i + 0.5) / steps)) * 1000.0)
            ok, frame = cap.read()
            if not ok or frame is None:
                continue
            fh, fw = float(frame.shape[0]), float(frame.shape[1])
            gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
            faces = cascade.detectMultiScale(gray, scaleFactor=1.12, minNeighbors=4, minSize=(28, 28))
            frame_boxes.append([(float(x), float(y), float(w), float(h)) for (x, y, w, h) in faces])
    finally:
        cap.release()
    if fw <= 0 or fh <= 0:
        return fallback
    return pick_stable_corner(frame_boxes, fw, fh, default=fallback) or fallback
