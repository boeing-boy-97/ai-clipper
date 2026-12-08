"""End-to-end processing. One entry point per job kind; every stage idempotent."""
from __future__ import annotations

import json
import logging
import time
from pathlib import Path

from app.ai.clip_planner import filter_segments_by_range, is_speech_sparse
from app.ai.heatmap_signals import boost_candidates_with_heatmap
from app.ai.metadata_generator import generate_metadata
from app.ai.moment_detector import detect_moments
from app.config import CONFIG
from app.database.credentials import resolve_user_ai_config
from app.database.repository import repository
from app.ingestion.media_validator import validate_landed_file
from app.ingestion.r2_downloader import download_source
from app.ingestion.google_drive_importer import ImportError_ as DriveImportError, download_google_drive
from app.ingestion.youtube_importer import ImportError_, download_youtube
from app.media.audio_extractor import extract_audio
from app.media.camera_inset import detect_speaker_corner
from app.media.probe import MediaError, probe
from app.media.scene_detector import detect_scenes
from app.media.subject_tracker import analyze_framing, resolve_layout
from app.media.thumbnail import make_best_thumbnail, make_thumbnail as _default_make_thumbnail
make_thumbnail = _default_make_thumbnail
from app.notifications.notifier import job_completed, job_failed, job_retrying
from app.pipeline import checkpoints
from app.pipeline.state_manager import JobTimeoutError, StageCancelled, StateManager
from app.rendering.cropper import SAFE_LAYOUTS
from app.rendering.output_validator import validate_output
from app.rendering.renderer import normalize_edit_segments, render_clip
from app.scoring.candidate_validator import validate as validate_candidates
from app.scoring.clip_scorer import heuristic_candidates, select_best, silent_video_candidates
from app.storage.cleanup import Workspace
from app.storage.r2_client import StorageError, storage
from app.transcription.client import TranscriptionError
from app.transcription.transcriber import transcribe_audio

log = logging.getLogger(__name__)

DEFAULT_SETTINGS = {
    "clip_count": 5, "min_duration": 30, "max_duration": 60, "aspect_ratio": "9:16",
    "captions": True, "caption_style": "bold_keyword", "language": "auto",
    "content_type": "podcast", "keywords": [],
    # caption styling + framing (all clamped in render_options)
    "caption_font": None, "caption_size": None, "caption_color": None,
    "caption_background": False, "keyword_highlight_color": None,
    "caption_position": "bottom", "crop_bias": 0.5,
}

SAFE_POSITIONS = {"bottom", "middle", "top", "seam"}


def render_options(settings: dict) -> dict:
    """Validate every visual option once, here, so the renderer can trust its inputs."""
    size = settings.get("caption_size")
    try:
        size = int(size) if size is not None else None
    except (TypeError, ValueError):
        size = None
    if size is not None:
        size = max(28, min(120, size))
    try:
        bias = float(settings.get("crop_bias", 0.5))
    except (TypeError, ValueError):
        bias = 0.5
    opts: dict = {
        "font": settings.get("caption_font"),
        "font_size": size,
        "text_color": settings.get("caption_color"),
        "highlight_color": settings.get("keyword_highlight_color"),
        "background": bool(settings.get("caption_background")),
        "position": settings.get("caption_position") if settings.get("caption_position") in SAFE_POSITIONS else "bottom",
        "crop_bias": max(0.0, min(1.0, bias)),
    }
    if settings.get("layout_mode") is not None:
        raw_layout = str(settings.get("layout_mode") or "crop").strip().lower()
        opts["layout_mode"] = raw_layout if raw_layout in SAFE_LAYOUTS else "crop"
    if settings.get("hook_text") is not None:
        hook_clean = " ".join(str(settings.get("hook_text") or "").split()).strip()[:120]
        if hook_clean:
            opts["hook_text"] = hook_clean
    if settings.get("hook_duration") is not None:
        try:
            opts["hook_duration"] = max(1.0, min(10.0, float(settings["hook_duration"])))
        except (TypeError, ValueError):
            opts["hook_duration"] = 3.5
    if settings.get("auto_reframe") is not None:
        opts["auto_reframe"] = bool(settings.get("auto_reframe"))
    if settings.get("edit_segments") is not None:
        norm = normalize_edit_segments(settings.get("edit_segments"))
        if norm:
            opts["edit_segments"] = norm
    if settings.get("speaker_corner") is not None:
        opts["speaker_corner"] = str(settings.get("speaker_corner") or "bottom_right").strip().lower()
    if settings.get("punch_in") is not None:
        opts["punch_in"] = bool(settings.get("punch_in"))
    if settings.get("punch_in_zoom") is not None:
        try:
            opts["punch_in_zoom"] = max(1.03, min(1.22, float(settings["punch_in_zoom"])))
        except (TypeError, ValueError):
            opts["punch_in_zoom"] = 1.12
    if settings.get("color_grade") is not None:
        opts["color_grade"] = str(settings.get("color_grade") or "none").strip().lower()
    if settings.get("fade_edges") is not None:
        opts["fade_edges"] = bool(settings.get("fade_edges"))
    if settings.get("source_subtitle_trim") is not None:
        try:
            opts["source_subtitle_trim"] = max(0.0, min(0.25, float(settings["source_subtitle_trim"])))
        except (TypeError, ValueError):
            opts["source_subtitle_trim"] = 0.0
    if settings.get("audio_normalize") is not None:
        opts["audio_normalize"] = bool(settings.get("audio_normalize"))
    if settings.get("target_lufs") is not None:
        try:
            opts["target_lufs"] = max(-24.0, min(-10.0, float(settings["target_lufs"])))
        except (TypeError, ValueError):
            opts["target_lufs"] = -16.0
    if settings.get("watermark_text") is not None:
        wm = " ".join(str(settings.get("watermark_text") or "").split()).strip()[:48]
        if wm:
            opts["watermark_text"] = wm
    if settings.get("watermark_position") is not None:
        opts["watermark_position"] = str(settings.get("watermark_position") or "top_right").strip().lower()
    if settings.get("remove_silences") is not None:
        opts["remove_silences"] = bool(settings.get("remove_silences"))
    if settings.get("silence_threshold_db") is not None:
        try:
            opts["silence_threshold_db"] = max(-60.0, min(-15.0, float(settings["silence_threshold_db"])))
        except (TypeError, ValueError):
            opts["silence_threshold_db"] = -35.0
    if settings.get("min_silence_duration") is not None:
        try:
            opts["min_silence_duration"] = max(0.25, min(3.0, float(settings["min_silence_duration"])))
        except (TypeError, ValueError):
            opts["min_silence_duration"] = 0.65
    if isinstance(settings.get("edit_effects"), list) and settings["edit_effects"]:
        opts["edit_effects"] = settings["edit_effects"][:8]
    return opts


