"""PostgREST access layer. Postgres (ac_* tables) is the single source of truth."""
from __future__ import annotations

import logging
from typing import Any

import httpx
from tenacity import retry, stop_after_attempt, wait_exponential

from app.config import CONFIG

log = logging.getLogger(__name__)


def _iso_now() -> str:
    from datetime import datetime, timezone

    return datetime.now(timezone.utc).isoformat()


def _iso_in_seconds(seconds: int) -> str:
    from datetime import datetime, timedelta, timezone

    return (datetime.now(timezone.utc) + timedelta(seconds=seconds)).isoformat()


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


class Repository:
    def __init__(self) -> None:
        self.base = f"{CONFIG.supabase_url}/rest/v1"
        self.headers = {
            "apikey": CONFIG.supabase_service_role_key,
            "Authorization": f"Bearer {CONFIG.supabase_service_role_key}",
            "Content-Type": "application/json",
            "Prefer": "return=representation",
        }
        self.client = httpx.Client(base_url=self.base, headers=self.headers, timeout=30.0)

    # ── generic helpers ───────────────────────────────────────────
    @retry(stop=stop_after_attempt(4), wait=wait_exponential(multiplier=1, min=1, max=12), reraise=True)
    def _request(self, method: str, path: str, **kwargs: Any) -> Any:
        r = self.client.request(method, path, **kwargs)
        if r.status_code >= 400:
            log.error("DB %s %s -> %s %s", method, path, r.status_code, r.text[:400])
            r.raise_for_status()
        return r.json() if r.content else None

    def select(self, table: str, params: dict[str, str]) -> list[dict]:
        return self._request("GET", f"/{table}", params=params) or []

    def insert(self, table: str, rows: dict | list[dict]) -> list[dict]:
        return self._request("POST", f"/{table}", json=rows) or []

    def update(self, table: str, match: dict[str, str], values: dict) -> list[dict]:
        return self._request("PATCH", f"/{table}", params=match, json=values) or []

    def delete(self, table: str, match: dict[str, str]) -> None:
        self._request("DELETE", f"/{table}", params=match)

    # ── jobs ──────────────────────────────────────────────────────
    def claim_job(self, worker_id: str) -> dict | None:
        """Optimistic claim: only the worker whose PATCH matches status=queued wins."""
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
                    "attempts": row["attempts"] + 1,
                    "locked_by": worker_id,
                    "started_at": row.get("started_at") or "now()",
                    "heartbeat_at": "now()",
                    "next_attempt_at": None,
                    "stage": "validating",
                    "progress": 2,
                    "message": "Starting",
                },
            )
            if updated:
                return updated[0]
        return None

    def set_progress(self, job_id: str, stage: str, progress: int, message: str) -> None:
        self.update("ac_jobs", {"id": f"eq.{job_id}"}, {
            "stage": stage, "progress": max(0, min(99, progress)), "message": message, "heartbeat_at": "now()",
        })

    def complete_job(self, job_id: str, result: dict) -> None:
        self.update("ac_jobs", {"id": f"eq.{job_id}"}, {
            "status": "completed", "stage": "completed", "progress": 100,
            "message": "Clips are ready", "result": result, "finished_at": "now()", "locked_by": None,
        })
        self.release_workflow_run(job_id, "completed")

    def release_workflow_run(self, job_id: str, status: str) -> None:
        """Close the automation run that owns this job.

        The run used to stay `running` forever, because nothing ever finished it. That is not
        cosmetic: `startRun` refuses to start while another run of the same workflow is `running`,
        so one completed job silently bricked its automation permanently — and the scheduler would
        keep reporting the workflow as busy on every tick.
        """
        try:
            self.update("ac_workflow_runs", {"job_id": f"eq.{job_id}", "status": "eq.running"},
                        {"status": status, "finished_at": "now()"})
        except Exception:  # noqa: BLE001 — bookkeeping must never fail the job
            log.exception("could not close the workflow run for job %s", job_id)

    def fail_job(self, job: dict, code: str, message: str) -> str:
        """Returns the resulting status: 'retrying' or 'failed'."""
        attempts = int(job.get("attempts") or 1)
        max_attempts = int(job.get("max_attempts") or 3)
        retryable = code in {
            "transient_network", "provider_timeout", "ai_invalid_response", "storage_error", "ffmpeg_error",
        }
        if retryable and attempts < max_attempts:
            delay = backoff_seconds(attempts)
            self.update("ac_jobs", {"id": f"eq.{job['id']}"}, {
                "status": "retrying", "stage": job.get("stage", "unknown"), "error_code": code,
                "error_message": message[:900], "locked_by": None,
                # Marking `retrying` alone makes the row claimable on the very next poll, which
                # burns the whole attempt budget in seconds against a provider that is down.
                "next_attempt_at": _iso_in_seconds(delay),
                "message": f"Retrying in {humanise(delay)} after error ({attempts}/{max_attempts})",
            })
            return "retrying"
        self.update("ac_jobs", {"id": f"eq.{job['id']}"}, {
            "status": "failed", "error_code": code, "error_message": message[:900],
            "message": "Processing failed", "finished_at": "now()", "locked_by": None,
        })
        self.release_workflow_run(job["id"], "failed")
        return "failed"

    def cancelled(self, job_id: str) -> bool:
        rows = self.select("ac_jobs", {"id": f"eq.{job_id}", "select": "status"})
        return bool(rows) and rows[0]["status"] == "cancelled"

    # ── project / source ──────────────────────────────────────────
    def get_project(self, project_id: str) -> dict:
        return self.select("ac_projects", {"id": f"eq.{project_id}"})[0]

    def get_source(self, source_id: str) -> dict:
        return self.select("ac_media_sources", {"id": f"eq.{source_id}"})[0]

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
