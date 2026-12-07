"""FFmpeg renderer supporting single/multi-segment cuts, multi-layout reframing,
OpenShorts-inspired active-word ASS captions, and hook text overlays.

Commands are ALWAYS built here from validated numbers/enums. AI output never reaches
the shell. Arguments are passed as a list (no shell=True), so user text cannot inject flags.
"""
from __future__ import annotations

import logging
import subprocess
from pathlib import Path

from app.config import CONFIG
from app.media.probe import MediaError
from app.rendering.cropper import SAFE_LAYOUTS, build_layout_graph, output_size
from app.rendering.subtitles import (
    SAFE_CAPTION_STYLES,
    clip_segments,
    clip_segments_multi,
    cues_from_custom_text,
    write_ass,
    write_srt,
)

log = logging.getLogger(__name__)

SAFE_STYLES = set(SAFE_CAPTION_STYLES)
SAFE_ASPECTS = {"9:16", "1:1", "16:9"}
MAX_EDIT_SEGMENTS = 12


class RenderResult:
    def __init__(self, video: Path, srt: Path, thumbnail_from: float, duration_seconds: float = 0.0) -> None:
        self.video = video
        self.srt = srt
        self.thumbnail_from = thumbnail_from
        self.duration_seconds = duration_seconds


def normalize_edit_segments(
    raw_segments: list[dict] | None,
    *,
    max_duration: float | None = None,
) -> list[dict]:
    """Validate optional multi-segment jump-cut list `[{start, end}, ...]`."""
    if not raw_segments or not isinstance(raw_segments, list):
        return []
    out: list[dict] = []
    for item in raw_segments[:MAX_EDIT_SEGMENTS]:
        if not isinstance(item, dict):
            continue
        try:
            s = max(0.0, float(item["start"]))
            e = float(item["end"])
        except (KeyError, TypeError, ValueError):
            continue
        if max_duration is not None:
            s = min(s, max(0.0, max_duration - 0.5))
            e = min(e, max_duration)
        if e - s < 0.5:
            continue
        out.append({"start": round(s, 3), "end": round(e, 3)})
    return out


def build_ffmpeg_command(
    *,
    source: Path,
    dest: Path,
    start: float,
    end: float,
    aspect_ratio: str,
    layout_mode: str = "crop",
    crop_bias: float = 0.5,
    ass_path: Path | None = None,
    edit_segments: list[dict] | None = None,
    has_audio: bool = True,
) -> tuple[list[str], float]:
    """Pure FFmpeg command builder so multi-layout and multi-segment graphs are unit-testable."""
    aspect_ratio = aspect_ratio if aspect_ratio in SAFE_ASPECTS else "9:16"
    mode = layout_mode if layout_mode in SAFE_LAYOUTS and layout_mode != "auto" else "crop"
    ass_filter = f"ass={_escape_filter_path(ass_path)}" if ass_path else None
    audio_filter = "loudnorm=I=-16:TP=-1.5:LRA=11"

    multi = normalize_edit_segments(edit_segments)
    if len(multi) >= 2:
        total_duration = round(sum(seg["end"] - seg["start"] for seg in multi), 3)
        if total_duration <= 1:
            raise MediaError("Combined clip duration is too short")
        if total_duration > 195:
            raise MediaError("Combined clip duration cannot exceed 195 seconds")

        parts: list[str] = []
        concat_inputs: list[str] = []
        for idx, seg in enumerate(multi):
            s, e = seg["start"], seg["end"]
            parts.append(f"[0:v]trim=start={s:.3f}:end={e:.3f},setpts=PTS-STARTPTS[v{idx}]")
            if has_audio:
                parts.append(f"[0:a]atrim=start={s:.3f}:end={e:.3f},asetpts=PTS-STARTPTS[a{idx}]")
                concat_inputs.append(f"[v{idx}][a{idx}]")
            else:
                concat_inputs.append(f"[v{idx}]")

        if has_audio:
            parts.append(f"{''.join(concat_inputs)}concat=n={len(multi)}:v=1:a=1[vcat][acat]")
            parts.append(f"[acat]{audio_filter}[aout]")
        else:
            parts.append(f"{''.join(concat_inputs)}concat=n={len(multi)}:v=1:a=0[vcat]")

        layout_expr, is_complex = build_layout_graph(
            input_label="[vcat]",
            output_label="[vout]",
            aspect_ratio=aspect_ratio,
            layout_mode=mode,
            crop_bias=crop_bias,
            ass_filter=ass_filter,
        )
        if is_complex:
            parts.append(layout_expr)
        else:
            parts.append(f"[vcat]{layout_expr}[vout]")

        cmd = [
            CONFIG.ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
            "-i", str(source),
            "-filter_complex", ";".join(parts),
            "-map", "[vout]",
        ]
        if has_audio:
            cmd.extend(["-map", "[aout]"])
        cmd.extend(_encode_args(has_audio=has_audio))
        cmd.append(str(dest))
        return cmd, total_duration

    if len(multi) == 1:
        start, end = multi[0]["start"], multi[0]["end"]

    start = max(0.0, float(start))
    end = float(end)
    duration = round(end - start, 3)
    if duration <= 1:
        raise MediaError("Requested clip duration is too short")

    layout_expr, is_complex = build_layout_graph(
        input_label="[0:v]",
        output_label="[vout]",
        aspect_ratio=aspect_ratio,
        layout_mode=mode,
        crop_bias=crop_bias,
        ass_filter=ass_filter,
    )

    cmd = [
        CONFIG.ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
        "-ss", f"{start:.3f}", "-i", str(source), "-t", f"{duration:.3f}",
    ]
    if is_complex:
        cmd.extend(["-filter_complex", layout_expr, "-map", "[vout]"])
        if has_audio:
            cmd.extend(["-map", "0:a?", "-af", audio_filter])
    else:
        cmd.extend(["-vf", layout_expr])
        if has_audio:
            cmd.extend(["-af", audio_filter])
    cmd.extend(_encode_args(has_audio=has_audio))
    cmd.append(str(dest))
    return cmd, duration


