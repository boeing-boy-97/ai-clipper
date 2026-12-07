"""Tests for the OpenShorts-inspired ClipForgeAI worker pipeline upgrades.

Covers:
- Word-level timestamp extraction & chunk-offset restoration (`transcript_merger.py` + `client.py`)
- Multi-layout FFmpeg filter graphs (`crop`, `blur_bg`, `split`, `fit`)
- Active-word ASS caption styles (`word_pop`, `hormozi`, `pill`, `one_word`) + hook overlay
- ASS brace-injection neutralization on hook text & word tokens
- Custom `caption_text` override & multi-segment jump-cut cue rebasing + FFmpeg `concat` graph
- Lightweight FFmpeg scene-boundary parsing, snapping, and bounds rejection
- 7-factor moment scoring (`relevance` included; backwards-compatible with 6-factor scores)
- Subject/face framing median stabilizer & dual-speaker split layout resolver
- Output validator audio-stream verification
- Worker `--drain` mode emitting real heartbeats & stopping cleanly
- `run_render_job` applying persisted `pending_style` + `caption_text` + `layout_mode` + `edit_segments`
"""
from __future__ import annotations

import sys
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.media.probe import MediaError, MediaInfo  # noqa: E402
from app.media.scene_detector import parse_scene_timestamps, snap_to_scene  # noqa: E402
from app.media.subject_tracker import FramingAnalysis, resolve_layout, summarize_face_boxes  # noqa: E402
from app.pipeline import orchestrator  # noqa: E402
from app.pipeline.state_manager import normalize_stage  # noqa: E402
from app.queue import consumer  # noqa: E402
from app.rendering.cropper import build_layout_graph  # noqa: E402
from app.rendering.output_validator import validate_output  # noqa: E402
from app.rendering.renderer import build_ffmpeg_command, normalize_edit_segments, render_clip  # noqa: E402
from app.rendering.subtitles import (  # noqa: E402
    clip_segments,
    clip_segments_multi,
    cues_from_custom_text,
    write_ass,
)
from app.scoring import candidate_validator, clip_scorer  # noqa: E402
from app.transcription.client import TranscriptionClient  # noqa: E402
from app.transcription.transcript_merger import merge  # noqa: E402


# ── Stage aliases ────────────────────────────────────────────────────────────
def test_stage_aliases_normalize_cleanly():
    assert normalize_stage("downloading") == "importing"
    assert normalize_stage("detecting") == "detecting_moments"
    assert normalize_stage("rendering") == "rendering"


# ── Word-level transcription & merger ────────────────────────────────────────
def test_transcript_merger_preserves_and_offsets_word_timestamps():
    merged = merge([
        {
            "offset": 0.0,
            "payload": {
                "language": "en",
                "segments": [{"start": 1.0, "end": 3.0, "text": "Hello world"}],
                "words": [
                    {"word": "Hello", "start": 1.0, "end": 1.8},
                    {"word": "world", "start": 1.9, "end": 2.9},
                ],
            },
        },
        {
            "offset": 600.0,
            "payload": {
                "language": "en",
                "segments": [{"start": 0.5, "end": 2.5, "text": "Next chunk"}],
                "words": [
                    {"word": "Next", "start": 0.5, "end": 1.4},
                    {"word": "chunk", "start": 1.5, "end": 2.4},
                ],
            },
        },
    ])
    assert merged["has_word_timestamps"] is True
    assert len(merged["segments"]) == 2
    assert merged["segments"][0]["words"][0] == {"word": "Hello", "start": 1.0, "end": 1.8}
    assert merged["segments"][1]["words"][1] == {"word": "chunk", "start": 601.5, "end": 602.4}


def test_transcription_client_requests_word_and_segment_granularities(tmp_path):
    audio = tmp_path / "chunk.mp3"
    audio.write_bytes(b"ID3" + b"\x00" * 64)

    captured = {}

    class FakeResponse:
        status_code = 200
        text = "{}"

        def json(self):
            return {
                "language": "en",
                "text": "Hi there",
                "segments": [{"start": 0.0, "end": 1.2, "text": "Hi there"}],
                "words": [
                    {"word": "Hi", "start": 0.0, "end": 0.5},
                    {"word": "there", "start": 0.6, "end": 1.2},
                ],
            }

    class FakeClient:
        def __init__(self, *a, **kw):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def post(self, url, headers=None, data=None, files=None):
            captured["data"] = data
            return FakeResponse()

    client = TranscriptionClient(provider="openai", api_key="sk-test-1234567890")
    with patch("app.transcription.client.httpx.Client", FakeClient):
        out = client.transcribe(audio, language="en")

    assert captured["data"]["timestamp_granularities[]"] == ["segment", "word"]
    assert captured["data"]["model"] == "whisper-1"
    assert len(out["words"]) == 2