def settings_for(job: dict, project: dict) -> dict:
    merged = {**DEFAULT_SETTINGS, **(project.get("settings") or {}), **((job.get("payload") or {}).get("settings") or {})}
    merged["clip_count"] = max(1, min(10, int(merged["clip_count"])))
    merged["min_duration"] = max(10, float(merged["min_duration"]))
    merged["max_duration"] = min(180, float(merged["max_duration"]))
    if merged["aspect_ratio"] not in {"9:16", "1:1", "16:9"}:
        merged["aspect_ratio"] = "9:16"
    return merged


# ─────────────────────────────────────────────────────────────────
# PROCESS (full pipeline)
# ─────────────────────────────────────────────────────────────────
def _resume_point(job: dict) -> str | None:
    """Furthest durable checkpoint for this job, from the job row or its workflow run."""
    run = None
    if job.get("workflow_run_id"):
        rows = repository.select("ac_workflow_runs", {"id": f"eq.{job['workflow_run_id']}", "limit": "1"})
        run = rows[0] if rows else None
    return checkpoints.current(job, run)


def _resume_transcript(job: dict):
    """Reuse a transcript this job already produced instead of paying for another one."""
    rows = repository.select("ac_transcripts", {
        "job_id": f"eq.{job['id']}", "project_id": f"eq.{job['project_id']}",
        "order": "created_at.desc", "limit": "1",
    })
    if not rows:
        return None, None, None
    transcript = rows[0]
    segs = repository.select("ac_transcript_segments", {
        "transcript_id": f"eq.{transcript['id']}", "order": "idx.asc", "limit": "20000",
    })
    if not segs:
        return None, None, None
    segments = [
        {
            "idx": r["idx"],
            "start": float(r["start_seconds"]),
            "end": float(r["end_seconds"]),
            "text": r["text"],
            **({"words": r["words"]} if r.get("words") else {}),
        }
        for r in segs
    ]
    return transcript["id"], segments, {
        "language": transcript.get("language"),
        "full_text": transcript.get("full_text") or "",
        "word_count": transcript.get("word_count") or 0,
        "model": transcript.get("model"),
    }


