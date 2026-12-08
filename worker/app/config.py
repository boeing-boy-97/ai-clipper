"""Typed environment configuration & startup validation for the processing worker."""
from __future__ import annotations

import base64
import json
import os
import re
import socket
import tempfile
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from dotenv import load_dotenv

load_dotenv()

_SUPABASE_REF_RE = re.compile(r"^([a-z0-9]{10,40})\.supabase\.(?:co|in|red)$", re.IGNORECASE)
_MASKED_KEY_RE = re.compile(r"[\u00b7\u2022*]")


def sanitize_env_value(raw: str | None) -> tuple[str, bool]:
    """Trim whitespace/newlines and strip one pair of matching surrounding quotes."""
    if raw is None:
        return "", False
    value = raw.strip()
    cleaned = value != raw
    if len(value) >= 2 and (
        (value.startswith('"') and value.endswith('"'))
        or (value.startswith("'") and value.endswith("'"))
    ):
        value = value[1:-1].strip()
        cleaned = True
    return value, cleaned


def _clean(name: str, default: str = "") -> str:
    value, _ = sanitize_env_value(os.getenv(name))
    return value if value else default


def _bool(name: str, default: bool = False) -> bool:
    raw, _ = sanitize_env_value(os.getenv(name))
    if not raw:
        return default
    return raw.lower() in {"1", "true", "yes", "on"}


def _is_valid_http_url(value: str) -> bool:
    try:
        parsed = urlparse(value)
        return parsed.scheme in {"http", "https"} and bool(parsed.netloc)
    except Exception:
        return False


def extract_supabase_project_ref(url: str) -> str | None:
    try:
        host = urlparse(url).hostname or ""
    except Exception:
        return None
    m = _SUPABASE_REF_RE.match(host)
    return m.group(1).lower() if m else None


def _decode_jwt_payload(token: str) -> dict[str, Any] | None:
    parts = token.split(".")
    if len(parts) != 3 or not all(parts):
        return None
    try:
        def _b64(seg: str) -> bytes:
            pad = "=" * (-len(seg) % 4)
            return base64.urlsafe_b64decode(seg + pad)

        header = json.loads(_b64(parts[0]).decode("utf-8"))
        if not isinstance(header, dict) or not isinstance(header.get("alg"), str):
            return None
        payload = json.loads(_b64(parts[1]).decode("utf-8"))
        return payload if isinstance(payload, dict) else None
    except Exception:
        return None


def safe_redis_target(url: str) -> str:
    """Return a non-secret `scheme://host:port/db` label suitable for logs."""
    if not url:
        return "disabled"
    try:
        parsed = urlparse(url)
        host = parsed.hostname or "unknown"
        port = f":{parsed.port}" if parsed.port else ""
        db = parsed.path if parsed.path and parsed.path != "/" else ""
        return f"{parsed.scheme or 'redis'}://{host}{port}{db}"
    except Exception:
        return "invalid-url"