# ── Layout modes (crop, blur_bg, split, fit) ─────────────────────────────────
def test_build_layout_graphs_all_modes():
    expr_crop, c_crop = build_layout_graph(
        input_label="[0:v]", output_label="[vout]", aspect_ratio="9:16", layout_mode="crop", crop_bias=0.2,
    )
    assert c_crop is False
    assert "crop=1080:1920:(iw-1080)*0.200" in expr_crop

    expr_blur, c_blur = build_layout_graph(
        input_label="[0:v]", output_label="[vout]", aspect_ratio="9:16", layout_mode="blur_bg",
        ass_filter="ass=/tmp/c.ass",
    )
    assert c_blur is True
    assert "boxblur=24:6" in expr_blur
    assert "overlay=(W-w)/2:(H-h)/2" in expr_blur
    assert "ass=/tmp/c.ass[vout]" in expr_blur

    expr_split, c_split = build_layout_graph(
        input_label="[0:v]", output_label="[vout]", aspect_ratio="9:16", layout_mode="split",
    )
    assert c_split is True
    assert "vstack=inputs=2" in expr_split
    assert "scale=1080:960" in expr_split

    expr_fit, c_fit = build_layout_graph(
        input_label="[0:v]", output_label="[vout]", aspect_ratio="9:16", layout_mode="fit",
    )
    assert c_fit is False
    assert "pad=1080:1920" in expr_fit


# ── Active-word ASS captions + Hook text overlay ─────────────────────────────
@pytest.mark.parametrize("style", ["word_pop", "hormozi", "pill", "one_word"])
def test_word_level_ass_presets_emit_active_word_events(tmp_path, style):
    cues = [
        {
            "start": 0.0,
            "end": 1.8,
            "text": "Build fast ship daily",
            "words": [
                {"word": "Build", "start": 0.0, "end": 0.4},
                {"word": "fast", "start": 0.4, "end": 0.8},
                {"word": "ship", "start": 0.8, "end": 1.3},
                {"word": "daily", "start": 1.3, "end": 1.8},
            ],
        }
    ]
    out = write_ass(
        cues,
        tmp_path / f"{style}.ass",
        style,
        highlight_color="#00FF88",
        hook_text="Stop scrolling {\\an2} now!",
        hook_duration=3.0,
    ).read_text(encoding="utf-8")
    dialogues = [l for l in out.splitlines() if l.startswith("Dialogue: 0,")]
    assert len(dialogues) == 4  # one active event per spoken word
    assert "\\c&H0088FF00&" in out
    if style in {"hormozi", "one_word"}:
        assert "BUILD" in out and "DAILY" in out
    if style == "pill":
        default_style = next(l for l in out.splitlines() if l.startswith("Style: Default"))
        assert ",3," in default_style
    # Hook overlay must exist AND neutralize injected ASS override braces
    hook_line = next(l for l in out.splitlines() if l.startswith("Dialogue: 1,") and ",Hook," in l)
    assert "{\\fad(120,280)}" in hook_line
    assert "\\an2" not in hook_line
    assert "Stop scrolling" in hook_line


def test_custom_caption_text_and_multi_segment_rebasing():
    custom = cues_from_custom_text("This is a custom edited caption line for testing.", 6.0, words_per_cue=4)
    assert len(custom) == 3
    assert custom[0]["start"] == 0.0
    assert custom[-1]["end"] == 6.0
    assert all(c.get("words") for c in custom)

    segs = [
        {"start": 10.0, "end": 14.0, "text": "First segment words", "words": [
            {"word": "First", "start": 10.0, "end": 11.0},
            {"word": "segment", "start": 11.0, "end": 12.5},
            {"word": "words", "start": 12.5, "end": 14.0},
        ]},
        {"start": 30.0, "end": 34.0, "text": "Second jump cut"},
    ]
    rebased = clip_segments_multi(segs, [{"start": 10.0, "end": 14.0}, {"start": 30.0, "end": 34.0}])
    assert rebased[0]["start"] == 0.0
    assert rebased[0]["words"][0]["start"] == 0.0
    assert rebased[1]["start"] == 4.0
    assert rebased[1]["end"] == 8.0


