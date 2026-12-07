"""Unit tests for the OpenShorts+ Elite worker capabilities.

Covers:
- Screencast 9:16 layout graph + speaker corner crops + layout sidecar
- Dynamic asymmetric punch-in zoom expression + transcript emphasis beat picker
- Allowlisted video effects (color grades, fade edges, burned-subtitle trim cap, loudnorm)
- `lime` & `cinema_serif` caption presets, seam placement, and ASS corner watermark
- OpenAI-compatible local LLM backend (`llm_backend.py`) JSON extraction & downgrade
- Length-scaled clip planner (`clip_planner.py`), balanced batching & sparse-speech guard
- Vision analyzer (`vision_analyzer.py`) subtitle trim ratio thresholds
"""
from __future__ import annotations

import json
from pathlib import Path

from app.ai.clip_planner import (
    build_scoring_windows,
    filter_segments_by_range,
    is_speech_sparse,
    length_floor,
    score_batches,
    shortlist_target,
)
from app.ai.llm_backend import _extract_json_object, generate_json_compatible
from app.ai.vision_analyzer import compute_subtitle_trim_ratio
from app.pipeline.orchestrator import render_options
from app.rendering.cropper import SAFE_LAYOUTS, build_layout_graph, write_layout_sidecar
from app.rendering.effects import (
    MAX_SUBTITLE_TRIM_RATIO,
    audio_master_filter,
    clamp_subtitle_trim,
    color_grade_filter,
    fade_edges_filter,
    subtitle_trim_filter,
)
from app.rendering.punch_in import (
    build_punch_in_filter,
    build_punch_in_zoom_expr,
    clamp_zoom,
    extract_transcript_beats,
)
from app.rendering.renderer import build_ffmpeg_command
from app.rendering.subtitles import PRESETS, write_ass


def test_screencast_layout_and_sidecar(tmp_path: Path):
    assert "screencast" in SAFE_LAYOUTS
    graph, is_complex = build_layout_graph(
        input_label="[0:v]",
        output_label="[vout]",
        aspect_ratio="9:16",
        layout_mode="screencast",
        speaker_corner="bottom_right",
        source_subtitle_trim=0.12,
        color_grade="vibrant",
    )
    assert is_complex is True
    assert "split=3[scr_bg_raw][scr_fg_raw][cam_raw]" in graph
    assert "vstack=inputs=2" in graph
    assert "drawbox=" in graph
    assert "crop=iw:trunc(ih*0.8800/2)*2:0:0" in graph
    assert "saturation=1.24" in graph

    fake = tmp_path / "clip.mp4"
    fake.write_bytes(b"mp4")
    sc = write_layout_sidecar(fake, "screencast", 24.5, subtitle_trim=0.12)
    assert sc is not None and sc.exists()
    data = json.loads(sc.read_text(encoding="utf-8"))
    assert data["ranges"][0]["layout"] == "screencast"
    assert data["ranges"][0]["caption_seam"] is True
    assert data["source_subtitle_trim"] == 0.12


def test_punch_in_beats_and_expression():
    cues = [
        {
            "start": 0.0,
            "end": 18.0,
            "text": "The secret rule nobody tells you saves 90 percent every time!",
            "words": [
                {"word": "The", "start": 0.2, "end": 0.4},
                {"word": "secret", "start": 1.2, "end": 1.6},
                {"word": "rule", "start": 1.7, "end": 2.0},
                {"word": "saves", "start": 8.0, "end": 8.4},
                {"word": "90%", "start": 9.1, "end": 9.6},
                {"word": "forever!", "start": 15.0, "end": 15.6},
            ],
        }
    ]
    beats = extract_transcript_beats(cues, clip_duration=20.0, min_spacing=6.0)
    assert len(beats) >= 2
    assert all(beats[i + 1] - beats[i] >= 6.0 for i in range(len(beats) - 1))

    expr = build_punch_in_zoom_expr(beats, max_zoom=1.12)
    assert expr is not None
    assert "0.1200" in expr
    assert "between(t," in expr

    flt = build_punch_in_filter(width=1080, height=1920, beats=beats, max_zoom=1.12)
    assert flt is not None
    assert "scale=1080:1920" in flt
    assert clamp_zoom(9.0) == 1.22
    assert clamp_zoom(0.5) == 1.03


def test_effects_allowlist_and_subtitle_trim_cap():
    assert clamp_subtitle_trim(0.8) == MAX_SUBTITLE_TRIM_RATIO == 0.25
    assert clamp_subtitle_trim(-0.2) == 0.0
    assert subtitle_trim_filter(0.0) == ""
    assert "0.8000" in subtitle_trim_filter(0.20)
    assert color_grade_filter("rm -rf /; evil") == ""
    assert "hue=s=0" in color_grade_filter("bw")
    assert "fade=t=in" in fade_edges_filter(10.0, enabled=True)
    assert audio_master_filter(normalize=True, target_lufs=-16.0) == "loudnorm=I=-16:TP=-1.5:LRA=11"
    assert audio_master_filter(normalize=False) == ""


