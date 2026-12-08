"""Turn chunk-relative timings (segments AND word-level timestamps) into a global transcript."""
from __future__ import annotations

import logging

log = logging.getLogger(__name__)


def merge_continuation_words(words: list[dict]) -> list[dict]:
    """Merge faster-whisper continuation fragments lacking a leading space onto the previous word.

    Inspired by OpenShorts `subtitles.py`: prevents `"YouTube"` + `"-Kanal."` or `"don"` + `"'t"`
    from turning into broken split caption tokens. Does not mutate inputs.
    """
    merged: list[dict] = []
    for raw in words:
        if not isinstance(raw, dict):
            continue
        tok = raw.get("word")
        if merged and isinstance(tok, str) and tok and not tok.startswith(" "):
            prev = merged[-1]
            # Only glue punctuation/subword fragments when no leading space was emitted
            if str(prev.get("word") or "") and not str(prev.get("word") or "").endswith(" "):
                # If the stream had at least one leading-space token (faster-whisper convention), merge
                prev["word"] = f"{prev['word']}{tok}"
                if raw.get("end") is not None:
                    prev["end"] = raw["end"]
                continue
        merged.append(dict(raw))
    return merged


def _maybe_merge_continuations(raw_words: list[dict] | None) -> list[dict]:
    if not raw_words:
        return []
    # Only run leading-space continuation merge when tokens actually follow faster-whisper spacing
    has_leading_space = any(
        isinstance(w, dict) and isinstance(w.get("word"), str) and w["word"].startswith(" ")
        for w in raw_words[1:]
    )
    return merge_continuation_words(raw_words) if has_leading_space else raw_words


def _normalize_word(raw: dict, offset: float) -> dict | None:
    if not isinstance(raw, dict):
        return None
    text = str(raw.get("word") or raw.get("text") or "").strip()
    if not text:
        return None
    try:
        start = round(float(raw["start"]) + offset, 3)
        end = round(float(raw["end"]) + offset, 3)
    except (KeyError, TypeError, ValueError):
        return None
    if end < start:
        end = round(start + 0.08, 3)
    return {"word": text, "start": start, "end": end}


def merge(results: list[dict]) -> dict:
    segments: list[dict] = []
    all_words: list[dict] = []
    language = "en"
    for item in results:
        offset = float(item["offset"])
        payload = item["payload"]
        language = payload.get("language") or language

        chunk_words = [
            w for w in (_normalize_word(rw, offset) for rw in _maybe_merge_continuations(payload.get("words"))) if w is not None
        ]
        all_words.extend(chunk_words)

        for seg in payload["segments"]:
            text = (seg.get("text") or "").strip()
            if not text:
                continue
            start = round(float(seg["start"]) + offset, 3)
            end = round(float(seg["end"]) + offset, 3)
            if end <= start:
                end = round(start + 1.5, 3)
            seg_words = [
                w for w in (_normalize_word(rw, offset) for rw in (seg.get("words") or [])) if w is not None
            ]
            entry: dict = {"start": start, "end": end, "text": text}
            if seg_words:
                entry["words"] = seg_words
            segments.append(entry)

    segments.sort(key=lambda s: s["start"])
    all_words.sort(key=lambda w: w["start"])

    cleaned: list[dict] = []
    for seg in segments:
        if cleaned and seg["start"] < cleaned[-1]["start"] + 0.05 and seg["text"] == cleaned[-1]["text"]:
            continue  # duplicate from chunk overlap
        cleaned.append(seg)

    # Deduplicate flat word stream from chunk overlaps and attach words to owning segment
    dedup_words: list[dict] = []
    for w in all_words:
        if dedup_words and w["start"] < dedup_words[-1]["start"] + 0.03 and w["word"] == dedup_words[-1]["word"]:
            continue
        dedup_words.append(w)

    if dedup_words and cleaned:
        w_idx = 0
        n_words = len(dedup_words)
        for seg in cleaned:
            if seg.get("words"):
                continue
            s_start, s_end = seg["start"] - 0.08, seg["end"] + 0.08
            while w_idx < n_words and dedup_words[w_idx]["end"] < s_start:
                w_idx += 1
            attached: list[dict] = []
            cursor = w_idx
            while cursor < n_words and dedup_words[cursor]["start"] <= s_end:
                mid = (dedup_words[cursor]["start"] + dedup_words[cursor]["end"]) / 2.0
                if s_start <= mid <= s_end:
                    attached.append(dedup_words[cursor])
                cursor += 1
            if attached:
                seg["words"] = attached

    for i, seg in enumerate(cleaned):
        seg["idx"] = i

    full_text = " ".join(s["text"] for s in cleaned).strip()
    return {
        "language": language,
        "segments": cleaned,
        "full_text": full_text,
        "word_count": len(full_text.split()),
        "has_word_timestamps": any(bool(s.get("words")) for s in cleaned),
    }