def test_multi_segment_ffmpeg_command_uses_concat(tmp_path):
    cmd, dur = build_ffmpeg_command(
        source=tmp_path / "in.mp4",
        dest=tmp_path / "out.mp4",
        start=0.0,
        end=50.0,
        aspect_ratio="9:16",
        layout_mode="blur_bg",
        edit_segments=[{"start": 5.0, "end": 12.0}, {"start": 30.0, "end": 40.0}],
        has_audio=True,
    )
    assert dur == 17.0
    assert "-filter_complex" in cmd
    fg = cmd[cmd.index("-filter_complex") + 1]
    assert "concat=n=2:v=1:a=1[vcat][acat]" in fg
    assert "boxblur=24:6" in fg
    assert "[vout]" in fg

    with pytest.raises(MediaError, match="195"):
        build_ffmpeg_command(
            source=tmp_path / "in.mp4",
            dest=tmp_path / "out.mp4",
            start=0,
            end=250,
            aspect_ratio="9:16",
            edit_segments=[{"start": 0, "end": 120}, {"start": 130, "end": 220}],
        )


def test_normalize_edit_segments_clamps_and_filters():
    norm = normalize_edit_segments(
        [{"start": -2, "end": 5}, {"start": 10, "end": 10.2}, {"start": 20, "end": 99}],
        max_duration=30.0,
    )
    assert norm == [{"start": 0.0, "end": 5.0}, {"start": 20.0, "end": 30.0}]


# ── Scene detection & 7-factor scoring ───────────────────────────────────────
def test_scene_parser_and_candidate_validator_snapping():
    stderr = (
        "[Parsed_showinfo_1] n:0 pts:100 pts_time:12.400 fmt:yuv420p\n"
        "[Parsed_showinfo_1] n:1 pts:102 pts_time:12.500 fmt:yuv420p\n"  # dedup (<0.4s)
        "[Parsed_showinfo_1] n:2 pts:500 pts_time:46.800 fmt:yuv420p\n"
    )
    cuts = parse_scene_timestamps(stderr)
    assert cuts == [12.4, 46.8]
    assert snap_to_scene(13.1, cuts, max_delta=1.2) == 12.4
    assert snap_to_scene(25.0, cuts, max_delta=1.2) == 25.0

    segs = [
        {"start": 13.0, "end": 30.0, "text": "one two three four five six seven eight nine ten"},
        {"start": 30.0, "end": 46.2, "text": "eleven twelve thirteen fourteen fifteen sixteen seventeen"},
    ]
    valid, rejected = candidate_validator.validate(
        [
            {"start": 13.2, "end": 46.0, "scores": {"hook": 9, "relevance": 8}},
            {"start": 500.0, "end": 540.0, "scores": {"hook": 9}},  # out of media bounds!
        ],
        segments=segs,
        duration=120.0,
        min_duration=20.0,
        max_duration=60.0,
        scenes=cuts,
    )
    assert len(valid) == 1
    assert valid[0]["start"] == 12.4
    assert valid[0]["end"] == 46.8
    assert any(r["rejected_reason"] == "timestamps out of media bounds" for r in rejected)


def test_seven_factor_scoring_and_legacy_compatibility():
    c7 = {"start": 0, "end": 30, "scores": {
        "hook": 9, "clarity": 8, "standalone": 8, "value": 8, "relevance": 10, "emotion": 7, "ending": 8,
    }}
    c6 = {"start": 0, "end": 30, "scores": {
        "hook": 9, "clarity": 8, "standalone": 8, "value": 8, "emotion": 7, "ending": 8,
    }}
    s7, d7 = clip_scorer.score_candidate(c7)
    s6, _ = clip_scorer.score_candidate(c6)
    assert "relevance" in d7
    assert s7 > s6  # relevance=10 raises average above 6-factor score


# ── Subject tracking & layout resolver ───────────────────────────────────────
def test_subject_tracker_median_stabilization_and_two_speaker_detection():
    # Single speaker consistently on right (~75% of 1000px width) plus 1 wild left outlier
    frames_single = [
        [(700, 100, 120, 120)],
        [(710, 100, 120, 120)],
        [(50, 100, 90, 90)],  # outlier rejected by median
        [(695, 100, 120, 120)],
        [(705, 100, 120, 120)],
    ]
    res = summarize_face_boxes(frames_single, 1000.0)
    assert res.strategy == "opencv_face_tracking"
    assert res.two_speaker is False
    assert res.crop_bias > 0.8  # shifted right toward speaker

    # Two balanced speakers on opposite halves
    frames_dual = [
        [(180, 120, 140, 140), (700, 120, 130, 130)],
        [(185, 120, 140, 140), (705, 120, 130, 130)],
        [(175, 120, 140, 140), (695, 120, 130, 130)],
    ]
    dual = summarize_face_boxes(frames_dual, 1000.0)
    assert dual.two_speaker is True
    assert resolve_layout("auto", aspect_ratio="9:16", framing=dual) == ("split", 0.5)
    assert resolve_layout("auto", aspect_ratio="16:9", framing=dual)[0] == "crop"
    assert resolve_layout("blur_bg", aspect_ratio="9:16", framing=dual)[0] == "blur_bg"
    assert summarize_face_boxes([], 1000.0) == FramingAnalysis(0.5, False, "center_fallback", 0, 0)


