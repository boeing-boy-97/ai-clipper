"""PostgREST access layer. Postgres (ac_* tables) is the single source of truth."""
from __future__ import annotations

import logging
import time
from datetime import datetime, timedelta, timezone
from typing import Any

import httpx
from tenacity import retry, retry_if_exception, stop_after_attempt, wait_exponential

from app.config import CONFIG, inspect_supabase_config, supabase_auth_headers

log = logging.getLogger(__name__)

_HEARTBEAT_TABLE_MISSING_RETRY_SECONDS = 300.0


def _iso_utc(dt: datetime) -> str:
    """Format a UTC timestamp with trailing `Z` so PostgREST query params never contain `+00:00`."""
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def _iso_now() -> str:
    return _iso_utc(datetime.now(timezone.utc))


def _iso_in_seconds(seconds: int) -> str:
    return _iso_utc(datetime.now(timezone.utc) + timedelta(seconds=seconds))


def _iso_minutes_ago(minutes: int) -> str:
    return _iso_utc(datetime.now(timezone.utc) - timedelta(minutes=minutes))


def _is_retryable_http_error(exc: BaseException) -> bool:
    """Retry only transient network errors, timeouts, 408, 429, and 5xx responses.

    Permanent HTTP errors like 401 (Invalid API key), 403, 400, and 404 fail
    immediately instead of burning exponential backoff loops.
    """
    if isinstance(exc, (httpx.TimeoutException, httpx.NetworkError, httpx.RemoteProtocolError)):
        return True
    if isinstance(exc, httpx.HTTPStatusError):
        status = exc.response.status_code
        return status in {408, 429} or status >= 500
    return False


def is_invalid_api_key_error(exc: BaseException) -> bool:
    if isinstance(exc, httpx.HTTPStatusError):
        if exc.response.status_code in {401, 403}:
            return True
        body = (exc.response.text or "").lower()
        if "invalid api key" in body or "invalid compact jws" in body or "bad_jwt" in body:
            return True
    return False


def backoff_seconds(attempt: int) -> int:
    """15s, 60s, 4m, 16m … capped at 30 minutes.

    Kept numerically identical to `publisher/app/retry.py::backoff_seconds` and to
    `backend/src/services/publisherService.ts::backoffMs` — three processes must agree on when a
    retry becomes claimable or one of them will claim it early.
    """
    return min(1800, 15 * (4 ** max(0, attempt - 1)))


def humanise(seconds: int) -> str:
    if seconds < 60:
        return f"{seconds}s"
    if seconds < 3600:
        return f"{seconds // 60}m"
    return f"{seconds // 3600}h"


RETRYABLE_ERROR_CODES = {
    "transient_network",
    "provider_timeout",
    "ai_invalid_response",
    "storage_error",
    "ffmpeg_error",
}