def inspect_supabase_config(
    raw_url: str | None,
    raw_service_key: str | None,
    raw_anon_key: str | None = None,
) -> dict[str, Any]:
    """Return strictly non-secret diagnostics for Supabase URL + server key."""
    url_val, url_cleaned = sanitize_env_value(raw_url)
    url = url_val.rstrip("/")
    key, key_cleaned = sanitize_env_value(raw_service_key)
    anon, _ = sanitize_env_value(raw_anon_key)

    url_valid = bool(url) and _is_valid_http_url(url)
    url_ref = extract_supabase_project_ref(url) if url_valid else None
    has_ws = any(ch.isspace() for ch in key)
    matches_anon = bool(key and anon and key == anon)

    key_format = "missing"
    key_role: str | None = None
    key_ref: str | None = None
    key_expired = False

    if key:
        if _MASKED_KEY_RE.search(key):
            key_format = "masked"
        elif key.startswith("sb_publishable_"):
            key_format = "sb_publishable"
        elif key.startswith("sb_secret_"):
            key_format = "sb_secret"
        else:
            payload = _decode_jwt_payload(key)
            if payload is not None:
                key_format = "jwt"
                role = payload.get("role")
                key_role = role if isinstance(role, str) else None
                ref = payload.get("ref")
                key_ref = ref.lower() if isinstance(ref, str) else None
                exp = payload.get("exp")
                if isinstance(exp, (int, float)) and exp <= int(time.time()):
                    key_expired = True
            else:
                key_format = "opaque"

    ref_mismatch = bool(url_ref and key_ref and url_ref != key_ref)
    errors: list[str] = []
    warnings: list[str] = []

    if not url:
        errors.append("SUPABASE_URL is required (must match the backend API Supabase project)")
    elif not url_valid:
        errors.append("SUPABASE_URL must be a valid HTTP or HTTPS URL")

    if not key:
        errors.append(
            "SUPABASE_SERVICE_ROLE_KEY is required (legacy service_role JWT recommended; must match SUPABASE_URL)"
        )
    else:
        if has_ws:
            errors.append("SUPABASE_SERVICE_ROLE_KEY contains internal whitespace or line breaks")
        if key_format == "masked":
            errors.append(
                "SUPABASE_SERVICE_ROLE_KEY looks like a masked dashboard preview (contains dots/asterisks); reveal and copy the full secret key"
            )
        if key_format == "sb_publishable":
            errors.append(
                "SUPABASE_SERVICE_ROLE_KEY is set to a publishable client key; use the server-side service_role JWT"
            )
        if key_format == "jwt" and key_role and key_role != "service_role":
            errors.append(
                f'SUPABASE_SERVICE_ROLE_KEY has JWT role "{key_role}" instead of "service_role"'
            )
        if ref_mismatch:
            errors.append(
                f'SUPABASE_SERVICE_ROLE_KEY belongs to project "{key_ref}", which does not match SUPABASE_URL project "{url_ref}"'
            )
        if key_expired:
            errors.append("SUPABASE_SERVICE_ROLE_KEY JWT is expired")
        if matches_anon:
            errors.append("SUPABASE_SERVICE_ROLE_KEY matches SUPABASE_ANON_KEY; use the separate service_role key")
        if key_format == "sb_secret":
            warnings.append(
                "SUPABASE_SERVICE_ROLE_KEY uses sb_secret_ format; sending via apikey header only (legacy service_role JWT recommended)"
            )
        elif key_format == "opaque":
            warnings.append("SUPABASE_SERVICE_ROLE_KEY is not a recognized JWT or sb_secret_ format")

    if url_cleaned:
        warnings.append("SUPABASE_URL had surrounding whitespace or quotes stripped at boot")
    if key_cleaned:
        warnings.append("SUPABASE_SERVICE_ROLE_KEY had surrounding whitespace or quotes stripped at boot")

    return {
        "configured": url_valid and bool(key) and not errors,
        "url_valid": url_valid,
        "url_project_ref": url_ref,
        "key_format": key_format,
        "key_role": key_role,
        "key_project_ref": key_ref,
        "key_expired": key_expired,
        "key_length": len(key),
        "project_ref_mismatch": ref_mismatch,
        "errors": errors,
        "warnings": warnings,
    }


def supabase_auth_headers(service_key: str) -> dict[str, str]:
    """Build PostgREST/Storage auth headers safely for both legacy JWTs and sb_secret_ keys."""
    if service_key.startswith("sb_secret_"):
        return {"apikey": service_key}
    return {
        "apikey": service_key,
        "Authorization": f"Bearer {service_key}",
    }


def _default_worker_id() -> str:
    host = socket.gethostname().split(".")[0][:24] or "worker"
    return f"{host}-{os.getpid()}"