def run_process_job(job: dict) -> dict:
    job_id = job["id"]
    project = repository.get_project(job["project_id"])
    if not project:
        raise MediaError("Project no longer exists")
    settings = settings_for(job, project)
    state = StateManager(job)
    started = time.time()
    ai_cfg = resolve_user_ai_config(job["user_id"])
    counters = {"ai_in": 0, "ai_out": 0, "render_seconds": 0.0, "clips": 0}
    resume_from = _resume_point(job)
    if resume_from:
        log.info("job %s resuming from checkpoint %s", job_id, resume_from)

    def mark(name: str) -> None:
        checkpoints.save(job_id=job_id, workflow_run_id=job.get("workflow_run_id"), checkpoint=name)

    with Workspace(CONFIG.temp_root, job_id) as ws:
        # 1 ── validate + import
        state.stage("validating", "Checking source and permissions")
        source = repository.get_source(job.get("source_id") or "")
        if not source:
            raise MediaError("Media source not found")
        if source.get("provider") in {"youtube", "drive"} and source.get("authorization_status") != "verified":
            raise MediaError(
                "Media source rights confirmation is required before downloading external video."
            )

        state.stage("importing", "Importing original media")
        if source["provider"] == "youtube":
            if not source.get("object_key"):
                repository.update_source(job["source_id"], {"import_status": "importing", "error_message": None})
                local = download_youtube(
                    source["external_file_id"], ws.path("input"),
                    on_progress=lambda f: state.intra("importing", f, f"Downloading from YouTube {int(f * 100)}%"),
                )
            else:
                local = download_source(source["object_key"], ws.path("input", "source.mp4"))
        elif source["provider"] == "drive":
            repository.update_source(job["source_id"], {"import_status": "importing", "error_message": None})
            local = download_google_drive(
                source["external_file_id"], ws.path("input"), job["user_id"],
                on_progress=lambda f: state.intra("importing", f, f"Downloading from Google Drive {int(f * 100)}%"),
            )
        else:
            if not source.get("object_key"):
                raise MediaError("Uploaded media file is missing from storage")
            local = download_source(source["object_key"], ws.path("input", "source.mp4"))

        state.stage("inspecting", "Inspecting video stream and audio")
        info = validate_landed_file(local)
        repository.update_source(job["source_id"], {
            "duration_seconds": info["duration_seconds"], "width": info["width"],
            "height": info["height"], "frame_rate": info["frame_rate"],
            "video_codec": info["video_codec"], "audio_codec": info["audio_codec"],
            "has_audio": info["has_audio"], "size_bytes": info["size_bytes"],
            "import_status": "ready", "authorization_status": "verified", "error_message": None,
        })
        state.intra("inspecting", 1.0, f"Video OK — {info['duration_seconds'] / 60:.1f} min, {info['width']}x{info['height']}")
        mark("MEDIA_INSPECTED")

        # 2 ── audio  +  3 ── transcribe
        # Resume path: transcription is the most expensive stage, so if this job already
        # produced a transcript we reuse it rather than paying for it twice.
        transcript_id, segments, cached = None, None, None
        if checkpoints.reached(resume_from, "TRANSCRIPTION_COMPLETED"):
            transcript_id, segments, cached = _resume_transcript(job)
            if transcript_id:
                state.stage("transcribing", f"Reusing stored transcript ({cached['word_count']} words)")
                log.info("job %s resumed with existing transcript %s", job_id, transcript_id)

        if not transcript_id:
            state.stage("extracting_audio", "Extracting audio track")
            audio = extract_audio(local, ws.path("audio", "audio.mp3"))
            mark("AUDIO_EXTRACTED")

            state.stage("transcribing", "Transcribing speech")
            yt_vid = source.get("external_file_id") if source.get("provider") == "youtube" else None
            fresh = transcribe_audio(
                audio, ws.root, language=settings["language"],
                on_chunk=lambda done, total: state.intra("transcribing", done / total, f"Transcribed chunk {done}/{total}"),
                provider=ai_cfg["transcriber"],
                api_key=ai_cfg["transcription_key"] or None,
                model=ai_cfg["transcription_model"],
                youtube_video_id=yt_vid,
            )
            if not fresh["segments"] and not CONFIG.allow_silent_video_clips:
                raise MediaError("No speech detected in this video")

            transcript_id = repository.save_transcript(
                {
                    "project_id": job["project_id"], "source_id": job["source_id"], "user_id": job["user_id"],
                    "job_id": job_id, "language": fresh["language"],
                    "model": fresh.get("model"), "full_text": fresh["full_text"][:60000],
                    "word_count": fresh["word_count"], "status": "ready",
                },
                [
                    {
                        "idx": s["idx"],
                        "start_seconds": s["start"],
                        "end_seconds": s["end"],
                        "text": s["text"][:2000],
                        "words": s.get("words") or None,
                    }
                    for s in fresh["segments"]
                ],
            )
            (ws.path("transcript", "transcript.json")).write_text(
                json.dumps(fresh, ensure_ascii=False, indent=2), encoding="utf-8"
            )
            segments = fresh["segments"]
            cached = {
                "language": fresh["language"], "full_text": fresh["full_text"],
                "word_count": fresh["word_count"], "model": fresh.get("model"),
            }
            state.stage("transcribing", f"Transcript ready ({fresh['word_count']} words)")
            mark("TRANSCRIPTION_COMPLETED")

        transcript = {"segments": segments, **cached}

        # 4 ── AI moment detection (explicitly labeled heuristic fallback when enabled)
        state.stage("detecting_moments", "AI is finding the best moments")
        duration = info["duration_seconds"]
        raw: list[dict] = []
        selection_source = "ai"
        ai_error: Exception | None = None
        try:
            raw = detect_moments(
                segments=transcript["segments"], duration=duration, settings=settings,
                on_progress=lambda d, t: state.intra("detecting_moments", d / t, f"Analysing section {d}/{t}"),
                api_key=ai_cfg["gemini_key"] or None,
                model=ai_cfg["analysis_model"],
            )
        except Exception as exc:  # noqa: BLE001 - handled below per ALLOW_HEURISTIC_FALLBACK
            ai_error = exc
            log.warning("AI analysis unavailable (%s)", exc)
        if not raw:
            if CONFIG.analyze_provider != "heuristic" and not CONFIG.allow_heuristic_fallback:
                reason = f": {ai_error}" if ai_error else " (returned no candidates)"
                raise AIErrorAlias(
                    f"Gemini moment detection failed{reason} and ALLOW_HEURISTIC_FALLBACK=false",
                    retryable=bool(getattr(ai_error, "retryable", False)),
                )
            selection_source = "heuristic_fallback"
            log.warning(
                "using deterministic heuristic_fallback moment scorer job_id=%s (ai_error=%s)",
                job_id,
                ai_error,
            )
            state.intra("detecting_moments", 0.9, "AI unavailable — using fallback moment scorer")
            scoped = filter_segments_by_range(
                transcript["segments"], settings.get("source_start"), settings.get("source_end")
            )
            raw = heuristic_candidates(
                scoped, min_d=settings["min_duration"],
                max_d=settings["max_duration"], wanted=settings["clip_count"] * 3,
            )

        # 5 ── scene boundaries + sparse-speech visual fallback + YouTube heatmap boost + select
        state.stage("scoring", "Scoring and ranking candidate clips")
        scenes: list[float] = []
        if settings.get("scene_detection", True):
            try:
                scenes = detect_scenes(local, max_duration=min(duration, 3600.0))
            except Exception as exc:  # noqa: BLE001 — optional polish, never fail job
                log.warning("scene detection error ignored: %s", exc)
        if not raw and CONFIG.allow_silent_video_clips and is_speech_sparse(transcript["segments"], duration):
            selection_source = "visual_sparse_fallback"
            log.info("speech-sparse video detected (job_id=%s); picking scene-aligned visual clips", job_id)
            raw = silent_video_candidates(
                duration=duration,
                min_d=settings["min_duration"],
                max_d=settings["max_duration"],
                wanted=settings["clip_count"] * 2,
                scenes=scenes,
                source_start=settings.get("source_start"),
                source_end=settings.get("source_end"),
            )
        valid, rejected = validate_candidates(
            raw, segments=transcript["segments"], duration=duration,
            min_duration=settings["min_duration"], max_duration=settings["max_duration"],
            scenes=scenes,
            allow_sparse_speech=(selection_source == "visual_sparse_fallback"),
        )
        heatmap_file = local.parent / "source.heatmap.json"
        if heatmap_file.is_file():
            try:
                hm_data = json.loads(heatmap_file.read_text(encoding="utf-8"))
                valid = boost_candidates_with_heatmap(valid, hm_data)
            except Exception as exc:  # noqa: BLE001 — optional free heatmap boost
                log.debug("heatmap boost skipped: %s", exc)
        chosen = select_best(valid, wanted=settings["clip_count"])
        if not chosen:
            raise MediaError("No clip-worthy moments were found. Try a longer video or different settings.")

        candidate_rows = repository.replace_candidates(job["project_id"], [
            {
                "project_id": job["project_id"], "job_id": job_id, "user_id": job["user_id"],
                "start_seconds": c["start"], "end_seconds": c["end"],
                "hook": (c.get("hook") or "")[:200], "title": (c.get("title") or c.get("hook") or "Clip")[:160],
                "reason": (c.get("reason") or "")[:1000], "category": c.get("category"),
                "transcript_excerpt": (c.get("transcript_excerpt") or "")[:1200],
                "scores": {**(c.get("scores") or {}), "selection_source": selection_source},
                "score": c.get("score", 0), "selected": True,
            }
            for c in chosen
        ])
        log.info("selected %d of %d valid candidates", len(chosen), len(valid))
        mark("CANDIDATES_SELECTED")

        # 6 ── optional 12-frame vision layout & burned-subtitle band detection + render
        state.stage("rendering", "Rendering vertical clips")
        style_options = render_options(settings)
        raw_proj_settings = project.get("settings") if isinstance(project.get("settings"), dict) else {}
        raw_job_settings = (
            (job.get("payload") or {}).get("settings")
            if isinstance((job.get("payload") or {}).get("settings"), dict)
            else {}
        )
        if raw_proj_settings.get("caption_position") or raw_job_settings.get("caption_position"):
            style_options["position_explicit"] = True
        vision_layout: dict | None = None
        auto_subtitle_trim = 0.0
        want_vision = (
            ai_cfg.get("gemini_key")
            and settings["aspect_ratio"] == "9:16"
            and info.get("width", 0) > info.get("height", 0)
            and (
                (CONFIG.vision_layout_picker and (style_options.get("layout_mode") in {None, "auto"}))
                or (CONFIG.subtitle_band_check and bool(settings.get("captions", True)) and not style_options.get("source_subtitle_trim"))
            )
        )
        if want_vision:
            try:
                from app.ai.vision_analyzer import (
                    detect_burned_subtitle_band,
                    pick_source_layout,
                    sample_frames_b64,
                )
                frames = sample_frames_b64(local, duration, count=12, width=1024)
                if frames:
                    if CONFIG.vision_layout_picker and style_options.get("layout_mode") in {None, "auto"}:
                        vision_layout = pick_source_layout(
                            frames, api_key=ai_cfg["gemini_key"], model=ai_cfg["analysis_model"]
                        )
                    if CONFIG.subtitle_band_check and bool(settings.get("captions", True)) and not style_options.get("source_subtitle_trim"):
                        auto_subtitle_trim = detect_burned_subtitle_band(
                            frames, api_key=ai_cfg["gemini_key"], model=ai_cfg["analysis_model"]
                        )
            except Exception as exc:  # noqa: BLE001 — optional vision pass must never fail rendering
                log.warning("vision pre-pass skipped: %s", exc)

        rendered: list[dict] = []
        for i, (cand, row) in enumerate(zip(chosen, candidate_rows)):
            state.clips(i, len(chosen), f"Rendering clip {i + 1} of {len(chosen)}")
            t0 = time.time()
            out_video = ws.path("clips", f"clip-{i + 1:03d}.mp4")
            clip_row = {
                "project_id": job["project_id"], "candidate_id": row["id"], "job_id": job_id,
                "user_id": job["user_id"], "title": (cand.get("title") or cand.get("hook") or f"Clip {i + 1}")[:160],
                "caption_text": (cand.get("transcript_excerpt") or "")[:5000],
                "start_seconds": cand["start"], "end_seconds": cand["end"],
                "duration_seconds": round(cand["end"] - cand["start"], 2),
                "aspect_ratio": settings["aspect_ratio"], "caption_style": settings["caption_style"],
                "score": cand.get("score", 0), "status": "rendering",
            }
            stored = repository.upsert_clip(clip_row)
            try:
                clip_opts = dict(style_options)
                if auto_subtitle_trim > 0 and not clip_opts.get("source_subtitle_trim"):
                    clip_opts["source_subtitle_trim"] = auto_subtitle_trim
                req_layout = clip_opts.get("layout_mode") or "crop"
                if req_layout == "auto" and vision_layout:
                    clip_opts["layout_mode"] = vision_layout["layout"]
                    if vision_layout["layout"] == "screencast" and not clip_opts.get("speaker_corner"):
                        clip_opts["speaker_corner"] = vision_layout.get("speaker_corner", "bottom_right")
                elif req_layout == "auto" or clip_opts.get("auto_reframe"):
                    framing = analyze_framing(
                        local, cand["start"], cand["end"],
                        fallback_bias=float(clip_opts.get("crop_bias", 0.5)),
                    )
                    resolved_layout, resolved_bias = resolve_layout(
                        req_layout, aspect_ratio=settings["aspect_ratio"], framing=framing,
                    )
                    clip_opts["layout_mode"] = resolved_layout
                    clip_opts["crop_bias"] = resolved_bias
                # Optional 3-frame hook grounding for screencast / blur_bg clips
                if (
                    CONFIG.hook_grounding_enabled
                    and ai_cfg.get("gemini_key")
                    and clip_opts.get("layout_mode") in {"screencast", "blur_bg"}
                ):
                    try:
                        from app.ai.vision_analyzer import ground_hook_from_frames, sample_frames_b64
                        c_frames = sample_frames_b64(
                            local, duration, start=cand["start"], end=cand["end"], count=3, width=1024
                        )
                        grounded = ground_hook_from_frames(
                            c_frames,
                            transcript_excerpt=str(cand.get("transcript_excerpt") or ""),
                            current_hook=str(cand.get("hook") or ""),
                            current_title=str(cand.get("title") or ""),
                            api_key=ai_cfg["gemini_key"],
                            model=ai_cfg["analysis_model"],
                        )
                        if grounded:
                            cand = {**cand, "hook": grounded["hook"], "title": grounded["title"]}
                    except Exception as exc:  # noqa: BLE001 — never fail clip on hook grounding
                        log.debug("hook grounding skipped: %s", exc)
                if clip_opts.get("layout_mode") == "screencast" and clip_opts.get("speaker_corner") in {None, "auto"}:
                    clip_opts["speaker_corner"] = detect_speaker_corner(local, cand["start"], cand["end"])
                # Optionally show AI-detected hook overlay when explicitly enabled
                if settings.get("hook_overlay") and not clip_opts.get("hook_text") and cand.get("hook"):
                    clip_opts["hook_text"] = str(cand["hook"])[:120]

                result = render_clip(
                    source=local, dest=out_video, start=cand["start"], end=cand["end"],
                    aspect_ratio=settings["aspect_ratio"], caption_style=settings["caption_style"],
                    segments=transcript["segments"], captions=bool(settings["captions"]),
                    style_options=clip_opts,
                    has_audio=bool(info.get("has_audio", True)),
                )
                from app.rendering.cropper import output_size
                w, h = output_size(settings["aspect_ratio"])
                actual_dur = getattr(result, "duration_seconds", None) or (cand["end"] - cand["start"])
                meta = validate_output(
                    result.video, expected_width=w, expected_height=h,
                    expected_duration=actual_dur,
                )
                if info.get("has_audio") and meta.get("has_audio") is False:
                    raise MediaError("Rendered clip lost its audio stream")
                thumb_out = ws.path("thumbnails", f"clip-{i + 1:03d}.jpg")
                if make_thumbnail is not _default_make_thumbnail:
                    thumb = make_thumbnail(result.video, thumb_out, at_seconds=result.thumbnail_from)
                else:
                    thumb = make_best_thumbnail(
                        result.video,
                        thumb_out,
                        duration_seconds=actual_dur,
                        fallback_at=result.thumbnail_from,
                    )
                rendered.append({
                    "clip_id": stored["id"], "video": result.video, "srt": result.srt,
                    "thumb": thumb, "meta": meta, "candidate": cand,
                })
                counters["render_seconds"] += time.time() - t0
            except (MediaError, StorageError) as exc:
                log.exception("clip %d failed", i + 1)
                repository.update("ac_clips", {"id": f"eq.{stored['id']}"},
                                  {"status": "failed", "error_message": str(exc)[:500]})

        if not rendered:
            raise MediaError("Every clip failed to render")

        mark("CLIPS_RENDERED")

        # 7 ── upload
        state.stage("uploading", f"Uploading {len(rendered)} clip(s)")
        base = f"users/{job['user_id']}/projects/{job['project_id']}"
        job_tag = str(job_id)[:8]
        for i, item in enumerate(rendered):
            state.intra("uploading", (i + 0.5) / len(rendered), f"Uploading clip {i + 1} of {len(rendered)}")
            name = f"clip-{job_tag}-{i + 1:03d}"
            video_key = storage.upload(item["video"], f"{base}/clips/{name}.mp4", "video/mp4")
            thumb_key = storage.upload(item["thumb"], f"{base}/thumbnails/{name}.jpg", "image/jpeg")
            srt_key = None
            if item["srt"].exists() and item["srt"].stat().st_size > 0:
                srt_key = storage.upload(item["srt"], f"{base}/captions/{name}.srt", "application/x-subrip")
            clip_update: dict = {
                "object_key": video_key, "thumbnail_key": thumb_key, "srt_key": srt_key,
                "size_bytes": item["meta"]["size_bytes"], "status": "completed",
                "width": item["meta"]["width"], "height": item["meta"]["height"],
                "duration_seconds": item["meta"]["duration_seconds"], "error_message": None,
            }
            if settings.get("generate_metadata", True):
                try:
                    cand = item["candidate"]
                    meta_copy = generate_metadata(
                        clip={
                            "id": item["clip_id"],
                            "title": (cand.get("title") or cand.get("hook") or f"Clip {i + 1}")[:160],
                            "caption_text": (cand.get("transcript_excerpt") or "")[:4000],
                        },
                        platforms=["youtube", "instagram"],
                        language=transcript.get("language") or "en",
                        content_type=settings.get("content_type") or "podcast",
                        api_key=ai_cfg["gemini_key"] or None,
                        model=ai_cfg["analysis_model"],
                    )
                    clip_update["metadata"] = meta_copy
                    clip_update["metadata_generated_at"] = "now()"
                    yt_title = (meta_copy.get("youtube") or {}).get("title")
                    if meta_copy.get("source") == "ai" and isinstance(yt_title, str) and yt_title.strip():
                        clip_update["title"] = yt_title.strip()[:160]
                except Exception as exc:  # noqa: BLE001 — metadata failure must never fail clip upload
                    log.warning("clip metadata generation skipped for %s: %s", item["clip_id"], exc)
            repository.update("ac_clips", {"id": f"eq.{item['clip_id']}"}, clip_update)
            counters["clips"] += 1

        mark("CLIPS_UPLOADED")

        # 8 ── bookkeeping
        # Keep object_key NULL for remote sources (YouTube/Drive) whose raw media was not uploaded
        # to cloud storage — writing local.name here would break re-runs and clip re-renders with 404.
        if source.get("object_key"):
            repository.update_source(job["source_id"], {"object_key": source["object_key"]})
        repository.update_project(job["project_id"], {"status": "completed"})
        repository.record_usage({
            "user_id": job["user_id"], "job_id": job_id, "project_id": job["project_id"],
            "minutes_processed": round(duration / 60, 2), "clips_generated": counters["clips"],
            "transcription_seconds": round(duration, 1), "render_seconds": round(counters["render_seconds"], 1),
            "estimated_cost_usd": round(duration / 60 * 0.0006 + counters["clips"] * 0.004, 4),
        })

        total = time.time() - started
        log.info("job %s done in %.1fs (%d clips)", job_id, total, counters["clips"])
        job_completed(
            user_id=job["user_id"], job_id=job_id, project_id=job["project_id"],
            clips=counters["clips"], duration_seconds=duration,
        )
        return {
            "clips": counters["clips"], "transcript_id": transcript_id,
            "duration_seconds": duration, "elapsed_seconds": round(total, 1),
            "language": transcript["language"],
        }


