"""OpenShorts-inspired lightweight face & subject framing analyzer.

Keeps default 512 MB worker deployments lean (no PyTorch/GPU needed):
- If optional `cv2` (`opencv-python-headless`, see `requirements-vision.txt`) is installed,
  samples up to `sample_count` frames inside `[start, end]`, runs Haar frontal-face detection,
  computes the median horizontal subject center (`crop_bias` in `[0.0, 1.0]`) to suppress jitter,
  and flags `two_speaker=True` when two prominent faces sit on opposite halves of the frame.
- Otherwise falls back cleanly to `(fallback_bias, False, "center_fallback")`.
"""
from __future__ import annotations

import logging
import statistics
from dataclasses import dataclass
from pathlib import Path
from typing import Sequence

log = logging.getLogger(__name__)


@dataclass(frozen=True)
class FramingAnalysis:
    crop_bias: float
    two_speaker: bool
    strategy: str
    samples_checked: int = 0
    faces_detected: int = 0


def summarize_face_boxes(
    frame_boxes: Sequence[Sequence[tuple[float, float, float, float]]],
    frame_width: float,
    *,
    fallback_bias: float = 0.5,
) -> FramingAnalysis:
    """Pure framing reducer over per-frame `(x, y, w, h)` face detections.

    Separated from OpenCV I/O so median stabilization, outlier rejection, and
    dual-speaker split detection are deterministically unit-testable.
    """
    fallback = max(0.0, min(1.0, float(fallback_bias)))
    if frame_width <= 0 or not frame_boxes:
        return FramingAnalysis(fallback, False, "center_fallback", samples_checked=len(frame_boxes))

    primary_centers: list[float] = []
    two_speaker_frames = 0
    total_faces = 0

    for boxes in frame_boxes:
        valid = [b for b in boxes if b[2] > 0 and b[3] > 0]
        if not valid:
            continue
        total_faces += len(valid)
        # Sort largest area first
        valid.sort(key=lambda b: b[2] * b[3], reverse=True)
        bx, _by, bw, bh = valid[0]
        cx = (bx + bw / 2.0) / frame_width
        primary_centers.append(max(0.0, min(1.0, cx)))

        if len(valid) >= 2:
            x1 = (valid[0][0] + valid[0][2] / 2.0) / frame_width
            x2 = (valid[1][0] + valid[1][2] / 2.0) / frame_width
            a1 = valid[0][2] * valid[0][3]
            a2 = valid[1][2] * valid[1][3]
            # Secondary speaker must be meaningfully sized and on the opposite side of the frame
            if a2 >= a1 * 0.35 and abs(x1 - x2) >= 0.32 and min(x1, x2) < 0.45 and max(x1, x2) > 0.55:
                two_speaker_frames += 1

    if not primary_centers:
        return FramingAnalysis(fallback, False, "center_fallback", samples_checked=len(frame_boxes))

    # Median is robust to momentary cutaways or false-positive background faces
    median_center = statistics.median(primary_centers)
    # Map normalized center [0.15..0.85] -> crop_bias [0.0..1.0] gently so subject sits centered
    bias = max(0.0, min(1.0, (median_center - 0.15) / 0.70))
    is_two_speaker = two_speaker_frames >= max(2, int(len(primary_centers) * 0.45))

    return FramingAnalysis(
        crop_bias=round(bias, 3),
        two_speaker=is_two_speaker,
        strategy="opencv_face_tracking",
        samples_checked=len(frame_boxes),
        faces_detected=total_faces,
    )


def analyze_framing(
    video: Path,
    start: float,
    end: float,
    *,
    sample_count: int = 8,
    fallback_bias: float = 0.5,
) -> FramingAnalysis:
    """Analyze speaker/subject horizontal placement in `[start, end]`."""
    fallback = max(0.0, min(1.0, float(fallback_bias)))
    try:
        import cv2  # type: ignore
    except ImportError:
        return FramingAnalysis(fallback, False, "center_fallback")

    cascade_path = getattr(getattr(cv2, "data", None), "haarcascades", "") + "haarcascade_frontalface_default.xml"
    cascade = cv2.CascadeClassifier(cascade_path)
    if cascade.empty():
        log.warning("OpenCV haar cascade missing at %s — using center fallback", cascade_path)
        return FramingAnalysis(fallback, False, "center_fallback")

    cap = cv2.VideoCapture(str(video))
    if not cap.isOpened():
        return FramingAnalysis(fallback, False, "center_fallback")

    frame_boxes: list[list[tuple[float, float, float, float]]] = []
    frame_width = 0.0
    try:
        span = max(0.5, float(end) - float(start))
        steps = max(1, min(12, int(sample_count)))
        for i in range(steps):
            t_ms = (float(start) + span * ((i + 0.5) / steps)) * 1000.0
            cap.set(cv2.CAP_PROP_POS_MSEC, t_ms)
            ok, frame = cap.read()
            if not ok or frame is None:
                continue
            h, w = frame.shape[:2]
            if w <= 0 or h <= 0:
                continue
            scale = min(1.0, 480.0 / float(w))
            small = cv2.resize(frame, (int(w * scale), max(1, int(h * scale)))) if scale < 1.0 else frame
            frame_width = float(small.shape[1])
            gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
            faces = cascade.detectMultiScale(gray, scaleFactor=1.15, minNeighbors=4, minSize=(28, 28))
            boxes = [(float(x), float(y), float(fw), float(fh)) for (x, y, fw, fh) in faces]
            frame_boxes.append(boxes)
    except Exception as exc:  # noqa: BLE001
        log.warning("face tracking error (%s) — using center fallback", exc)
        return FramingAnalysis(fallback, False, "center_fallback")
    finally:
        cap.release()

    result = summarize_face_boxes(frame_boxes, frame_width, fallback_bias=fallback)
    log.info(
        "framing analysis strategy=%s bias=%.3f two_speaker=%s faces=%d/%d",
        result.strategy,
        result.crop_bias,
        result.two_speaker,
        result.faces_detected,
        result.samples_checked,
    )
    return result


def resolve_layout(
    requested_layout: str | None,
    *,
    aspect_ratio: str,
    framing: FramingAnalysis | None = None,
) -> tuple[str, float]:
    """Resolve `auto` or explicit layout mode into a concrete FFmpeg layout + `crop_bias`."""
    layout = (requested_layout or "crop").strip().lower()
    bias = framing.crop_bias if framing else 0.5
    if layout == "auto":
        if aspect_ratio == "9:16" and framing and framing.two_speaker:
            return "split", 0.5
        return "crop", bias
    if layout not in {"crop", "blur_bg", "split", "fit"}:
        return "crop", bias
    if layout == "split" and aspect_ratio != "9:16":
        return "crop", bias
    return layout, bias
