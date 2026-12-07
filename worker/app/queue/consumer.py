"""Queue consumer: Postgres `ac_jobs` is authoritative; Redis pub/sub is an optional wake-up."""
from __future__ import annotations

import logging
import signal
import threading
import time
from concurrent.futures import Future, ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from app.config import CONFIG, safe_redis_target
from app.database.repository import is_invalid_api_key_error, repository
from app.queue.job_handler import handle_job

log = logging.getLogger(__name__)

_stop = False
_REDIS_RECONNECT_MIN = 5.0
_REDIS_RECONNECT_MAX = 60.0
_STALE_SCAN_INTERVAL = 60.0
_MAX_POLL_BACKOFF = 60.0


def _on_signal(signum: int, _frame: Any) -> None:
    global _stop
    log.info("received signal %s — finishing in-flight job(s) then exiting", signum)
    _stop = True


def _touch_local_heartbeat() -> Path:
    path = CONFIG.temp_root / "worker.heartbeat"
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(f"{datetime.now(timezone.utc).isoformat()} {CONFIG.worker_id}\n", encoding="utf-8")
    except OSError as exc:
        log.warning("could not update local heartbeat file %s: %s", path, exc)
    return path


class _RedisWakeup:
    """Manages an optional Redis pub/sub subscription with automatic reconnect & backoff."""

    def __init__(self, url: str, channel: str) -> None:
        self.url = url
        self.channel = channel
        self.target = safe_redis_target(url)
        self._client: Any = None
        self._pubsub: Any = None
        self._retry_delay = _REDIS_RECONNECT_MIN
        self._next_connect_at = 0.0
        self.connected = False

    def ensure_connected(self) -> None:
        if not self.url or self.connected:
            return
        now = time.monotonic()
        if now < self._next_connect_at:
            return
        try:
            import redis  # type: ignore

            client = redis.from_url(
                self.url,
                socket_connect_timeout=5,
                socket_timeout=2,
                decode_responses=True,
                health_check_interval=30,
            )
            client.ping()
            pubsub = client.pubsub(ignore_subscribe_messages=True)
            pubsub.subscribe(self.channel)
            self._client = client
            self._pubsub = pubsub
            self.connected = True
            self._retry_delay = _REDIS_RECONNECT_MIN
            log.info("redis connected target=%s subscribed_channel=%s", self.target, self.channel)
        except Exception as exc:  # noqa: BLE001
            self._close_quietly()
            self._next_connect_at = now + self._retry_delay
            log.warning(
                "redis connection failed target=%s (%s) — polling Postgres ac_jobs; retrying Redis in %.0fs",
                self.target,
                type(exc).__name__,
                self._retry_delay,
            )
            self._retry_delay = min(_REDIS_RECONNECT_MAX, self._retry_delay * 2)

    def wait_for_signal(self, timeout_seconds: float) -> bool:
        """Wait up to `timeout_seconds` for a wake-up message; returns True if notified."""
        self.ensure_connected()
        if not self._pubsub:
            return False
        try:
            msg = self._pubsub.get_message(timeout=max(0.1, timeout_seconds))
            if msg and msg.get("type") == "message":
                log.info("queue notification received channel=%s", self.channel)
                return True
            return False
        except Exception as exc:  # noqa: BLE001
            log.warning(
                "redis pubsub read error target=%s (%s) — falling back to Postgres polling and reconnecting",
                self.target,
                type(exc).__name__,
            )
            self._close_quietly()
            self._next_connect_at = time.monotonic() + self._retry_delay
            self._retry_delay = min(_REDIS_RECONNECT_MAX, self._retry_delay * 2)
            return False

    def _close_quietly(self) -> None:
        self.connected = False
        for obj in (self._pubsub, self._client):
            if obj is not None:
                try:
                    obj.close()
                except Exception:  # noqa: BLE001
                    pass
        self._pubsub = None
        self._client = None

    def close(self) -> None:
        self._close_quietly()


def _requeue_stale() -> int:
    """Recover jobs whose heartbeat timed out after a worker crash (keeps attempt count intact)."""
    return repository.requeue_stale_jobs(CONFIG.stale_job_minutes)


def _sleep_interruptible(seconds: float) -> None:
    deadline = time.monotonic() + max(0.0, seconds)
    while not _stop and time.monotonic() < deadline:
        time.sleep(min(0.5, deadline - time.monotonic()))


