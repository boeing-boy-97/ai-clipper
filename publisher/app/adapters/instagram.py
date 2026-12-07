"""Instagram Reels via the official Content Publishing API.

create container -> poll status_code until FINISHED -> media_publish -> read permalink.
Meta fetches the video itself, so the caller must provide a signed URL it can reach.
"""
from __future__ import annotations

import logging
import time

import httpx

from app.adapters.base import Adapter, PublishContext, PublishResult

log = logging.getLogger(__name__)
GRAPH = "https://graph.facebook.com/v21.0"


class InstagramAdapter(Adapter):
    platform = "instagram"
    max_duration_seconds = 900
    min_duration_seconds = 3
    requires_public_url = True
    requires_professional_account = True

    def publish(self, ctx: PublishContext) -> PublishResult:
        if not ctx.video_url:
            return PublishResult(
                ok=False, error_code="no_media_url",
                error_message="Instagram needs a publicly reachable video URL",
            )
        base_caption = (ctx.caption or ctx.description or "").strip()
        missing_tags = [h for h in (ctx.hashtags or []) if h and h.lower() not in base_caption.lower()]
        caption = "\n\n".join(filter(None, [base_caption, " ".join(missing_tags)]))[:2200]

        with httpx.Client(timeout=120.0) as client:
            created = client.post(
                f"{GRAPH}/{ctx.account_id}/media",
                data={
                    "media_type": "REELS",
                    "video_url": ctx.video_url,
                    "caption": caption,
                    "share_to_feed": "true",
                    "access_token": ctx.access_token,
                },
            )
            cj = created.json() if created.content else {}
            if created.status_code >= 400 or "id" not in cj:
                err = (cj.get("error") or {}).get("message", created.text[:300])
                return PublishResult(
                    ok=False,
                    retryable=created.status_code >= 500 or created.status_code == 429,
                    error_code="token_invalid" if created.status_code in (401, 403) or (cj.get("error") or {}).get("code") == 190 else "ig_container_failed",
                    error_message=err,
                )
            container = cj["id"]

            status = "IN_PROGRESS"
            deadline = time.time() + 300
            while time.time() < deadline:
                time.sleep(5)
                st = client.get(
                    f"{GRAPH}/{container}",
                    params={"fields": "status_code,status", "access_token": ctx.access_token},
                )
                sj = st.json() if st.content else {}
                status = sj.get("status_code", "IN_PROGRESS")
                if status == "FINISHED":
                    break
                if status in ("ERROR", "EXPIRED"):
                    return PublishResult(
                        ok=False, error_code="ig_media_rejected", container_id=container,
                        error_message=sj.get("status", f"container {status}"),
                    )

            if status != "FINISHED":
                return PublishResult(ok=True, pending=True, stage="container_processing", container_id=container)

            pub = client.post(
                f"{GRAPH}/{ctx.account_id}/media_publish",
                data={"creation_id": container, "access_token": ctx.access_token},
            )
            pj = pub.json() if pub.content else {}
            if pub.status_code >= 400 or "id" not in pj:
                return PublishResult(
                    ok=False, retryable=pub.status_code >= 500,
                    error_code="ig_publish_failed", container_id=container,
                    error_message=(pj.get("error") or {}).get("message", pub.text[:300]),
                )

            media_id = pj["id"]
            link = client.get(
                f"{GRAPH}/{media_id}", params={"fields": "permalink", "access_token": ctx.access_token}
            )
            lj = link.json() if link.content else {}

        return PublishResult(
            ok=True, external_post_id=media_id, external_post_url=lj.get("permalink"),
            container_id=container, stage="published",
        )

    def fetch_metrics(self, ctx: PublishContext, external_post_id: str) -> dict:
        with httpx.Client(timeout=30.0) as client:
            r = client.get(
                f"{GRAPH}/{external_post_id}",
                params={"fields": "like_count,comments_count", "access_token": ctx.access_token},
            )
            if r.status_code >= 400:
                return {}
            j = r.json()
        return {"likes": j.get("like_count", 0), "comments": j.get("comments_count", 0), "raw": j}
