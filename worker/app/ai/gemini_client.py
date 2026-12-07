"""Thin Gemini REST client that insists on structured JSON output."""
from __future__ import annotations

import json
import logging
import re

import httpx
from tenacity import retry, retry_if_exception, stop_after_attempt, wait_exponential

from app.config import CONFIG

log = logging.getLogger(__name__)

ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"


class AIError(RuntimeError):
    def __init__(self, message: str, retryable: bool = True) -> None:
        super().__init__(message)
        self.retryable = retryable


@retry(
    stop=stop_after_attempt(3),
    wait=wait_exponential(multiplier=2, min=2, max=20),
    retry=retry_if_exception(lambda exc: isinstance(exc, AIError) and exc.retryable),
    reraise=True,
)
def generate_json(prompt: str, *, schema_hint: str, temperature: float = 0.4,
                  api_key: str | None = None, model: str | None = None) -> dict:
    key = api_key or CONFIG.gemini_api_key
    if not key:
        raise AIError("GEMINI_API_KEY is not configured", retryable=False)

    body = {
        "contents": [{"role": "user", "parts": [{"text": prompt}]}],
        "generationConfig": {
            "temperature": temperature,
            "responseMimeType": "application/json",
            "maxOutputTokens": 8192,
        },
    }
    url = ENDPOINT.format(model=model or CONFIG.gemini_model)
    try:
        with httpx.Client(timeout=httpx.Timeout(180.0, connect=20.0)) as client:
            r = client.post(url, headers={"x-goog-api-key": key}, json=body)
    except httpx.HTTPError as exc:
        raise AIError(f"network: {exc}") from exc

    if r.status_code >= 500 or r.status_code == 429:
        raise AIError(f"gemini {r.status_code}: {r.text[:300]}")
    if r.status_code >= 400:
        raise AIError(f"gemini rejected request: {r.status_code} {r.text[:400]}", retryable=False)

    text = (
        r.json().get("candidates", [{}])[0].get("content", {}).get("parts", [{}])[0].get("text", "")
    )
    if not text:
        raise AIError(f"gemini returned empty output (expected {schema_hint})")
    return _parse_json(text)


def _parse_json(text: str) -> dict:
    text = text.strip()
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        pass
    fenced = re.search(r"```(?:json)?\s*(\{.*\})\s*```", text, re.S)
    if fenced:
        try:
            return json.loads(fenced.group(1))
        except json.JSONDecodeError:
            pass
    brace = re.search(r"\{.*\}", text, re.S)
    if brace:
        try:
            return json.loads(brace.group(0))
        except json.JSONDecodeError:
            pass
    raise AIError("Gemini returned malformed JSON")
