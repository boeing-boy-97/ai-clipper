"""Import a Google Drive video the user has attested they have the rights to use.

Mirrors the YouTube importer: the API validates the Drive file link, creates a
source row (provider="google_drive", external_file_id=<file id>, no object_key),
and enqueues a processing job. The worker downloads the bytes here via the
Google Drive API v3 (`files.get?alt=media`) using an access token that carries
the `drive.readonly` scope, then hands the landed file to the same media
validation / transcription / rendering pipeline as every other source.

Legal note: importing Drive media is only appropriate for content you own or are
licensed to process. The API requires `rights_confirmed: true` before a source
row can be created (see backend/routes/source.routes.ts), and that attestation
is auditable.

Requires a Google Drive OAuth app configured with the `drive.readonly` scope
(stored in `ac_oauth_app_configs` for provider `google_drive`) and a stored
access token for the user (a `google_drive` connection in `ac_social_accounts`
with its token in `ac_oauth_tokens`). If either is missing the import fails
honestly with a clear, non-retryable error rather than a fake success.
"""
from __future__ import annotations

import logging
from pathlib import Path

import httpx

from app.config import CONFIG
from app.database.credentials import resolve_drive_access_token

log = logging.getLogger(__name__)

DRIVE_FILES_URL = "https://www.googleapis.com/drive/v3/files"


class ImportError_(RuntimeError):
    def __init__(self, message: str, retryable: bool = True) -> None:
        super().__init__(message)
        self.retryable = retryable


def _extract_file_id(url: str) -> str:
    """Parse a Drive file URL/ID into a bare file id.

    Accepts the common forms:
      https://drive.google.com/file/d/<id>/view
      https://drive.google.com/open?id=<id>
      https://drive.google.com/uc?id=<id>&export=download
      a bare <id>
    """
    import re

    if not url or not url.strip():
        raise ImportError_("Missing Google Drive file link", retryable=False)
    m = re.search(r"/d/([a-zA-Z0-9_-]+)", url)
    if m:
        return m.group(1)
    m = re.search(r"[?&]id=([a-zA-Z0-9_-]+)", url)
    if m:
        return m.group(1)
    candidate = url.strip()
    if re.fullmatch(r"[a-zA-Z0-9_-]{8,}", candidate):
        return candidate
    raise ImportError_("Could not parse a Google Drive file id from that link", retryable=False)


def download_google_drive(file_id: str | None, dest_dir: Path, user_id: str, *, on_progress=None) -> Path:
    if not file_id:
        raise ImportError_("Missing Google Drive file id", retryable=False)
    if not CONFIG.drive_download_enabled:
        raise ImportError_("Google Drive import is disabled on this worker", retryable=False)

    dest_dir.mkdir(parents=True, exist_ok=True)
    dest = dest_dir / "source.mp4"

    token = resolve_drive_access_token(user_id)
    if not token:
        raise ImportError_(
            "No Google Drive access token. Connect a Google account with drive.readonly "
            "scope and configure a Google Drive OAuth app.",
            retryable=False,
        )

    # Metadata first: confirm the file exists, is a video, and learn its size so we
    # can stream without buffering the whole file in memory and can report progress.
    headers = {"Authorization": f"Bearer {token}"}
    try:
        with httpx.Client(timeout=60.0) as client:
            meta = client.get(
                f"{DRIVE_FILES_URL}/{file_id}",
                params={"fields": "id,name,mimeType,size"},
                headers=headers,
            )
        if meta.status_code == 401 or meta.status_code == 403:
            raise ImportError_("Google Drive access token was rejected (reconnect required)", retryable=False)
        if meta.status_code == 404:
            raise ImportError_("Google Drive file not found or not accessible", retryable=False)
        if meta.status_code >= 400:
            raise ImportError_(f"Google Drive metadata request failed: {meta.status_code} {meta.text[:200]}")

        meta_json = meta.json()
        name = (meta_json.get("name") or f"{file_id}.mp4").lower()
        mime = (meta_json.get("mimeType") or "").lower()
        size = int(meta_json.get("size") or 0)

        if not name.endswith((".mp4", ".mov", ".mkv", ".webm", ".m4v")):
            raise ImportError_(f"Unsupported Drive file type: {name}", retryable=False)
        if mime and not mime.startswith("video/") and not name.endswith((".mp4", ".mov", ".mkv", ".webm", ".m4v")):
            raise ImportError_(f"Drive file is not a video: {name} ({mime})", retryable=False)

        # Stream the bytes to disk in chunks. alt=media returns the raw file.
        total = size
        written = 0
        with httpx.Client(timeout=httpx.Timeout(1800.0, connect=30.0), follow_redirects=True) as client:
            with client.stream(
                "GET",
                f"{DRIVE_FILES_URL}/{file_id}",
                params={"alt": "media"},
                headers=headers,
            ) as r:
                if r.status_code == 401 or r.status_code == 403:
                    raise ImportError_("Google Drive download token was rejected (reconnect required)", retryable=False)
                if r.status_code == 404:
                    raise ImportError_("Google Drive file disappeared before download", retryable=True)
                if r.status_code >= 400:
                    raise ImportError_(f"Google Drive download failed: {r.status_code}")
                with dest.open("wb") as fh:
                    for chunk in r.iter_bytes(1 << 20):
                        fh.write(chunk)
                        written += len(chunk)
                        if on_progress and total:
                            on_progress(min(0.99, written / total))
    except ImportError_:
        raise
    except httpx.HTTPError as exc:
        raise ImportError_(f"Google Drive download error: {exc}") from exc

    if not dest.exists() or dest.stat().st_size == 0:
        raise ImportError_("Google Drive import produced no media file")

    log.info("imported Google Drive %s -> %s (%.1f MB)", file_id, dest.name, dest.stat().st_size / 1024 / 1024)
    return dest
