"""Minimal PostgREST client for the publisher (no ORM)."""
from __future__ import annotations

import logging
from typing import Any

import httpx
from tenacity import retry, stop_after_attempt, wait_exponential

from app.config import CONFIG

log = logging.getLogger(__name__)


class Db:
    def __init__(self) -> None:
        self.client = httpx.Client(
            base_url=f"{CONFIG.supabase_url}/rest/v1",
            headers={
                "apikey": CONFIG.supabase_service_role_key,
                "Authorization": f"Bearer {CONFIG.supabase_service_role_key}",
                "Content-Type": "application/json",
                "Prefer": "return=representation",
            },
            timeout=30.0,
        )

    @retry(stop=stop_after_attempt(4), wait=wait_exponential(min=1, max=10), reraise=True)
    def _req(self, method: str, path: str, **kw: Any) -> Any:
        r = self.client.request(method, path, **kw)
        if r.status_code >= 400:
            log.error("DB %s %s -> %s %s", method, path, r.status_code, r.text[:300])
            r.raise_for_status()
        return r.json() if r.content else None

    def select(self, table: str, params: dict[str, str]) -> list[dict]:
        return self._req("GET", f"/{table}", params=params) or []

    def insert(self, table: str, rows: dict | list[dict]) -> list[dict]:
        return self._req("POST", f"/{table}", json=rows) or []

    def update(self, table: str, match: dict[str, str], values: dict) -> list[dict]:
        return self._req("PATCH", f"/{table}", params=match, json=values) or []

    def delete(self, table: str, match: dict[str, str]) -> None:
        self._req("DELETE", f"/{table}", params=match)


db = Db()