@dataclass(frozen=True)
class Config:
    environment: str = _clean("ENVIRONMENT", "development")
    log_level: str = _clean("LOG_LEVEL", "INFO")

    supabase_url: str = _clean("SUPABASE_URL").rstrip("/")
    supabase_service_role_key: str = _clean("SUPABASE_SERVICE_ROLE_KEY")
    supabase_anon_key: str = _clean("SUPABASE_ANON_KEY")
    supabase_bucket: str = _clean("SUPABASE_STORAGE_BUCKET") or _clean("SUPABASE_BUCKET", "ac-media")

    storage_driver: str = _clean("STORAGE_DRIVER", "supabase")
    r2_account_id: str = _clean("R2_ACCOUNT_ID")
    r2_access_key_id: str = _clean("R2_ACCESS_KEY_ID")
    r2_secret_access_key: str = _clean("R2_SECRET_ACCESS_KEY")
    r2_bucket: str = _clean("R2_BUCKET_NAME", "ai-clipper-media")
    r2_endpoint: str = _clean(
        "R2_ENDPOINT",
        f"https://{_clean('R2_ACCOUNT_ID')}.r2.cloudflarestorage.com" if _clean("R2_ACCOUNT_ID") else "",
    )

    redis_url: str = _clean("REDIS_URL")
    queue_channel: str = _clean("QUEUE_CHANNEL", "ac:jobs:new")

    # Automation hand-off. Calls backend API once clips finish for auto_approve workflows.
    api_internal_url: str = _clean("API_INTERNAL_URL").rstrip("/")
    worker_token: str = _clean("WORKER_TOKEN")
    worker_poll_seconds: float = float(_clean("WORKER_POLL_SECONDS", "5"))
    stale_job_minutes: int = int(_clean("STALE_JOB_MINUTES", "20"))
    heartbeat_interval_seconds: int = int(_clean("WORKER_HEARTBEAT_SECONDS", "30"))
    job_timeout_seconds: int = max(60, int(_clean("JOB_TIMEOUT_SECONDS", "3600")))
    worker_id: str = _clean("WORKER_ID") or _default_worker_id()

    # AI providers
    transcriber: str = _clean("TRANSCRIBE_PROVIDER") or _clean("TRANSCRIBER", "openai")
    groq_api_key: str = _clean("GROQ_API_KEY")
    openai_api_key: str = _clean("OPENAI_API_KEY")
    local_whisper_model: str = _clean("LOCAL_WHISPER_MODEL", "small")
    local_whisper_device: str = _clean("LOCAL_WHISPER_DEVICE", "cpu")
    local_whisper_compute_type: str = _clean("LOCAL_WHISPER_COMPUTE_TYPE", "int8")
    gemini_api_key: str = _clean("GEMINI_API_KEY")
    analyze_provider: str = _clean("ANALYZE_PROVIDER", "gemini")
    gemini_model: str = _clean("GEMINI_MODEL", "gemini-2.5-flash")
    # Set ALLOW_HEURISTIC_FALLBACK=false in strict production environments to fail loudly
    # rather than falling back to the deterministic scorer when Gemini is unavailable.
    allow_heuristic_fallback: bool = _bool("ALLOW_HEURISTIC_FALLBACK", True)
    # Optional OpenAI-compatible text LLM backend (Ollama, LM Studio, vLLM, OpenRouter, OpenAI)
    llm_provider: str = _clean("LLM_PROVIDER", "")
    llm_base_url: str = _clean("LLM_BASE_URL", "")
    llm_api_key: str = _clean("LLM_API_KEY", "")
    llm_model: str = _clean("LLM_MODEL", "llama3.1:8b")
    # Optional 12-frame 1024px Gemini multimodal passes (opt-in by default to protect token budget)
    vision_layout_picker: bool = _bool("VISION_LAYOUT_PICKER", False)
    subtitle_band_check: bool = _bool("SUBTITLE_BAND_CHECK", False)
    hook_grounding_enabled: bool = _bool("HOOK_GROUNDING", False)
    credential_encryption_key: str = _clean("CREDENTIAL_ENCRYPTION_KEY")

    # Media
    ffmpeg: str = _clean("FFMPEG_BIN", "ffmpeg")
    ffprobe: str = _clean("FFPROBE_BIN", "ffprobe")
    ffmpeg_encoder: str = _clean("FFMPEG_ENCODER", "x264")
    max_video_size_mb: int = int(_clean("MAX_VIDEO_SIZE_MB", "2048"))
    max_video_duration: int = int(_clean("MAX_VIDEO_DURATION_SECONDS", "7200"))
    max_concurrent_jobs: int = max(1, int(_clean("MAX_CONCURRENT_JOBS", "1")))
    # Optional host-local TTL + LRU cache for downloaded YouTube sources (off unless set)
    source_cache_dir: str = _clean("SOURCE_CACHE_DIR", "")
    source_cache_hours: float = float(_clean("SOURCE_CACHE_HOURS", "48"))
    source_cache_max_gb: float = float(_clean("SOURCE_CACHE_MAX_GB", "20"))
    # Allow visual/scene-aligned clip picking for silent/gaming/B-roll videos with sparse speech
    allow_silent_video_clips: bool = _bool("ALLOW_SILENT_VIDEO_CLIPS", True)

    # YouTube ingestion — opt-in on BOTH backend API and worker (both default False).
    youtube_download_enabled: bool = _bool("YOUTUBE_DOWNLOAD_ENABLED", False)
    youtube_max_height: int = int(_clean("YOUTUBE_MAX_HEIGHT", "1080"))
    # Optional Netscape-format cookies for authorized creator videos on datacenter IPs.
    youtube_cookies_b64: str = _clean("YOUTUBE_COOKIES_B64")
    youtube_cookies_file: str = _clean("YOUTUBE_COOKIES_FILE")

    # Google Drive ingestion — opt-in on BOTH backend API and worker (both default False).
    drive_download_enabled: bool = _bool("DRIVE_DOWNLOAD_ENABLED", False)

    temp_root: Path = field(
        default_factory=lambda: Path(
            _clean("TEMP_STORAGE_PATH", str(Path(tempfile.gettempdir()) / "ai-clipper"))
        )
    )

    transcription_chunk_seconds: int = int(_clean("TRANSCRIPTION_CHUNK_SECONDS", "600"))
    ai_section_seconds: int = int(_clean("AI_SECTION_SECONDS", "420"))


