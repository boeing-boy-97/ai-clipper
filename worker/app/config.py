"""Typed environment configuration for the processing worker."""
from __future__ import annotations

import os
import tempfile
from dataclasses import dataclass, field
from pathlib import Path

from dotenv import load_dotenv

load_dotenv()


def _bool(name: str, default: bool = False) -> bool:
    return os.getenv(name, str(default)).strip().lower() in {"1", "true", "yes", "on"}


@dataclass(frozen=True)
class Config:
    environment: str = os.getenv("ENVIRONMENT", "development")

    supabase_url: str = os.getenv("SUPABASE_URL", "")
    supabase_service_role_key: str = os.getenv("SUPABASE_SERVICE_ROLE_KEY", "")
    supabase_bucket: str = os.getenv("SUPABASE_STORAGE_BUCKET", "ac-media")

    storage_driver: str = os.getenv("STORAGE_DRIVER", "supabase")
    r2_account_id: str = os.getenv("R2_ACCOUNT_ID", "")
    r2_access_key_id: str = os.getenv("R2_ACCESS_KEY_ID", "")
    r2_secret_access_key: str = os.getenv("R2_SECRET_ACCESS_KEY", "")
    r2_bucket: str = os.getenv("R2_BUCKET_NAME", "ai-clipper-media")
    r2_endpoint: str = os.getenv(
        "R2_ENDPOINT",
        f"https://{os.getenv('R2_ACCOUNT_ID', '')}.r2.cloudflarestorage.com" if os.getenv("R2_ACCOUNT_ID") else "",
    )

    redis_url: str = os.getenv("REDIS_URL", "")

    # Automation hand-off. A finished run whose workflow has auto_approve set must create publishing
    # jobs; that decision lives in the API (one implementation, reusing the publishing state machine
    # and duplicate guards), so the worker calls it with the shared worker token. Left blank, the
    # worker skips the call and the workflow behaves like a manual one — no silent half-feature.
    api_internal_url: str = os.getenv("API_INTERNAL_URL", "")
    worker_token: str = os.getenv("WORKER_TOKEN", "")
    worker_poll_seconds: float = float(os.getenv("WORKER_POLL_SECONDS", "5"))
    worker_id: str = os.getenv("WORKER_ID", f"worker-{os.getpid()}")

    # AI providers
    # `local` uses faster-whisper on this machine. It is deliberately opt-in:
    # model downloads and inference use local disk/CPU (or GPU), never a paid API.
    transcriber: str = os.getenv("TRANSCRIBE_PROVIDER", "groq")
    groq_api_key: str = os.getenv("GROQ_API_KEY", "")
    openai_api_key: str = os.getenv("OPENAI_API_KEY", "")
    local_whisper_model: str = os.getenv("LOCAL_WHISPER_MODEL", "small")
    local_whisper_device: str = os.getenv("LOCAL_WHISPER_DEVICE", "cpu")
    local_whisper_compute_type: str = os.getenv("LOCAL_WHISPER_COMPUTE_TYPE", "int8")
    gemini_api_key: str = os.getenv("GEMINI_API_KEY", "")
    analyze_provider: str = os.getenv("ANALYZE_PROVIDER", "gemini")
    gemini_model: str = os.getenv("GEMINI_MODEL", "gemini-2.5-flash")
    credential_encryption_key: str = os.getenv("CREDENTIAL_ENCRYPTION_KEY", "")

    # Media
    ffmpeg: str = os.getenv("FFMPEG_BIN", "ffmpeg")
    ffprobe: str = os.getenv("FFPROBE_BIN", "ffprobe")
    max_video_size_mb: int = int(os.getenv("MAX_VIDEO_SIZE_MB", "2048"))
    max_video_duration: int = int(os.getenv("MAX_VIDEO_DURATION_SECONDS", "7200"))
    max_concurrent_jobs: int = int(os.getenv("MAX_CONCURRENT_JOBS", "1"))

    # YouTube ingestion. Opt-in on BOTH sides: the backend refuses to advertise
    # download support unless YOUTUBE_DOWNLOAD_ENABLED=true (env.ts defaults to false),
    # and this worker must use the same default so an unconfigured deployment never
    # downloads media while the API reports the feature as disabled.
    youtube_download_enabled: bool = _bool("YOUTUBE_DOWNLOAD_ENABLED", False)
    youtube_max_height: int = int(os.getenv("YOUTUBE_MAX_HEIGHT", "1080"))
    # Google Drive ingestion. Opt-in on BOTH sides: the backend refuses to advertise
    # Drive import unless DRIVE_DOWNLOAD_ENABLED=true (env.ts defaults to false), and
    # this worker must use the same default so an unconfigured deployment never
    # downloads Drive media while the API reports the feature as disabled.
    drive_download_enabled: bool = _bool("DRIVE_DOWNLOAD_ENABLED", False)
    # tempfile.gettempdir() maps to /tmp in Linux containers and a writable
    # Temp directory on Windows.  A hard-coded /tmp becomes an unwritable
    # \\tmp path on Windows before the worker can even start.
    temp_root: Path = field(
        default_factory=lambda: Path(
            os.getenv("TEMP_STORAGE_PATH", str(Path(tempfile.gettempdir()) / "ai-clipper"))
        )
    )

    transcription_chunk_seconds: int = int(os.getenv("TRANSCRIPTION_CHUNK_SECONDS", "600"))
    ai_section_seconds: int = int(os.getenv("AI_SECTION_SECONDS", "420"))


CONFIG = Config()
CONFIG.temp_root.mkdir(parents=True, exist_ok=True)


def validate() -> list[str]:
    """Returns fatal configuration problems (empty list = good to go)."""
    problems: list[str] = []
    if not CONFIG.supabase_url or not CONFIG.supabase_service_role_key:
        problems.append("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are required")
    if CONFIG.storage_driver == "r2" and not (CONFIG.r2_endpoint and CONFIG.r2_access_key_id):
        problems.append("STORAGE_DRIVER=r2 requires R2_ENDPOINT + R2_ACCESS_KEY_ID + R2_SECRET_ACCESS_KEY")
    if CONFIG.transcriber not in {"groq", "openai", "local"}:
        problems.append("TRANSCRIBE_PROVIDER must be groq, openai, or local")
    if CONFIG.transcriber == "groq" and not CONFIG.groq_api_key and not CONFIG.openai_api_key and not CONFIG.credential_encryption_key:
        problems.append("No transcription key: set GROQ_API_KEY, OPENAI_API_KEY, or CREDENTIAL_ENCRYPTION_KEY (with DB credentials)")
    if CONFIG.transcriber == "openai" and not CONFIG.openai_api_key and not CONFIG.credential_encryption_key:
        problems.append("TRANSCRIBE_PROVIDER=openai requires OPENAI_API_KEY or CREDENTIAL_ENCRYPTION_KEY (with DB credentials)")
    return problems
