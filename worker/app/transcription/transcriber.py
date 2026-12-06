"""Chunked transcription with offset restoration."""
from __future__ import annotations

import logging
from pathlib import Path

from app.media.chunker import split_audio
from app.transcription.client import TranscriptionClient
from app.transcription.transcript_merger import merge

log = logging.getLogger(__name__)


def transcribe_audio(audio_path: Path, work_dir: Path, language: str = "auto",
                     on_chunk=None, *, provider: str | None = None,
                     api_key: str | None = None, model: str | None = None) -> dict:
    client = TranscriptionClient(provider=provider, api_key=api_key, model=model)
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
