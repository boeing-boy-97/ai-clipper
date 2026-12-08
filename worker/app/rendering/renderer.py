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
from app.rendering.cropper import (
    SAFE_LAYOUTS,
    SAFE_SPEAKER_CORNERS,
    build_layout_graph,
    output_size,
    write_layout_sidecar,
)
from app.rendering.effects import (
    SAFE_COLOR_GRADES,
    SAFE_WATERMARK_POSITIONS,
    audio_master_filter,
    clamp_subtitle_trim,
)
from app.rendering.edit_builder import build_edl_filter
from app.rendering.encoder import video_encode_args
from app.rendering.hook_placement import choose_margin_v
from app.rendering.punch_in import (
    build_punch_in_filter,
    clamp_zoom,
    extract_audio_beats,
    extract_transcript_beats,
)
from app.rendering.silence_cutter import detect_speech_keep_segments, snap_segments
from app.rendering.subtitles import (
    SAFE_CAPTION_STYLES,
    clip_segments,
    clip_segments_multi,
    cues_from_custom_text,
    write_ass,
    write_srt,
    write_vtt,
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
    speaker_corner: str = "bottom_right",
    source_subtitle_trim: float = 0.0,
    color_grade: str | None = None,
    fade_edges: bool = False,
    punch_in_beats: list[float] | None = None,
    punch_in_zoom: float = 1.12,
    audio_normalize: bool = True,
    target_lufs: float = -16.0,
    edit_effects: list[dict] | None = None,
    panel_centers: list[float] | None = None,
) -> tuple[list[str], float]:
    """Pure FFmpeg command builder so multi-layout, punch-in, effects & multi-segment graphs are unit-testable."""
    aspect_ratio = aspect_ratio if aspect_ratio in SAFE_ASPECTS else "9:16"
    mode = layout_mode if layout_mode in SAFE_LAYOUTS and layout_mode != "auto" else "crop"
    corner = speaker_corner if speaker_corner in SAFE_SPEAKER_CORNERS else "bottom_right"
    grade = (color_grade or "none").strip().lower()
    if grade not in SAFE_COLOR_GRADES:
        grade = "none"
    sub_trim = clamp_subtitle_trim(source_subtitle_trim)
    ass_filter = f"ass={_escape_filter_path(ass_path)}" if ass_path else None
    w, h = output_size(aspect_ratio)
    p_filter = (
        build_punch_in_filter(
            width=w,
            height=h,
            beats=punch_in_beats,
            max_zoom=clamp_zoom(punch_in_zoom),
            crop_bias=crop_bias,
        )
        if mode == "crop" and punch_in_beats
        else None
    )

    multi = normalize_edit_segments(edit_segments)
    if len(multi) >= 2:
        total_duration = round(sum(seg["end"] - seg["start"] for seg in multi), 3)
        if total_duration <= 1:
            raise MediaError("Combined clip duration is too short")
        if total_duration > 195:
            raise MediaError("Combined clip duration cannot exceed 195 seconds")

        audio_filter = audio_master_filter(
            normalize=audio_normalize,
            target_lufs=target_lufs,
            fade_edges=fade_edges,
            duration_seconds=total_duration,
        )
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
            if audio_filter:
                parts.append(f"[acat]{audio_filter}[aout]")
            else:
                parts.append("[acat]anull[aout]")
        else:
            parts.append(f"{''.join(concat_inputs)}concat=n={len(multi)}:v=1:a=0[vcat]")

        edl_vf, _ = build_edl_filter(edit_effects, duration=total_duration, width=w, height=h)
        layout_expr, is_complex = build_layout_graph(
            input_label="[vcat]",
            output_label="[vout]",
            aspect_ratio=aspect_ratio,
            layout_mode=mode,
            crop_bias=crop_bias,
            ass_filter=ass_filter,
            speaker_corner=corner,
            source_subtitle_trim=sub_trim,
            color_grade=grade,
            fade_edges=fade_edges,
            duration_seconds=total_duration,
            punch_in_filter=p_filter,
            edl_filter=edl_vf,
            panel_centers=panel_centers,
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

    audio_filter = audio_master_filter(
        normalize=audio_normalize,
        target_lufs=target_lufs,
        fade_edges=fade_edges,
        duration_seconds=duration,
    )
    edl_vf, _ = build_edl_filter(edit_effects, duration=duration, width=w, height=h)
    layout_expr, is_complex = build_layout_graph(
        input_label="[0:v]",
        output_label="[vout]",
        aspect_ratio=aspect_ratio,
        layout_mode=mode,
        crop_bias=crop_bias,
        ass_filter=ass_filter,
        speaker_corner=corner,
        source_subtitle_trim=sub_trim,
        color_grade=grade,
        fade_edges=fade_edges,
        duration_seconds=duration,
        punch_in_filter=p_filter,
        edl_filter=edl_vf,
        panel_centers=panel_centers,
    )

    cmd = [
        CONFIG.ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
        "-ss", f"{start:.3f}", "-i", str(source), "-t", f"{duration:.3f}",
    ]
    if is_complex:
        cmd.extend(["-filter_complex", layout_expr, "-map", "[vout]"])
        if has_audio:
            cmd.extend(["-map", "0:a?"])
            if audio_filter:
                cmd.extend(["-af", audio_filter])
    else:
        cmd.extend(["-vf", layout_expr])
        if has_audio and audio_filter:
            cmd.extend(["-af", audio_filter])
    cmd.extend(_encode_args(has_audio=has_audio))
    cmd.append(str(dest))
    return cmd, duration


def _encode_args(*, has_audio: bool = True) -> list[str]:
    args = video_encode_args(
        getattr(CONFIG, "ffmpeg_encoder", "x264"),
        ffmpeg_bin=CONFIG.ffmpeg,
    )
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
    speaker_corner = str(opts.get("speaker_corner") or "bottom_right").strip().lower()
    color_grade = str(opts.get("color_grade") or "none").strip().lower()
    fade_edges = bool(opts.get("fade_edges", False))
    source_subtitle_trim = clamp_subtitle_trim(opts.get("source_subtitle_trim")) if captions else 0.0
    audio_normalize = bool(opts.get("audio_normalize", True))
    target_lufs = float(opts.get("target_lufs") or -16.0)
    watermark_text = (opts.get("watermark_text") or "").strip()[:48] or None
    watermark_pos = str(opts.get("watermark_position") or "top_right").strip().lower()
    if watermark_pos not in SAFE_WATERMARK_POSITIONS:
        watermark_pos = "top_right"
    punch_in_enabled = bool(opts.get("punch_in", False))
    punch_in_zoom = clamp_zoom(opts.get("punch_in_zoom"))
    remove_silences = bool(opts.get("remove_silences", False))
    edit_effects = opts.get("edit_effects") if isinstance(opts.get("edit_effects"), list) else None
    panel_centers = opts.get("panel_centers") if isinstance(opts.get("panel_centers"), list) else None

    # Pro Mode dead-air removal: only run when user hasn't supplied explicit manual edit_segments
    if remove_silences and not edit_segments and has_audio:
        detected_keep = detect_speech_keep_segments(
            source,
            clip_start=max(0.0, float(start)),
            clip_end=float(end),
            threshold_db=float(opts.get("silence_threshold_db") or -35.0),
            min_silence_duration=float(opts.get("min_silence_duration") or 0.65),
            ffmpeg_bin=CONFIG.ffmpeg,
        )
        if len(detected_keep) >= 2:
            clip_words = [
                w
                for s in (segments or [])
                for w in (s.get("words") or [])
                if isinstance(w, dict) and "start" in w and "end" in w
            ]
            if clip_words:
                detected_keep = snap_segments(detected_keep, clip_words)
            if len(detected_keep) >= 2:
                edit_segments = normalize_edit_segments(detected_keep)

    width, height = output_size(aspect_ratio)
    srt_path = dest.with_suffix(".srt")
    vtt_path = dest.with_suffix(".vtt")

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
    # Burn ASS when captions are enabled with cues, hook text is set, or a watermark tag is requested
    need_ass = (captions and bool(cues)) or bool(hook_text) or bool(watermark_text)
    if captions and cues:
        write_srt(cues, srt_path)
        write_vtt(cues, vtt_path)
    else:
        srt_path.write_text("", encoding="utf-8")

    if need_ass:
        # Place captions right on the horizontal seam for split, screencast & panel layouts by default
        is_seam_layout = layout_mode in {"split", "screencast", "panel"}
        default_pos = "seam" if is_seam_layout else "bottom"
        chosen_pos = opts.get("position")
        if not chosen_pos or (chosen_pos == "bottom" and is_seam_layout and not opts.get("position_explicit")):
            chosen_pos = default_pos
        hook_mv = (
            choose_margin_v(height, layout_mode=layout_mode, has_captions=bool(captions and cues))
            if hook_text
            else None
        )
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
            position=chosen_pos,
            hook_text=hook_text,
            hook_duration=hook_duration,
            hook_margin_v_override=hook_mv,
            watermark_text=watermark_text,
            watermark_position=watermark_pos,
            clip_duration=expected_dur,
        )

    punch_beats: list[float] = []
    if punch_in_enabled and layout_mode == "crop":
        punch_beats = extract_transcript_beats(cues, expected_dur)
        if not punch_beats and has_audio and len(edit_segments) < 2:
            punch_beats = extract_audio_beats(
                source, max(0.0, float(start)), expected_dur, ffmpeg_bin=CONFIG.ffmpeg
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
        speaker_corner=speaker_corner,
        source_subtitle_trim=source_subtitle_trim,
        color_grade=color_grade,
        fade_edges=fade_edges,
        punch_in_beats=punch_beats,
        punch_in_zoom=punch_in_zoom,
        audio_normalize=audio_normalize,
        target_lufs=target_lufs,
        edit_effects=edit_effects,
        panel_centers=panel_centers,
    )

    dest.parent.mkdir(parents=True, exist_ok=True)
    log.info(
        "render %s [%s layout=%s style=%s grade=%s punch=%d segs=%d] %.1fs from %.2fs",
        dest.name,
        aspect_ratio,
        layout_mode,
        caption_style,
        color_grade,
        len(punch_beats),
        max(1, len(edit_segments)),
        duration,
        start,
    )

    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=3600)
    if proc.returncode != 0:
        raise MediaError(f"FFmpeg failed: {(proc.stderr or '')[-800:]}")
    if ass_path and ass_path.exists():
        ass_path.unlink(missing_ok=True)
    write_layout_sidecar(dest, layout_mode, duration, subtitle_trim=source_subtitle_trim)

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
