"""Publishing metadata: per-platform length limits and template rendering.

Metadata is generated once per clip (by the AI worker) and stored on the publishing
job. This module enforces each platform's real constraints at publish time, so an
over-long title cannot reach an API that would reject it.
"""
from __future__ import annotations

LIMITS = {
    "youtube": {"title": 100, "description": 5000, "tags_total_chars": 500, "max_tags": 30},
    "instagram": {"title": 0, "description": 2200, "tags_total_chars": 2200, "max_tags": 30},
    "tiktok": {"title": 2200, "description": 2200, "tags_total_chars": 2200, "max_tags": 20},
}


def normalise_hashtags(tags: list[str], platform: str) -> list[str]:
    limit = LIMITS.get(platform, {"max_tags": 30})["max_tags"]
    out: list[str] = []
    for tag in tags:
        clean = "#" + "".join(ch for ch in tag.strip().lstrip("#") if ch.isalnum() or ch == "_")
        if len(clean) > 2 and clean.lower() not in {t.lower() for t in out}:
            out.append(clean)
        if len(out) >= limit:
            break
    return out


def build_description(text: str, hashtags: list[str], platform: str) -> str:
    limit = LIMITS.get(platform, {"description": 2200})["description"]
    tags = " ".join(hashtags)
    body = text.strip()
    budget = max(0, limit - len(tags) - 2)
    body = body[:budget]
    return f"{body}\n\n{tags}".strip()


def validate_metadata(platform: str, meta: dict) -> list[str]:
    """Returns human-readable problems; empty list means publishable."""
    problems: list[str] = []
    limits = LIMITS.get(platform)
    if not limits:
        return [f"Unknown platform {platform}"]
    title = (meta.get("title") or "").strip()
    description = (meta.get("description") or meta.get("caption") or "").strip()

    if platform == "youtube" and not title:
        problems.append("YouTube requires a title")
    if platform == "youtube" and len(title) > limits["title"]:
        problems.append(f"YouTube title exceeds {limits['title']} characters")
    if not description and platform in ("youtube", "instagram"):
        problems.append(f"{platform} requires a caption/description")
    if len(description) > limits["description"]:
        problems.append(f"{platform} description exceeds {limits['description']} characters")
    tags = meta.get("tags") or []
    if sum(len(t) for t in tags) > limits["tags_total_chars"]:
        problems.append("Tags exceed the platform's total character budget")
    return problems
