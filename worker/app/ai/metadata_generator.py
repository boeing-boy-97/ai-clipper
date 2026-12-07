"""Per-platform social metadata for a finished clip.

The clip already carries an AI title and a transcript excerpt. Publishing needs more: a
description that reads naturally on YouTube, a caption shaped for Instagram, hashtags that
respect each platform's conventions, and tags for YouTube search.

Design notes
------------
* One AI call per clip produces every platform at once — cheaper and more consistent than
  one call per platform, and it keeps the same angle across posts.
* Every field is clamped to that platform's limit *here*, not in the publisher, so a wordy
  model can never produce a post the platform rejects for length.
* If the AI call fails we do **not** invent marketing copy. We fall back to the clip's own
  title and excerpt, which is honest and always available, and record that the metadata is
  a fallback so the UI can say "edit this before publishing".
"""
from __future__ import annotations

import logging

from app.ai import gemini_client
from app.ai.prompt_templates import metadata_prompt

log = logging.getLogger(__name__)

# Hard platform limits (chars). Kept slightly under the real ceiling for safety.
LIMITS = {
    "youtube": {"title": 100, "description": 4900, "hashtags": 15, "tags": 30, "tag_len": 60},
    "instagram": {"caption": 2200, "hashtags": 30},
    "tiktok": {"caption": 2200, "hashtags": 20},
}


def _clean(text: str, limit: int) -> str:
    text = " ".join(str(text or "").split())
    if len(text) <= limit:
        return text
    # cut at a word boundary rather than mid-word
    return text[:limit].rsplit(" ", 1)[0].rstrip(",;:-") or text[:limit]


def _hashtags(values, limit: int) -> list[str]:
    out: list[str] = []
    for raw in values or []:
        tag = "".join(ch for ch in str(raw) if ch.isalnum() or ch == "_")
        if not tag:
            continue
        tag = f"#{tag[:40]}"
        if tag.lower() not in {t.lower() for t in out}:
            out.append(tag)
        if len(out) >= limit:
            break
    return out


def _tags(values, limit: int, tag_len: int) -> list[str]:
    out: list[str] = []
    for raw in values or []:
        tag = " ".join(str(raw).split())[:tag_len]
        if tag and tag.lower() not in {t.lower() for t in out}:
            out.append(tag)
        if len(out) >= limit:
            break
    return out


def fallback_metadata(clip: dict) -> dict:
    """No fabrication: reuse what the pipeline already produced, clamped per platform."""
    title = _clean(clip.get("title") or "Clip", LIMITS["youtube"]["title"])
    excerpt = _clean(clip.get("caption_text") or "", LIMITS["youtube"]["description"])
    return {
        "source": "fallback",
        "youtube": {
            "title": title,
            "description": excerpt,
            "hashtags": [],
            "tags": [],
        },
        "instagram": {"caption": _clean(f"{title}\n\n{excerpt}", LIMITS["instagram"]["caption"]), "hashtags": []},
        "tiktok": {"caption": _clean(f"{title}\n\n{excerpt}", LIMITS["tiktok"]["caption"]), "hashtags": []},
    }


def generate_metadata(*, clip: dict, platforms: list[str], language: str = "en",
                      content_type: str = "podcast", api_key: str | None = None,
                      model: str | None = None) -> dict:
    """Return metadata for every requested platform, clamped to each platform's limits."""
    wanted = [p for p in platforms if p in LIMITS] or ["youtube", "instagram"]
    if not api_key and not CONFIG_AI_AVAILABLE():
        return fallback_metadata(clip)

    prompt = metadata_prompt(
        title=clip.get("title") or "",
        transcript=(clip.get("caption_text") or "")[:4000],
        platforms=wanted,
        language=language,
        content_type=content_type,
    )
    try:
        kwargs: dict = {"schema_hint": "metadata", "temperature": 0.6}
        if api_key:
            kwargs["api_key"] = api_key
        if model:
            kwargs["model"] = model
        payload = gemini_client.generate_json(prompt, **kwargs)
    except gemini_client.AIError as exc:
        log.warning("metadata generation failed for clip %s: %s", clip.get("id"), exc)
        return fallback_metadata(clip)

    out: dict = {"source": "ai"}
    for platform in wanted:
        block = payload.get(platform) or {}
        if platform == "youtube":
            out[platform] = {
                "title": _clean(block.get("title") or clip.get("title"), LIMITS["youtube"]["title"]),
                "description": _clean(block.get("description") or "", LIMITS["youtube"]["description"]),
                "hashtags": _hashtags(block.get("hashtags"), LIMITS["youtube"]["hashtags"]),
                "tags": _tags(block.get("tags"), LIMITS["youtube"]["tags"], LIMITS["youtube"]["tag_len"]),
            }
        else:
            limits = LIMITS[platform]
            out[platform] = {
                "caption": _clean(block.get("caption") or clip.get("title"), limits["caption"]),
                "hashtags": _hashtags(block.get("hashtags"), limits["hashtags"]),
            }

    # A model that returns nothing useful should not beat the honest fallback.
    if not any(
        (out[p].get("title") or out[p].get("caption") or "").strip() for p in wanted
    ):
        return fallback_metadata(clip)
    return out


def CONFIG_AI_AVAILABLE() -> bool:  # noqa: N802 - reads like a constant at call sites
    from app.config import CONFIG

    return bool(CONFIG.gemini_api_key)
