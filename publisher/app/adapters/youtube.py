"""YouTube Shorts publishing via the official resumable upload API.

Two-phase on purpose:
  start_upload()  -> creates a resumable session and returns its URL
  upload_bytes()  -> PUTs the file, resuming from *offset* on retry
If a network failure happens mid-upload we resume at the server's reported offset
instead of starting again, which is what prevents duplicate uploads.
"""
from __future__ import annotations

import json
import logging
from pathlib import Path

import httpx

from app.adapters.base import Adapter, PublishContext, PublishResult

log = logging.getLogger(__name__)

INIT_URL = "https://www.googleapis.com/upload/youtube/v3/videos"


def _merge_hashtags(body: str, hashtags: list[str], limit: int) -> str:
    """Append hashtags without duplicating ones already included in body."""
    text = (body or "").strip()
    lower = text.lower()
    missing = [h for h in (hashtags or []) if h and h.lower() not in lower]
    if not missing:
        return text[:limit]
    tag_line = " ".join(missing)
    budget = max(0, limit - len(tag_line) - (2 if text else 0))
    return "\n\n".join(filter(None, [text[:budget].strip(), tag_line]))[:limit]


class YouTubeAdapter(Adapter):
    platform = "youtube"
    max_duration_seconds = 180
    min_duration_seconds = 1
    requires_public_url = False
    requires_professional_account = False

    def start_upload(self, ctx: PublishContext, content_length: int | None = None) -> tuple[str | None, PublishResult]:
        description = _merge_hashtags(ctx.description, ctx.hashtags, 4900)
        body = {
            "snippet": {
                "title": (ctx.title or "Clip")[:100],
                "description": description,
                "tags": ctx.tags[:500],
                "categoryId": ctx.category_id or "22",
            },
            "status": {"privacyStatus": ctx.privacy, "selfDeclaredMadeForKids": False},
        }
        headers = {
            "Authorization": f"Bearer {ctx.access_token}",
            "Content-Type": "application/json; charset=UTF-8",
            "X-Upload-Content-Type": "video/mp4",
        }
        if content_length is not None and content_length > 0:
            headers["X-Upload-Content-Length"] = str(content_length)
        with httpx.Client(timeout=60.0) as client:
            r = client.post(
                f"{INIT_URL}?uploadType=resumable&part=snippet,status",
                headers=headers,
                content=json.dumps(body),
            )
        if r.status_code >= 400:
            lower = r.text.lower()
            is_quota = r.status_code == 429 or (
                r.status_code == 403 and any(k in lower for k in ("quotaexceeded", "usagelimit", "ratelimit"))
            )
            is_auth = r.status_code == 401 or (r.status_code == 403 and "invalidcredentials" in lower)
            code = (
                "token_invalid"
                if is_auth
                else "rate_limited"
                if is_quota
                else "yt_forbidden"
                if r.status_code == 403
                else "yt_init_failed"
            )
            return None, PublishResult(
                ok=False,
                retryable=r.status_code >= 500 or is_quota,
                error_code=code,
                error_message=r.text[:400],
            )
        location = r.headers.get("location")
        if not location:
            return None, PublishResult(ok=False, retryable=True, error_code="no_upload_url")
        return location, PublishResult(ok=True, pending=True, stage="upload_session_created")

    def upload_bytes(self, session_url: str, video: Path, offset: int = 0) -> PublishResult:
        size = video.stat().st_size
        with video.open("rb") as fh:
            fh.seek(offset)
            data = fh.read()
        headers = {
            "Content-Length": str(len(data)),
            "Content-Range": f"bytes {offset}-{size - 1}/{size}",
            "Content-Type": "video/mp4",
        }
        with httpx.Client(timeout=httpx.Timeout(1800.0, connect=30.0)) as client:
            r = client.put(session_url, headers=headers, content=data)

        if r.status_code in (200, 201):
            payload = r.json()
            vid = payload.get("id")
            return PublishResult(
                ok=True,
                external_post_id=vid,
                external_post_url=f"https://www.youtube.com/shorts/{vid}" if vid else None,
                stage="published",
            )
        if r.status_code == 308:  # resume incomplete
            rng = r.headers.get("range", "bytes=0-0")
            try:
                next_offset = int(rng.split("-")[1]) + 1
            except Exception:
                next_offset = offset
            return PublishResult(ok=True, pending=True, stage=f"resume_at_{next_offset}")
        return PublishResult(
            ok=False,
            retryable=r.status_code >= 500 or r.status_code == 429,
            error_code="token_invalid" if r.status_code == 401 else "rate_limited" if r.status_code == 429 else "yt_upload_failed",
            error_message=r.text[:400],
        )

    def publish(self, ctx: PublishContext) -> PublishResult:
        """Convenience path used by tests and short clips; the worker uses the two-phase API."""
        if not ctx.video_path or not Path(ctx.video_path).exists():
            return PublishResult(ok=False, error_code="no_media", error_message="Local clip file missing")
        video = Path(ctx.video_path)
        session, init = self.start_upload(ctx, content_length=video.stat().st_size)
        if not session:
            return init
        return self.upload_bytes(session, video)
