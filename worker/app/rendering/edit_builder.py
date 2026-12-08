"""Deterministic allowlisted FFmpeg filter builder for per-clip AI Edit Decision Lists.

Inspired by OpenShorts `edit_builder.py`. Safely compiles structured beat edits
(`zoom_in`, `zoom_pulse`, `punch_in`, `color_pop`, `bw_moment`, `flash`, `vignette`)
into bounded FFmpeg video filter expressions with zero shell/raw-string injection.
"""
from __future__ import annotations

from typing import Any, Sequence

MAX_EDITS = 8
MIN_EFFECT_SECONDS = 0.25
MAX_ZOOM_SECONDS = 6.0
FLASH_SECONDS = 0.16

EFFECT_LIMITS: dict[str, dict[str, Any]] = {
    "zoom_in":    {"zoom": True,  "default": 0.12, "max": 0.25},
    "zoom_pulse": {"zoom": True,  "default": 0.10, "max": 0.22},
    "punch_in":   {"zoom": True,  "default": 0.12, "max": 0.22},
    "color_pop":  {"zoom": False, "default": 0.65, "max": 1.0},
    "bw_moment":  {"zoom": False, "default": 1.0,  "max": 1.0},
    "flash":      {"zoom": False, "default": 0.30, "max": 0.45},
    "vignette":   {"zoom": False, "default": 1.0,  "max": 1.0},
}

SAFE_EDIT_EFFECT_TYPES = frozenset(EFFECT_LIMITS.keys())


def normalize_edits(
    raw_edits: Sequence[dict[str, Any]] | None,
    duration: float,
) -> list[dict[str, Any]]:
    """Clamp timestamps/strengths, drop overlapping zoom windows, cap flash count <= 2."""
    if not raw_edits or duration <= 0.5:
        return []
    cleaned: list[dict[str, Any]] = []
    for entry in raw_edits:
        if not isinstance(entry, dict):
            continue
        etype = str(entry.get("type") or "").strip().lower()
        limits = EFFECT_LIMITS.get(etype)
        if not limits:
            continue
        try:
            start = max(0.0, min(float(entry.get("start", 0.0)), duration))
            end = max(0.0, min(float(entry.get("end", 0.0)), duration))
        except (TypeError, ValueError):
            continue
        if end - start < MIN_EFFECT_SECONDS:
            continue
        if limits["zoom"] and end - start > MAX_ZOOM_SECONDS:
            end = start + MAX_ZOOM_SECONDS
        try:
            strength = float(entry.get("strength") or 0.0)
        except (TypeError, ValueError):
            strength = 0.0
        if strength <= 0.0:
            strength = limits["default"]
        strength = min(strength, limits["max"])
        cleaned.append({
            "type": etype,
            "start": round(start, 3),
            "end": round(end, 3),
            "strength": round(strength, 4),
        })

    cleaned.sort(key=lambda e: (e["start"], e["end"]))
    result: list[dict[str, Any]] = []
    last_zoom_end = -1.0
    flash_count = 0
    for item in cleaned:
        if EFFECT_LIMITS[item["type"]]["zoom"]:
            if item["start"] < last_zoom_end:
                continue
            last_zoom_end = item["end"]
        if item["type"] == "flash":
            if flash_count >= 2:
                continue
            flash_count += 1
        result.append(item)
        if len(result) >= MAX_EDITS:
            break
    return result


def build_edl_filter(
    raw_edits: Sequence[dict[str, Any]] | None,
    *,
    duration: float,
    width: int = 1080,
    height: int = 1920,
    fps: float = 30.0,
) -> tuple[str | None, list[dict[str, Any]]]:
    """Return `(ffmpeg_vf_fragment_or_none, applied_edits)` safe to chain in `-vf`/`-filter_complex`."""
    applied = normalize_edits(raw_edits, duration)
    if not applied:
        return None, []

    color_parts: list[str] = []
    zoom_terms: list[str] = []
    fps_v = float(fps) if fps > 0 else 30.0

    for item in applied:
        s, e, st = item["start"], item["end"], item["strength"]
        t = item["type"]
        if t == "color_pop":
            contrast = 1.0 + 0.14 * st
            sat = 1.0 + 0.55 * st
            color_parts.append(f"eq=contrast={contrast:.2f}:saturation={sat:.2f}:enable='between(t,{s:.2f},{e:.2f})'")
        elif t == "bw_moment":
            color_parts.append(f"hue=s=0:enable='between(t,{s:.2f},{e:.2f})'")
        elif t == "flash":
            fe = min(round(s + FLASH_SECONDS, 3), e)
            color_parts.append(f"eq=brightness={st:.2f}:enable='between(t,{s:.2f},{fe:.2f})'")
        elif t == "vignette":
            color_parts.append(f"vignette=angle=PI/4.5:enable='between(t,{s:.2f},{e:.2f})'")
        elif t in {"zoom_in", "zoom_pulse", "punch_in"}:
            sf = int(round(s * fps_v))
            ef = max(sf + 2, int(round(e * fps_v)))
            span = ef - sf
            gate = f"between(on,{sf},{ef})"
            if t == "zoom_in":
                zoom_terms.append(f"{st:.4f}*clip((on-{sf})/{span},0,1)*{gate}")
            elif t == "zoom_pulse":
                mid = (sf + ef) / 2.0
                half = max(span / 2.0, 1.0)
                zoom_terms.append(f"{st:.4f}*(1-abs((on-{mid:.1f})/{half:.1f}))*{gate}")
            else:
                zoom_terms.append(f"{st:.4f}*{gate}")

    parts = list(color_parts)
    if zoom_terms:
        z_expr = "1+" + "+".join(zoom_terms)
        parts.append(
            f"zoompan=z='{z_expr}':x='iw/2-(iw/zoom)/2':y='ih*0.38-(ih/zoom)/2'"
            f":d=1:fps={fps_v:g}:s={int(width)}x{int(height)}"
        )

    return (",".join(parts), applied) if parts else (None, [])
