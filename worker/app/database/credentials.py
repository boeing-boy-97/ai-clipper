"""Resolve AI provider credentials from ac_provider_credentials (BYOK -> platform) or env."""
from __future__ import annotations

import base64
import logging
import os

from app.config import CONFIG
from app.database.repository import repository

log = logging.getLogger(__name__)


def _decrypt(ciphertext: str) -> str | None:
    parts = ciphertext.split(":")
    if len(parts) != 4 or not parts[0].startswith("v"):
        return None
    version = int(parts[0][1:])
    raw = (
        CONFIG.credential_encryption_key
        if version == 1
        else os.getenv(f"CREDENTIAL_ENCRYPTION_KEY_V{version}", "")
    )
    if not raw:
        return None
    try:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM

        key = base64.b64decode(raw)
        if len(key) != 32:
            return None
        iv, tag, ct = (base64.b64decode(p) for p in parts[1:])
        return AESGCM(key).decrypt(iv, ct + tag, None).decode("utf-8")
    except Exception as exc:  # noqa: BLE001
        log.warning("could not decrypt stored credential: %s", exc)
        return None


def resolve_db_credential(user_id: str, provider: str) -> str | None:
    """Checks user BYOK (if allowed) then platform_owner credential in Supabase."""
    if not CONFIG.credential_encryption_key:
        return None
    try:
        profiles = repository.select("ac_profiles", {"id": f"eq.{user_id}", "select": "byok_allowed", "limit": "1"})
        byok_allowed = bool(profiles and profiles[0].get("byok_allowed"))
        if byok_allowed:
            user_rows = repository.select(
                "ac_provider_credentials",
                {
                    "scope": "eq.user",
                    "owner_user_id": f"eq.{user_id}",
                    "provider": f"eq.{provider}",
                    "enabled": "eq.true",
                    "status": "eq.valid",
                    "limit": "1",
                },
            )
            if user_rows:
                secret = _decrypt(user_rows[0]["encrypted_secret"])
                if secret:
                    return secret

        plat_rows = repository.select(
            "ac_provider_credentials",
            {
                "scope": "eq.platform_owner",
                "provider": f"eq.{provider}",
                "enabled": "eq.true",
                "status": "eq.valid",
                "limit": "1",
            },
        )
        if plat_rows:
            return _decrypt(plat_rows[0]["encrypted_secret"])
    except Exception as exc:  # noqa: BLE001
        log.warning("credential lookup failed for %s: %s", provider, exc)
    return None


def resolve_user_ai_config(user_id: str) -> dict:
    """Resolves effective transcription and analysis provider/key/model for a user."""
    settings_rows = repository.select("ac_user_settings", {"user_id": f"eq.{user_id}", "limit": "1"})
    us = settings_rows[0] if settings_rows else {}

    t_pref = us.get("transcription_provider") or "platform"
    a_pref = us.get("analysis_provider") or "platform"
    t_model = us.get("transcription_model") or None
    a_model = us.get("analysis_model") or None

    groq_key = resolve_db_credential(user_id, "groq") or CONFIG.groq_api_key
    openai_key = resolve_db_credential(user_id, "openai") or CONFIG.openai_api_key
    gemini_key = resolve_db_credential(user_id, "gemini") or CONFIG.gemini_api_key

    if CONFIG.transcriber == "local":
        transcriber, t_key = "local", ""
    elif t_pref == "openai" and openai_key:
        transcriber, t_key = "openai", openai_key
    elif t_pref == "groq" and groq_key:
        transcriber, t_key = "groq", groq_key
    elif CONFIG.transcriber == "groq" and groq_key:
        transcriber, t_key = "groq", groq_key
    elif openai_key:
        transcriber, t_key = "openai", openai_key
    elif groq_key:
        transcriber, t_key = "groq", groq_key
    else:
        transcriber, t_key = CONFIG.transcriber, ""

    return {
        "transcriber": transcriber,
        "transcription_key": t_key,
        "transcription_model": t_model,
        "gemini_key": gemini_key,
        "analysis_provider": a_pref,
        "analysis_model": a_model or CONFIG.gemini_model,
    }
