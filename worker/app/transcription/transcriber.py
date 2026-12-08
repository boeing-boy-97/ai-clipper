"""Chunked transcription with offset restoration + zero-cost YouTube caption waterfall."""
from __future__ import annotations

import logging
from pathlib import Path

from app.config import CONFIG
from app.media.chunker import split_audio
from app.transcription.client import TranscriptionClient, TranscriptionError
from app.transcription.transcript_merger import merge
from app.transcription.youtube_captions import fetch_youtube_captions

log = logging.getLogger(__name__)


def transcribe_audio(audio_path: Path, work_dir: Path, language: str = "auto",
                     on_chunk=None, *, provider: str | None = None,
                     api_key: str | None = None, model: str | None = None,
                     youtube_video_id: str | None = None) -> dict:
    chosen = (provider or CONFIG.transcriber or "openai").strip().lower()

    # Zero-cost fast path: read existing YouTube captions directly (manual first, then auto)
    if chosen in {"youtube_captions", "free"} and youtube_video_id:
        yt_tr = fetch_youtube_captions(
            youtube_video_id,
            language=language,
            cookie_file=CONFIG.youtube_cookies_file or None,
        )
        if yt_tr and yt_tr.get("segments"):
            if on_chunk:
                on_chunk(1, 1)
            return yt_tr
        if chosen == "youtube_captions":
            raise TranscriptionError(
                "This YouTube video has no available captions track. Switch TRANSCRIBE_PROVIDER=free "
                "(or local/groq/openai) to transcribe from audio instead.",
                retryable=False,
            )

    if chosen == "free":
        # Free waterfall: local faster-whisper -> Groq free tier -> OpenAI if supplied -> honest error
        try:
            import faster_whisper  # noqa: F401
            chosen = "local"
        except ImportError:
            if api_key or CONFIG.groq_api_key:
                chosen = "groq"
            elif CONFIG.openai_api_key:
                chosen = "openai"
            else:
                raise TranscriptionError(
                    "Free transcription could not find YouTube captions, local faster-whisper, "
                    "or a free GROQ_API_KEY. Install faster-whisper (pip install -r requirements-local.txt) "
                    "or add a free Groq key in /integrations.",
                    retryable=False,
                )

    client = TranscriptionClient(provider=chosen, api_key=api_key, model=model)
    chunks = split_audio(audio_path, work_dir / "chunks")
    log.info("transcribing %d chunk(s) with %s (%s)", len(chunks), client.provider, client.model)

    results = []
    for chunk in chunks:
        out = client.transcribe(chunk.path, language=None if language == "auto" else language)
        results.append({"offset": chunk.offset_seconds, "payload": out})
        if on_chunk:
            on_chunk(chunk.index + 1, len(chunks))
    merged = merge(results)
    merged["provider"] = client.provider
    merged["model"] = client.model
    return merged
