"""Job consumer.

Postgres is authoritative: the worker claims rows from ac_jobs. Redis (optional) is
only a low-latency wake-up signal — if it is down we simply poll, so no job is lost.
"""
from __future__ import annotations

import json
import logging
import signal
import threading
import time
from types import FrameType

from app.config import CONFIG
from app.database.repository import repository
from app.queue.job_handler import handle

log = logging.getLogger(__name__)

_stop = threading.Event()


def _install_signal_handlers() -> None:
    def handler(signum: int, _frame: FrameType | None) -> None:
        log.info("signal %s received — finishing current job then exiting", signum)
        _stop.set()

    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            signal.signal(sig, handler)
        except ValueError:  # not in main thread (tests)
            pass


def _wake_channel():
    if not CONFIG.redis_url:
        return None
    try:
        import redis  # type: ignore

        client = redis.Redis.from_url(CONFIG.redis_url, socket_timeout=CONFIG.worker_poll_seconds + 2)
        client.ping()
        pubsub = client.pubsub(ignore_subscribe_messages=True)
        pubsub.subscribe("ac:jobs:new")
        return pubsub
    except Exception as exc:  # noqa: BLE001
        log.warning("redis unavailable (%s) — polling only", exc)
        return None


def run_forever() -> None:
    _install_signal_handlers()
    log.info("worker %s online (concurrency=%d, poll=%.1fs)",
             CONFIG.worker_id, 1, CONFIG.worker_poll_seconds)

    # stale-job recovery: anything stuck in 'processing' without a heartbeat for 20 min is requeued
    _requeue_stale()

    pubsub = _wake_channel()
    idle_sleep = CONFIG.worker_poll_seconds

    while not _stop.is_set():
        job = repository.claim_job(CONFIG.worker_id)
        if not job:
            if pubsub:
                try:
                    msg = pubsub.get_message(timeout=idle_sleep)
                    if msg is None:
                        continue
                except Exception:
                    _stop.wait(idle_sleep)
            else:
                _stop.wait(idle_sleep)
            continue
        log.info("claimed job %s (kind=%s attempt=%s)", job["id"], job.get("kind"), job.get("attempts"))
        handle(job)

    log.info("worker stopped cleanly")


def _requeue_stale() -> None:
    stale = repository.select("ac_jobs", {
        "status": "eq.processing",
        "heartbeat_at": "lt." + _iso_minutes_ago(20),
        "select": "id,attempts,max_attempts",
    })
    for row in stale:
        target = "retrying" if row["attempts"] < row["max_attempts"] else "failed"
        repository.update("ac_jobs", {"id": f"eq.{row['id']}"}, {
            "status": target, "locked_by": None,
            "message": "Recovered after worker restart" if target == "retrying" else "Worker stopped mid-job",
            "error_code": None if target == "retrying" else "worker_restart",
        })
    if stale:
        log.warning("requeued %d stale job(s)", len(stale))


def _iso_minutes_ago(minutes: int) -> str:
    from datetime import datetime, timedelta, timezone

    return (datetime.now(timezone.utc) - timedelta(minutes=minutes)).isoformat()