# ─────────────────────────────────────────────────────────────────
# RENDER (single clip re-render after an edit)
# ─────────────────────────────────────────────────────────────────
def run_render_job(job: dict) -> dict:
    payload = job.get("payload") or {}
    clip_id = payload.get("clip_id")
    overrides = payload.get("overrides") or {}
    state = StateManager(job)

    clip_rows = repository.select("ac_clips", {"id": f"eq.{clip_id}"})
    if not clip_rows:
        raise MediaError("Clip to re-render no longer exists")
    clip = clip_rows[0]
    project = repository.get_project(clip["project_id"])
    if not project:
        raise MediaError("Project no longer exists")
    pending_style = clip.get("pending_style") if isinstance(clip.get("pending_style"), dict) else {}
    settings = {**settings_for(job, project), **pending_style, **overrides}

    sources = repository.select("ac_media_sources", {
        "project_id": f"eq.{clip['project_id']}", "order": "created_at.desc", "limit": "1",
    })
    if not sources:
        raise MediaError("Original media is no longer available for this project")
    source = sources[0]

    transcripts = repository.select("ac_transcripts", {"project_id": f"eq.{clip['project_id']}", "limit": "1"})
    segments: list[dict] = []
    if transcripts:
        rows = repository.select("ac_transcript_segments", {
            "transcript_id": f"eq.{transcripts[0]['id']}", "order": "idx.asc", "limit": "5000",
        })
        segments = [
            {
                "start": float(r["start_seconds"]),
                "end": float(r["end_seconds"]),
                "text": r["text"],
                **({"words": r["words"]} if r.get("words") else {}),
            }
            for r in rows
        ]

    with Workspace(CONFIG.temp_root, job["id"]) as ws:
        state.stage("importing", "Fetching original media")
        if source["provider"] == "youtube" and not source.get("object_key"):
            local = download_youtube(source["external_file_id"], ws.path("input"))
        elif source["provider"] == "drive" and not source.get("object_key"):
            local = download_google_drive(source["external_file_id"], ws.path("input"), job["user_id"])
        else:
            local = download_source(source["object_key"], ws.path("input", "source.mp4"))

        state.stage("inspecting", "Inspecting media")
        info = probe(local)

        start = float(overrides.get("start_seconds", clip["start_seconds"]))
        end = float(overrides.get("end_seconds", clip["end_seconds"]))
        start = max(0.0, min(start, info.duration_seconds - 2))
        end = max(start + 2, min(end, info.duration_seconds))

        opts = render_options(settings)
        if "caption_position" in overrides or "caption_position" in pending_style:
            opts["position_explicit"] = True
        norm_segs = normalize_edit_segments(opts.get("edit_segments"), max_duration=info.duration_seconds)
        if norm_segs:
            opts["edit_segments"] = norm_segs
            expected_duration = sum(s["end"] - s["start"] for s in norm_segs)
            start = norm_segs[0]["start"]
            end = norm_segs[-1]["end"]
        else:
            expected_duration = end - start

        if expected_duration > 195:
            raise MediaError("Clips cannot be longer than 195 seconds")

        target_aspect = overrides.get("aspect_ratio", clip.get("aspect_ratio") or "9:16")
        target_style = overrides.get("caption_style", clip.get("caption_style") or "bold_keyword")

        req_layout = opts.get("layout_mode") or "crop"
        if req_layout == "auto" or opts.get("auto_reframe"):
            framing = analyze_framing(
                local, start, end, fallback_bias=float(opts.get("crop_bias", 0.5)),
            )
            resolved_layout, resolved_bias = resolve_layout(
                req_layout, aspect_ratio=target_aspect, framing=framing,
            )
            opts["layout_mode"] = resolved_layout
            opts["crop_bias"] = resolved_bias

        # Honour edited caption_text whenever explicitly supplied in overrides (and non-empty)
        custom_caption = None
        if "caption_text" in overrides and overrides["caption_text"] is not None:
            cand_caption = str(overrides["caption_text"]).strip()
            orig_caption = str(clip.get("caption_text") or "").strip()
            if cand_caption and cand_caption != orig_caption:
                custom_caption = cand_caption

        state.stage("rendering", "Re-rendering clip")
        result = render_clip(
            source=local, dest=ws.path("clips", "clip.mp4"), start=start, end=end,
            aspect_ratio=target_aspect,
            caption_style=target_style,
            segments=segments, captions=bool(settings.get("captions", True)),
            style_options=opts,
            custom_caption_text=custom_caption,
            has_audio=bool(info.has_audio),
        )
        from app.rendering.cropper import output_size
        w, h = output_size(target_aspect)
        meta = validate_output(
            result.video, expected_width=w, expected_height=h,
            expected_duration=getattr(result, "duration_seconds", None) or expected_duration,
        )
        if info.has_audio and meta.get("has_audio") is False:
            raise MediaError("Rendered clip lost its audio stream")
        thumb = make_thumbnail(result.video, ws.path("thumbnails", "clip.jpg"), at_seconds=1.0)

        state.stage("uploading", "Uploading new version")
        base = f"users/{clip['user_id']}/projects/{clip['project_id']}"
        version = int(clip.get("version") or 1) + 1
        name = f"clip-{clip_id[:8]}-v{version}"
        video_key = storage.upload(result.video, f"{base}/clips/{name}.mp4", "video/mp4")
        thumb_key = storage.upload(thumb, f"{base}/thumbnails/{name}.jpg", "image/jpeg")
        srt_key = None
        if result.srt.exists() and result.srt.stat().st_size > 0:
            srt_key = storage.upload(result.srt, f"{base}/captions/{name}.srt", "application/x-subrip")

        repository.update("ac_clips", {"id": f"eq.{clip_id}"}, {
            "object_key": video_key, "thumbnail_key": thumb_key, "srt_key": srt_key,
            "start_seconds": start, "end_seconds": end, "duration_seconds": meta["duration_seconds"],
            "width": meta["width"], "height": meta["height"], "size_bytes": meta["size_bytes"],
            "aspect_ratio": overrides.get("aspect_ratio", clip.get("aspect_ratio")),
            "caption_style": overrides.get("caption_style", clip.get("caption_style")),
            "caption_text": overrides.get("caption_text", clip.get("caption_text")),
            "status": "completed", "version": version, "error_message": None,
        })
        repository.update("ac_render_jobs", {"job_id": f"eq.{job['id']}"}, {"status": "completed"})
        return {"clip_id": clip_id, "version": version, "duration_seconds": meta["duration_seconds"]}