def _encode_args(*, has_audio: bool = True) -> list[str]:
    args = [
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
        "-profile:v", "high", "-pix_fmt", "yuv420p",
        "-r", "30",
    ]
    if has_audio:
        args.extend(["-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2"])
    else:
        args.append("-an")
    args.extend(["-movflags", "+faststart"])
    return args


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
    custom_caption_text: str | None = None,
    has_audio: bool = True,
) -> RenderResult:
    opts = style_options or {}
    crop_bias = float(opts.get("crop_bias", crop_bias) if opts.get("crop_bias") is not None else crop_bias)
    aspect_ratio = aspect_ratio if aspect_ratio in SAFE_ASPECTS else "9:16"
    caption_style = caption_style if caption_style in SAFE_STYLES else "bold_keyword"
    layout_mode = str(opts.get("layout_mode") or "crop").strip().lower()
    if layout_mode == "auto" or layout_mode not in SAFE_LAYOUTS:
        layout_mode = "crop"
    hook_text = (opts.get("hook_text") or "").strip() or None
    hook_duration = float(opts.get("hook_duration") or 3.5)
    edit_segments = normalize_edit_segments(opts.get("edit_segments"))

    width, height = output_size(aspect_ratio)
    srt_path = dest.with_suffix(".srt")

    if len(edit_segments) >= 2:
        expected_dur = sum(s["end"] - s["start"] for s in edit_segments)
        base_cues = clip_segments_multi(segments, edit_segments) if segments else []
    elif len(edit_segments) == 1:
        expected_dur = edit_segments[0]["end"] - edit_segments[0]["start"]
        base_cues = clip_segments(segments, edit_segments[0]["start"], edit_segments[0]["end"]) if segments else []
    else:
        expected_dur = max(0.0, float(end) - float(start))
        base_cues = clip_segments(segments, max(0.0, float(start)), float(end)) if segments else []

    if custom_caption_text and custom_caption_text.strip():
        cues = cues_from_custom_text(custom_caption_text.strip(), expected_dur)
    else:
        cues = base_cues

    ass_path: Path | None = None
    # Burn ASS when captions are enabled with cues OR when a hook text overlay is requested
    need_ass = (captions and bool(cues)) or bool(hook_text)
    if captions and cues:
        write_srt(cues, srt_path)
    else:
        srt_path.write_text("", encoding="utf-8")

    if need_ass:
        ass_path = write_ass(
            cues if captions else [],
            dest.with_suffix(".ass"),
            caption_style,
            width=width,
            height=height,
            font=opts.get("font"),
            font_size=opts.get("font_size"),
            text_color=opts.get("text_color"),
            highlight_color=opts.get("highlight_color"),
            background=bool(opts.get("background")),
            position=opts.get("position") or ("middle" if layout_mode == "split" else "bottom"),
            hook_text=hook_text,
            hook_duration=hook_duration,
        )

    cmd, duration = build_ffmpeg_command(
        source=source,
        dest=dest,
        start=start,
        end=end,
        aspect_ratio=aspect_ratio,
        layout_mode=layout_mode,
        crop_bias=crop_bias,
        ass_path=ass_path,
        edit_segments=edit_segments,
        has_audio=has_audio,
    )

    dest.parent.mkdir(parents=True, exist_ok=True)
    log.info(
        "render %s [%s layout=%s style=%s segs=%d] %.1fs from %.2fs",
        dest.name,
        aspect_ratio,
        layout_mode,
        caption_style,
        max(1, len(edit_segments)),
        duration,
        start,
    )

    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=3600)
    if proc.returncode != 0:
        raise MediaError(f"FFmpeg failed: {(proc.stderr or '')[-800:]}")
    if ass_path and ass_path.exists():
        ass_path.unlink(missing_ok=True)

    return RenderResult(
        video=dest,
        srt=srt_path,
        thumbnail_from=min(3.0, duration / 3),
        duration_seconds=duration,
    )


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
