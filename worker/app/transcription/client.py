"""Speech-to-text clients: cloud APIs or free, on-device faster-whisper."""
from __future__ import annotations

import logging
from pathlib import Path

import httpx
from tenacity import retry, retry_if_exception, stop_after_attempt, wait_exponential

from app.config import CONFIG

log = logging.getLogger(__name__)


class TranscriptionError(RuntimeError):
    def __init__(self, message: str, retryable: bool = True) -> None:
        super().__init__(message)
        self.retryable = retryable


GROQ_URL = "https://api.groq.com/openai/v1/audio/transcriptions"
OPENAI_URL = "https://api.openai.com/v1/audio/transcriptions"


class TranscriptionClient:
    def __init__(self, *, provider: str | None = None, api_key: str | None = None, model: str | None = None) -> None:
        self.provider = provider or CONFIG.transcriber
        self.local_model = None
        if self.provider == "local":
            self.model = model or CONFIG.local_whisper_model
            self.url = self.key = ""
        elif self.provider == "groq" and (api_key or CONFIG.groq_api_key):
            self.url, self.key, self.model = GROQ_URL, (api_key or CONFIG.groq_api_key), (model or "whisper-large-v3-turbo")
        elif api_key or CONFIG.openai_api_key:
            self.provider = "openai"
            self.url, self.key, self.model = OPENAI_URL, (api_key or CONFIG.openai_api_key), (model or "whisper-1")
        elif CONFIG.groq_api_key:
            self.provider = "groq"
            self.url, self.key, self.model = GROQ_URL, CONFIG.groq_api_key, (model or "whisper-large-v3-turbo")
        else:
            raise TranscriptionError("No transcription API key configured (OPENAI_API_KEY or GROQ_API_KEY)", retryable=False)

    def _local_transcribe(self, audio: Path, language: str | None) -> dict:
        """Run Whisper locally, importing the optional dependency only when selected."""
        try:
            from faster_whisper import WhisperModel
        except ImportError as exc:
            raise TranscriptionError(
                "Local transcription needs faster-whisper. Run: pip install -r requirements-local.txt",
                retryable=False,
            ) from exc

        if self.local_model is None:
            try:
                self.local_model = WhisperModel(
                    self.model,
                    device=CONFIG.local_whisper_device,
                    compute_type=CONFIG.local_whisper_compute_type,
                )
            except Exception as exc:  # model download/device initialisation errors are not transient API failures
                raise TranscriptionError(f"Could not start local Whisper: {exc}", retryable=False) from exc

        try:
            segments, info = self.local_model.transcribe(
                str(audio), language=language, vad_filter=True, word_timestamps=True,
            )
            out_segments, words = [], []
            for segment in segments:
                text = segment.text.strip()
                if not text:
                    continue
                out_segments.append({"start": float(segment.start), "end": float(segment.end), "text": text})
                for word in segment.words or []:
                    words.append({"word": word.word, "start": float(word.start), "end": float(word.end)})
        except Exception as exc:
            raise TranscriptionError(f"Local Whisper failed: {exc}", retryable=False) from exc

        return {
            "text": " ".join(s["text"] for s in out_segments),
            "language": getattr(info, "language", None) or language or "en",
            "segments": out_segments,
            "words": words,
            "model": self.model,
        }

    @retry(
        stop=stop_after_attempt(4),
        wait=wait_exponential(multiplier=2, min=2, max=30),
        retry=retry_if_exception(lambda exc: isinstance(exc, TranscriptionError) and exc.retryable),
        reraise=True,
    )
    def transcribe(self, audio: Path, language: str | None = None) -> dict:
        """Returns {text, language, segments:[{start,end,text}], words:[...]} with chunk-relative times."""
        if self.provider == "local":
            return self._local_transcribe(audio, language)
        if audio.stat().st_size > 24 * 1024 * 1024:
            raise TranscriptionError("Audio chunk exceeds 25 MB; reduce TRANSCRIPTION_CHUNK_SECONDS", retryable=False)

        data: dict[str, object] = {
            "model": self.model,
            "response_format": "verbose_json",
            "temperature": "0",
            "timestamp_granularities[]": ["segment", "word"],
        }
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
