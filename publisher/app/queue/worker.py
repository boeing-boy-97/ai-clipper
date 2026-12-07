"""Publisher loop: release due scheduled posts, claim queued ones, publish them.

Claiming is atomic (`status=queued` -> `publishing` with a lease), so running several
publisher instances is safe: only one can win a job.

Every *terminal* write is additionally fenced on `locked_by`, because the claim only decides who
starts a job. Two writers can still coexist (a lease that lapsed, or the API's cron tick running
alongside this container), and an unfenced `set status='published' where id = $1` lets the loser
overwrite the winner's external_post_id *after* both uploads already reached the platform. The
database would then show one row and the duplicate would be invisible.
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
from app.retry import backoff_seconds, classify
from app.storage import storage
from app.tokens import get_access_token

log = logging.getLogger(__name__)
_stop = threading.Event()

LEASE_SECONDS = 300


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def release_due(limit: int = 25) -> int:
    """Move due scheduled posts to `queued` in one statement.

    Previously this selected the due rows and then updated each one individually, so two
    schedulers (this container and the API's cron tick) could both release the same row.
    """
    rows = db.update(
        "ac_publishing_jobs",
        {"status": "eq.scheduled", "scheduled_at": f"lte.{_now()}"},
        {"status": "queued"},
    )
    return len(rows or [])


def claim(limit: int) -> list[dict]:
    candidates = db.select(
        "ac_publishing_jobs",
        {
            "status": "eq.queued",
            # A retryable failure waits for its backoff window before it becomes claimable.
            "or": f"(next_attempt_at.is.null,next_attempt_at.lte.{_now()})",
            "order": "created_at.asc",
            "limit": str(limit * 3),
        },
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
                "next_attempt_at": None,
            },
        )
        if updated:
            claimed.append(updated[0])
    return claimed


def _retry_delay_seconds(attempt: int, error_code: str | None) -> int | None:
    """Seconds to wait before a failed publish becomes claimable again.

    Returns None for fatal codes: those are never retried, so they never wait either.
    """
    if classify(error_code) != "retryable":
        return None
    return backoff_seconds(attempt)


def _fenced_update(job: dict, values: dict) -> list[dict]:
    """Terminal write that only the lease holder may perform.

    Matching on `locked_by` is what makes a duplicate impossible: a worker that lost its lease
    updates zero rows and must treat the outcome as unknown rather than successful.
    """
    owner = job.get("locked_by")
    if not owner:
        # Fail closed. Without an owner there is no fence to apply, and an unfenced write is
        # exactly the duplicate-publication path this function exists to prevent.
        log.error("job %s: refusing an unfenced terminal write (no lease owner)", job.get("id"))
        return []
    match = {"id": f"eq.{job['id']}", "status": "eq.publishing", "locked_by": f"eq.{owner}"}
    return db.update("ac_publishing_jobs", match, values)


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
    delay = _retry_delay_seconds(attempt_no, code)
    retry = delay is not None and attempt_no < max_attempts
    status = "queued" if retry else "failed"
    if not retry:
        delay = None
    updated = _fenced_update(job, {
        "status": status,
        "locked_by": None,
        "lease_expires_at": None,
        "external_container_id": container,
        "last_error_code": code,
        "last_error_message": (message or "")[:800],
        # Without this the retry is claimable on the very next tick and the attempt budget is
        # spent in seconds against a provider that is rate-limiting or restarting.
        "next_attempt_at": (
            (datetime.now(timezone.utc) + timedelta(seconds=delay)).isoformat() if delay else None
        ),
    })
    if not updated:
        log.warning("job %s: lease lost before the failure could be recorded (%s)", job["id"], code)
    if code == "token_invalid" and job.get("social_account_id"):
        try:
            db.update(
                "ac_social_accounts",
                {"id": f"eq.{job['social_account_id']}"},
                {"status": "needs_reconnect", "last_error": (message or "Platform rejected the token")[:400]},
            )
        except Exception:  # noqa: BLE001
            log.warning("could not mark social account %s as needs_reconnect", job.get("social_account_id"))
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
        # Local duplicate guard, second line of defence behind the lease fence. `claim()` already
        # stamped locked_by, so this write is fenced like any other terminal transition.
        _fenced_update(job, {"status": "published", "locked_by": None, "lease_expires_at": None})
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
    raw_body = (job.get("description") or job.get("caption") or "").strip() or (job.get("title") or clip.get("title") or "").strip()
    description = build_description(raw_body, hashtags, job["platform"])
    problems = validate_metadata(job["platform"], {
        "title": job.get("title") or clip.get("title"), "description": description, "tags": job.get("tags") or [],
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
        title=job.get("title") or clip.get("title") or "Clip",
        description=description,
        caption=job.get("caption") or description,
        hashtags=hashtags,
        tags=job.get("tags") or [],
        privacy=job.get("privacy") or "private",
        category_id=job.get("category_id") or "22",
    )

    local_file: Path | None = None
    try:
        # YouTube: download then resumable upload. Instagram: signed URL only.
        if adapter.requires_public_url:
            ctx.video_url = storage.signed_url(clip["object_key"], expires_in=3600)
        else:
            local_file = CONFIG.temp_dir / f"{job['id']}.mp4"
            try:
                storage.download(clip["object_key"], local_file)
                ctx.video_path = str(local_file)
            except Exception as exc:  # noqa: BLE001
                _fail(job, "storage_error", f"Could not fetch the clip: {exc}", attempt_id)
                return {"error": "storage_error"}

        result = adapter.publish(ctx)
    finally:
        if local_file is not None:
            try:
                local_file.unlink(missing_ok=True)
            except Exception:  # noqa: BLE001
                pass

    if result.ok and result.pending and not result.external_post_id:
        _fenced_update(job, {
            "status": "publishing",
            "external_container_id": result.container_id,
            "lease_expires_at": (datetime.now(timezone.utc) + timedelta(seconds=LEASE_SECONDS)).isoformat(),
        })
        _attempt_end(attempt_id, "succeeded", stage=result.stage or "pending")
        return {"pending": result.stage}

    if not result.ok:
        _fail(job, result.error_code, result.error_message, attempt_id, result.container_id)
        return {"error": result.error_code}

    won = _fenced_update(job, {
        "status": "published",
        "external_post_id": result.external_post_id,
        "external_post_url": result.external_post_url,
        "external_container_id": result.container_id,
        "published_at": _now(),
        "locked_by": None,
        "lease_expires_at": None,
        "next_attempt_at": None,
        "last_error_code": None,
        "last_error_message": None,
    })
    if not won:
        # The upload succeeded at the platform but we no longer own the row. Do not retry and do
        # not claim success: surface it for a human.
        log.error("job %s: lease lost after a successful upload (post %s) — parking for review",
                  job["id"], result.external_post_id)
        db.update("ac_publishing_jobs", {"id": f"eq.{job['id']}", "status": "eq.publishing"}, {
            "status": "needs_attention",
            "locked_by": None,
            "lease_expires_at": None,
            "last_error_code": "lease_lost",
            "last_error_message": (
                f"Uploaded as {result.external_post_id} but the job had been re-claimed. "
                "Check the platform before retrying."
            )[:800],
        })
        _attempt_end(attempt_id, "succeeded", post_id=result.external_post_id, note="lease_lost")
        return {"error": "lease_lost", "post_id": result.external_post_id}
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
    log.info("published job %s on %s", job["id"], job["platform"])
    return {"published": result.external_post_url}


def recover_expired_leases(limit: int = 50) -> int:
    """Park jobs whose lease lapsed mid-publish.

    Ambiguous by nature — the upload may have landed — so they are never requeued. Retrying is
    what creates duplicates; a human decides.
    """
    rows = db.update(
        "ac_publishing_jobs",
        {"status": "eq.publishing", "lease_expires_at": f"lt.{_now()}"},
        {
            "status": "needs_attention",
            "locked_by": None,
            "lease_expires_at": None,
            "last_error_code": "lease_expired",
            "last_error_message": (
                "The worker stopped mid-publish. Check the platform before retrying — "
                "the post may already be live."
            ),
        },
    )
    rows = rows or []
    for row in rows[:limit]:
        db.insert("ac_notifications", {
            "user_id": row["user_id"],
            "type": "publish_failed",
            "kind": "publish_failed",
            "severity": "warning",
            "title": "Publishing needs your attention",
            "body": f"{row['platform']}: the upload was interrupted. Check your channel before retrying.",
            "dedupe_key": f"job:{row['id']}:lease_expired",
        })
    if rows:
        log.warning("parked %d job(s) with an expired lease", len(rows))
    return len(rows)


def tick() -> dict:
    recovered = recover_expired_leases()
    released = release_due()
    jobs = claim(CONFIG.max_per_tick)
    results = [{"job_id": j["id"], **publish_one(j)} for j in jobs]
    return {"recovered": recovered, "released": released, "claimed": len(jobs), "results": results}


def _trigger_automation_tick() -> None:
    """Best-effort scheduler ping so scheduled automations start even without an external cron."""
    if not CONFIG.api_internal_url or not CONFIG.worker_token:
        return
    url = f"{CONFIG.api_internal_url.rstrip('/')}/api/v1/automation/tick"
    try:
        import httpx

        with httpx.Client(timeout=20.0) as client:
            r = client.post(url, headers={"x-worker-token": CONFIG.worker_token}, json={"limit": 5})
        if r.status_code >= 400:
            log.warning("automation tick -> %s %s", r.status_code, r.text[:200])
    except Exception as exc:  # noqa: BLE001
        log.warning("automation tick failed: %s", exc)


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
    last_auto_tick = 0.0
    while not _stop.is_set():
        try:
            outcome = tick()
            if outcome["claimed"] or outcome["released"] or outcome["recovered"]:
                log.info("tick: %s", outcome)
            now = time.monotonic()
            if CONFIG.api_internal_url and CONFIG.worker_token and (now - last_auto_tick) >= CONFIG.automation_tick_seconds:
                last_auto_tick = now
                _trigger_automation_tick()
        except Exception:  # noqa: BLE001
            log.exception("publisher tick failed")
        _stop.wait(CONFIG.poll_seconds)
    log.info("publisher stopped")
