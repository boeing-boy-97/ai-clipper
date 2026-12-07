"""Resolve AI provider credentials from ac_provider_credentials (BYOK -> platform) or env."""
from __future__ import annotations

import base64
import logging
import os
import time
from urllib.parse import urlencode

import httpx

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


def _encrypt(plaintext: str) -> str:
    """Encrypt with the same AES-256-GCM envelope the backend uses.

    Format: v<version>:<iv_b64>:<tag_b64>:<ciphertext_b64>. Used to persist a
    refreshed Drive access token so the next job does not pay for another
    refresh.
    """
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    raw = CONFIG.credential_encryption_key or os.getenv("CREDENTIAL_ENCRYPTION_KEY_V1", "")
    key = base64.b64decode(raw)
    if len(key) != 32:
        raise RuntimeError(f"Encryption key must be 32 bytes (got {len(key)})")
    iv = os.urandom(12)
    blob = AESGCM(key).encrypt(iv, plaintext.encode("utf-8"), None)
    # cryptography's AESGCM.encrypt returns ciphertext || 16-byte authentication tag.
    ct, tag = blob[:-16], blob[-16:]
    return "v1:{}:{}:{}".format(
        base64.b64encode(iv).decode(),
        base64.b64encode(tag).decode(),
        base64.b64encode(ct).decode(),
    )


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


def resolve_drive_access_token(user_id: str) -> str | None:
    """Return a usable Google Drive access token (drive.readonly) for a user.

    Mirrors the backend OAuth flow: the user connects a Google account with the
    `drive.readonly` scope (stored in ac_social_accounts platform='google_drive'
    with its tokens in ac_oauth_tokens). The access token is decrypted from the
    encrypted envelope and refreshed transparently when expired, reusing the
    platform_owner's google_drive OAuth app config.

    Returns None if no Drive connection exists, the encryption key is missing,
    or the connection needs reconnection - the importer turns that into an
    honest, non-retryable error rather than a fake success.
    """
    if not CONFIG.credential_encryption_key:
        return None
    try:
        accounts = repository.select(
            "ac_social_accounts",
            {
                "user_id": f"eq.{user_id}",
                "platform": "eq.google_drive",
                "status": "eq.connected",
                "limit": "1",
            },
        )
        if not accounts:
            return None
        account = accounts[0]

        tokens = repository.select(
            "ac_oauth_tokens",
            {"social_account_id": f"eq.{account['id']}", "limit": "1"},
        )
        if not tokens:
            return None
        row = tokens[0]

        # refresh when the access token is expired or about to expire
        expires_at = row.get("access_token_expires_at")
        still_valid = (not expires_at) or (_epoch(expires_at) - time.time() > 60)
        if still_valid:
            return _decrypt(row["encrypted_access_token"])

        if not row.get("encrypted_refresh_token"):
            return None

        refresh_token = _decrypt(row["encrypted_refresh_token"])
        cfg = _drive_oauth_app_config()
        if not cfg:
            return None

        body = urlencode({
            "refresh_token": refresh_token,
            "client_id": cfg["client_id"],
            "client_secret": cfg["client_secret"],
            "grant_type": "refresh_token",
        })
        res = httpx.post(
            "https://oauth2.googleapis.com/token",
            content=body,
            headers={"Content-Type": "application/x-www-form-urlencoded"},
            timeout=30.0,
        )
        if not res.is_success:
            return None
        data = res.json()
        access_token = data.get("access_token")
        if not access_token:
            return None
        # best-effort: persist the refreshed token so the next job doesn't pay again
        try:
            repository.update(
                "ac_oauth_tokens",
                {"social_account_id": f"eq.{account['id']}"},
                {
                    "encrypted_access_token": _encrypt(access_token),
                    "access_token_expires_at": _expires_at(data.get("expires_in", 3600)),
                },
            )
        except Exception as exc:  # noqa: BLE001
            log.warning("could not persist refreshed Drive token: %s", exc)
        return access_token
    except Exception as exc:  # noqa: BLE001
        log.warning("Drive access token resolution failed for %s: %s", user_id, exc)
        return None


def _epoch(iso: str) -> float:
    from datetime import datetime

    try:
        return datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp()
    except Exception:
        return 0.0


def _expires_at(seconds: int) -> str:
    from datetime import datetime, timedelta, timezone

    return (datetime.now(timezone.utc) + timedelta(seconds=int(seconds))).isoformat()


def _drive_oauth_app_config() -> dict | None:
    """Read the platform_owner google_drive OAuth app config from Supabase or env.

    The client secret is stored encrypted with the same envelope as AI
    credentials; decrypt it with the worker's credential encryption key.
    """
    rows = repository.select(
        "ac_oauth_app_configs",
        {"provider": "eq.google_drive", "enabled": "eq.true", "limit": "1"},
    )
    if rows:
        row = rows[0]
        secret = _decrypt(row["encrypted_client_secret"])
        if secret:
            return {
                "client_id": row["client_id"],
                "client_secret": secret,
                "redirect_uri": row.get("redirect_uri") or "",
            }
    client_id = os.getenv("GOOGLE_DRIVE_CLIENT_ID", "").strip()
    client_secret = os.getenv("GOOGLE_DRIVE_CLIENT_SECRET", "").strip()
    if client_id and client_secret:
        return {
            "client_id": client_id,
            "client_secret": client_secret,
            "redirect_uri": os.getenv("GOOGLE_DRIVE_REDIRECT_URI", "").strip(),
        }
    return None