# ─────────────────────────────────────────────────────────────────
def _handoff_to_publishing(job: dict) -> None:
    """Ask the API to apply the automation's consent mode once clips exist.

    Best effort by design: a workflow with `auto_approve` off, no target accounts, or an API that is
    briefly unavailable must not turn a successful render into a failed job. The clips are already
    saved and visible; the worst case is that a human publishes them from the queue.
    """
    run_id = job.get("workflow_run_id")
    if not run_id:
        return
    if not CONFIG.api_internal_url or not CONFIG.worker_token:
        log.info("job %s: no API_INTERNAL_URL/WORKER_TOKEN — skipping publishing hand-off", job.get("id"))
        return
    url = f"{CONFIG.api_internal_url.rstrip('/')}/api/v1/automation/runs/{run_id}/handoff"
    try:
        import httpx

        with httpx.Client(timeout=30.0) as client:
            r = client.post(url, headers={"x-worker-token": CONFIG.worker_token})
        if r.status_code >= 400:
            log.warning("publishing hand-off for run %s -> %s %s", run_id, r.status_code, r.text[:200])
            return
        log.info("publishing hand-off for run %s: %s", run_id, r.text[:300])
    except Exception as exc:  # noqa: BLE001
        log.warning("publishing hand-off for run %s failed: %s", run_id, exc)


