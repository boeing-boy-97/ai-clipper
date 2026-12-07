"""Job stage state machine: tracks real progress, validates stage names, checks cancellation."""
from __future__ import annotations

import logging
import threading
from typing import Callable, Dict

from app.database.repository import repository

log = logging.getLogger(__name__)
_tls = threading.local()


class StageCancelled(RuntimeError):
    """Raised when the user cancels a running job or its lease is lost."""


class JobTimeoutError(RuntimeError):
    """Raised when a job exceeds CONFIG.job_timeout_seconds."""


def set_abort_check(fn: Callable[[], str | None] | None) -> None:
    """Register a thread-local abort callback checked at every stage transition.

    Returning `"lease_lost"` raises `StageCancelled`; returning `"timeout"` raises
    `JobTimeoutError`; returning `None` allows processing to continue.
    """
    _tls.abort_check = fn


# Alias for readability.
JobCancelled = StageCancelled


# Canonical stage order matching backend (`jobService.ts`) and frontend (`ProjectDetail.tsx`).
STAGE_ORDER: tuple[tuple[str, int], ...] = (
    ("queued", 0),
    ("validating", 3),
    ("importing", 10),
    ("inspecting", 15),
    ("extracting_audio", 20),
    ("transcribing", 35),
    ("detecting_moments", 60),
    ("scoring", 68),
    ("rendering", 75),
    ("uploading", 92),
    ("completed", 100),
)

# Backwards-compatible alias map in case any caller emits legacy stage names.
STAGE_ALIASES: Dict[str, str] = {
    "downloading": "importing",
    "probing": "inspecting",
    "analyzing": "detecting_moments",
    "detecting": "detecting_moments",
}

STAGE_PROGRESS: Dict[str, int] = dict(STAGE_ORDER)
VALID_STAGES: frozenset[str] = frozenset(STAGE_PROGRESS.keys())


def normalize_stage(name: str) -> str:
    resolved = STAGE_ALIASES.get(name, name)
    if resolved not in VALID_STAGES:
        raise ValueError(f"Unknown pipeline stage: {name!r}")
    return resolved


class StateManager:
    """Each stage has a defined progress band so the progress bar moves monotonically."""

    STAGES = list(STAGE_ORDER[1:-1])
    BANDS: Dict[str, tuple[int, int]] = {}
    for _i, (_name, _start) in enumerate(STAGE_ORDER[1:-1], start=1):
        _end = STAGE_ORDER[_i + 1][1] - 1 if _i + 1 < len(STAGE_ORDER) - 1 else 99
        BANDS[_name] = (_start, _end)

    def __init__(self, job: dict) -> None:
        self.job = job
        self.id = job["id"]
        self.job_id = job["id"]
        self.current_stage = job.get("stage") or "validating"
        self.last_progress = int(job.get("progress") or 0)

    def check_cancelled(self) -> None:
        abort_fn = getattr(_tls, "abort_check", None)
        if abort_fn is not None:
            reason = abort_fn()
            if reason == "lease_lost":
                log.warning("job lease lost job_id=%s stage=%s — aborting", self.job_id, self.current_stage)
                raise StageCancelled("Job lease lost (cancelled or reclaimed by another worker)")
            if reason == "timeout":
                log.error("job timed out job_id=%s stage=%s — aborting", self.job_id, self.current_stage)
                raise JobTimeoutError("Job exceeded maximum processing timeout")
        if repository.cancelled(self.job_id):
            log.info("job cancelled job_id=%s stage=%s", self.job_id, self.current_stage)
            raise StageCancelled("Cancelled by user")

    def stage(self, name: str, message: str, progress: int | None = None) -> None:
        self.check_cancelled()
        canonical = normalize_stage(name)
        pct = int(progress) if progress is not None else STAGE_PROGRESS[canonical]
        self.current_stage = canonical
        self.job["stage"] = canonical
        if canonical != "completed":
            pct = max(self.last_progress, min(99, pct))
        self.last_progress = pct
        log.info("job stage job_id=%s stage=%s progress=%d%% msg=%s", self.job_id, canonical, pct, message)
        repository.set_progress(self.job_id, canonical, pct, message)

    def intra(self, base: str, fraction: float, message: str) -> None:
        """Report smooth progress within a stage band without ever moving backward."""
        self.check_cancelled()
        canonical = normalize_stage(base)
        lo, hi = self.BANDS[canonical]
        raw_pct = lo + int((hi - lo) * max(0.0, min(1.0, fraction)))
        pct = max(self.last_progress, min(99, raw_pct))
        self.current_stage = canonical
        self.job["stage"] = canonical
        self.last_progress = pct
        repository.set_progress(self.job_id, canonical, pct, message)

    def clips(self, done: int, total: int, message: str) -> None:
        """Report per-clip progress inside the `rendering` stage band."""
        self.check_cancelled()
        lo, hi = self.BANDS["rendering"]
        raw_pct = lo + int((hi - lo) * max(0.0, min(1.0, done / max(1, total))))
        pct = max(self.last_progress, min(99, raw_pct))
        self.current_stage = "rendering"
        self.job["stage"] = "rendering"
        self.last_progress = pct
        repository.set_progress(self.job_id, "rendering", pct, message)
