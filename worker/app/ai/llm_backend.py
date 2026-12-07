"""Universal OpenAI-compatible LLM backend (inspired by OpenShorts `llm_backend.py`).

Lets self-hosted deployments run transcript scoring & moment detection against Ollama,
LM Studio, vLLM, llama.cpp, LocalAI, OpenRouter, Groq LLM, or OpenAI GPT via standard
`POST {LLM_BASE_URL}/chat/completions` — no Google Gemini key required for text passes.

Structured output cascade:
  1. `response_format={"type": "json_schema", ...}` (when `json_schema` is supplied)
  2. `response_format={"type": "json_object"}` (if endpoint rejects json_schema with 400/422)
  3. Plain text completion with fenced/balanced JSON object extraction.
"""
from __future__ import annotations

import json
import logging
import re
from typing import Any

import httpx

from app.ai.gemini_client import AIError
from app.config import CONFIG

log = logging.getLogger(__name__)

_FENCE_RE = re.compile(r"```(?:json)?\s*([\s\S]*?)```", re.IGNORECASE)


def is_openai_compatible_configured() -> bool:
    """Return True when the worker is configured to use an OpenAI-compatible text LLM."""
    provider = (CONFIG.llm_provider or "").strip().lower()
    if provider in {"openai", "ollama", "local", "openai-compatible", "openrouter", "vllm"}:
        return bool(CONFIG.llm_base_url or CONFIG.llm_api_key or CONFIG.openai_api_key)
    return bool(CONFIG.llm_base_url)


def _extract_json_object(raw: str) -> dict[str, Any]:
    text = (raw or "").strip()
    if not text:
        raise AIError("OpenAI-compatible LLM returned empty content", retryable=True)
    m = _FENCE_RE.search(text)
    if m:
        text = m.group(1).strip()
    try:
        parsed = json.loads(text)
        if isinstance(parsed, dict):
            return parsed
    except json.JSONDecodeError:
        pass
    # Find outermost balanced JSON object
    start = text.find("{")
    end = text.rfind("}")
    if start != -1 and end > start:
        try:
            parsed = json.loads(text[start : end + 1])
            if isinstance(parsed, dict):
                return parsed
        except json.JSONDecodeError as exc:
            raise AIError(f"LLM returned invalid JSON: {exc}", retryable=True) from exc
    raise AIError("LLM response did not contain a JSON object", retryable=True)


def _resolve_endpoint(base_url: str | None = None) -> str:
    base = (base_url or CONFIG.llm_base_url or "https://api.openai.com/v1").strip().rstrip("/")
    if base.endswith("/chat/completions"):
        return base
    return f"{base}/chat/completions"


def generate_json_compatible(
    prompt: str,
    *,
    system_prompt: str = "You are a precise JSON-only video editing assistant. Reply strictly with valid JSON.",
    schema_name: str = "response",
    json_schema: dict[str, Any] | None = None,
    base_url: str | None = None,
    api_key: str | None = None,
    model: str | None = None,
    timeout: float = 180.0,
) -> dict[str, Any]:
    """Call `POST {base}/chat/completions` with automatic `response_format` downgrade."""
    url = _resolve_endpoint(base_url)
    resolved_model = (model or CONFIG.llm_model or "llama3.1:8b").strip()
    token = (api_key or CONFIG.llm_api_key or CONFIG.openai_api_key or "").strip()

    headers = {"content-type": "application/json"}
    if token:
        headers["authorization"] = f"Bearer {token}"

    formats: list[dict[str, Any] | None] = []
    if json_schema:
        formats.append({
            "type": "json_schema",
            "json_schema": {"name": schema_name, "strict": False, "schema": json_schema},
        })
    formats.append({"type": "json_object"})
    formats.append(None)

    last_error: AIError | None = None
    with httpx.Client(timeout=timeout) as client:
        for idx, fmt in enumerate(formats):
            body: dict[str, Any] = {
                "model": resolved_model,
                "temperature": 0.25,
                "messages": [
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": prompt},
                ],
            }
            if fmt is not None:
                body["response_format"] = fmt
            try:
                resp = client.post(url, headers=headers, json=body)
            except (httpx.TimeoutException, httpx.NetworkError) as exc:
                raise AIError(f"LLM endpoint unreachable: {exc}", retryable=True) from exc

            if resp.status_code in {400, 422} and idx < len(formats) - 1:
                log.debug(
                    "LLM endpoint rejected response_format=%s (%d); downgrading",
                    fmt.get("type") if fmt else "none",
                    resp.status_code,
                )
                continue
            if resp.status_code in {401, 403}:
                raise AIError(f"LLM authentication failed (HTTP {resp.status_code})", retryable=False)
            if resp.status_code in {429, 500, 502, 503, 504}:
                raise AIError(f"LLM transient error (HTTP {resp.status_code})", retryable=True)
            if resp.status_code >= 400:
                last_error = AIError(
                    f"LLM error HTTP {resp.status_code}: {resp.text[:240]}",
                    retryable=False,
                )
                break

            try:
                data = resp.json()
                content = data["choices"][0]["message"]["content"]
            except Exception as exc:  # noqa: BLE001
                raise AIError(f"Unexpected LLM payload shape: {exc}", retryable=True) from exc
            return _extract_json_object(content)

    raise last_error or AIError("OpenAI-compatible LLM request failed", retryable=False)
