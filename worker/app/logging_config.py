"""Structured stdout logging with automatic credential/token redaction."""
from __future__ import annotations

import logging
import os
import re
import sys

_SECRET_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    # Bearer tokens & Authorization headers
    (re.compile(r"(Bearer\s+)[A-Za-z0-9._\-+/=]{8,}", re.IGNORECASE), r"\1[redacted]"),
    # Redis / Postgres connection URL passwords: scheme://user:pass@host -> scheme://user:[redacted]@host
    (re.compile(r"((?:rediss?|postgres(?:ql)?)://[^/\s:@]*:)([^@\s/]+)(@)", re.IGNORECASE), r"\1[redacted]\3"),
    # JWTs (three base64url segments starting with eyJ)
    (re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b"), "[redacted-jwt]"),
    # Supabase modern secret keys
    (re.compile(r"\bsb_secret_[A-Za-z0-9_-]{6,}\b"), "[redacted-key]"),
    # Common AI provider keys (OpenAI, Groq, Anthropic, Google AI / Vertex)
    (re.compile(r"\b(?:sk-(?:proj-|ant-)?|gsk_)[A-Za-z0-9_-]{12,}\b"), "[redacted-key]"),
    (re.compile(r"\bAIza[A-Za-z0-9_-]{20,}\b"), "[redacted-key]"),
    (re.compile(r"\bAQ\.[A-Za-z0-9_-]{16,}\b"), "[redacted-key]"),
]


def redact_secrets(text: str) -> str:
    """Scrub API keys, JWTs, Bearer tokens, and URL passwords from log messages."""
    for pattern, replacement in _SECRET_PATTERNS:
        text = pattern.sub(replacement, text)
    return text


class _SecretRedactingFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        rendered = super().format(record)
        return redact_secrets(rendered)


def configure_logging(level: str | None = None) -> None:
    resolved = (level or os.getenv("LOG_LEVEL") or "INFO").strip().upper()
    root = logging.getLogger()
    root.setLevel(getattr(logging, resolved, logging.INFO))
    handler = logging.StreamHandler(sys.stdout)
    handler.setFormatter(
        _SecretRedactingFormatter(
            "%(asctime)s | %(levelname)-7s | %(name)s | %(message)s",
            "%Y-%m-%dT%H:%M:%S%z",
        )
    )
    root.handlers = [handler]
    for noisy in ("httpx", "httpcore", "urllib3", "boto3", "botocore", "s3transfer"):
        logging.getLogger(noisy).setLevel(logging.WARNING)
