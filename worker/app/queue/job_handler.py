"""Top-level job execution wrapper with background lease heartbeat and safety net."""
from __future__ import annotations

import logging
import threading
import time

from app.config import CONFIG
from app.database.repository import repository
from app.pipeline.orchestrator import run_job
from app.pipeline.state_manager import set_abort_check

log = logging.getLogger(__name__)


class _JobHeartbeatThread(threading.Thread):
    """Keeps `ac_jobs.heartbeat_at` fresh during long downloads, transcriptions, or renders."""

    def __init__(self, job_id: str, worker_id: str, interval_seconds: float) -> None:
        super().__init__(name=f"hb-{job_id[:8]}", daemon=True)
        self.job_id = job_id
        self.worker_id = worker_id
        self.interval_seconds = max(1.0, float(interval_seconds))
        self._stop_event = threading.Event()
        self.lease_lost = False

    def stop(self) -> None:
        self._stop_event.set()

    def run(self) -> None:
        while not self._stop_event.wait(self.interval_seconds):
            try:
                alive = repository.heartbeat_job(self.job_id, self.worker_id)
                if not alive:
                    self.lease_lost = True
                    log.warning(
                        "job heartbeat returned no matching row (cancelled or reclaimed) job_id=%s worker_id=%s",
                        self.job_id,
                        self.worker_id,
                    )
                    return
            except Exception as exc:  # noqa: BLE001
                log.warning("job heartbeat transient error job_id=%s: %s", self.job_id, exc)


def handle_job(job: dict) -> tuple[bool, str | None]:
    """Execute one claimed job with a background lease heartbeat.

    Returns `(succeeded, safe_error_or_none)` so the consumer loop updates
    heartbeat counters (`jobs_completed`, `jobs_failed`, `last_error`) accurately.
    """
    job_id = job["id"]
    worker_id = job.get("locked_by") or CONFIG.worker_id
    started = time.monotonic()
    log.info(
        "job started job_id=%s kind=%s project_id=%s attempt=%s/%s worker_id=%s",
        job_id,
        job.get("kind", "process"),
        job.get("project_id"),
        job.get("attempts"),
        job.get("max_attempts"),
        worker_id,
    )

    hb = _JobHeartbeatThread(job_id, worker_id, CONFIG.heartbeat_interval_seconds)
    hb.start()
    deadline = started + max(60, int(CONFIG.job_timeout_seconds))

    def _abort_check() -> str | None:
        if hb.lease_lost:
            return "lease_lost"
        if time.monotonic() > deadline:
            return "timeout"
        return None

    set_abort_check(_abort_check)
    try:
        outcome = run_job(job) or {}
        elapsed = time.monotonic() - started
        if isinstance(outcome, dict) and outcome.get("error"):
            err_msg = str(outcome["error"])[:400]
            log.warning(
                "job ended with error job_id=%s kind=%s elapsed=%.1fs",
                job_id,
                job.get("kind", "process"),
                elapsed,
            )
            return False, err_msg
        log.info(
            "job finished job_id=%s kind=%s elapsed=%.1fs",
            job_id,
            job.get("kind", "process"),
            elapsed,
        )
        return True, None
    except Exception as exc:  # noqa: BLE001 — last-resort crash net
        elapsed = time.monotonic() - started
        log.exception("job failed unexpectedly job_id=%s elapsed=%.1fs", job_id, elapsed)
        try:
            status = repository.fail_job(job, "unexpected_error", str(exc))
            if status == "failed" and job.get("project_id") and job.get("kind", "process") == "process":
                repository.update_project(job["project_id"], {"status": "failed"})
        except Exception:  # noqa: BLE001
            log.exception("failed to record failure state for job %s", job_id)
        return False, f"{type(exc).__name__}: {exc}"[:400]
    finally:
        set_abort_check(None)
        hb.stop()
        hb.join(timeout=2.0)