def test_new_caption_presets_seam_and_watermark(tmp_path: Path):
    assert "lime" in PRESETS and "cinema_serif" in PRESETS
    cues = [{"start": 0.0, "end": 3.0, "text": "Ship faster every day"}]
    ass = write_ass(
        cues,
        tmp_path / "lime.ass",
        style="lime",
        position="seam",
        watermark_text="@clipforge{bad}",
        watermark_position="bottom_right",
        clip_duration=12.0,
    )
    body = ass.read_text(encoding="utf-8")
    assert "&H0000FFAA" in body  # neon lime highlight
    assert "Style: Watermark" in body
    assert "@clipforge(bad)" in body  # ASS braces escaped
    assert ",5,80,80,0,1" in body  # Alignment 5 (center seam)

    serif = write_ass(cues, tmp_path / "serif.ass", style="cinema_serif")
    assert "DejaVu Serif" in serif.read_text(encoding="utf-8")


def test_render_options_preserves_exact_7_keys_when_extras_omitted():
    base = render_options({})
    assert set(base.keys()) == {
        "font", "font_size", "text_color", "highlight_color", "background", "position", "crop_bias"
    }
    rich = render_options({
        "layout_mode": "screencast",
        "speaker_corner": "bottom_left",
        "punch_in": True,
        "punch_in_zoom": 1.15,
        "color_grade": "cinema",
        "fade_edges": True,
        "source_subtitle_trim": 0.15,
        "audio_normalize": False,
        "watermark_text": "  @studio  ",
        "watermark_position": "top_left",
    })
    assert rich["layout_mode"] == "screencast"
    assert rich["punch_in"] is True
    assert rich["color_grade"] == "cinema"
    assert rich["watermark_text"] == "@studio"
    assert rich["source_subtitle_trim"] == 0.15


def test_build_ffmpeg_command_includes_punch_in_and_effects(tmp_path: Path):
    cmd, dur = build_ffmpeg_command(
        source=tmp_path / "src.mp4",
        dest=tmp_path / "out.mp4",
        start=2.0,
        end=14.0,
        aspect_ratio="9:16",
        layout_mode="crop",
        color_grade="cinema",
        fade_edges=True,
        punch_in_beats=[3.0, 9.5],
        punch_in_zoom=1.10,
        audio_normalize=True,
        target_lufs=-14.0,
    )
    assert dur == 12.0
    vf = cmd[cmd.index("-vf") + 1]
    assert "between(t,3.000" in vf
    assert "colorbalance=" in vf
    assert "fade=t=out" in vf
    af = cmd[cmd.index("-af") + 1]
    assert "I=-14.0" in af


def test_clip_planner_scaling_batching_and_sparse_speech():
    assert length_floor(120) == 2
    assert length_floor(3600) == 12
    assert length_floor(18000) == 25  # capped
    assert shortlist_target(3600, 5) >= 20

    # 9 items with max batch 8 -> near-equal [5, 4], never [8, 1]
    batches = score_batches(list(range(9)), max_batch_size=8)
    assert [len(b) for b in batches] == [5, 4]

    sparse, stats = is_speech_sparse([{"text": "music only"}], 180.0)
    assert sparse is True and stats["word_count"] == 2

    dense, _ = is_speech_sparse([{"text": "hello " * 120}], 60.0)
    assert dense is False

    wins = build_scoring_windows(1000.0, window_seconds=200.0, source_start=300.0, source_end=650.0)
    assert wins[0][0] == 300.0 and wins[-1][1] == 650.0

    segs = [{"start": 10, "end": 20, "text": "early"}, {"start": 350, "end": 360, "text": "mid"}]
    assert len(filter_segments_by_range(segs, 300, 500)) == 1


def test_vision_subtitle_trim_thresholds():
    # Below 40% presence -> 0
    assert compute_subtitle_trim_ratio([0.85, 0.86, None, None, None, None, None, None, None, None]) == 0.0
    # Above y=0.75 ignored (lower-third/title card, not subtitle)
    assert compute_subtitle_trim_ratio([0.50, 0.55, 0.60, 0.65, 0.52]) == 0.0
    # 50% presence starting at 0.84 -> trims ~0.175
    ratio = compute_subtitle_trim_ratio([0.84, 0.88, 0.86, None, None, None])
    assert 0.16 <= ratio <= 0.19


def test_llm_backend_json_extract_and_format_downgrade(monkeypatch):
    parsed = _extract_json_object('Sure! ```json\n{"candidates": [{"start": 1}]}\n```')
    assert parsed["candidates"][0]["start"] == 1

    calls: list[dict] = []

    class _FakeResp:
        def __init__(self, code: int, payload: dict):
            self.status_code = code
            self._payload = payload
            self.text = json.dumps(payload)

        def json(self):
            return self._payload

    class _FakeClient:
        def __init__(self, *a, **kw):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def post(self, url, headers=None, json=None):
            calls.append(json)
            if "response_format" in json and json["response_format"]["type"] == "json_schema":
                return _FakeResp(400, {"error": "json_schema unsupported"})
            return _FakeResp(200, {"choices": [{"message": {"content": '{"candidates": []}'}}]})

    monkeypatch.setattr("app.ai.llm_backend.httpx.Client", _FakeClient)
    out = generate_json_compatible(
        "Find clips",
        json_schema={"type": "object"},
        base_url="http://localhost:11434/v1",
        model="llama3.1:8b",
    )
    assert out == {"candidates": []}
    assert len(calls) == 2
    assert calls[0]["response_format"]["type"] == "json_schema"
    assert calls[1]["response_format"]["type"] == "json_object"
