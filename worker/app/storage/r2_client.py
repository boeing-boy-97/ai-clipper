"""Object storage abstraction: Cloudflare R2 (S3 API) or Supabase Storage."""
from __future__ import annotations

import logging
from pathlib import Path

import httpx
from tenacity import retry, retry_if_exception, stop_after_attempt, wait_exponential

from app.config import CONFIG, supabase_auth_headers

log = logging.getLogger(__name__)


def _is_retryable_storage_error(exc: BaseException) -> bool:
    return isinstance(exc, StorageError) and exc.retryable


class Storage:
    def __init__(self) -> None:
        self.driver = CONFIG.storage_driver
        self._s3 = None
        if self.driver == "r2":
            import boto3
            from botocore.config import Config as BotoConfig

            self._s3 = boto3.client(
                "s3",
                endpoint_url=CONFIG.r2_endpoint,
                aws_access_key_id=CONFIG.r2_access_key_id,
                aws_secret_access_key=CONFIG.r2_secret_access_key,
                region_name="auto",
                config=BotoConfig(retries={"max_attempts": 5, "mode": "adaptive"}, signature_version="s3v4"),
            )
            self.bucket = CONFIG.r2_bucket
        else:
            self.bucket = CONFIG.supabase_bucket
            base_url = CONFIG.supabase_url.rstrip("/")
            self._http = httpx.Client(
                base_url=f"{base_url}/storage/v1" if base_url else "http://unconfigured.invalid/storage/v1",
                headers=supabase_auth_headers(CONFIG.supabase_service_role_key),
                timeout=httpx.Timeout(120.0, connect=20.0),
            )

    # ── upload / download ─────────────────────────────────────────
    @retry(
        stop=stop_after_attempt(3),
        wait=wait_exponential(multiplier=1, min=1, max=8),
        retry=retry_if_exception(_is_retryable_storage_error),
        reraise=True,
    )
    def upload(self, local_path: Path, key: str, content_type: str) -> str:
        if self.driver == "r2":
            extra = {"ContentType": content_type, "CacheControl": "private, max-age=0"}
            self._s3.upload_file(str(local_path), self.bucket, key, ExtraArgs=extra)
            return key
        try:
            with local_path.open("rb") as fh:
                r = self._http.post(
                    f"/object/{self.bucket}/{key}",
                    content=fh,
                    headers={"Content-Type": content_type, "x-upsert": "true"},
                )
        except (httpx.TimeoutException, httpx.NetworkError, httpx.RemoteProtocolError) as exc:
            raise StorageError(f"Supabase upload network error: {type(exc).__name__}: {exc}", retryable=True) from exc
        if r.status_code in {408, 429} or r.status_code >= 500:
            raise StorageError(f"Supabase upload failed: {r.status_code} {r.text[:200]}", retryable=True)
        if r.status_code >= 400:
            raise StorageError(f"Supabase upload failed: {r.status_code} {r.text[:200]}", retryable=False)
        return key

    def download(self, key: str, dest: Path) -> Path:
        dest.parent.mkdir(parents=True, exist_ok=True)
        if self.driver == "r2":
            self._s3.download_file(self.bucket, key, str(dest))
            return dest
        with self._http.stream("GET", f"/object/{self.bucket}/{key}") as r:
            if r.status_code >= 400:
                raise StorageError(f"Supabase download failed: {r.status_code}")
            with dest.open("wb") as fh:
                for chunk in r.iter_bytes(1024 * 512):
                    fh.write(chunk)
        return dest

    def signed_url(self, key: str, expires_in: int = 3600) -> str:
        if self.driver == "r2":
            return self._s3.generate_presigned_url(
                "get_object", Params={"Bucket": self.bucket, "Key": key}, ExpiresIn=expires_in
            )
        r = self._http.post(f"/object/sign/{self.bucket}/{key}", json={"expiresIn": expires_in})
        if r.status_code >= 400:
            raise StorageError(f"sign failed: {r.text[:200]}")
        return f"{CONFIG.supabase_url}/storage/v1{r.json()['signedURL']}"

    def probe(self) -> tuple[bool, str | None]:
        """Non-destructive check verifying the configured storage bucket is reachable."""
        try:
            if self.driver == "r2":
                self._s3.head_bucket(Bucket=self.bucket)
                return True, None
            r = self._http.get(f"/bucket/{self.bucket}")
            if r.status_code < 400:
                return True, None
            return False, f"storage bucket check returned HTTP {r.status_code}"
        except Exception as exc:  # noqa: BLE001
            return False, f"storage unreachable: {type(exc).__name__}"

    def delete(self, key: str) -> None:
        try:
            if self.driver == "r2":
                self._s3.delete_object(Bucket=self.bucket, Key=key)
            else:
                self._http.delete(f"/object/{self.bucket}/{key}")
        except Exception as exc:  # cleanup must never break a job
            log.warning("delete %s failed: %s", key, exc)


class StorageError(RuntimeError):
    def __init__(self, message: str, retryable: bool = False) -> None:
        super().__init__(message)
        self.retryable = retryable


storage = Storage()
