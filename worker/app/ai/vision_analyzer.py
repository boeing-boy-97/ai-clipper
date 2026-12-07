"""12-frame 1024px Gemini multimodal analyzer (inspired by OpenShorts vision passes).

Why 12 stills at 1024px instead of uploading raw video?
- Raw 1-hour video = ~1.08M tokens & 1-2 GB upload.
- 12 JPEG stills at 1024px = ~3k tokens regardless of source length, at ~2s latency.

Provides three completely best-effort, non-fatal passes (never fails a job if unavailable):
1. `pick_source_layout` — closed-choice layout pick (`crop` | `split` | `screencast` | `blur_bg`).
   Strictly additive: never overrides an explicit user layout choice.
2. `detect_burned_subtitle_band` — finds pre-existing bottom burned-in subtitles appearing
   in >= 40% of frames below 75% height, returning a safe trim ratio in `[0.0, 0.25]`.
3. `ground_hook_from_frames` — on `screencast` / `blur_bg` clips, rewrites the transcript-only
   hook & title using 3 sampled frames so the hook names what is actually shown on screen.
"""
from __future__ import annotations

import base64
import json
import logging
import subprocess
import tempfile
from pathlib import Path
from typing import Any

import httpx

from app.config import CONFIG
from app.rendering.effects import MAX_SUBTITLE_TRIM_RATIO

log = logging.getLogger(__name__)

GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models"
MIN_SUBTITLE_PRESENCE = 0.40
HIGHEST_SUBTITLE_Y = 0.75
VALID_PICKER_LAYOUTS = frozenset({"crop", "split", "screencast", "blur_bg"})


def sample_frames_b64(
    source: Path,
    duration: float,
    *,
    start: float = 0.0,
    end: float | None = None,
    count: int = 12,
    width: int = 1024,
    ffmpeg_bin: str | None = None,
) -> list[str]:
    """Sample `count` evenly spaced JPEG frames at `width`px (returns base64 strings)."""
    if not source.exists() or duration <= 0.5 or count <= 0:
        return []
    ff = ffmpeg_bin or CONFIG.ffmpeg
    lo = max(0.0, float(start))
    hi = min(float(duration), float(end)) if end is not None else float(duration)
    span = max(0.5, hi - lo)
    step = span / (count + 1)
    timestamps = [round(lo + step * (i + 1), 2) for i in range(count)]

    frames: list[str] = []
    with tempfile.TemporaryDirectory(prefix="cf-vision-") as tmp:
        for i, ts in enumerate(timestamps):
            out = Path(tmp) / f"f{i:02d}.jpg"
            cmd = [
                ff, "-hide_banner", "-loglevel", "error", "-y",
                "-ss", f"{ts:.2f}", "-i", str(source),
                "-frames:v", "1",
                "-vf", f"scale='min({int(width)},iw)':-2",
                "-q:v", "4",
                str(out),
            ]
            try:
                proc = subprocess.run(cmd, capture_output=True, timeout=12)
                if proc.returncode == 0 and out.exists() and out.stat().st_size > 200:
                    frames.append(base64.b64encode(out.read_bytes()).decode("ascii"))
            except Exception:  # noqa: BLE001 — skip unreadable frame
                continue
    return frames


def _gemini_vision_json(
    prompt: str,
    frames_b64: list[str],
    *,
    api_key: str | None = None,
    model: str | None = None,
    timeout: float = 45.0,
) -> dict[str, Any] | None:
    key = (api_key or CONFIG.gemini_api_key or "").strip()
    if not key or not frames_b64:
        return None
    mod = (model or CONFIG.gemini_model or "gemini-2.5-flash").strip()
    parts: list[dict[str, Any]] = [
        {"inline_data": {"mime_type": "image/jpeg", "data": b64}}
        for b64 in frames_b64
    ]
    parts.append({"text": prompt})

    url = f"{GEMINI_API_BASE}/{mod}:generateContent"
    payload = {
        "contents": [{"role": "user", "parts": parts}],
        "generationConfig": {
            "temperature": 0.1,
            "responseMimeType": "application/json",
        },
    }
    try:
        with httpx.Client(timeout=timeout) as client:
            resp = client.post(url, headers={"x-goog-api-key": key}, json=payload)
        if resp.status_code >= 400:
            log.warning("vision call failed HTTP %d", resp.status_code)
            return None
        data = resp.json()
        text = data["candidates"][0]["content"]["parts"][0]["text"]
        parsed = json.loads(text)
        return parsed if isinstance(parsed, dict) else None
    except Exception as exc:  # noqa: BLE001 — vision helpers are strictly best-effort
        log.warning("vision call skipped: %s", exc)
        return None


