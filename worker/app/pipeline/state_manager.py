"""Thin wrapper so every stage reports progress the same way (and checks cancellation)."""
from __future__ import annotations

import logging

from app.database.repository import repository

log = logging.getLogger(__name__)


class StageCancelled(RuntimeError):
    pass


class StateManager:
    STAGES = [
        ("validating", 3), ("importing", 10), ("probing", 15), ("extracting_audio", 20),
        ("transcribing", 35), ("analyzing", 60), ("scoring", 68), ("rendering", 75), ("uploading", 92),
    ]

    def __init__(self, job: dict) -> None:
        self.job = job
        self.job_id = job["id"]

    def stage(self, name: str, message: str, progress: int | None = None) -> None:
        if repository.cancelled(self.job_id):
            raise StageCancelled("Cancelled by user")
        pct = progress
        if pct is None:
            pct = dict(self.STAGES).get(name, 50)
        repository.set_progress(self.job_id, name, int(pct), message)
        log.info("[%s] %s (%s%%)", name, message, pct)

    def intra(self, base: str, fraction: float, message: str) -> None:
        """Progress inside a long stage, e.g. transcribing chunk 3 of 7."""
        table = dict(self.STAGES)
        keys = [k for k, _ in self.STAGES]
        start = table.get(base, 50)
        nxt = table.get(keys[keys.index(base) + 1], 99) if base in keys and keys.index(base) + 1 < len(keys) else start + 10
        pct = start + (nxt - start) * max(0.0, min(1.0, fraction))
        repository.set_progress(self.job_id, base, int(pct), message)

    def clips(self, done: int, total: int, message: str) -> None:
        base = dict(self.STAGES)["rendering"]
        span = dict(self.STAGES)["uploading"] - base
        pct = base + span * (done / max(1, total))
        repository.set_progress(self.job_id, "rendering", int(pct), message)
