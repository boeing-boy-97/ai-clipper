"""Worker entry point: `python -m app.main` (Render Background Worker / Railway start command)."""
from __future__ import annotations

import logging
import os
import shutil
import sys

from app.config import CONFIG, inspect_supabase_config, safe_redis_target, validate
from app.logging_config import configure_logging

log = logging.getLogger("worker")


def main() -> int:
    configure_logging(CONFIG.log_level)

    sb = inspect_supabase_config(
        os.getenv("SUPABASE_URL", CONFIG.supabase_url),
        os.getenv("SUPABASE_SERVICE_ROLE_KEY", CONFIG.supabase_service_role_key),
        os.getenv("SUPABASE_ANON_KEY", CONFIG.supabase_anon_key),
    )
    for warning in sb["warnings"]:
        log.warning("config: %s", warning)

    problems = validate()
    if problems:
        for p in problems:
            log.error("config: %s", p)
        log.error("worker cannot start — fix the %d configuration problem(s) above", len(problems))
        return 1

    for binary in (CONFIG.ffmpeg, CONFIG.ffprobe):
        if not shutil.which(binary):
            log.error("%s not found on PATH. Install ffmpeg in the worker image.", binary)
            return 1

    from app.database.repository import repository
    from app.queue.consumer import run_forever
    from app.storage.r2_client import storage

    log.info(
        "worker starting id=%s env=%s supabase_ref=%s key_format=%s key_role=%s "
        "storage=%s bucket=%s queue_channel=%s redis=%s concurrency=%d poll=%.1fs "
        "transcriber=%s analyzer=%s youtube_import=%s drive_import=%s",
        CONFIG.worker_id,
        CONFIG.environment,
        sb["url_project_ref"] or "custom",
        sb["key_format"],
        sb["key_role"] or "n/a",
        CONFIG.storage_driver,
        CONFIG.supabase_bucket if CONFIG.storage_driver == "supabase" else CONFIG.r2_bucket,
        CONFIG.queue_channel,
        safe_redis_target(CONFIG.redis_url),
        CONFIG.max_concurrent_jobs,
        CONFIG.worker_poll_seconds,
        CONFIG.transcriber,
        CONFIG.analyze_provider,
        CONFIG.youtube_download_enabled,
        CONFIG.drive_download_enabled,
    )

    ok, err, fatal_auth = repository.probe_connection()
    if ok:
        log.info("supabase queue connection verified (ac_jobs reachable)")
    elif fatal_auth:
        log.error("supabase startup check FAILED (auth): %s", err)
        log.error(
            "worker stopping — set matching SUPABASE_URL and legacy service_role JWT SUPABASE_SERVICE_ROLE_KEY"
        )
        return 1
    else:
        log.warning(
            "supabase startup check transient failure (%s) — entering poll loop with backoff",
            err,
        )

    st_ok, st_err = storage.probe()
    if st_ok:
        log.info(
            "storage bucket verified driver=%s bucket=%s",
            CONFIG.storage_driver,
            CONFIG.supabase_bucket if CONFIG.storage_driver == "supabase" else CONFIG.r2_bucket,
        )
    else:
        log.warning("storage startup check degraded (%s) — worker heartbeat will report degraded until reachable", st_err)

    run_forever()
    return 0


if __name__ == "__main__":
    sys.exit(main())
