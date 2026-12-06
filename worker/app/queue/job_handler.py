from __future__ import annotations

import logging
import time
import traceback

from app.database.repository import repository
from app.pipeline.orchestrator import run_job

log = logging.getLogger(__name__)


def handle(job: dict) -> dict:
    started = time.time()
    log.info("── job %s start (kind=%s, project=%s)", job["id"], job.get("kind"), job.get("project_id"))
    try:
        result = run_job(job)
        log.info("── job %s finished in %.1fs: %s", job["id"], time.time() - started, result)
        return result
    except Exception:  # noqa: BLE001 — the pipeline already records failures; this is the last net
        log.error("job %s crashed:\n%s", job.get("id"), traceback.format_exc())
        try:
            repository.fail_job(job, "internal_error", "Unexpected worker error")
        except Exception:
            log.exception("could not record failure for job %s", job.get("id"))
        return {"error": "internal_error"}
