"""Aspect-ratio & OpenShorts-inspired multi-layout reframing for 9:16 / 1:1 / 16:9.

Supported layout modes:
- `crop`:    scale-to-fill + horizontal crop (supports manual or face-tracked `crop_bias`).
- `blur_bg`: blurred, dimmed fill backdrop + sharp full-width foreground centered over it
             (ideal for wide interviews, slides, screen recordings, and group shots).
- `split`:      dual-speaker 9:16 stacked layout — left half on top (`1080x960`), right half
                on bottom (`1080x960`), stacked vertically (`1080x1920`).
- `screencast`: full-width 16:9 screen/slides/code on top (`1080x960`, never sliced mid-word)
                stacked above zoomed speaker webcam panel on bottom (`1080x960`).
- `fit`:        clean letterbox (`pad`) inside a dark charcoal canvas with zero cropping.
"""
from __future__ import annotations

import json
from pathlib import Path

from app.rendering.effects import color_grade_filter, fade_edges_filter, subtitle_trim_filter
from app.rendering.panel_layout import build_panel_filtergraph

OUTPUT = {
    "9:16": (1080, 1920),
    "1:1": (1080, 1080),
    "16:9": (1920, 1080),
}

SAFE_LAYOUTS = frozenset({"crop", "blur_bg", "split", "screencast", "panel", "fit", "auto"})
SAFE_SPEAKER_CORNERS = frozenset({"auto", "bottom_right", "bottom_left", "top_right", "top_left", "center"})


def _speaker_corner_crop(corner: str, w: int, h: int) -> str:
    """Extract the presenter webcam region for the lower half of `screencast` layout."""
    c = (corner or "bottom_right").strip().lower()
    if c == "bottom_left":
        return f"crop=iw*0.42:ih*0.48:0:ih*0.52,scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h}:(iw-{w})/2:(ih-{h})/2,setsar=1"
    if c == "top_right":
        return f"crop=iw*0.42:ih*0.48:iw*0.58:0,scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h}:(iw-{w})/2:(ih-{h})/2,setsar=1"
    if c == "top_left":
        return f"crop=iw*0.42:ih*0.48:0:0,scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h}:(iw-{w})/2:(ih-{h})/2,setsar=1"
    if c == "center":
        return f"scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h}:(iw-{w})/2:(ih-{h})/2,setsar=1"
    # Default & `auto`: bottom-right presenter cam (standard Loom/OBS/Zoom/YouTube tutorial placement)
    return f"crop=iw*0.42:ih*0.48:iw*0.58:ih*0.52,scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h}:(iw-{w})/2:(ih-{h})/2,setsar=1"


def write_layout_sidecar(video_path: Path, layout_mode: str, duration_seconds: float, *, subtitle_trim: float = 0.0) -> Path | None:
    """Write `<clip>.layout.json` sidecar (best-effort) recording clip-timeline layout ranges."""
    try:
        sidecar = Path(f"{video_path}.layout.json")
        payload = {
            "ranges": [
                {
                    "start": 0.0,
                    "end": round(max(0.0, float(duration_seconds)), 3),
                    "layout": layout_mode,
                    "caption_seam": layout_mode in {"split", "screencast", "panel"},
                }
            ],
            "source_subtitle_trim": round(float(subtitle_trim or 0.0), 4),
        }
        sidecar.write_text(json.dumps(payload, indent=2), encoding="utf-8")
        return sidecar
    except Exception:  # noqa: BLE001 — sidecar must never break a finished render
        return None


def output_size(aspect_ratio: str) -> tuple[int, int]:
    return OUTPUT.get(aspect_ratio, (1080, 1920))


def video_filter(aspect_ratio: str, crop_bias: float = 0.5) -> str:
    """Simple `-vf` scale-to-fill + horizontal crop.

    `crop_bias`: 0.0 = keep left edge, 0.5 = centre, 1.0 = keep right edge.
    """
    w, h = output_size(aspect_ratio)
    bias = min(1.0, max(0.0, float(crop_bias)))
    return (
        f"scale={w}:{h}:force_original_aspect_ratio=increase,"
        f"crop={w}:{h}:(iw-{w})*{bias:.3f}:(ih-{h})/2,"
        f"setsar=1"
    )


def fit_filter(aspect_ratio: str, pad_color: str = "0x111111") -> str:
    """Letterbox preserving 100% of the source frame with no cropping."""
    w, h = output_size(aspect_ratio)
    return (
        f"scale={w}:{h}:force_original_aspect_ratio=decrease,"
        f"pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:color={pad_color},"
        f"setsar=1"
    )


