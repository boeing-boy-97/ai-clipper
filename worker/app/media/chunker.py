"""Split audio into transcription-safe chunks while keeping global timestamps."""
from __future__ import annotations

import logging
import subprocess
from dataclasses import dataclass
from pathlib import Path

from app.config import CONFIG
from app.media.probe import _run

log = logging.getLogger(__name__)


@dataclass
class Chunk:
    index: int
    path: Path
    offset_seconds: float
    duration_seconds: float


def split_audio(audio: Path, out_dir: Path, *, chunk_seconds: int | None = None,
                overlap_seconds: float = 0.0) -> list[Chunk]:
    """Cut with re-encoding so cuts land exactly on the requested boundaries."""
    chunk_seconds = chunk_seconds or CONFIG.transcription_chunk_seconds
    from app.media.audio_extractor import audio_duration

    total = audio_duration(audio)
    if total <= 0:
        raise ValueError("Could not read audio duration")

    chunks: list[Chunk] = []
    start = 0.0
    idx = 0
    while start < total:
        length = min(chunk_seconds, total - start)
        if length < 3 and chunks:
            break
        dest = out_dir / f"chunk-{idx:03d}.mp3"
        _run([
            CONFIG.ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
            "-ss", f"{start:.3f}", "-t", f"{length:.3f}", "-i", str(audio),
            "-ac", "1", "-ar", "16000", "-c:a", "libmp3lame", "-b:a", "64k", str(dest),
        ], timeout=900)
        if dest.exists() and dest.stat().st_size > 1024:
            chunks.append(Chunk(idx, dest, start, length))
            idx += 1
        start += length - overlap_seconds
        if overlap_seconds and start + overlap_seconds >= total:
            break
    if not chunks:
        raise ValueError("Audio chunking produced no usable chunks")
    return chunks
