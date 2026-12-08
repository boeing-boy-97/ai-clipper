"""Zero-cost YouTube subtitle (`json3` / VTT) transcript extractor.

Inspired by OpenShorts `free_tools.py`. Reads manual or auto-generated captions
that a YouTube video already carries — $0.00 cost, no API key, no GPU, and
preserves word-level `tOffsetMs` timestamps for active-word ASS captions.
"""
from __future__ import annotations

import json
import logging
import re
from typing import Any

import httpx

log = logging.getLogger(__name__)

_TAG_RE = re.compile(r"<[^>]+>")
_WS_RE = re.compile(r"\s+")
_VTT_TIME_RE = re.compile(
    r"(?:(\d+):)?(\d{2}):(\d{2})[.,](\d{3})\s*-->\s*(?:(\d+):)?(\d{2}):(\d{2})[.,](\d{3})"
)


def parse_json3(payload: dict[str, Any]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Parse YouTube `json3` caption payload into `(segments, words)` with second timings."""
    events = payload.get("events") if isinstance(payload, dict) else None
    if not isinstance(events, list):
        return [], []

    segments: list[dict[str, Any]] = []
    all_words: list[dict[str, Any]] = []

    for ev in events:
        if not isinstance(ev, dict):
            continue
        segs = ev.get("segs")
        if not isinstance(segs, list) or not segs:
            continue
        start_ms = float(ev.get("tStartMs") or 0.0)
        dur_ms = float(ev.get("dDurationMs") or 0.0)
        seg_start = round(max(0.0, start_ms / 1000.0), 3)

        raw_tokens: list[tuple[str, float]] = []
        for s in segs:
            if not isinstance(s, dict):
                continue
            txt = str(s.get("utf8") or "").replace("\n", " ")
            txt = _WS_RE.sub(" ", txt).strip()
            if not txt:
                continue
            t_off = float(s.get("tOffsetMs") or 0.0)
            raw_tokens.append((txt, round(max(seg_start, (start_ms + t_off) / 1000.0), 3)))

        if not raw_tokens:
            continue

        joined = _WS_RE.sub(" ", " ".join(tok for tok, _ in raw_tokens)).strip()
        if not joined or joined in {"[Music]", "[Applause]", "[Laughter]"}:
            continue

        seg_end = round(
            max(seg_start + 0.4, (start_ms + dur_ms) / 1000.0 if dur_ms > 0 else raw_tokens[-1][1] + 0.5),
            3,
        )

        # Build clean word timings from json3 segment offsets
        seg_words: list[dict[str, Any]] = []
        flat: list[tuple[str, float]] = []
        for tok, ts in raw_tokens:
            for piece in tok.split(" "):
                if piece:
                    flat.append((piece, ts))
        for idx, (word_text, w_start) in enumerate(flat):
            next_start = flat[idx + 1][1] if idx + 1 < len(flat) else seg_end
            w_end = round(max(w_start + 0.08, min(seg_end, next_start)), 3)
            w = {"word": word_text, "start": round(w_start, 3), "end": w_end}
            seg_words.append(w)
            all_words.append(w)

        entry: dict[str, Any] = {
            "idx": len(segments),
            "start": seg_start,
            "end": seg_end,
            "text": joined,
        }
        if seg_words:
            entry["words"] = seg_words
        segments.append(entry)

    # Trim overlaps between consecutive YouTube auto-caption rolling lines
    for i in range(len(segments) - 1):
        if segments[i]["end"] > segments[i + 1]["start"]:
            segments[i]["end"] = round(max(segments[i]["start"] + 0.15, segments[i + 1]["start"]), 3)

    return segments, all_words


def parse_vtt_captions(vtt_text: str) -> list[dict[str, Any]]:
    """Fallback WebVTT parser when `json3` is unavailable."""
    segments: list[dict[str, Any]] = []
    lines = (vtt_text or "").splitlines()
    i = 0
    while i < len(lines):
        m = _VTT_TIME_RE.search(lines[i])
        if not m:
            i += 1
            continue
        sh, sm, ss, sms, eh, em, es, ems = m.groups()
        start = round(int(sh or 0) * 3600 + int(sm) * 60 + int(ss) + int(sms) / 1000.0, 3)
        end = round(int(eh or 0) * 3600 + int(em) * 60 + int(es) + int(ems) / 1000.0, 3)
        i += 1
        text_lines: list[str] = []
        while i < len(lines) and lines[i].strip():
            clean = _WS_RE.sub(" ", _TAG_RE.sub("", lines[i])).strip()
            if clean:
                text_lines.append(clean)
            i += 1
        joined = _WS_RE.sub(" ", " ".join(text_lines)).strip()
        if not joined or end <= start:
            continue
        if segments and segments[-1]["text"] == joined:
            segments[-1]["end"] = max(segments[-1]["end"], end)
            continue
        segments.append({"idx": len(segments), "start": start, "end": end, "text": joined})
    return segments


def choose_caption_track(
    info: dict[str, Any],
    preferred_lang: str = "auto",
) -> tuple[str, str, str] | None:
    """Select `(lang, ext, url)` preferring manual subtitles over automatic captions, `json3` over `vtt`."""
    manual = info.get("subtitles") or {}
    auto = info.get("automatic_captions") or {}
    video_lang = (info.get("language") or "en").split("-")[0].lower()

    candidates: list[str] = []
    if preferred_lang and preferred_lang != "auto":
        pref = preferred_lang.strip().lower()
        candidates.extend([pref, pref.split("-")[0]])
    candidates.extend([video_lang, "en", "en-orig", "en-us", "en-gb"])

    for pool in (manual, auto):
        if not isinstance(pool, dict) or not pool:
            continue
        ordered_keys: list[str] = []
        for c in candidates:
            for k in pool.keys():
                if k.lower() == c and k not in ordered_keys:
                    ordered_keys.append(k)
        for k in pool.keys():
            if k not in ordered_keys and not k.lower().startswith("live_chat"):
                ordered_keys.append(k)
        for lang_key in ordered_keys:
            formats = pool.get(lang_key) or []
            for want_ext in ("json3", "vtt"):
                for fmt in formats:
                    if isinstance(fmt, dict) and fmt.get("ext") == want_ext and fmt.get("url"):
                        return lang_key, want_ext, str(fmt["url"])
    return None


def fetch_youtube_captions(
    video_id: str,
    *,
    language: str = "auto",
    cookie_file: str | None = None,
    timeout: float = 20.0,
) -> dict[str, Any] | None:
    """Fetch existing YouTube captions for `video_id` at $0.00 cost. Returns merged transcript dict or None."""
    cleaned = (video_id or "").strip()
    if not cleaned:
        return None
    try:
        import yt_dlp
    except ImportError:
        return None

    url = f"https://www.youtube.com/watch?v={cleaned}"
    opts: dict[str, Any] = {
        "skip_download": True,
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "writesubtitles": True,
        "writeautomaticsub": True,
        "socket_timeout": timeout,
    }
    if cookie_file:
        opts["cookiefile"] = cookie_file

    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=False)
    except Exception as exc:  # noqa: BLE001 — fail open so caller can try Whisper
        log.debug("youtube caption metadata fetch failed for %s: %s", cleaned, exc)
        return None

    if not isinstance(info, dict):
        return None
    picked = choose_caption_track(info, preferred_lang=language)
    if not picked:
        return None

    lang_key, ext, track_url = picked
    try:
        with httpx.Client(timeout=timeout, follow_redirects=True) as client:
            resp = client.get(track_url)
            resp.raise_for_status()
            body = resp.text
    except Exception as exc:  # noqa: BLE001
        log.debug("youtube caption download failed for %s: %s", cleaned, exc)
        return None

    if ext == "json3":
        try:
            payload = json.loads(body)
        except json.JSONDecodeError:
            return None
        segments, words = parse_json3(payload)
    else:
        segments = parse_vtt_captions(body)
        words = []

    if not segments:
        return None

    full_text = " ".join(s["text"] for s in segments).strip()
    log.info("fetched free YouTube %s captions id=%s lang=%s segments=%d", ext, cleaned, lang_key, len(segments))
    return {
        "language": lang_key.split("-")[0] or "en",
        "segments": segments,
        "full_text": full_text,
        "word_count": len(full_text.split()),
        "has_word_timestamps": bool(words),
        "provider": "youtube_captions",
        "model": f"youtube-{ext}",
    }