def build_layout_graph(
    *,
    input_label: str,
    output_label: str,
    aspect_ratio: str,
    layout_mode: str = "crop",
    crop_bias: float = 0.5,
    ass_filter: str | None = None,
    speaker_corner: str = "bottom_right",
    source_subtitle_trim: float = 0.0,
    color_grade: str | None = None,
    fade_edges: bool = False,
    duration_seconds: float = 0.0,
    punch_in_filter: str | None = None,
    edl_filter: str | None = None,
    panel_centers: list[float] | None = None,
) -> tuple[str, bool]:
    """Build either a simple `-vf` chain (`is_complex=False`) or a `-filter_complex` graph.

    When `input_label` is non-empty (e.g. `"[0:v]"` or `"[vcat]"`), complex graphs read
    from `input_label` and emit `output_label` (e.g. `"[vout]"`).
    """
    w, h = output_size(aspect_ratio)
    mode = (layout_mode or "crop").strip().lower()

    pre = subtitle_trim_filter(source_subtitle_trim)
    pre_chain = f"{pre}," if pre else ""

    post_parts: list[str] = []
    if edl_filter:
        post_parts.append(edl_filter)
    grade = color_grade_filter(color_grade)
    if grade:
        post_parts.append(grade)
    fade = fade_edges_filter(duration_seconds, enabled=fade_edges)
    if fade:
        post_parts.append(fade)
    if ass_filter:
        post_parts.append(ass_filter)
    tail = ("," + ",".join(post_parts)) if post_parts else ""

    if mode == "blur_bg":
        # OpenShorts-style blurred background + sharp centered foreground
        graph = (
            f"{input_label}{pre_chain}split=2[bg_raw][fg_raw];"
            f"[bg_raw]scale={w}:{h}:force_original_aspect_ratio=increase,"
            f"crop={w}:{h}:(iw-{w})/2:(ih-{h})/2,"
            f"boxblur=24:6,eq=brightness=-0.10:saturation=0.92,setsar=1[bg];"
            f"[fg_raw]scale={w}:{h}:force_original_aspect_ratio=decrease,setsar=1[fg];"
            f"[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1{tail}{output_label}"
        )
        return graph, True

    if mode == "split" and aspect_ratio == "9:16":
        half_h = h // 2
        # Left speaker half stacked above right speaker half (1080x960 + 1080x960 -> 1080x1920)
        graph = (
            f"{input_label}{pre_chain}split=2[left_raw][right_raw];"
            f"[left_raw]crop=iw/2:ih:0:0,"
            f"scale={w}:{half_h}:force_original_aspect_ratio=increase,"
            f"crop={w}:{half_h}:(iw-{w})/2:(ih-{half_h})/2,setsar=1[top_panel];"
            f"[right_raw]crop=iw/2:ih:iw/2:0,"
            f"scale={w}:{half_h}:force_original_aspect_ratio=increase,"
            f"crop={w}:{half_h}:(iw-{w})/2:(ih-{half_h})/2,setsar=1[bot_panel];"
            f"[top_panel][bot_panel]vstack=inputs=2,setsar=1{tail}{output_label}"
        )
        return graph, True

    if mode == "screencast" and aspect_ratio == "9:16":
        half_h = h // 2
        cam_crop = _speaker_corner_crop(speaker_corner, w, half_h)
        # Full-width screen/slides over softly blurred top panel (never slices text/code),
        # stacked cleanly above zoomed speaker webcam on bottom panel + seam divider.
        graph = (
            f"{input_label}{pre_chain}split=3[scr_bg_raw][scr_fg_raw][cam_raw];"
            f"[scr_bg_raw]scale={w}:{half_h}:force_original_aspect_ratio=increase,"
            f"crop={w}:{half_h}:(iw-{w})/2:(ih-{half_h})/2,"
            f"boxblur=20:4,eq=brightness=-0.16:saturation=0.85,setsar=1[scr_bg];"
            f"[scr_fg_raw]scale={w}:{half_h}:force_original_aspect_ratio=decrease,setsar=1[scr_fg];"
            f"[scr_bg][scr_fg]overlay=(W-w)/2:(H-h)/2,setsar=1[top_scr];"
            f"[cam_raw]{cam_crop}[bot_cam];"
            f"[top_scr][bot_cam]vstack=inputs=2,drawbox=x=0:y={half_h - 2}:w={w}:h=4:color=0x0D0D0D@0.85:t=fill,setsar=1{tail}{output_label}"
        )
        return graph, True

    if mode == "panel" and aspect_ratio == "9:16":
        graph = build_panel_filtergraph(
            input_label=input_label,
            output_label=output_label,
            width=w,
            height=h,
            speaker_centers=panel_centers,
            pre_chain=pre_chain,
            tail=tail,
        )
        return graph, True

    if mode == "fit":
        return f"{pre_chain}{fit_filter(aspect_ratio)}{tail}", False

    if punch_in_filter:
        return f"{pre_chain}{punch_in_filter}{tail}", False

    return f"{pre_chain}{video_filter(aspect_ratio, crop_bias)}{tail}", False
