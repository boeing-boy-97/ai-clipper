from __future__ import annotations

import logging
from pathlib import Path

from app.storage.r2_client import StorageError, storage

log = logging.getLogger(__name__)


def download_source(object_key: str, dest: Path) -> Path:
    if not object_key:
        raise StorageError("Source has no object_key")
    log.info("downloading %s", object_key)
    path = storage.download(object_key, dest)
    if not path.exists() or path.stat().st_size == 0:
        raise StorageError("Downloaded source file is empty")
    log.info("downloaded %.1f MB", path.stat().st_size / 1024 / 1024)
    return path
