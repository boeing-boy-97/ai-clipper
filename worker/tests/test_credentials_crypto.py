"""Regression tests for worker AES-256-GCM token envelope and OAuth env fallback."""
from __future__ import annotations

import base64
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

KEY = base64.b64encode(os.urandom(32)).decode()
os.environ.setdefault("CREDENTIAL_ENCRYPTION_KEY", KEY)
os.environ.setdefault("SUPABASE_URL", "https://example.supabase.co")
os.environ.setdefault("SUPABASE_SERVICE_ROLE_KEY", "test-key")

from app.config import CONFIG  # noqa: E402
from app.database.credentials import _decrypt, _encrypt  # noqa: E402


def test_worker_encrypt_decrypt_round_trip_and_tag_position():
    original_key = CONFIG.credential_encryption_key
    object.__setattr__(CONFIG, "credential_encryption_key", KEY)
    try:
        secret = "ya29.a0AfB_byC-google-drive-refreshed-token-1234567890"
        envelope = _encrypt(secret)
        parts = envelope.split(":")
        assert len(parts) == 4 and parts[0] == "v1"
        iv = base64.b64decode(parts[1])
        tag = base64.b64decode(parts[2])
        ct = base64.b64decode(parts[3])
        assert len(iv) == 12
        assert len(tag) == 16
        assert len(ct) == len(secret.encode("utf-8"))
        assert _decrypt(envelope) == secret
    finally:
        object.__setattr__(CONFIG, "credential_encryption_key", original_key)
