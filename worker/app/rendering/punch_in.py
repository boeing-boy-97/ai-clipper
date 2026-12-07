"""Dynamic asymmetric punch-in zoom engine (inspired by OpenShorts `punch_in.py`).

A static 9:16 crop for 45 seconds looks unedited. A subtle, asymmetric push toward the
subject (fast rise -> brief hold -> slow drift back) gives clips an editor-cut rhythm
without cutting off heads framed by the primary crop.

Two beat sources (strictly ordered):
1. Transcript emphasis beats from Whisper word timestamps (pause-after-breath hook
   openings, numbers/stats, exclamations, high-salience emphasis words).
2. FFmpeg audio RMS energy envelope peaks (`astats`) when transcript words are sparse.

All generated FFmpeg expressions are strictly bounded in beat count and built only from
validated numeric floats — zero user text ever enters an FFmpeg filter expression.
"""
from __future__ import annotations

import logging
import math
import re
import subprocess
from pathlib import Path

log = logging.getLogger(__name__)

# Curve envelope (seconds): quick snap in, hold on subject, gentle drift out.
RISE_SECONDS = 0.25
HOLD_SECONDS = 1.30
FALL_SECONDS = 0.55
MIN_BEAT_SPACING = 6.0
MAX_BEATS_PER_CLIP = 8
MIN_ZOOM = 1.03
MAX_ZOOM_LIMIT = 1.22
DEFAULT_ZOOM = 1.12

_POWER_WORDS = frozenset({
    "never", "always", "secret", "mistake", "stop", "wait", "actually", "truth",
    "nobody", "everyone", "million", "billion", "thousand", "percent", "free",
    "warning", "finally", "exactly", "changed", "biggest", "fastest", "proof",
    "impossible", "guaranteed", "why", "how", "listen", "remember", "key", "rule",
})
_NUMBER_RE = re.compile(r"\d")
_RMS_RE = re.compile(r"lavfi\.astats\.Overall\.RMS_level=(-?\d+(?:\.\d+)?|-inf)")
_PTS_RE = re.compile(r"pts_time:(\d+(?:\.\d+)?)")


def clamp_zoom(zoom: float | None) -> float:
    if zoom is None:
        return DEFAULT_ZOOM
    try:
        z = float(zoom)
    except (TypeError, ValueError):
        return DEFAULT_ZOOM
    if not math.isfinite(z):
        return DEFAULT_ZOOM
    return round(min(MAX_ZOOM_LIMIT, max(MIN_ZOOM, z)), 3)


def _select_spaced_beats(
    scored: list[tuple[float, float]],
    *,
    clip_duration: float,
    min_spacing: float = MIN_BEAT_SPACING,
    max_beats: int = MAX_BEATS_PER_CLIP,
) -> list[float]:
    """Greedy top-score selection ensuring beats stay well separated and inside bounds."""
    margin_end = RISE_SECONDS + HOLD_SECONDS + FALL_SECONDS
    candidates = [
        (t, s)
        for t, s in scored
        if 0.6 <= t <= max(0.6, clip_duration - margin_end - 0.3) and s > 0
    ]
    candidates.sort(key=lambda item: item[1], reverse=True)
    chosen: list[float] = []
    for t, _ in candidates:
        if all(abs(t - prev) >= min_spacing for prev in chosen):
            chosen.append(round(t, 3))
            if len(chosen) >= max_beats:
                break
    chosen.sort()
    return chosen


def extract_transcript_beats(
    cues: list[dict],
    clip_duration: float,
    *,
    min_spacing: float = MIN_BEAT_SPACING,
    max_beats: int = MAX_BEATS_PER_CLIP,
) -> list[float]:
    """Pick punch-in timestamps directly from rebased subtitle cues & Whisper words."""
    if clip_duration < 4.5 or not cues:
        return []
    scored: list[tuple[float, float]] = []
    prev_end = 0.0
    for idx, cue in enumerate(cues):
        words = cue.get("words") or []
        if isinstance(words, list) and words:
            for w in words:
                raw = str(w.get("word") or w.get("text") or "").strip()
                if not raw:
                    continue
                try:
                    ws = float(w["start"])
                    we = float(w["end"])
                except (KeyError, TypeError, ValueError):
                    continue
                clean = re.sub(r"[^a-zA-Z0-9%$!?\u00c0-\u024f]", "", raw).lower()
                score = 0.0
                if ws - prev_end >= 0.45 and ws >= 1.0:
                    score += 2.2  # breath / dramatic pause launch
                if clean in _POWER_WORDS:
                    score += 2.5
                if _NUMBER_RE.search(raw) or "%" in raw or "$" in raw:
                    score += 2.0
                if "!" in raw or "?" in raw:
                    score += 1.6
                if raw.isupper() and len(clean) >= 3:
                    score += 1.4
                if len(clean) >= 9:
                    score += 0.7
                if score > 0:
                    scored.append((ws, score))
                prev_end = max(prev_end, we)
        else:
            try:
                cs = float(cue["start"])
                ce = float(cue["end"])
            except (KeyError, TypeError, ValueError):
                continue
            text = str(cue.get("text") or "")
            score = 0.5 if idx == 0 else 0.0
            if cs - prev_end >= 0.45:
                score += 1.8
            if "!" in text or "?" in text:
                score += 1.6
            if _NUMBER_RE.search(text):
                score += 1.4
            tokens = {re.sub(r"[^a-z]", "", tok.lower()) for tok in text.split()}
            if tokens & _POWER_WORDS:
                score += 2.0
            if score > 0:
                scored.append((cs, score))
            prev_end = max(prev_end, ce)

    return _select_spaced_beats(
        scored,
        clip_duration=clip_duration,
        min_spacing=min_spacing,
        max_beats=max_beats,
    )


