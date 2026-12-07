"""Retry classification. Retrying a *successful* publish is what creates duplicates,
so only explicitly retryable failures are ever retried."""
from __future__ import annotations

RETRYABLE_CODES = {
    "provider_unreachable", "provider_timeout", "yt_upload_failed", "yt_init_failed",
    "ig_container_failed", "ig_publish_failed", "storage_error", "rate_limited",
}
FATAL_CODES = {
    "no_media", "no_media_url", "token_invalid", "yt_forbidden", "ig_media_rejected",
    "invalid_metadata", "account_not_connected", "clip_not_ready", "unsupported_platform",
}


def classify(error_code: str | None) -> str:
    if not error_code:
        return "fatal"
    if error_code in RETRYABLE_CODES:
        return "retryable"
    if error_code in FATAL_CODES:
        return "fatal"
    return "fatal"


def backoff_seconds(attempt: int) -> int:
    """15s, 60s, 240s ... capped at 30 min."""
    return min(1800, 15 * (4 ** max(0, attempt - 1)))
