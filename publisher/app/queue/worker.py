"""Publisher loop: release due scheduled posts, claim queued ones, publish them.

Claiming is atomic (`status=queued` -> `publishing` with a lease), so running several
publisher instances is safe: only one can win a job.
"""
from __future__ import annotations

import logging
import signal
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

from app.adapters.registry import get_adapter
from app.config import CONFIG
from app.db import db
from app.metadata import build_description, normalise_hashtags, validate_metadata
from app.retry import classify
from app.storage import storage
from app.tokens import get_access_token

log = logging.getLogger(__name__)
_stop = threading.Event()

LEASE_SECONDS = 300


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def release_due(limit: int = 25) -> int:
    rows = db.select(
        "ac_publishing_jobs",
        {"status": "eq.scheduled", "scheduled_at": f"lte.{_now()}", "order": "scheduled_at.asc", "limit": str(limit)},
    )
    for row in rows:
        db.update("ac_publishing_jobs", {"id": f"eq.{row['id']}", "status": "eq.scheduled"}, {"status": "queued"})
    return len(rows)


def claim(limit: int) -> list[dict]:
    candidates = db.select(
        "ac_publishing_jobs",
        {"status": "eq.queued", "order": "created_at.asc", "limit": str(limit * 3)},
    )
    claimed: list[dict] = []
    for row in candidates:
        if len(claimed) >= limit:
            break
        lease = (datetime.now(timezone.utc) + timedelta(seconds=LEASE_SECONDS)).isoformat()
        updated = db.update(
            "ac_publishing_jobs",
            {"id": f"eq.{row['id']}", "status": "eq.queued"},
            {
                "status": "publishing",
                "locked_by": CONFIG.worker_id,
                "lease_expires_at": lease,
                "attempt_count": int(row.get("attempt_count") or 0) + 1,
            },
        )
        if updated:
            claimed.append(updated[0])
    return claimed


def _attempt_start(job_id: str, attempt_no: int) -> str | None:
    rows = db.insert(
        "ac_publishing_attempts",
        {"publishing_job_id": job_id, "attempt_number": attempt_no, "status": "started"},
    )
    return rows[0]["id"] if rows else None


def _attempt_end(attempt_id: str | None, status: str, **summary) -> None:
    if not attempt_id:
        return
    db.update(
        "ac_publishing_attempts",
        {"id": f"eq.{attempt_id}"},
        {
            "status": status,
            "response_summary": summary or {},
            "error_code": summary.get("error_code"),
            "error_message": summary.get("error_message"),
            "finished_at": _now(),
        },
    )


def _fail(job: dict, code: str | None, message: str | None, attempt_id: str | None, container: str | None = None) -> None:
    kind = classify(code)
    attempt_no = int(job.get("attempt_count") or 1)
    max_attempts = int(job.get("max_attempts") or 3)
    if kind == "retryable" and attempt_no < max_attempts:
        status = "queued"
    else:
        status = "failed"
    db.update(
        "ac_publishing_jobs",
        {"id": f"eq.{job['id']}"},
        {
            "status": status,
            "locked_by": None,
            "lease_expires_at": None,
            "external_container_id": container,
            "last_error_code": code,
            "last_error_message": (message or "")[:800],
        },
    )
    _attempt_end(attempt_id, "retryable" if status == "queued" else "failed",
                 error_code=code, error_message=message)
    db.insert("ac_notifications", {
        "user_id": job["user_id"],
        "type": "publish_failed",
        "kind": "publish_failed",
        "severity": "error" if status == "failed" else "warning",
        "title": "Publishing failed" if status == "failed" else "Publishing will retry",
        "body": f"{job['platform']}: {(message or 'unknown error')[:200]}",
        # one row per job+attempt+outcome: a retried lease must not duplicate the notice
        "dedupe_key": f"job:{job['id']}:attempt:{job.get('attempt_count')}:{status}",
        "job_id": job["id"],
    })
    log.warning("job %s -> %s (%s)", job["id"], status, code)


