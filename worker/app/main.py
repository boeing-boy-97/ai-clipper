"""Worker entry point: `python -m app.main` (Railway start command)."""
from __future__ import annotations

import logging
import sys

from app.config import CONFIG, validate
from app.logging_config import configure_logging

log = logging.getLogger("worker")


def main() -> int:
    configure_logging()
    problems = validate()
    if problems:
        for p in problems:
            log.error("config: %s", p)
        log.error("worker cannot start — fix the environment variables above")
        return 1

    import shutil

    if not shutil.which(CONFIG.ffmpeg):
        log.error("%s not found on PATH. Install ffmpeg in the worker image.", CONFIG.ffmpeg)
        return 1

    from app.queue.consumer import run_forever

    log.info("storage=%s transcriber=%s analyzer=%s youtube_import=%s",
             CONFIG.storage_driver, CONFIG.transcriber, CONFIG.analyze_provider,
             CONFIG.youtube_download_enabled)
    run_forever()
    return 0


if __name__ == "__main__":
    sys.exit(main())