class Repository:
    def __init__(self) -> None:
        base_url = CONFIG.supabase_url.rstrip("/")
        self.base = f"{base_url}/rest/v1" if base_url else "http://unconfigured.invalid/rest/v1"
        self.headers = {
            **supabase_auth_headers(CONFIG.supabase_service_role_key),
            "Content-Type": "application/json",
            "Prefer": "return=representation",
        }
        self.client = httpx.Client(base_url=self.base, headers=self.headers, timeout=30.0)
        self._heartbeat_table_missing_until = 0.0
        self._heartbeat_logged_once = False

    # ── generic helpers ───────────────────────────────────────────
    @retry(
        stop=stop_after_attempt(4),
        wait=wait_exponential(multiplier=1, min=1, max=12),
        retry=retry_if_exception(_is_retryable_http_error),
        reraise=True,
    )
    def _request(self, method: str, path: str, **kwargs: Any) -> Any:
        r = self.client.request(method, path, **kwargs)
        if r.status_code >= 400:
            if r.status_code in {401, 403}:
                meta = inspect_supabase_config(CONFIG.supabase_url, CONFIG.supabase_service_role_key)
                log.error(
                    "DB %s %s -> %s (Invalid Supabase API key or non-admin role; project_ref=%s key_format=%s key_role=%s)",
                    method,
                    path,
                    r.status_code,
                    meta["url_project_ref"],
                    meta["key_format"],
                    meta["key_role"],
                )
            elif not (path == "/ac_worker_heartbeats" and r.status_code == 404):
                log.error("DB %s %s -> %s %s", method, path, r.status_code, r.text[:400])
            r.raise_for_status()
        return r.json() if r.content else None

    def probe_connection(self) -> tuple[bool, str | None, bool]:
        """Verify PostgREST connectivity and API key validity.

        Returns `(ok, safe_error_message, is_fatal_auth_error)`.
        """
        try:
            r = self.client.request("GET", "/ac_jobs", params={"select": "id", "limit": "1"})
            if r.status_code < 400:
                return True, None, False
            if r.status_code in {401, 403}:
                meta = inspect_supabase_config(CONFIG.supabase_url, CONFIG.supabase_service_role_key)
                return (
                    False,
                    (
                        f"Supabase rejected SUPABASE_SERVICE_ROLE_KEY (HTTP {r.status_code}) "
                        f"for project {meta['url_project_ref'] or 'unknown'} "
                        f"(key_format={meta['key_format']}, key_role={meta['key_role']})"
                    ),
                    True,
                )
            return False, f"Supabase probe returned HTTP {r.status_code}", False
        except Exception as exc:  # noqa: BLE001
            return False, f"Supabase unreachable: {type(exc).__name__}: {exc}", False

    def select(self, table: str, params: dict[str, str]) -> list[dict]:
        return self._request("GET", f"/{table}", params=params) or []

    def insert(self, table: str, rows: dict | list[dict]) -> list[dict]:
        return self._request("POST", f"/{table}", json=rows) or []

    def update(self, table: str, match: dict[str, str], values: dict) -> list[dict]:
        return self._request("PATCH", f"/{table}", params=match, json=values) or []

    def delete(self, table: str, match: dict[str, str]) -> None:
        self._request("DELETE", f"/{table}", params=match)

    def count_queued_jobs(self) -> int:
        """Return count of currently queued or retrying jobs (non-destructive)."""
        rows = self.select(
            "ac_jobs",
            {"status": "in.(queued,retrying)", "select": "id", "limit": "500"},
        )
        return len(rows)

    def probe_heartbeat_table(self) -> tuple[bool, str | None]:
        """Verify migration 012 `ac_worker_heartbeats` is accessible."""
        try:
            r = self.client.request("GET", "/ac_worker_heartbeats", params={"select": "worker_id", "limit": "1"})
            if r.status_code < 400:
                return True, None
            return False, f"ac_worker_heartbeats returned HTTP {r.status_code}"
        except Exception as exc:  # noqa: BLE001
            return False, f"ac_worker_heartbeats check failed: {type(exc).__name__}"

    # ── worker liveness heartbeat (graceful if migration 012 not applied) ──
    def upsert_worker_heartbeat(
        self,
        *,
        worker_id: str,
        status: str,
        queue_channel: str,
        concurrency: int,
        active_jobs: int,
        youtube_enabled: bool,
        drive_enabled: bool,
        redis_connected: bool,
        started_at: str,
        processing_status: str = "idle",
        current_job_id: str | None = None,
        queue_connected: bool = True,
        ffmpeg_available: bool = True,
        storage_ready: bool = True,
        jobs_completed: int = 0,
        jobs_failed: int = 0,
        last_error: str | None = None,
    ) -> bool:
        if time.monotonic() < self._heartbeat_table_missing_until:
            return False
        from app.logging_config import redact_secrets

        safe_error = redact_secrets(last_error)[:400] if last_error else None
        payload = {
            "worker_id": worker_id,
            "status": status,
            "processing_status": processing_status,
            "current_job_id": current_job_id,
            "queue_channel": queue_channel,
            "queue_connected": bool(queue_connected),
            "ffmpeg_available": bool(ffmpeg_available),
            "storage_ready": bool(storage_ready),
            "concurrency": concurrency,
            "active_jobs": active_jobs,
            "jobs_completed": max(0, int(jobs_completed)),
            "jobs_failed": max(0, int(jobs_failed)),
            "youtube_enabled": youtube_enabled,
            "drive_enabled": drive_enabled,
            "redis_connected": redis_connected,
            "last_error": safe_error,
            "started_at": started_at,
            "last_heartbeat_at": _iso_now(),
        }
        try:
            self._request(
                "POST",
                "/ac_worker_heartbeats",
                params={"on_conflict": "worker_id"},
                headers={"Prefer": "resolution=merge-duplicates,return=minimal"},
                json=payload,
            )
            if not self._heartbeat_logged_once:
                self._heartbeat_logged_once = True
                log.info(
                    "worker heartbeat registered in ac_worker_heartbeats worker_id=%s status=%s ffmpeg=%s storage=%s queue=%s",
                    worker_id,
                    status,
                    ffmpeg_available,
                    storage_ready,
                    queue_connected,
                )
            return True
        except httpx.HTTPStatusError as exc:
            body = (exc.response.text or "").lower()
            if exc.response.status_code == 404 or "pgrst205" in body or "42p01" in body or "does not exist" in body:
                self._heartbeat_table_missing_until = time.monotonic() + _HEARTBEAT_TABLE_MISSING_RETRY_SECONDS
                log.info(
                    "ac_worker_heartbeats table not present yet; skipping DB heartbeat "
                    "(apply database/migrations/012_worker_heartbeats.sql to enable)"
                )
                return False
            log.warning("worker heartbeat write failed (HTTP %s)", exc.response.status_code)
            return False
        except Exception as exc:  # noqa: BLE001
            log.warning("worker heartbeat write failed: %s", exc)
            return False

    # ── jobs ──────────────────────────────────────────────────────
    def claim_job(self, worker_id: str) -> dict | None:
        """Optimistic claim: only the worker whose PATCH matches status=queued|retrying wins."""
        rows = self.select(
            "ac_jobs",
            {
                "status": "in.(queued,retrying)",
                # A retryable failure waits out its backoff before it is claimable again.
                "or": f"(next_attempt_at.is.null,next_attempt_at.lte.{_iso_now()})",
                "order": "priority.asc,created_at.asc",
                "limit": "5",
            },
        )
        for row in rows:
            updated = self.update(
                "ac_jobs",
                {"id": f"eq.{row['id']}", "status": f"eq.{row['status']}"},
                {
                    "status": "processing",
                    "attempts": int(row.get("attempts") or 0) + 1,
                    "locked_by": worker_id,
                    "started_at": row.get("started_at") or "now()",
                    "heartbeat_at": "now()",
                    "next_attempt_at": None,
                    "stage": "validating",
                    "progress": 2,
                    "message": "Starting job",
                },
            )
            if updated:
                return updated[0]
        return None

    def heartbeat_job(self, job_id: str, worker_id: str) -> bool:
        """Extend the lease for an actively running job (fenced on locked_by + status)."""
        updated = self.update(
            "ac_jobs",
            {"id": f"eq.{job_id}", "status": "eq.processing", "locked_by": f"eq.{worker_id}"},
            {"heartbeat_at": "now()"},
        )
        return bool(updated)

    def requeue_stale_jobs(self, stale_minutes: int | None = None) -> int:
        """Recover jobs abandoned mid-flight by a crashed worker without double-charging attempts."""
        minutes = stale_minutes if stale_minutes is not None else CONFIG.stale_job_minutes
        cutoff = _iso_minutes_ago(minutes)
        stale = self.select(
            "ac_jobs",
            {
                "status": "eq.processing",
                "or": f"(heartbeat_at.lt.{cutoff},and(heartbeat_at.is.null,started_at.lt.{cutoff}))",
                "select": "id,project_id,attempts,max_attempts",
            },
        )
        recovered = 0
        for row in stale:
            attempts = int(row.get("attempts") or 1)
            max_attempts = int(row.get("max_attempts") or 3)
            target = "retrying" if attempts < max_attempts else "failed"
            patch: dict[str, Any] = {
                "status": target,
                "locked_by": None,
                "message": (
                    f"Recovered after worker interruption (attempt {attempts}/{max_attempts})"
                    if target == "retrying"
                    else "Worker stopped mid-job after maximum attempts"
                ),
                "error_code": None if target == "retrying" else "worker_restart",
            }
            if target == "failed":
                patch["finished_at"] = "now()"
                patch["error_message"] = "Worker heartbeat timed out after maximum retry attempts"
            updated = self.update(
                "ac_jobs",
                {"id": f"eq.{row['id']}", "status": "eq.processing"},
                patch,
            )
            if not updated:
                continue
            recovered += 1
            if target == "failed":
                if row.get("project_id"):
                    self.update_project(row["project_id"], {"status": "failed"})
                self.release_workflow_run(row["id"], "failed")
        if recovered:
            log.warning("recovered %d stale processing job(s) (cutoff=%dm)", recovered, minutes)
        return recovered

    def set_progress(self, job_id: str, stage: str, progress: int, message: str) -> None:
        self.update(
            "ac_jobs",
            {"id": f"eq.{job_id}"},
            {
                "stage": stage,
                "progress": max(0, min(99, int(progress))),
                "message": message,
                "heartbeat_at": "now()",
            },
        )

    def complete_job(self, job_id: str, result: dict) -> None:
        self.update(
            "ac_jobs",
            {"id": f"eq.{job_id}"},
            {
                "status": "completed",
                "stage": "completed",
                "progress": 100,
                "message": "Clips are ready",
                "result": result,
                "error_code": None,
                "error_message": None,
                "finished_at": "now()",
                "locked_by": None,
            },
        )
        self.release_workflow_run(job_id, "completed")

    def release_workflow_run(self, job_id: str, status: str) -> None:
        """Close the automation run that owns this job so future runs are not blocked."""
        try:
            self.update(
                "ac_workflow_runs",
                {"job_id": f"eq.{job_id}", "status": "eq.running"},
                {"status": status, "finished_at": "now()"},
            )
        except Exception:  # noqa: BLE001 — bookkeeping must never fail the job
            log.exception("could not close the workflow run for job %s", job_id)

    def fail_job(self, job: dict, code: str, message: str) -> str:
        """Returns the resulting status: 'retrying' or 'failed'."""
        attempts = int(job.get("attempts") or 1)
        max_attempts = int(job.get("max_attempts") or 3)
        retryable = code in RETRYABLE_ERROR_CODES
        safe_message = (message or "Processing failed")[:900]
        if retryable and attempts < max_attempts:
            delay = backoff_seconds(attempts)
            self.update(
                "ac_jobs",
                {"id": f"eq.{job['id']}"},
                {
                    "status": "retrying",
                    "stage": job.get("stage", "unknown"),
                    "error_code": code,
                    "error_message": safe_message,
                    "locked_by": None,
                    "next_attempt_at": _iso_in_seconds(delay),
                    "message": f"Retrying in {humanise(delay)} after error ({attempts}/{max_attempts})",
                },
            )
            log.warning(
                "job %s scheduled for retry in %s (attempt %d/%d, code=%s)",
                job["id"],
                humanise(delay),
                attempts,
                max_attempts,
                code,
            )
            return "retrying"
        self.update(
            "ac_jobs",
            {"id": f"eq.{job['id']}"},
            {
                "status": "failed",
                "error_code": code,
                "error_message": safe_message,
                "message": f"Processing failed: {safe_message[:140]}",
                "finished_at": "now()",
                "locked_by": None,
            },
        )
        self.release_workflow_run(job["id"], "failed")
        return "failed"

    def cancelled(self, job_id: str) -> bool:
        rows = self.select("ac_jobs", {"id": f"eq.{job_id}", "select": "status"})
        return bool(rows) and rows[0]["status"] == "cancelled"

    # ── project / source ──────────────────────────────────────────
    def get_project(self, project_id: str) -> dict | None:
        rows = self.select("ac_projects", {"id": f"eq.{project_id}"})
        return rows[0] if rows else None

    def get_source(self, source_id: str) -> dict | None:
        if not source_id:
            return None
        rows = self.select("ac_media_sources", {"id": f"eq.{source_id}"})
        return rows[0] if rows else None

    def update_source(self, source_id: str, values: dict) -> None:
        self.update("ac_media_sources", {"id": f"eq.{source_id}"}, values)

    def update_project(self, project_id: str, values: dict) -> None:
        self.update("ac_projects", {"id": f"eq.{project_id}"}, values)

    # ── transcripts ───────────────────────────────────────────────
    def save_transcript(self, row: dict, segments: list[dict]) -> str:
        existing = self.select("ac_transcripts", {"project_id": f"eq.{row['project_id']}", "select": "id"})
        for e in existing:
            self.delete("ac_transcript_segments", {"transcript_id": f"eq.{e['id']}"})
            self.delete("ac_transcripts", {"id": f"eq.{e['id']}"})
        created = self.insert("ac_transcripts", row)[0]
        if segments:
            payload = [{"transcript_id": created["id"], **s} for s in segments]
            for i in range(0, len(payload), 400):
                self.insert("ac_transcript_segments", payload[i : i + 400])
        return created["id"]

    # ── candidates / clips ────────────────────────────────────────
    def replace_candidates(self, project_id: str, rows: list[dict]) -> list[dict]:
        self.delete("ac_clip_candidates", {"project_id": f"eq.{project_id}"})
        return self.insert("ac_clip_candidates", rows) if rows else []

    def upsert_clip(self, row: dict) -> dict:
        """One clip per (project, candidate): re-runs update instead of duplicating or re-charging."""
        existing = self.select(
            "ac_clips",
            {"project_id": f"eq.{row['project_id']}", "candidate_id": f"eq.{row['candidate_id']}", "select": "id"},
        )
        if existing:
            updated = self.update("ac_clips", {"id": f"eq.{existing[0]['id']}"}, row)
            return updated[0] if updated else {**row, "id": existing[0]["id"]}
        return self.insert("ac_clips", row)[0]

    def record_usage(self, row: dict) -> None:
        self.insert("ac_usage_records", row)


repository = Repository()
