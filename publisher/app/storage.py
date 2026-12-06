"""Local copy / signed URL helpers for publishing media."""
from __future__ import annotations

from pathlib import Path

import httpx

from app.config import CONFIG


class Storage:
    def __init__(self) -> None:
        self.driver = CONFIG.storage_driver
        if self.driver == "r2":
            import boto3
            from botocore.config import Config as BotoConfig

            self._s3 = boto3.client(
                "s3",
                endpoint_url=CONFIG.r2_endpoint,
                aws_access_key_id=CONFIG.r2_access_key_id,
                aws_secret_access_key=CONFIG.r2_secret_access_key,
                region_name="auto",
                config=BotoConfig(signature_version="s3v4"),
            )
            self.bucket = CONFIG.r2_bucket
        else:
            self.bucket = CONFIG.supabase_bucket
            self._http = httpx.Client(
                base_url=f"{CONFIG.supabase_url}/storage/v1",
                headers={
                    "apikey": CONFIG.supabase_service_role_key,
                    "Authorization": f"Bearer {CONFIG.supabase_service_role_key}",
                },
                timeout=httpx.Timeout(600.0, connect=30.0),
            )

    def download(self, key: str, dest: Path) -> Path:
        dest.parent.mkdir(parents=True, exist_ok=True)
        if self.driver == "r2":
            self._s3.download_file(self.bucket, key, str(dest))
            return dest
        with self._http.stream("GET", f"/object/{self.bucket}/{key}") as r:
            if r.status_code >= 400:
                raise RuntimeError(f"download failed: {r.status_code}")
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
            raise RuntimeError(f"sign failed: {r.text[:200]}")
        return f"{CONFIG.supabase_url}/storage/v1{r.json()['signedURL']}"


storage = Storage()
