"""Durable pipeline checkpoints.

A long video means transcription and AI analysis can take tens of minutes and cost real
money. If a job dies at the render stage, re-running transcription is wasteful and, for a two
hour source, effectively a failure.

Every stage therefore records a checkpoint on `ac_workflow_runs.checkpoint` (and on the job
payload) once its output is safely stored. On retry the orchestrator asks for the last
checkpoint and skips forward to it — reusing the stored transcript, candidates and clips.

Checkpoints are ordered deliberately: each one means "the artefact this stage produced is
already durable in Postgres or object storage".
"""
from __future__ import annotations

import logging

from app.database.repository import repository

log = logging.getLogger(__name__)

# Ordered from cheapest to most expensive. Resuming means skipping everything at or before
# the checkpoint. Names match the spec's recovery design.
CHECKPOINTS = [
    "SOURCE_READY",
    "MEDIA_INSPECTED",
    "AUDIO_EXTRACTED",
    "TRANSCRIPTION_COMPLETED",
    "ANALYSIS_COMPLETED",
    "CANDIDATES_SELECTED",
    "CLIPS_RENDERED",
    "CLIPS_VALIDATED",
    "CLIPS_UPLOADED",
    "PUBLISHING_QUEUED",
]

_RANK = {name: i for i, name in enumerate(CHECKPOINTS)}


def rank(checkpoint: str | None) -> int:
    """-1 when there is no usable checkpoint, so every stage runs."""
    return _RANK.get(checkpoint or "", -1)


def reached(checkpoint: str | None, target: str) -> bool:
    """True when `checkpoint` is at or past `target` — i.e. `target` can be skipped."""
    return rank(checkpoint) >= rank(target)


def save(*, job_id: str, workflow_run_id: str | None, checkpoint: str) -> None:
    """Record a checkpoint. Never raises: losing a checkpoint must not fail a healthy job."""
    if checkpoint not in _RANK:
        log.warning("ignoring unknown checkpoint %s", checkpoint)
        return
    try:
        repository.update("ac_jobs", {"id": f"eq.{job_id}"}, {"checkpoint": checkpoint})
        if workflow_run_id:
            repository.update(
                "ac_workflow_runs", {"id": f"eq.{workflow_run_id}"}, {"checkpoint": checkpoint}
            )
    except Exception:  # noqa: BLE001 - checkpoint bookkeeping is best effort
        log.warning("could not persist checkpoint %s for job %s", checkpoint, job_id, exc_info=True)


def current(job: dict, workflow_run: dict | None = None) -> str | None:
    """Read the furthest checkpoint this job has durably reached."""
    candidates = [job.get("checkpoint"), (workflow_run or {}).get("checkpoint")]
    best = max(candidates, key=lambda c: rank(c))
    return best if rank(best) >= 0 else None
