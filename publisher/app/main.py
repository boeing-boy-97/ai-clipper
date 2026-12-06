"""Publisher entry point: `python -m app.main`."""
from __future__ import annotations

import logging
import sys

from app.config import CONFIG, validate


def main() -> int:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s | %(levelname)-7s | %(name)s | %(message)s",
    )
    problems = validate()
    if problems:
        for p in problems:
            logging.error("config: %s", p)
        return 1
    from app.queue.worker import run_forever

    logging.info("storage=%s temp=%s", CONFIG.storage_driver, CONFIG.temp_dir)
    run_forever()
    return 0


if __name__ == "__main__":
    sys.exit(main())
