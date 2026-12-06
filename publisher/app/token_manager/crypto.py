"""Mirror of backend/src/security/crypto.ts — identical envelope format, so tokens
encrypted by the API decrypt here and vice versa. Verified by a round-trip test."""
from __future__ import annotations

import base64
import os

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from app.config import CONFIG


def _key(version: int) -> bytes:
    raw = (
        CONFIG.credential_encryption_key
        if version == 1
        else os.getenv(f"CREDENTIAL_ENCRYPTION_KEY_V{version}", "")
    )
    if not raw:
        raise RuntimeError(f"Missing CREDENTIAL_ENCRYPTION_KEY_V{version}")
    key = base64.b64decode(raw)
    if len(key) != 32:
        raise RuntimeError(f"Encryption key v{version} must be 32 bytes (got {len(key)})")
    return key


def encrypt_secret(plaintext: str) -> tuple[str, int]:
    version = int(os.getenv("CREDENTIAL_ENCRYPTION_KEY_VERSION", "1"))
    iv = os.urandom(12)
    blob = AESGCM(_key(version)).encrypt(iv, plaintext.encode(), None)
    ct, tag = blob[:-16], blob[-16:]
    return (
        f"v{version}:{base64.b64encode(iv).decode()}:{base64.b64encode(tag).decode()}:{base64.b64encode(ct).decode()}",
        version,
    )


def decrypt_secret(ciphertext: str) -> str:
    parts = ciphertext.split(":")
    if len(parts) != 4 or not parts[0].startswith("v"):
        raise RuntimeError("Malformed ciphertext")
    version = int(parts[0][1:])
    iv, tag, ct = (base64.b64decode(p) for p in parts[1:])
    return AESGCM(_key(version)).decrypt(iv, ct + tag, None).decode()
