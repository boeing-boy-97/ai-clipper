"""Publisher worker config — this service publishes, it never renders."""
from __future__ import annotations

import os
import tempfile
from dataclasses import dataclass
from pathlib import Path

from dotenv import load_dotenv

load_dotenv()


@dataclass(frozen=True)
class Config:
    supabase_url: str = os.getenv("SUPABASE_URL", "")
    supabase_service_role_key: str = os.getenv("SUPABASE_SERVICE_ROLE_KEY", "")
    credential_encryption_key: str = os.getenv("CREDENTIAL_ENCRYPTION_KEY", "")
    worker_token: str = os.getenv("WORKER_TOKEN", "")
    api_internal_url: str = os.getenv("API_INTERNAL_URL", "")
    automation_tick_seconds: float = float(os.getenv("AUTOMATION_TICK_SECONDS", "60"))
    worker_id: str = os.getenv("PUBLISHER_ID", f"publisher-{os.getpid()}")
    poll_seconds: float = float(os.getenv("PUBLISHER_POLL_SECONDS", "15"))
    max_per_tick: int = int(os.getenv("PUBLISHER_MAX_PER_TICK", "3"))
    storage_driver: str = os.getenv("STORAGE_DRIVER", "supabase")
    supabase_bucket: str = os.getenv("SUPABASE_STORAGE_BUCKET", "ac-media")
    r2_account_id: str = os.getenv("R2_ACCOUNT_ID", "")
    r2_access_key_id: str = os.getenv("R2_ACCESS_KEY_ID", "")
    r2_secret_access_key: str = os.getenv("R2_SECRET_ACCESS_KEY", "")
    r2_bucket: str = os.getenv("R2_BUCKET_NAME", "ai-clipper-media")
    r2_endpoint: str = os.getenv("R2_ENDPOINT", "")
    temp_dir: Path = Path(os.getenv("TEMP_STORAGE_PATH", str(Path(tempfile.gettempdir()) / "ai-clipper-publisher")))
    youtube_client_id: str = os.getenv("YOUTUBE_CLIENT_ID") or os.getenv("GOOGLE_CLIENT_ID", "")
    youtube_client_secret: str = os.getenv("YOUTUBE_CLIENT_SECRET") or os.getenv("GOOGLE_CLIENT_SECRET", "")
    meta_app_id: str = os.getenv("META_APP_ID", "")
    meta_app_secret: str = os.getenv("META_APP_SECRET", "")


CONFIG = Config()
CONFIG.temp_dir.mkdir(parents=True, exist_ok=True)


def validate() -> list[str]:
    problems = []
    if not CONFIG.supabase_url or not CONFIG.supabase_service_role_key:
        problems.append("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY required")
    if not CONFIG.credential_encryption_key:
        problems.append("CREDENTIAL_ENCRYPTION_KEY required (must match the API)")
    return problems