def _emit_webhook_event(event: str, user_id: str, data: dict) -> None:
    """Best-effort internal call to dispatch user-configured outbound webhooks."""
    if not CONFIG.api_internal_url or not CONFIG.worker_token or not user_id:
        return
    url = f"{CONFIG.api_internal_url.rstrip('/')}/api/v1/developer/internal/webhook-event"
    try:
        import httpx

        with httpx.Client(timeout=10.0) as client:
            r = client.post(
                url,
                headers={"x-worker-token": CONFIG.worker_token, "content-type": "application/json"},
                json={"event": event, "user_id": user_id, "data": data},
            )
        if r.status_code >= 400:
            log.warning("webhook relay %s -> %s %s", event, r.status_code, r.text[:160])
    except Exception as exc:  # noqa: BLE001 — webhooks never fail a finished job
        log.warning("webhook relay %s failed: %s", event, exc)


def run_job(job: dict) -> dict:
    kind = job.get("kind", "process")
    try:
        if kind == "render":
            result = run_render_job(job)
        else:
            result = run_process_job(job)
        repository.complete_job(job["id"], result)
        _handoff_to_publishing(job)
        event_name = "clip.rendered" if kind == "render" else "job.completed"
        _emit_webhook_event(
            event_name,
            str(job.get("user_id") or ""),
            {"job_id": job["id"], "project_id": job.get("project_id"), "kind": kind, **result},
        )
        return result
    except StageCancelled:
        log.warning("job %s cancelled or lease lost", job["id"])
        return {"cancelled": True}
    except JobTimeoutError as exc:
        _fail(job, "job_timeout", str(exc))
        return {"error": str(exc)}
    except (MediaError, ImportError_, DriveImportError) as exc:
        if isinstance(exc, MediaError):
            code = "media_error"
        else:
            code = "transient_network" if getattr(exc, "retryable", False) else "import_error"
        _fail(job, code, str(exc))
        return {"error": str(exc)}
    except (TranscriptionError, AIErrorAlias) as exc:  # type: ignore[misc]
        _fail(job, "provider_timeout" if getattr(exc, "retryable", True) else "provider_error", str(exc))
        return {"error": str(exc)}
    except StorageError as exc:
        _fail(job, "storage_error", str(exc))
        return {"error": str(exc)}
    except Exception as exc:  # noqa: BLE001
        log.exception("unhandled failure in job %s", job.get("id"))
        _fail(job, "internal_error", f"{type(exc).__name__}: {exc}")
        return {"error": str(exc)}


