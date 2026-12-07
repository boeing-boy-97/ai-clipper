"""Worker entry point: `python -m app.main` (or `python -m app.main --check` for preflight)."""
from __future__ import annotations

import logging
import os
import shutil
import subprocess
import sys

from app.config import CONFIG, inspect_supabase_config, safe_redis_target, validate
from app.logging_config import configure_logging

log = logging.getLogger("worker")


def _binary_version_line(binary: str, flag: str = "-version") -> str | None:
    path = shutil.which(binary)
    if not path:
        return None
    try:
        out = subprocess.run([path, flag], capture_output=True, text=True, timeout=5, check=False)
        line = (out.stdout or out.stderr or "").strip().splitlines()
        return line[0][:120] if line else path
    except Exception:  # noqa: BLE001
        return path


def _detect_js_runtime() -> str | None:
    for candidate, flag in (("deno", "--version"), ("node", "--version")):
        ver = _binary_version_line(candidate, flag)
        if ver:
            return ver
    return None


def _yt_dlp_version() -> str | None:
    try:
        import yt_dlp  # type: ignore

        return getattr(yt_dlp.version, "__version__", "installed")
    except Exception:  # noqa: BLE001
        return None


def run_preflight_check() -> int:
    """Non-destructive diagnostic verifying config, binaries, DB queue, heartbeats, and storage."""
    configure_logging(CONFIG.log_level)
    failures: list[str] = []

    sb = inspect_supabase_config(
        os.getenv("SUPABASE_URL", CONFIG.supabase_url),
        os.getenv("SUPABASE_SERVICE_ROLE_KEY", CONFIG.supabase_service_role_key),
        os.getenv("SUPABASE_ANON_KEY", CONFIG.supabase_anon_key),
    )
    for warning in sb["warnings"]:
        log.warning("check: warning: %s", warning)

    problems = validate()
    if problems:
        for p in problems:
            log.error("check: config FAIL: %s", p)
            failures.append(p)
    else:
        log.info(
            "check: config OK (env=%s supabase_ref=%s key_format=%s key_role=%s)",
            CONFIG.environment,
            sb["url_project_ref"] or "custom",
            sb["key_format"],
            sb["key_role"] or "n/a",
        )

    for binary in (CONFIG.ffmpeg, CONFIG.ffprobe):
        ver = _binary_version_line(binary, "-version")
        if ver:
            log.info("check: %s OK (%s)", binary, ver)
        else:
            msg = f"{binary} missing on PATH"
            log.error("check: %s FAIL: %s", binary, msg)
            failures.append(msg)

    yt_ver = _yt_dlp_version()
    js_ver = _detect_js_runtime()
    log.info(
        "check: youtube_import=%s yt_dlp=%s js_runtime=%s",
        CONFIG.youtube_download_enabled,
        yt_ver or "missing",
        js_ver or "missing",
    )
    if CONFIG.youtube_download_enabled and not yt_ver:
        failures.append("yt-dlp is not installed while YOUTUBE_DOWNLOAD_ENABLED=true")
    if CONFIG.youtube_download_enabled and not js_ver:
        log.warning("check: no JS runtime (deno/node) on PATH — YouTube EJS extraction may fail")

    log.info(
        "check: ai transcriber=%s openai_key=%s groq_key=%s gemini_key=%s db_byok_key=%s",
        CONFIG.transcriber,
        bool(CONFIG.openai_api_key),
        bool(CONFIG.groq_api_key),
        bool(CONFIG.gemini_api_key),
        bool(CONFIG.credential_encryption_key),
    )

    if sb["configured"]:
        from app.database.repository import repository
        from app.storage.r2_client import storage

        db_ok, db_err, _fatal = repository.probe_connection()
        if db_ok:
            try:
                queued = repository.count_queued_jobs()
            except Exception:  # noqa: BLE001
                queued = -1
            log.info("check: queue OK (postgres ac_jobs reachable; queued_or_retrying=%d)", queued)
        else:
            log.error("check: queue FAIL: %s", db_err)
            failures.append(db_err or "ac_jobs probe failed")

        hb_ok, hb_err = repository.probe_heartbeat_table()
        if hb_ok:
            log.info("check: heartbeats OK (ac_worker_heartbeats reachable)")
        else:
            log.warning("check: heartbeats WARN: %s", hb_err)

        st_ok, st_err = storage.probe()
        bucket = CONFIG.supabase_bucket if CONFIG.storage_driver == "supabase" else CONFIG.r2_bucket
        if st_ok:
            log.info("check: storage OK (driver=%s bucket=%s)", CONFIG.storage_driver, bucket)
        else:
            log.error("check: storage FAIL: %s", st_err)
            failures.append(st_err or "storage probe failed")

    if CONFIG.redis_url:
        try:
            import redis  # type: ignore

            c = redis.from_url(CONFIG.redis_url, socket_connect_timeout=5, socket_timeout=5)
            c.ping()
            c.close()
            log.info(
                "check: redis OK (target=%s channel=%s)",
                safe_redis_target(CONFIG.redis_url),
                CONFIG.queue_channel,
            )
        except Exception as exc:  # noqa: BLE001
            log.warning(
                "check: redis WARN (target=%s error=%s) — worker will poll Postgres ac_jobs",
                safe_redis_target(CONFIG.redis_url),
                type(exc).__name__,
            )
    else:
        log.info(
            "check: redis disabled (Postgres ac_jobs polling every %.1fs; channel=%s)",
            CONFIG.worker_poll_seconds,
            CONFIG.queue_channel,
        )

    if failures:
        log.error("preflight FAILED with %d issue(s)", len(failures))
        return 1
    log.info("preflight PASSED — worker is ready to consume ac_jobs")
    return 0


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    if "--check" in args:
        return run_preflight_check()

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

    ffmpeg_ver = _binary_version_line(CONFIG.ffmpeg, "-version")
    ffprobe_ver = _binary_version_line(CONFIG.ffprobe, "-version")
    if not ffmpeg_ver or not ffprobe_ver:
        missing = CONFIG.ffmpeg if not ffmpeg_ver else CONFIG.ffprobe
        log.error("%s not found on PATH. Install ffmpeg in the worker image.", missing)
        return 1

    from app.database.repository import repository
    from app.queue.consumer import run_drain, run_forever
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
    log.info(
        "media toolchain ffmpeg=%r yt_dlp=%s js_runtime=%s",
        ffmpeg_ver,
        _yt_dlp_version() or "missing",
        _detect_js_runtime() or "missing",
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
        log.warning(
            "storage startup check degraded (%s) — worker heartbeat will report degraded until reachable",
            st_err,
        )

    if "--drain" in args:
        max_jobs = 100
        for a in args:
            if a.startswith("--max-jobs="):
                try:
                    max_jobs = max(1, int(a.split("=", 1)[1]))
                except ValueError:
                    pass
        completed, failed = run_drain(max_jobs=max_jobs)
        log.info("worker --drain exited completed=%d failed=%d", completed, failed)
        return 1 if failed > 0 and completed == 0 else 0

    run_forever()
    return 0


if __name__ == "__main__":
    sys.exit(main())
