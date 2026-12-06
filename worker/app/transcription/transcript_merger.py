"""Turn chunk-relative timings into a single global transcript."""
from __future__ import annotations

import logging

log = logging.getLogger(__name__)


def merge(results: list[dict]) -> dict:
    segments: list[dict] = []
    language = "en"
    for item in results:
        offset = float(item["offset"])
        language = item["payload"].get("language") or language
        for seg in item["payload"]["segments"]:
            text = (seg.get("text") or "").strip()
            if not text:
                continue
            start = round(float(seg["start"]) + offset, 3)
            end = round(float(seg["end"]) + offset, 3)
            if end <= start:
                end = round(start + 1.5, 3)
            segments.append({"start": start, "end": end, "text": text})

    segments.sort(key=lambda s: s["start"])
    cleaned: list[dict] = []
    for seg in segments:
        if cleaned and seg["start"] < cleaned[-1]["start"] + 0.05 and seg["text"] == cleaned[-1]["text"]:
            continue  # duplicate from chunk overlap
        cleaned.append(seg)

    for i, seg in enumerate(cleaned):
        seg["idx"] = i

    full_text = " ".join(s["text"] for s in cleaned).strip()
    return {
        "language": language,
        "segments": cleaned,
        "full_text": full_text,
        "word_count": len(full_text.split()),
    }