def compute_subtitle_trim_ratio(frame_tops: list[float | None]) -> float:
    """Pure decision logic: given per-frame normalized top-Y (`0..1` or `None`), return trim ratio.

    Requires subtitles in `>= 40%` of frames and ignores bands higher than `y = 0.75`
    (lower-thirds, titles, or corner graphics must never trigger cropping).
    """
    if not frame_tops:
        return 0.0
    valid = [
        float(y) for y in frame_tops
        if isinstance(y, (int, float)) and HIGHEST_SUBTITLE_Y <= float(y) < 0.99
    ]
    presence = len(valid) / len(frame_tops)
    if presence < MIN_SUBTITLE_PRESENCE:
        return 0.0
    # Trim from slightly above the highest seen subtitle top line (+1.5% safety margin)
    highest = min(valid) - 0.015
    trim = max(0.0, 1.0 - highest)
    return round(min(MAX_SUBTITLE_TRIM_RATIO, trim), 4)


def pick_source_layout(
    frames_b64: list[str],
    *,
    api_key: str | None = None,
    model: str | None = None,
) -> dict[str, Any] | None:
    """Ask Gemini for a closed-choice vertical framing strategy across 12 stills."""
    prompt = (
        "You are choosing a vertical 9:16 video reframing layout from evenly spaced frames of a horizontal video.\n"
        "Choose strictly ONE value for `layout`:\n"
        '- "screencast": frames primarily show full-width slides, code, browser UI, spreadsheets, or terminal '
        "where center-cropping to 9:16 would slice important text.\n"
        '- "split": frames primarily show two speakers side-by-side in a two-shot interview/podcast.\n'
        '- "blur_bg": wide cinematic/group scene or sports action that should stay full width over blurred fill.\n'
        '- "crop": single talking head or close-up subject where a 9:16 vertical crop works cleanly '
        "(ignore tiny corner tickers/logos occupying <20% of width).\n"
        "If `layout` is `screencast`, also return `speaker_corner`: one of "
        '"bottom_right", "bottom_left", "top_right", "top_left", or "center".\n'
        'Reply strictly as JSON: {"layout": "...", "speaker_corner": "...", "reason": "short note"}.'
    )
    res = _gemini_vision_json(prompt, frames_b64, api_key=api_key, model=model)
    if not res:
        return None
    layout = str(res.get("layout") or "").strip().lower()
    if layout not in VALID_PICKER_LAYOUTS:
        return None
    corner = str(res.get("speaker_corner") or "bottom_right").strip().lower()
    if corner not in {"bottom_right", "bottom_left", "top_right", "top_left", "center"}:
        corner = "bottom_right"
    return {"layout": layout, "speaker_corner": corner, "reason": str(res.get("reason") or "")[:200]}


def detect_burned_subtitle_band(
    frames_b64: list[str],
    *,
    api_key: str | None = None,
    model: str | None = None,
) -> float:
    """Detect existing bottom burned-in subtitles and return safe bottom trim ratio `[0.0, 0.25]`."""
    prompt = (
        f"Inspect these {len(frames_b64)} video frames in order. For EACH frame, detect whether "
        "hardcoded spoken-dialogue subtitles are burned into the bottom quarter of the picture "
        "(y >= 0.75, where 0.0 is top edge and 1.0 is bottom edge). Exclude channel logos, news "
        "tickers, lower-third name plates, watermarks, and slide text.\n"
        'Return strictly JSON: {"tops": [null or number between 0.75 and 0.98 for each frame]}.'
    )
    res = _gemini_vision_json(prompt, frames_b64, api_key=api_key, model=model)
    if not res or not isinstance(res.get("tops"), list):
        return 0.0
    return compute_subtitle_trim_ratio(res["tops"])


def ground_hook_from_frames(
    frames_b64: list[str],
    *,
    transcript_excerpt: str,
    current_hook: str,
    current_title: str,
    api_key: str | None = None,
    model: str | None = None,
) -> dict[str, str] | None:
    """Rewrite a screencast/wide clip's hook & title so they reference what is actually on screen."""
    if not frames_b64:
        return None
    prompt = (
        "These frames are from a vertical short clip showing on-screen content (code, slides, UI, chart).\n"
        f"Current transcript-only hook: {current_hook!r}\n"
        f"Current title: {current_title!r}\n"
        f"Transcript excerpt: {transcript_excerpt[:600]!r}\n"
        "Rewrite `hook` (max 10 words, punchy opening banner text) and `title` (max 60 chars, YouTube Shorts) "
        "so they specifically name the concrete thing visible on screen rather than vague topic summaries. "
        "Match the language of the transcript. Never invent details not visible or spoken.\n"
        'Reply strictly JSON: {"hook": "...", "title": "..."}.'
    )
    res = _gemini_vision_json(prompt, frames_b64[:3], api_key=api_key, model=model, timeout=30.0)
    if not res:
        return None
    hook = str(res.get("hook") or "").strip()[:120]
    title = str(res.get("title") or "").strip()[:160]
    if not hook and not title:
        return None
    return {"hook": hook or current_hook, "title": title or current_title}