def _fail(job: dict, code: str, message: str) -> None:
    status = repository.fail_job(job, code, message)
    log.error("job %s -> %s (%s): %s", job["id"], status, code, message[:200])
    if status == "failed":
        if job.get("kind") == "render":
            repository.update("ac_render_jobs", {"job_id": f"eq.{job['id']}"},
                              {"status": "failed", "overrides": {"error": message[:500]}})
        else:
            repository.update_project(job["project_id"], {"status": "failed"})
            if job.get("source_id") and code in {"import_error", "media_error", "transient_network"}:
                try:
                    repository.update_source(job["source_id"], {
                        "import_status": "failed",
                        "error_message": message[:500],
                    })
                except Exception:  # noqa: BLE001 — bookkeeping must not hide failure status
                    log.warning("could not mark source %s failed", job.get("source_id"))
        job_failed(user_id=job["user_id"], job_id=job["id"],
                   project_id=job["project_id"], message=message)
        _emit_webhook_event(
            "job.failed",
            str(job.get("user_id") or ""),
            {
                "job_id": job["id"],
                "project_id": job.get("project_id"),
                "kind": job.get("kind", "process"),
                "error_code": code,
                "error_message": message[:500],
            },
        )
    elif status == "retrying":
        job_retrying(user_id=job["user_id"], job_id=job["id"], project_id=job["project_id"],
                     attempt=int(job.get("attempts") or 1), max_attempts=int(job.get("max_attempts") or 3))


from app.ai.gemini_client import AIError as AIErrorAlias  # noqa: E402  (import at end to avoid cycles)