def run_forever() -> None:
    global _stop
    _stop = False

    if threading.current_thread() is threading.main_thread():
        signal.signal(signal.SIGTERM, _on_signal)
        signal.signal(signal.SIGINT, _on_signal)

    started_at = datetime.now(timezone.utc).isoformat()
    concurrency = max(1, int(CONFIG.max_concurrent_jobs))
    wakeup = _RedisWakeup(CONFIG.redis_url, CONFIG.queue_channel)

    if CONFIG.redis_url:
        wakeup.ensure_connected()
    else:
        log.info(
            "redis disabled (REDIS_URL unset) — polling Postgres ac_jobs every %.1fs (channel=%s)",
            CONFIG.worker_poll_seconds,
            CONFIG.queue_channel,
        )

    log.info(
        "queue consumer ready worker_id=%s source=postgres:ac_jobs channel=%s concurrency=%d "
        "poll_seconds=%.1f stale_minutes=%d",
        CONFIG.worker_id,
        CONFIG.queue_channel,
        concurrency,
        CONFIG.worker_poll_seconds,
        CONFIG.stale_job_minutes,
    )

    last_stale_scan = 0.0
    last_heartbeat = 0.0
    error_backoff = max(1.0, float(CONFIG.worker_poll_seconds))
    in_flight: dict[Future[None], str] = {}
    executor = ThreadPoolExecutor(max_workers=concurrency, thread_name_prefix="clip-job") if concurrency > 1 else None

    def _prune_done() -> None:
        done = [f for f in in_flight if f.done()]
        for f in done:
            jid = in_flight.pop(f)
            exc = f.exception()
            if exc is not None:
                log.error("unhandled executor error for job %s: %s", jid, exc)

    def _emit_heartbeat(status: str = "online") -> None:
        _touch_local_heartbeat()
        repository.upsert_worker_heartbeat(
            worker_id=CONFIG.worker_id,
            status=status,
            queue_channel=CONFIG.queue_channel,
            concurrency=concurrency,
            active_jobs=len(in_flight),
            youtube_enabled=CONFIG.youtube_download_enabled,
            drive_enabled=CONFIG.drive_download_enabled,
            redis_connected=wakeup.connected,
            started_at=started_at,
        )

    try:
        while not _stop:
            now = time.monotonic()
            _prune_done()

            # Periodic worker liveness heartbeat (local file + optional DB table)
            if now - last_heartbeat >= max(5, int(CONFIG.heartbeat_interval_seconds)):
                _emit_heartbeat("busy" if in_flight else "online")
                last_heartbeat = now

            # Startup + periodic stale-job crash recovery (every 60s)
            if now - last_stale_scan >= _STALE_SCAN_INTERVAL:
                try:
                    _requeue_stale()
                except Exception as exc:  # noqa: BLE001
                    log.warning("stale-job scan failed: %s", exc)
                last_stale_scan = now

            if len(in_flight) < concurrency:
                try:
                    job = repository.claim_job(CONFIG.worker_id)
                    error_backoff = max(1.0, float(CONFIG.worker_poll_seconds))
                except Exception as exc:  # noqa: BLE001
                    if is_invalid_api_key_error(exc):
                        log.error(
                            "queue poll rejected by Supabase (Invalid API key) — verify SUPABASE_URL and "
                            "SUPABASE_SERVICE_ROLE_KEY match; retrying in %.0fs",
                            error_backoff,
                        )
                    else:
                        log.warning(
                            "queue poll failed (%s: %s) — retrying in %.0fs",
                            type(exc).__name__,
                            exc,
                            error_backoff,
                        )
                    _sleep_interruptible(error_backoff)
                    error_backoff = min(_MAX_POLL_BACKOFF, error_backoff * 2)
                    continue

                if job:
                    log.info(
                        "job received job_id=%s project_id=%s kind=%s attempt=%s/%s worker_id=%s",
                        job["id"],
                        job.get("project_id"),
                        job.get("kind", "process"),
                        job.get("attempts"),
                        job.get("max_attempts"),
                        CONFIG.worker_id,
                    )
                    if executor is not None:
                        fut = executor.submit(handle_job, job)
                        in_flight[fut] = job["id"]
                    else:
                        _emit_heartbeat("busy")
                        last_heartbeat = time.monotonic()
                        handle_job(job)
                        _emit_heartbeat("online")
                        last_heartbeat = time.monotonic()
                    continue

            # No claimable job (or concurrency slots full): wait on Redis or poll sleep
            wait_s = max(0.5, float(CONFIG.worker_poll_seconds))
            if wakeup.url:
                notified = wakeup.wait_for_signal(wait_s)
                if not notified and not wakeup.connected:
                    _sleep_interruptible(wait_s)
            else:
                _sleep_interruptible(wait_s)
    finally:
        if executor is not None:
            log.info("waiting for %d in-flight job(s) to finish", len(in_flight))
            executor.shutdown(wait=True)
        try:
            _emit_heartbeat("offline")
        except Exception:  # noqa: BLE001
            pass
        wakeup.close()
        log.info("worker %s stopped cleanly", CONFIG.worker_id)
