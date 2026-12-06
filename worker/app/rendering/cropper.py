"""Aspect-ratio math for 9:16 / 1:1 / 16:9 reframing.

Strategy 1 (first release): scale-to-fill + centre crop, optional horizontal bias
so you can push the frame toward a speaker who sits off-centre. Face tracking plugs
into `crop_bias` later without touching the renderer.
"""
from __future__ import annotations

OUTPUT = {
    "9:16": (1080, 1920),
    "1:1": (1080, 1080),
    "16:9": (1920, 1080),
}


def output_size(aspect_ratio: str) -> tuple[int, int]:
    return OUTPUT.get(aspect_ratio, (1080, 1920))


def video_filter(aspect_ratio: str, crop_bias: float = 0.5) -> str:
    """crop_bias: 0.0 = keep left edge, 0.5 = centre, 1.0 = keep right edge."""
    w, h = output_size(aspect_ratio)
    bias = min(1.0, max(0.0, crop_bias))
    return (
        f"scale={w}:{h}:force_original_aspect_ratio=increase,"
        f"crop={w}:{h}:(iw-{w})*{bias:.3f}:(ih-{h})/2,"
        f"setsar=1"
    )