def extract_audio_beats(
    source: Path,
    start: float,
    duration: float,
    *,
    ffmpeg_bin: str = "ffmpeg",
    min_spacing: float = MIN_BEAT_SPACING,
    max_beats: int = MAX_BEATS_PER_CLIP,
) -> list[float]:
    """Detect emphasis peaks from audio RMS envelope using FFmpeg `astats` (best-effort)."""
    if duration < 4.5 or not source.exists():
        return []
    cmd = [
        ffmpeg_bin, "-hide_banner", "-loglevel", "info",
        "-ss", f"{max(0.0, start):.3f}",
        "-i", str(source),
        "-t", f"{duration:.3f}",
        "-vn",
        "-af", "aresample=16000,asetnsamples=n=3200:p=0,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-",
        "-f", "null", "-",
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=25)
    except Exception as exc:  # noqa: BLE001 — optional polish, never fail render
        log.debug("audio beat detection skipped: %s", exc)
        return []

    samples: list[tuple[float, float]] = []
    cur_t = 0.0
    for line in (proc.stdout or "").splitlines():
        m_pts = _PTS_RE.search(line)
        if m_pts:
            cur_t = float(m_pts.group(1))
            continue
        m_rms = _RMS_RE.search(line)
        if m_rms:
            raw_db = m_rms.group(1)
            db = -80.0 if raw_db == "-inf" else float(raw_db)
            samples.append((cur_t, db))

    if len(samples) < 5:
        return []

    levels = [db for _, db in samples if db > -60.0]
    if not levels:
        return []
    median_db = sorted(levels)[len(levels) // 2]
    scored: list[tuple[float, float]] = []
    for i in range(1, len(samples) - 1):
        t, db = samples[i]
        prev_db = samples[i - 1][1]
        rise = db - prev_db
        above = db - median_db
        if above >= 3.0 and rise >= 2.0:
            scored.append((t, above + rise * 0.6))

    return _select_spaced_beats(
        scored,
        clip_duration=duration,
        min_spacing=min_spacing,
        max_beats=max_beats,
    )


def build_punch_in_zoom_expr(
    beats: list[float],
    *,
    max_zoom: float = DEFAULT_ZOOM,
    rise: float = RISE_SECONDS,
    hold: float = HOLD_SECONDS,
    fall: float = FALL_SECONDS,
) -> str | None:
    """Compile a pure FFmpeg numeric expression `z(t) >= 1.0` for asymmetric punch-ins.

    Returns `None` when `beats` is empty or `max_zoom <= 1.0`.
    """
    z = clamp_zoom(max_zoom)
    delta = round(z - 1.0, 4)
    if delta <= 0.0 or not beats:
        return None

    clean_beats = sorted(
        round(float(b), 3) for b in beats if isinstance(b, (int, float)) and math.isfinite(b) and b >= 0.0
    )[:MAX_BEATS_PER_CLIP]
    if not clean_beats:
        return None

    terms: list[str] = []
    for b in clean_beats:
        t1 = round(b + rise, 3)
        t2 = round(t1 + hold, 3)
        t3 = round(t2 + fall, 3)
        # Smooth ease-out rise, flat hold, gentle cosine-like linear release
        env = (
            f"(if(between(t,{b:.3f},{t1:.3f}),(t-{b:.3f})/{rise:.3f},"
            f"if(between(t,{t1:.3f},{t2:.3f}),1,"
            f"if(between(t,{t2:.3f},{t3:.3f}),({t3:.3f}-t)/{fall:.3f},0))))"
        )
        terms.append(env)

    # Combine non-overlapping envelopes via nested max() so zoom never overshoots max_zoom
    combined = terms[0]
    for term in terms[1:]:
        combined = f"max({combined},{term})"
    return f"(1+{delta:.4f}*{combined})"


def build_punch_in_filter(
    *,
    width: int,
    height: int,
    beats: list[float],
    max_zoom: float = DEFAULT_ZOOM,
    crop_bias: float = 0.5,
) -> str | None:
    """Build an FFmpeg scale+animated-crop+scale filter that composes cleanly with `crop`.

    Oversamples the input by `max_zoom` once so FFmpeg's per-frame `crop` shrinks smoothly
    around `(crop_bias, 0.38)` (keeping eyes/head comfortably in the upper third) without
    ever requesting a crop box larger than the input frame.
    """
    expr = build_punch_in_zoom_expr(beats, max_zoom=max_zoom)
    if not expr:
        return None
    z_max = clamp_zoom(max_zoom)
    bias = min(1.0, max(0.0, float(crop_bias)))
    # Oversample canvas to even pixel dimensions slightly above max_zoom * target
    ow = int(math.ceil((width * z_max) / 2.0) * 2)
    oh = int(math.ceil((height * z_max) / 2.0) * 2)
    # At z=1 -> crop full target window; at z=z_max -> crop tighter by 1/z_max around subject
    cw = f"trunc({ow}/({expr})/2)*2"
    ch = f"trunc({oh}/({expr})/2)*2"
    cx = f"(iw-{cw})*{bias:.3f}"
    cy = f"(ih-{ch})*0.36"
    return (
        f"scale={ow}:{oh}:force_original_aspect_ratio=increase,"
        f"crop={ow}:{oh}:(iw-{ow})*{bias:.3f}:(ih-{oh})/2,"
        f"crop=w='{cw}':h='{ch}':x='{cx}':y='{cy}':exact=1,"
        f"scale={width}:{height}:flags=bilinear,"
        f"setsar=1"
    )