# ── Output validator audio check ─────────────────────────────────────────────
def test_output_validator_enforces_audio_stream_when_required(tmp_path):
    mp4 = tmp_path / "clip.mp4"
    mp4.write_bytes(b"\x00" * 20_000)
    silent_info = MediaInfo(
        duration_seconds=15.0, width=1080, height=1920, frame_rate=30.0,
        video_codec="h264", audio_codec=None, has_audio=False, size_bytes=20_000,
    )
    with patch("app.rendering.output_validator.probe", return_value=silent_info):
        assert validate_output(mp4, expected_width=1080, expected_height=1920, expected_duration=15.0)["width"] == 1080
        with pytest.raises(MediaError, match="audio stream"):
            validate_output(
                mp4, expected_width=1080, expected_height=1920, expected_duration=15.0, require_audio=True,
            )


# ── render_options backwards compatibility + new keys ────────────────────────
def test_render_options_includes_new_openshorts_keys_when_present():
    opts = orchestrator.render_options({
        "layout_mode": "blur_bg",
        "hook_text": "  Watch   this trick  ",
        "hook_duration": 25,  # clamped to 10
        "auto_reframe": True,
        "edit_segments": [{"start": 1, "end": 6}, {"start": 10, "end": 18}],
    })
    assert opts["layout_mode"] == "blur_bg"
    assert opts["hook_text"] == "Watch this trick"
    assert opts["hook_duration"] == 10.0
    assert opts["auto_reframe"] is True
    assert len(opts["edit_segments"]) == 2


# ── Worker --drain mode ──────────────────────────────────────────────────────
def test_consumer_run_drain_processes_queue_and_emits_heartbeats():
    jobs = [{"id": "job-1", "kind": "process"}, {"id": "job-2", "kind": "render"}, None]
    heartbeats: list[str] = []

    with (
        patch.object(consumer.repository, "claim_job", side_effect=jobs),
        patch.object(consumer.repository, "requeue_stale_jobs", return_value=0),
        patch.object(
            consumer.repository,
            "upsert_worker_heartbeat",
            side_effect=lambda **kw: heartbeats.append(kw["status"]),
        ),
        patch.object(consumer, "_check_ffmpeg_available", return_value=True),
        patch.object(consumer.storage, "probe", return_value=(True, None)),
        patch.object(consumer, "handle_job", side_effect=[(True, None), (False, "boom")]),
    ):
        done, failed = consumer.run_drain(max_jobs=10)

    assert (done, failed) == (1, 1)
    assert heartbeats[0] == "online"
    assert "busy" in heartbeats
    assert heartbeats[-1] == "offline"


# ── run_render_job merges pending_style & custom caption_text ────────────────
def test_render_clip_uses_custom_caption_text_and_hook(tmp_path):
    src = tmp_path / "source.mp4"
    src.write_bytes(b"fake")
    dest = tmp_path / "out.mp4"

    written_ass_text = {}

    def fake_run(cmd, **kw):
        ass_file = dest.with_suffix(".ass")
        if ass_file.exists():
            written_ass_text["content"] = ass_file.read_text(encoding="utf-8")
        dest.write_bytes(b"\x00" * 15_000)
        m = MagicMock()
        m.returncode = 0
        m.stderr = ""
        return m

    with patch("app.rendering.renderer.subprocess.run", side_effect=fake_run):
        res = render_clip(
            source=src,
            dest=dest,
            start=5.0,
            end=15.0,
            aspect_ratio="9:16",
            caption_style="word_pop",
            segments=[{"start": 5.0, "end": 15.0, "text": "original transcript text"}],
            captions=True,
            style_options={"layout_mode": "blur_bg", "hook_text": "My edited hook!"},
            custom_caption_text="Brand new edited captions here",
        )

    assert res.duration_seconds == 10.0
    assert "Brand" in written_ass_text["content"]
    assert "original transcript" not in written_ass_text["content"]
    assert "My edited hook!" in written_ass_text["content"]
    assert "Brand new edited captions here" in res.srt.read_text(encoding="utf-8")
