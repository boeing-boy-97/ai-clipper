"""PANEL layout: 3 or 4 people from a wide podcast/debate shot tiled into a 9:16 2x2 grid.

Inspired by OpenShorts `panel_layout.py`:
- Always uses a 2x2 grid of portrait tiles (`540x960` each for `1080x1920`), because
  3 horizontal landscape strips (`1080x640`) force wide crops that swallow neighbours.
- For 4 speakers: tiles each speaker in their own portrait cell.
- For 3 speakers: places the 3 speakers in cells 1–3 and keeps the wide room shot
  over a softly blurred backdrop in cell 4 for group context.
- Works both with OpenCV-detected face centers AND deterministically with evenly spaced
  horizontal slices when optional vision packages are absent (zero paid cost).
"""
from __future__ import annotations

from typing import Sequence

MIN_PEOPLE = 3
MAX_PEOPLE = 4
MIN_FACE_WIDTH_RATIO = 0.045
MIN_SEPARATION_RATIO = 0.12


def tile_grid(out_w: int, out_h: int) -> tuple[int, int, int, int]:
    """Return `(cols, rows, tile_w, tile_h)` with even pixel dimensions."""
    cols, rows = 2, 2
    tw = (out_w // cols) - ((out_w // cols) % 2)
    th = (out_h // rows) - ((out_h // rows) % 2)
    return cols, rows, max(2, tw), max(2, th)


def _iou(a: tuple[float, float, float, float], b: tuple[float, float, float, float]) -> float:
    ax, ay, aw, ah = a
    bx, by, bw, bh = b
    ix = min(ax + aw, bx + bw) - max(ax, bx)
    iy = min(ay + ah, by + bh) - max(ay, by)
    if ix <= 0 or iy <= 0:
        return 0.0
    inter = ix * iy
    union = aw * ah + bw * bh - inter
    return inter / union if union > 0 else 0.0


def usable_faces(
    boxes: Sequence[tuple[float, float, float, float]],
    frame_w: float,
) -> list[tuple[float, float, float, float]]:
    """Deduplicate overlapping face detections, drop tiny background faces, sort left-to-right."""
    if frame_w <= 0:
        return []
    big = [b for b in boxes if b[2] >= MIN_FACE_WIDTH_RATIO * frame_w and b[3] > 0]
    big.sort(key=lambda b: b[2] * b[3], reverse=True)
    kept: list[tuple[float, float, float, float]] = []
    for cand in big:
        if all(_iou(cand, prev) < 0.35 for prev in kept):
            kept.append(cand)
    kept.sort(key=lambda b: b[0] + b[2] / 2.0)
    return kept


def well_separated(
    boxes: Sequence[tuple[float, float, float, float]],
    frame_w: float,
    min_gap: float = MIN_SEPARATION_RATIO,
) -> bool:
    """True when every pair of face centers is separated by at least `min_gap * frame_w` (2D Euclidean)."""
    if frame_w <= 0 or len(boxes) < 2:
        return False
    thresh = min_gap * frame_w
    for i, a in enumerate(boxes):
        ax, ay = a[0] + a[2] / 2.0, a[1] + a[3] / 2.0
        for b in boxes[i + 1:]:
            bx, by = b[0] + b[2] / 2.0, b[1] + b[3] / 2.0
            if ((ax - bx) ** 2 + (ay - by) ** 2) ** 0.5 < thresh:
                return False
    return True


def build_panel_filtergraph(
    *,
    input_label: str,
    output_label: str,
    width: int = 1080,
    height: int = 1920,
    speaker_centers: Sequence[float] | None = None,
    pre_chain: str = "",
    tail: str = "",
) -> str:
    """Build a native FFmpeg 2x2 grid filtergraph for 3 or 4 speakers.

    `speaker_centers`: normalized horizontal centers in `[0.0, 1.0]`.
      - When 4 centers (or omitted): 4 equal portrait crops across the wide frame
        (default centers `0.15, 0.38, 0.62, 0.85`).
      - When 3 centers: 3 speaker portrait crops + 4th tile holding the wide shot
        letterboxed over a blurred fill for room context.
    """
    _cols, _rows, tw, th = tile_grid(width, height)
    centers = [max(0.08, min(0.92, float(c))) for c in (speaker_centers or [])][:MAX_PEOPLE]
    use_wide_fourth = len(centers) == 3
    if len(centers) < 3:
        centers = [0.15, 0.38, 0.62, 0.85]
        use_wide_fourth = False

    def _tile_crop(cx: float) -> str:
        # Take a narrow slice centered on cx (clamped safely to frame bounds), then cover-fill tw x th
        slice_w = 0.34 if not use_wide_fourth else 0.38
        left = max(0.0, min(1.0 - slice_w, cx - slice_w / 2.0))
        return (
            f"crop=trunc(iw*{slice_w:.3f}/2)*2:ih:trunc(iw*{left:.3f}/2)*2:0,"
            f"scale={tw}:{th}:force_original_aspect_ratio=increase,"
            f"crop={tw}:{th}:(iw-{tw})/2:(ih-{th})/2,setsar=1"
        )

    parts: list[str] = []
    if use_wide_fourth:
        parts.append(f"{input_label}{pre_chain}split=5[p0][p1][p2][p3_bg][p3_fg]")
        for i in range(3):
            parts.append(f"[p{i}]{_tile_crop(centers[i])}[t{i}]")
        parts.append(
            f"[p3_bg]scale={tw}:{th}:force_original_aspect_ratio=increase,"
            f"crop={tw}:{th}:(iw-{tw})/2:(ih-{th})/2,boxblur=16:4,eq=brightness=-0.16,setsar=1[t3bg]"
        )
        parts.append(f"[p3_fg]scale={tw}:{th}:force_original_aspect_ratio=decrease,setsar=1[t3fg]")
        parts.append("[t3bg][t3fg]overlay=(W-w)/2:(H-h)/2,setsar=1[t3]")
    else:
        parts.append(f"{input_label}{pre_chain}split=4[p0][p1][p2][p3]")
        for i in range(4):
            parts.append(f"[p{i}]{_tile_crop(centers[i])}[t{i}]")

    parts.append("[t0][t1]hstack=inputs=2[row0]")
    parts.append("[t2][t3]hstack=inputs=2[row1]")
    parts.append(
        f"[row0][row1]vstack=inputs=2,"
        f"drawbox=x={tw - 2}:y=0:w=4:h={th * 2}:color=0x0D0D0D@0.85:t=fill,"
        f"drawbox=x=0:y={th - 2}:w={tw * 2}:h=4:color=0x0D0D0D@0.85:t=fill,"
        f"setsar=1{tail}{output_label}"
    )
    return ";".join(parts)
