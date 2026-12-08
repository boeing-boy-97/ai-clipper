"""Thumbnail generator with optional free sharpness/brightness frame selection.

Keeps `make_thumbnail()` 100% backward-compatible while adding `make_best_thumbnail()`
inspired by OpenShorts `thumbnail.py` (samples multiple frames and avoids dark/blurry
transition frames at zero API cost).
"""
from __future__ import annotations

from pathlib import Path

from app.config import CONFIG
from app.media.probe import _run


def make_thumbnail(video: Path, out: Path, at_seconds: float = 1.0) -> Path:
    """Grab a representative frame (used for the dashboard card)."""
    out.parent.mkdir(parents=True, exist_ok=True)
    _run([
        CONFIG.ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
        "-ss", f"{max(0.0, at_seconds):.2f}", "-i", str(video),
        "-frames:v", "1", "-vf", "scale=540:-2", "-q:v", "3", str(out),
    ], timeout=180)
    return out


def make_best_thumbnail(
    video: Path,
    out: Path,
    *,
    duration_seconds: float = 6.0,
    samples: int = 5,
    fallback_at: float = 1.0,
) -> Path:
    """Pick the richest, sharpest non-blank frame via JPEG entropy proxy (or OpenCV Laplacian when installed)."""
    out.parent.mkdir(parents=True, exist_ok=True)
    dur = max(0.5, float(duration_seconds or 0.0))
    n = max(1, min(7, int(samples)))
    if n == 1 or dur < 2.0:
        return make_thumbnail(video, out, at_seconds=fallback_at)

    # Probe spread timestamps between 10% and 78% of the clip; JPEG byte size at fixed q=3
    # is a surprisingly strong, zero-dependency sharpness & visual-detail proxy (black/blur frames are tiny).
    cands: list[tuple[float, Path]] = []
    try:
        for i in range(n):
            frac = 0.10 + (0.68 * i / max(1, n - 1))
            ts = round(dur * frac, 2)
            cand = out.with_name(f".{out.stem}.cand{i}.jpg")
            try:
                _run([
                    CONFIG.ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
                    "-ss", f"{ts:.2f}", "-i", str(video),
                    "-frames:v", "1", "-vf", "scale=540:-2", "-q:v", "3", str(cand),
                ], timeout=60)
                if cand.is_file() and cand.stat().st_size > 0:
                    cands.append((_score_frame_file(cand), cand))
            except Exception:  # noqa: BLE001
                continue
        if not cands:
            return make_thumbnail(video, out, at_seconds=fallback_at)
        cands.sort(key=lambda item: item[0], reverse=True)
        winner = cands[0][1]
        winner.replace(out)
        return out
    finally:
        for _, p in cands:
            try:
                if p.exists() and p != out:
                    p.unlink(missing_ok=True)
            except OSError:
                pass


def _score_frame_file(path: Path) -> float:
    base = float(path.stat().st_size)
    try:
        import cv2  # type: ignore

        img = cv2.imread(str(path), cv2.IMREAD_GRAYSCALE)
        if img is not None:
            mean_lum = float(img.mean())
            lap_var = float(cv2.Laplacian(img, cv2.CV_64F).var())
            # Penalize very dark fade frames (<22) and blown-out white flashes (>235)
            lum_factor = 0.25 if (mean_lum < 22 or mean_lum > 235) else 1.0
            return (lap_var * 120.0 + base) * lum_factor
    except Exception:  # noqa: BLE001
        pass
    return base
