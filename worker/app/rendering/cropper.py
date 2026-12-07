"""Aspect-ratio & OpenShorts-inspired multi-layout reframing for 9:16 / 1:1 / 16:9.

Supported layout modes:
- `crop`:    scale-to-fill + horizontal crop (supports manual or face-tracked `crop_bias`).
- `blur_bg`: blurred, dimmed fill backdrop + sharp full-width foreground centered over it
             (ideal for wide interviews, slides, screen recordings, and group shots).
- `split`:   dual-speaker 9:16 stacked layout — left half on top (`1080x960`), right half
             on bottom (`1080x960`), stacked vertically (`1080x1920`).
- `fit`:     clean letterbox (`pad`) inside a dark charcoal canvas with zero cropping.
"""
from __future__ import annotations

OUTPUT = {
    "9:16": (1080, 1920),
    "1:1": (1080, 1080),
    "16:9": (1920, 1080),
}

SAFE_LAYOUTS = frozenset({"crop", "blur_bg", "split", "fit", "auto"})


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
) -> tuple[str, bool]:
    """Build either a simple `-vf` chain (`is_complex=False`) or a `-filter_complex` graph.

    When `input_label` is non-empty (e.g. `"[0:v]"` or `"[vcat]"`), complex graphs read
    from `input_label` and emit `output_label` (e.g. `"[vout]"`).
    """
    w, h = output_size(aspect_ratio)
    mode = (layout_mode or "crop").strip().lower()
    tail = f",{ass_filter}" if ass_filter else ""

    if mode == "blur_bg":
        # OpenShorts-style blurred background + sharp centered foreground
        graph = (
            f"{input_label}split=2[bg_raw][fg_raw];"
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
            f"{input_label}split=2[left_raw][right_raw];"
            f"[left_raw]crop=iw/2:ih:0:0,"
            f"scale={w}:{half_h}:force_original_aspect_ratio=increase,"
            f"crop={w}:{half_h}:(iw-{w})/2:(ih-{half_h})/2,setsar=1[top_panel];"
            f"[right_raw]crop=iw/2:ih:iw/2:0,"
            f"scale={w}:{half_h}:force_original_aspect_ratio=increase,"
            f"crop={w}:{half_h}:(iw-{w})/2:(ih-{half_h})/2,setsar=1[bot_panel];"
            f"[top_panel][bot_panel]vstack=inputs=2,setsar=1{tail}{output_label}"
        )
        return graph, True

    if mode == "fit":
        return f"{fit_filter(aspect_ratio)}{tail}", False

    return f"{video_filter(aspect_ratio, crop_bias)}{tail}", False
