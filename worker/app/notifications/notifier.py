"""Database-backed notifications, written by the worker at job boundaries.

The API only ever reads this table, so a browser polling /notifications sees the same
state whether a job was processed by the worker or failed before it started. Failures
to write a notification never fail a job: the pipeline result is authoritative.
"""
from __future__ import annotations

import logging

from app.database.repository import repository

log = logging.getLogger(__name__)

USER_AUDIENCE = "user"


def notify(
    *,
    user_id: str,
    kind: str,
    title: str,
    body: str | None = None,
    severity: str = "info",
    link: str | None = None,
    dedupe_key: str | None = None,
) -> None:
    """Insert one notification row. `dedupe_key` stops duplicate rows per job event."""
    try:
        if dedupe_key and repository.select(
            "ac_notifications", {"user_id": f"eq.{user_id}", "kind": f"eq.{kind}", "dedupe_key": f"eq.{dedupe_key}", "limit": "1"}
        ):
            return
        repository.insert("ac_notifications", {
            "user_id": user_id,
            "audience": USER_AUDIENCE,
            "kind": kind,
            "severity": severity if severity in {"info", "success", "warning", "error"} else "info",
            "title": title[:200],
            "body": (body or "")[:1000] or None,
            "link": link,
            "dedupe_key": dedupe_key,
        })
    except Exception:  # noqa: BLE001 - notifications must never break processing
        log.warning("could not write notification kind=%s user=%s", kind, user_id, exc_info=True)


def job_completed(*, user_id: str, job_id: str, project_id: str, clips: int, duration_seconds: float) -> None:
    notify(
        user_id=user_id,
        kind="processing_completed",
        title=f"{clips} clip{'s' if clips != 1 else ''} ready to review",
        body=f"Processed {duration_seconds / 60:.1f} minutes of source video.",
        severity="success",
        link=f"/clips?project={project_id}",
        dedupe_key=f"job:{job_id}:completed",
    )


def job_failed(*, user_id: str, job_id: str, project_id: str, message: str) -> None:
    notify(
        user_id=user_id,
        kind="processing_failed",
        title="Processing failed",
        body=message[:500],
        severity="error",
        link=f"/projects/{project_id}",
        dedupe_key=f"job:{job_id}:failed",
    )


def job_retrying(*, user_id: str, job_id: str, project_id: str, attempt: int, max_attempts: int) -> None:
    notify(
        user_id=user_id,
        kind="processing_retrying",
        title="Processing paused and retrying",
        body=f"Attempt {attempt} of {max_attempts}. No action needed unless it keeps failing.",
        severity="warning",
        link=f"/projects/{project_id}",
        dedupe_key=f"job:{job_id}:retry:{attempt}",
    )
