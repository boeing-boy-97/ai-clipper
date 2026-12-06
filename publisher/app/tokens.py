"""Token retrieval + transparent refresh for the publisher."""
from __future__ import annotations

import logging
from datetime import datetime, timedelta, timezone

import httpx

from app.config import CONFIG
from app.db import db
from app.token_manager.crypto import decrypt_secret, encrypt_secret

log = logging.getLogger(__name__)


def _save_tokens(account_id: str, access: str, refresh: str | None, expires_in: int | None) -> None:
    cipher, version = encrypt_secret(access)
    refresh_cipher = encrypt_secret(refresh)[0] if refresh else None
    row = {
        "social_account_id": account_id,
        "encrypted_access_token": cipher,
        "access_token_expires_at": (
            (datetime.now(timezone.utc) + timedelta(seconds=expires_in)).isoformat()
            if expires_in
            else None
        ),
        "encryption_key_version": version,
        "updated_at": datetime.now(timezone.utc).isoformat(),
    }
    if refresh_cipher:
        row["encrypted_refresh_token"] = refresh_cipher
    db.update("ac_oauth_tokens", {"social_account_id": f"eq.{account_id}"}, row)


def get_access_token(account_id: str) -> str:
    rows = db.select("ac_oauth_tokens", {"social_account_id": f"eq.{account_id}"})
    if not rows:
        raise RuntimeError("No tokens stored for this account")
    row = rows[0]

    expires_at = row.get("access_token_expires_at")
    valid = True
    if expires_at:
        exp = datetime.fromisoformat(expires_at.replace("Z", "+00:00"))
        valid = exp - datetime.now(timezone.utc) > timedelta(seconds=60)
    if valid:
        return decrypt_secret(row["encrypted_access_token"])

    if not row.get("encrypted_refresh_token"):
        db.update("ac_social_accounts", {"id": f"eq.{account_id}"},
                  {"status": "needs_reconnect", "last_error": "Access token expired"})
        raise RuntimeError("Account needs to be reconnected")

    refresh = decrypt_secret(row["encrypted_refresh_token"])
    account = db.select("ac_social_accounts", {"id": f"eq.{account_id}"})[0]

    if account["platform"] == "youtube":
        with httpx.Client(timeout=30.0) as client:
            r = client.post("https://oauth2.googleapis.com/token", data={
                "refresh_token": refresh,
                "client_id": CONFIG.youtube_client_id,
                "client_secret": CONFIG.youtube_client_secret,
                "grant_type": "refresh_token",
            })
        if r.status_code >= 400:
            db.update("ac_social_accounts", {"id": f"eq.{account_id}"},
                      {"status": "needs_reconnect", "last_error": "Google token refresh failed"})
            raise RuntimeError("Google token refresh failed")
        j = r.json()
        _save_tokens(account_id, j["access_token"], None, j.get("expires_in"))
        return j["access_token"]

    with httpx.Client(timeout=30.0) as client:
        r = client.get(
            "https://graph.facebook.com/v21.0/oauth/access_token",
            params={
                "grant_type": "fb_exchange_token",
                "client_id": CONFIG.meta_app_id,
                "client_secret": CONFIG.meta_app_secret,
                "fb_exchange_token": refresh,
            },
        )
    if r.status_code >= 400:
        db.update("ac_social_accounts", {"id": f"eq.{account_id}"},
                  {"status": "needs_reconnect", "last_error": "Meta token refresh failed"})
        raise RuntimeError("Instagram token refresh failed")
    j = r.json()
    _save_tokens(account_id, j["access_token"], j["access_token"], j.get("expires_in"))
    return j["access_token"]
