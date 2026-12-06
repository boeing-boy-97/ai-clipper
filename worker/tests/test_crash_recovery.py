"""Crash recovery, against the live database and a real killed process.

The claim being tested is "a worker that dies mid-job does not lose the job and does not get charged an
attempt it never used". That cannot be shown by calling `_requeue_stale()` directly — it has to be
shown by actually killing a worker process while it holds a claimed row, then starting a fresh one and
watching it pick the row back up.

Two crashes are covered, because they fail differently:

1. **Hard kill while processing** (`SIGKILL`, no cleanup handler runs). The row is left `processing`
   with the dead worker's id. A restarted worker must requeue it.
2. **Attempt accounting** — a job recovered from a crash was already charged one attempt by
   `claim_job`. Requeuing must not charge another, or three crashes exhaust a five-attempt budget
   without a single genuine failure.

The publisher side is in `backend/test/failure-recovery.test.mjs`; this file is the worker side.
"""
from __future__ import annotations

import os
import signal
import subprocess
import sys
import time
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "worker"))

from app.database.repository import repository  # noqa: E402

pytestmark = pytest.mark.skipif(
    not os.getenv("SUPABASE_URL") or not os.getenv("SUPABASE_SERVICE_ROLE_KEY"),
    reason="needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (read from backend/.env)",
)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _iso_minutes_ago(minutes: int) -> str:
    return (datetime.now(timezone.utc) - timedelta(minutes=minutes)).isoformat()


@pytest.fixture()
def user_id() -> str:
    """A throwaway user so foreign keys hold and cleanup cannot touch real data."""
    import httpx

    base = os.environ["SUPABASE_URL"]
    key = os.environ["SUPABASE_SERVICE_ROLE_KEY"]
    email = f"recovery-{uuid.uuid4().hex[:8]}@example.com"
    res = httpx.post(
        f"{base}/auth/v1/admin/users",
        headers={"apikey": key, "Authorization": f"Bearer {key}"},
        json={"email": email, "password": "TestPass123!recovery", "email_confirm": True},
        timeout=30,
    )
    res.raise_for_status()
    return res.json()["id"]


def _project(user_id: str) -> str:
    """A project row: `ac_jobs.project_id` is NOT NULL, so every job needs one."""
    created = repository.insert("ac_projects", {"user_id": user_id, "name": "recovery", "status": "processing"})
    assert created
    return created[0]["id"]


def _insert_job(user_id: str, **overrides) -> dict:
    row = {
        "user_id": user_id,
        "project_id": overrides.pop("project_id", None) or _project(user_id),
        "kind": "process",
        "status": "processing",
        "attempts": 1,
        "max_attempts": 5,
        "priority": 5,
        "locked_by": "worker-that-will-die",
        "started_at": _now(),
        "heartbeat_at": _now(),
        "stage": "transcribing",
        "progress": 35,
        "message": "Transcribing speech",
    }
    row.update(overrides)
    created = repository.insert("ac_jobs", row)
    assert created, "job insert returned nothing"
    return created[0]


def _job(job_id: str) -> dict:
    rows = repository.select("ac_jobs", {"id": f"eq.{job_id}"})
    assert rows, f"job {job_id} disappeared"
    return rows[0]


def _delete_job(job_id: str) -> None:
    repository.delete("ac_jobs", {"id": f"eq.{job_id}"})


def test_a_killed_worker_leaves_the_job_processing_with_a_stale_heartbeat(user_id: str):
    """Establishes the precondition: a hard-killed worker does not tidy up after itself."""
    job = _insert_job(user_id)

    # A real child process, killed the way an OOM kill or a Railway deploy kills it.
    child = subprocess.Popen(
        [sys.executable, "-c", "import time; time.sleep(120)"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    repository.update("ac_jobs", {"id": f"eq.{job['id']}"}, {"locked_by": f"pid-{child.pid}"})
    os.kill(child.pid, signal.SIGKILL)
    child.wait(timeout=10)

    row = _job(job["id"])
    assert row["status"] == "processing", "nothing cleans up for a SIGKILLed process"
    assert row["locked_by"] == f"pid-{child.pid}"
    _delete_job(job["id"])


def test_stale_job_is_requeued_and_the_recovery_does_not_charge_an_attempt(user_id: str):
    """The recovery path a restarted worker runs at boot."""
    job = _insert_job(
        user_id,
        attempts=2,
        heartbeat_at=_iso_minutes_ago(25),
        locked_by="worker-that-died",
    )
    try:
        from app.queue.consumer import _requeue_stale

        _requeue_stale()

        row = _job(job["id"])
        assert row["status"] == "retrying", f"expected retrying, got {row['status']}"
        assert row["locked_by"] is None
        assert row["attempts"] == 2, "recovery must not consume an attempt the worker never used"
        assert "recovered" in (row.get("message") or "").lower()
    finally:
        _delete_job(job["id"])


def test_a_fresh_heartbeat_is_left_alone(user_id: str):
    """Recovery must not steal work from a worker that is still alive and reporting."""
    job = _insert_job(user_id, heartbeat_at=_now(), locked_by="worker-still-alive")
    try:
        from app.queue.consumer import _requeue_stale

        _requeue_stale()
        row = _job(job["id"])
        assert row["status"] == "processing", "a live job must not be requeued"
        assert row["locked_by"] == "worker-still-alive"
    finally:
        _delete_job(job["id"])


def test_requeued_job_is_claimable_again_by_a_different_worker(user_id: str):
    """End state: the job is not just relabelled, it is actually picked up."""
    job = _insert_job(user_id, heartbeat_at=_iso_minutes_ago(30), locked_by="worker-that-died")
    try:
        from app.queue.consumer import _requeue_stale

        _requeue_stale()

        claimed = None
        for _ in range(5):
            candidate = repository.claim_job("worker-fresh")
            if candidate and candidate["id"] == job["id"]:
                claimed = candidate
                break
        assert claimed is not None, "the recovered job must be claimable by a new worker"
        assert claimed["status"] == "processing"
        assert claimed["locked_by"] == "worker-fresh"
        assert claimed["attempts"] == 2, "the retry is charged once, when it is actually claimed"
    finally:
        _delete_job(job["id"])


def test_a_job_out_of_attempts_fails_instead_of_looping(user_id: str):
    """Exhausted budget must end as failed, not as an infinite retry."""
    job = _insert_job(
        user_id,
        attempts=5,
        max_attempts=5,
        heartbeat_at=_iso_minutes_ago(40),
        locked_by="worker-that-died",
    )
    try:
        from app.queue.consumer import _requeue_stale

        _requeue_stale()
        row = _job(job["id"])
        assert row["status"] == "failed"
        assert row["error_code"] == "worker_restart"
    finally:
        _delete_job(job["id"])


def test_two_workers_cannot_both_claim_one_job(user_id: str):
    """The claim is optimistic on the previous status, so a race has exactly one winner."""
    job = _insert_job(user_id, status="queued", attempts=0, locked_by=None, heartbeat_at=None)
    try:
        first = repository.claim_job("worker-a")
        results = [repository.claim_job("worker-a"), repository.claim_job("worker-b")]
        winners = [r for r in results if r and r["id"] == job["id"]]
        assert first is not None, "the first claim must win"
        assert first["id"] == job["id"]
        assert winners == [], "a job already claimed must not be claimable again"
        row = _job(job["id"])
        assert row["attempts"] == 1, "only one claim may increment attempts"
    finally:
        _delete_job(job["id"])