def publish_one(job: dict) -> dict:
    # duplicate guard: a job that already has an external id is never sent again
    if job.get("external_post_id"):
        db.update("ac_publishing_jobs", {"id": f"eq.{job['id']}"},
                  {"status": "published", "locked_by": None, "lease_expires_at": None})
        return {"skipped": "already published"}

    attempt_id = _attempt_start(job["id"], int(job.get("attempt_count") or 1))

    try:
        adapter = get_adapter(job["platform"])
    except KeyError as exc:
        _fail(job, "unsupported_platform", str(exc), attempt_id)
        return {"error": "unsupported_platform"}

    accounts = db.select("ac_social_accounts", {"id": f"eq.{job['social_account_id']}"})
    if not accounts or accounts[0]["status"] != "connected":
        _fail(job, "account_not_connected", "The social account is disconnected", attempt_id)
        return {"error": "account_not_connected"}
    account = accounts[0]

    clips = db.select("ac_clips", {"id": f"eq.{job['clip_id']}"})
    if not clips or not clips[0].get("object_key"):
        _fail(job, "clip_not_ready", "The rendered clip is missing", attempt_id)
        return {"error": "clip_not_ready"}
    clip = clips[0]

    hashtags = normalise_hashtags(job.get("hashtags") or [], job["platform"])
    description = build_description(job.get("description") or job.get("caption") or "", hashtags, job["platform"])
    problems = validate_metadata(job["platform"], {
        "title": job.get("title"), "description": description, "tags": job.get("tags") or [],
    })
    if problems:
        _fail(job, "invalid_metadata", "; ".join(problems), attempt_id)
        return {"error": "invalid_metadata"}

    try:
        token = get_access_token(account["id"])
    except Exception as exc:  # noqa: BLE001
        _fail(job, "token_invalid", str(exc), attempt_id)
        return {"error": "token_invalid"}

    from app.adapters.base import PublishContext

    ctx = PublishContext(
        access_token=token,
        account_id=account["external_account_id"],
        title=job.get("title") or "Clip",
        description=description,
        caption=job.get("caption") or description,
        hashtags=hashtags,
        tags=job.get("tags") or [],
        privacy=job.get("privacy") or "private",
        category_id=job.get("category_id") or "22",
    )

    # YouTube: download then resumable upload. Instagram: signed URL only.
    if adapter.requires_public_url:
        ctx.video_url = storage.signed_url(clip["object_key"], expires_in=3600)
    else:
        local = CONFIG.temp_dir / f"{job['id']}.mp4"
        try:
            storage.download(clip["object_key"], local)
            ctx.video_path = str(local)
        except Exception as exc:  # noqa: BLE001
            _fail(job, "storage_error", f"Could not fetch the clip: {exc}", attempt_id)
            return {"error": "storage_error"}

    result = adapter.publish(ctx)

    if result.ok and result.pending and not result.external_post_id:
        db.update("ac_publishing_jobs", {"id": f"eq.{job['id']}"}, {
            "status": "publishing",
            "external_container_id": result.container_id,
            "lease_expires_at": (datetime.now(timezone.utc) + timedelta(seconds=LEASE_SECONDS)).isoformat(),
        })
        _attempt_end(attempt_id, "succeeded", stage=result.stage or "pending")
        return {"pending": result.stage}

    if not result.ok:
        _fail(job, result.error_code, result.error_message, attempt_id, result.container_id)
        return {"error": result.error_code}

    db.update("ac_publishing_jobs", {"id": f"eq.{job['id']}"}, {
        "status": "published",
        "external_post_id": result.external_post_id,
        "external_post_url": result.external_post_url,
        "external_container_id": result.container_id,
        "published_at": _now(),
        "locked_by": None,
        "lease_expires_at": None,
        "last_error_code": None,
        "last_error_message": None,
    })
    _attempt_end(attempt_id, "succeeded", post_id=result.external_post_id)
    db.insert("ac_notifications", {
        "user_id": job["user_id"], "type": "publish_success", "kind": "publish_success",
        "severity": "success",
        "title": "Clip published",
        "body": f"Your clip is live on {job['platform']}.",
        "link": result.external_post_url,
        "dedupe_key": f"job:{job['id']}:published",
        "job_id": job["id"],
    })
    try:
        (CONFIG.temp_dir / f"{job['id']}.mp4").unlink(missing_ok=True)
    except Exception:  # noqa: BLE001
        pass
    log.info("published job %s on %s", job["id"], job["platform"])
    return {"published": result.external_post_url}


def tick() -> dict:
    released = release_due()
    jobs = claim(CONFIG.max_per_tick)
    results = [{"job_id": j["id"], **publish_one(j)} for j in jobs]
    return {"released": released, "claimed": len(jobs), "results": results}


def run_forever() -> None:
    def _handler(signum, _frame):
        log.info("signal %s — stopping after the current job", signum)
        _stop.set()

    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            signal.signal(sig, _handler)
        except ValueError:
            pass

    log.info("publisher %s online (poll=%.0fs)", CONFIG.worker_id, CONFIG.poll_seconds)
    while not _stop.is_set():
        try:
            outcome = tick()
            if outcome["claimed"] or outcome["released"]:
                log.info("tick: %s", outcome)
        except Exception:  # noqa: BLE001
            log.exception("publisher tick failed")
        _stop.wait(CONFIG.poll_seconds)
    log.info("publisher stopped")
