"""Speech-to-text clients: Groq (whisper-large-v3-turbo) or OpenAI (gpt-transcribe)."""
from __future__ import annotations

import logging
from pathlib import Path

import httpx
from tenacity import retry, retry_if_exception_type, stop_after_attempt, wait_exponential

from app.config import CONFIG

log = logging.getLogger(__name__)


class TranscriptionError(RuntimeError):
    def __init__(self, message: str, retryable: bool = True) -> None:
        super().__init__(message)
        self.retryable = retryable


GROQ_URL = "https://api.groq.com/openai/v1/audio/transcriptions"
OPENAI_URL = "https://api.openai.com/v1/audio/transcriptions"


class TranscriptionClient:
    def __init__(self) -> None:
        self.provider = CONFIG.transcriber
        if self.provider == "groq" and CONFIG.groq_api_key:
            self.url, self.key, self.model = GROQ_URL, CONFIG.groq_api_key, "whisper-large-v3-turbo"
        elif CONFIG.openai_api_key:
            self.provider = "openai"
            self.url, self.key, self.model = OPENAI_URL, CONFIG.openai_api_key, "gpt-transcribe"
        else:
            raise TranscriptionError("No transcription API key configured (GROQ_API_KEY or OPENAI_API_KEY)", retryable=False)

    @retry(
        stop=stop_after_attempt(4),
        wait=wait_exponential(multiplier=2, min=2, max=30),
        retry=retry_if_exception_type(TranscriptionError),
        reraise=True,
    )
    def transcribe(self, audio: Path, language: str | None = None) -> dict:
        """Returns {text, language, segments:[{start,end,text}], words:[...]} with chunk-relative times."""
        if audio.stat().st_size > 24 * 1024 * 1024:
            raise TranscriptionError("Audio chunk exceeds 25 MB; reduce TRANSCRIPTION_CHUNK_SECONDS", retryable=False)

        data = {"model": self.model, "response_format": "verbose_json", "temperature": "0"}
        if language and language != "auto":
            data["language"] = language

        with audio.open("rb") as fh:
            files = {"file": (audio.name, fh, "audio/mpeg")}
            try:
                with httpx.Client(timeout=httpx.Timeout(600.0, connect=20.0)) as client:
                    r = client.post(self.url, headers={"Authorization": f"Bearer {self.key}"}, data=data, files=files)
            except httpx.HTTPError as exc:
                raise TranscriptionError(f"network: {exc}") from exc

        if r.status_code >= 500 or r.status_code == 429:
            raise TranscriptionError(f"{self.provider} {r.status_code}: {r.text[:300]}")
        if r.status_code >= 400:
            raise TranscriptionError(f"{self.provider} rejected audio: {r.status_code} {r.text[:300]}", retryable=False)

        payload = r.json()
        segments = payload.get("segments") or []
        if not segments and payload.get("text"):
            segments = [{"start": 0.0, "end": 0.0, "text": payload["text"]}]
        return {
            "text": payload.get("text", ""),
            "language": payload.get("language") or language or "en",
            "segments": [
                {"start": float(s.get("start", 0)), "end": float(s.get("end", 0)), "text": (s.get("text") or "").strip()}
                for s in segments
            ],
            "words": payload.get("words") or [],
            "model": self.model,
        }
