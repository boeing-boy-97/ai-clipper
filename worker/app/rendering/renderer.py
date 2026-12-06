"""FFmpeg renderer.

Commands are ALWAYS built here from validated numbers/enums. AI output never reaches
the shell. Arguments are passed as a list (no shell=True), so user text cannot inject flags.
"""
from __future__ import annotations

import logging
import subprocess
from pathlib import Path

from app.config import CONFIG
from app.media.probe import MediaError
from app.rendering.cropper import output_size, video_filter
from app.rendering.subtitles import clip_segments, write_ass, write_srt

log = logging.getLogger(__name__)

SAFE_STYLES = {"clean", "bold_keyword", "minimal", "large_social"}
SAFE_ASPECTS = {"9:16", "1:1", "16:9"}


class RenderResult:
    def __init__(self, video: Path, srt: Path, thumbnail_from: float) -> None:
        self.video = video
        self.srt = srt
        self.thumbnail_from = thumbnail_from


def render_clip(
    *,
    source: Path,
    dest: Path,
    start: float,
    end: float,
    aspect_ratio: str,
    caption_style: str,
    segments: list[dict],
    captions: bool = True,
    crop_bias: float = 0.5,
    font_dir: Path | None = None,
    style_options: dict | None = None,
) -> RenderResult:
    opts = style_options or {}
    crop_bias = float(opts.get("crop_bias", crop_bias) or 0.5)
    aspect_ratio = aspect_ratio if aspect_ratio in SAFE_ASPECTS else "9:16"
    caption_style = caption_style if caption_style in SAFE_STYLES else "bold_keyword"
    start = max(0.0, float(start))
    end = float(end)
    duration = round(end - start, 3)
    if duration <= 1:
        raise MediaError("Requested clip duration is too short")

    width, height = output_size(aspect_ratio)
    vf = [video_filter(aspect_ratio, crop_bias)]

    ass_path: Path | None = None
    srt_path = dest.with_suffix(".srt")
    cues = clip_segments(segments, start, end) if segments else []
    if captions and cues:
        write_srt(cues, srt_path)
        ass_path = write_ass(
            cues, dest.with_suffix(".ass"), caption_style, width=width, height=height,
            font=opts.get("font"), font_size=opts.get("font_size"),
            text_color=opts.get("text_color"), highlight_color=opts.get("highlight_color"),
            background=bool(opts.get("background")), position=opts.get("position") or "bottom",
        )
        vf.append(f"ass={_escape_filter_path(ass_path)}")
    else:
        srt_path.write_text("", encoding="utf-8")

    audio_filter = "loudnorm=I=-16:TP=-1.5:LRA=11"

    cmd = [
        CONFIG.ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
        # fast seek + accurate re-decode at the boundary
        "-ss", f"{start:.3f}", "-i", str(source), "-t", f"{duration:.3f}",
        "-vf", ",".join(vf),
        "-af", audio_filter,
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
        "-profile:v", "high", "-pix_fmt", "yuv420p",
        "-r", "30",
        "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2",
        "-movflags", "+faststart",
        str(dest),
    ]
    dest.parent.mkdir(parents=True, exist_ok=True)
    log.info("render %s [%s] %.1fs from %.2fs", dest.name, aspect_ratio, duration, start)

    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=3600)
    if proc.returncode != 0:
        raise MediaError(f"FFmpeg failed: {(proc.stderr or '')[-800:]}")
    if ass_path and ass_path.exists():
        ass_path.unlink(missing_ok=True)

    return RenderResult(video=dest, srt=srt_path, thumbnail_from=min(3.0, duration / 3))


def _escape_filter_path(path: Path) -> str:
    """Escape a path for use inside an FFmpeg filter argument (Windows drive colons included)."""
    return (
        str(path)
        .replace("\\", "/")
        .replace("'", "\\\\'")
        .replace(":", "\\\\:")
        .replace(",", "\\\\,")
        .replace("[", "\\\\[")
        .replace("]", "\\\\]")
    )