CONFIG = Config()
CONFIG.temp_root.mkdir(parents=True, exist_ok=True)


def validate() -> list[str]:
    """Returns fatal configuration problems (empty list = good to go). Never embeds secrets."""
    problems: list[str] = []
    sb = inspect_supabase_config(
        os.getenv("SUPABASE_URL", CONFIG.supabase_url),
        os.getenv("SUPABASE_SERVICE_ROLE_KEY", CONFIG.supabase_service_role_key),
        os.getenv("SUPABASE_ANON_KEY", CONFIG.supabase_anon_key),
    )
    problems.extend(sb["errors"])

    if CONFIG.storage_driver not in {"supabase", "r2"}:
        problems.append("STORAGE_DRIVER must be supabase or r2")
    if CONFIG.storage_driver == "r2" and not (
        CONFIG.r2_endpoint and CONFIG.r2_access_key_id and CONFIG.r2_secret_access_key
    ):
        problems.append("STORAGE_DRIVER=r2 requires R2_ENDPOINT + R2_ACCESS_KEY_ID + R2_SECRET_ACCESS_KEY")
    if CONFIG.credential_encryption_key:
        try:
            decoded = base64.b64decode(CONFIG.credential_encryption_key, validate=True)
            if len(decoded) != 32:
                problems.append("CREDENTIAL_ENCRYPTION_KEY must decode to exactly 32 bytes (base64)")
        except Exception:
            problems.append("CREDENTIAL_ENCRYPTION_KEY must be valid base64 encoding 32 bytes")
    if CONFIG.worker_poll_seconds <= 0:
        problems.append("WORKER_POLL_SECONDS must be greater than 0")
    if CONFIG.transcriber not in {"groq", "openai", "local", "youtube_captions", "free"}:
        problems.append("TRANSCRIBE_PROVIDER must be groq, openai, local, youtube_captions, or free")
    if (
        CONFIG.transcriber in {"groq", "openai"}
        and not CONFIG.groq_api_key
        and not CONFIG.openai_api_key
        and not CONFIG.credential_encryption_key
    ):
        problems.append(
            "No transcription key: set OPENAI_API_KEY, GROQ_API_KEY, or CREDENTIAL_ENCRYPTION_KEY (with /integrations keys)"
        )
    if not CONFIG.queue_channel:
        problems.append("QUEUE_CHANNEL must be a non-empty Redis channel name (default: ac:jobs:new)")
    return problems
