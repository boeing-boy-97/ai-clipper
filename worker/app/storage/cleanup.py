import logging
import shutil
from pathlib import Path

log = logging.getLogger(__name__)


class Workspace:
    """Isolated temp folder per job. Always removed, on success or failure."""

    def __init__(self, root: Path, job_id: str) -> None:
        self.root = root / job_id
        self.root.mkdir(parents=True, exist_ok=True)

    def path(self, *parts: str) -> Path:
        p = self.root.joinpath(*parts)
        p.parent.mkdir(parents=True, exist_ok=True)
        return p

    def cleanup(self) -> None:
        try:
            shutil.rmtree(self.root, ignore_errors=True)
            log.info("workspace cleaned: %s", self.root)
        except Exception as exc:  # pragma: no cover
            log.warning("workspace cleanup failed: %s", exc)

    def __enter__(self) -> "Workspace":
        return self

    def __exit__(self, *exc) -> None:
        self.cleanup()
