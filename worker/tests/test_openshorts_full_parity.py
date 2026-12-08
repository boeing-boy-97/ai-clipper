"""Unit tests covering full OpenShorts free-tier parity modules & bug fixes."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from app.ai.heatmap_signals import (
    best_hot_stretch,
    boost_candidates_with_heatmap,
    extract_youtube_heatmap,
    heat_for_span,
    parse_twitch_vod_id,
)
from app.ingestion.source_cache import fetch_cached, store_cached
from app.ingestion.ssrf_guard import (
    UnsafeURLError,
    assert_public_url,
    is_public_ip,
    truncate_ip,
)
from app.ingestion.yt_clients import (
    is_rate_limit_error,
    live_not_ready,
    write_json_atomic,
    youtube_non_video_reason,
)
from app.media.active_speaker import (
    attribute_windows,
    hold_speaker,
    is_conversation,
    mouth_region,
    normalise_activity,
    speaker_shares,
)
from app.media.camera_inset import is_cornered, nearest_corner, pick_stable_corner
from app.rendering.edit_builder import build_edl_filter, normalize_edits
from app.rendering.encoder import reset_encoder_cache, video_encode_args
from app.rendering.hook_placement import caption_bands, choose_hook_y, choose_margin_v
from app.rendering.panel_layout import build_panel_filtergraph, tile_grid, well_separated
from app.rendering.silence_cutter import (
    keep_ranges_from_silences,
    parse_silencedetect_stderr,
    snap_segments,
    total_duration,
)
from app.rendering.subtitles import PRESETS, write_ass
from app.scoring.candidate_validator import validate
from app.transcription.transcript_merger import merge_continuation_words
from app.transcription.youtube_captions import (
    choose_caption_track,
    parse_json3,
    parse_vtt_captions,
)


def test_ssrf_guard_blocks_private_and_truncates_ip():
    assert is_public_ip("8.8.8.8") is True
    assert is_public_ip("127.0.0.1") is False
    assert is_public_ip("169.254.169.254") is False
    assert is_public_ip("10.0.0.5") is False
    assert is_public_ip("fc00::1") is False

    with pytest.raises(UnsafeURLError):
        assert_public_url("file:///etc/passwd")
    with pytest.raises(UnsafeURLError):
        assert_public_url("http://127.0.0.1:8000/secret")
    with pytest.raises(UnsafeURLError):
        assert_public_url("http://169.254.169.254/latest/meta-data/")

    assert truncate_ip("203.0.113.42") == "203.0.113.0"
    assert truncate_ip("2001:db8:85a3:1234::1").startswith("2001:db8:85a3:")


def test_yt_clients_non_video_reasons_and_atomic_json(tmp_path: Path):
    assert youtube_non_video_reason("https://www.youtube.com/playlist?list=PL123") is not None
    assert youtube_non_video_reason("https://www.youtube.com/@mkbhd") is not None
    assert youtube_non_video_reason("https://www.youtube.com/results?search_query=ai") is not None
    assert youtube_non_video_reason("https://www.youtube.com/channel/UC12345") is not None
    assert youtube_non_video_reason("https://www.youtube.com/watch?v=dQw4w9WgXcQ") is None
    assert youtube_non_video_reason("https://youtu.be/dQw4w9WgXcQ") is None
    assert youtube_non_video_reason("https://www.youtube.com/shorts/dQw4w9WgXcQ") is None

    assert bool(live_not_ready({"is_live": True})) is True
    assert bool(live_not_ready({"live_status": "is_upcoming"})) is True
    assert bool(live_not_ready({"live_status": "post_live"})) is True
    assert bool(live_not_ready({"live_status": "was_live"})) is False
    assert is_rate_limit_error("HTTP Error 429: Too Many Requests") is True
    assert is_rate_limit_error("rate-limited by youtube, try again later") is True
    assert is_rate_limit_error("Invalid video codec") is False

    target = tmp_path / "meta.json"
    write_json_atomic(target, {"ok": True, "n": 42})
    assert json.loads(target.read_text(encoding="utf-8")) == {"ok": True, "n": 42}


def test_source_cache_store_and_hardlink_fetch(tmp_path: Path):
    cache_dir = tmp_path / "cache"
    src = tmp_path / "src.mp4"
    src.write_bytes(b"fake-mp4-payload-123456")
    saved = store_cached("yt-abc123", src, cache_dir=cache_dir, max_gb=5.0)
    assert saved is not None

    dest = tmp_path / "restored.mp4"
    hit = fetch_cached("yt-abc123", dest, cache_dir=cache_dir, ttl_hours=24.0)
    assert hit is not None
    assert dest.read_bytes() == b"fake-mp4-payload-123456"


def test_youtube_captions_json3_vtt_and_track_selection():
    json3 = {
        "events": [
            {
                "tStartMs": 1000,
                "dDurationMs": 2000,
                "segs": [
                    {"utf8": "Hello ", "tOffsetMs": 0},
                    {"utf8": "world!", "tOffsetMs": 800},
                ],
            }
        ]
    }
    segs, words = parse_json3(json3)
    assert len(segs) == 1
    assert segs[0]["text"] == "Hello world!"
    assert len(words) == 2
    assert words[0]["start"] == pytest.approx(1.0)
    assert words[1]["start"] == pytest.approx(1.8)

    vtt = """WEBVTT

00:00:01.000 --> 00:00:03.500
<c>Never </c><00:00:02.000><c>give up</c>
"""
    vtt_segs = parse_vtt_captions(vtt)
    assert len(vtt_segs) == 1
    assert "Never" in vtt_segs[0]["text"]

    info = {
        "subtitles": {"en": [{"ext": "json3", "url": "https://example.com/en.json3"}]},
        "automatic_captions": {"en": [{"ext": "vtt", "url": "https://example.com/auto.vtt"}]},
    }
    chosen = choose_caption_track(info, preferred_lang="en")
    assert chosen is not None
    lang, ext, url = chosen
    assert ext == "json3"
    assert lang == "en"
    assert "en.json3" in url


def test_merge_continuation_words():
    # faster-whisper emits leading spaces on new words and omits them on continuation subwords
    words = [
        {"word": "don", "start": 0.0, "end": 0.2},
        {"word": "'t", "start": 0.2, "end": 0.35},
        {"word": " stop", "start": 0.4, "end": 0.7},
        {"word": "!", "start": 0.7, "end": 0.75},
    ]
    merged = merge_continuation_words(words)
    assert [w["word"].strip() for w in merged] == ["don't", "stop!"]


def test_panel_layout_grid_and_filtergraph():
    cols, rows, tw, th = tile_grid(1080, 1920)
    assert (cols, rows, tw, th) == (2, 2, 540, 960)

    boxes = [
        (100.0, 120.0, 220.0, 260.0),
        (820.0, 120.0, 220.0, 260.0),
        (1500.0, 120.0, 220.0, 260.0),
    ]
    assert well_separated(boxes, frame_w=1920.0) is True
    fg = build_panel_filtergraph(
        input_label="[0:v]",
        output_label="[outv]",
        width=1080,
        height=1920,
        speaker_centers=[0.18, 0.42, 0.65, 0.86],
    )
    assert "xstack=" in fg or "vstack" in fg
    assert "[outv]" in fg


def test_silence_cutter_parsing_and_word_snap():
    stderr = (
        "[silencedetect @ 0x1] silence_start: 2.0\n"
        "[silencedetect @ 0x1] silence_end: 4.5 | silence_duration: 2.5\n"
        "[silencedetect @ 0x1] silence_start: 8.0\n"
        "[silencedetect @ 0x1] silence_end: 10.0 | silence_duration: 2.0\n"
    )
    silences = parse_silencedetect_stderr(stderr, duration=12.0)
    assert len(silences) == 2
    keeps = keep_ranges_from_silences(silences, clip_start=0.0, clip_end=12.0, pad_seconds=0.1)
    assert len(keeps) == 3
    assert total_duration(keeps) < 12.0

    words = [{"start": 1.8, "end": 2.15, "word": "hello"}, {"start": 4.4, "end": 5.0, "word": "world"}]
    snapped = snap_segments([{"start": 0.0, "end": 2.0}, {"start": 4.5, "end": 8.0}], words)
    assert snapped[0]["end"] >= 2.0


def test_hook_placement_avoids_faces_and_captions():
    bands = caption_bands("crop", has_captions=True)
    assert len(bands) >= 1
    y_no_face = choose_hook_y([], layout_mode="crop", has_captions=True)
    y_top_face = choose_hook_y(
        [[(0.3, 0.14, 0.4, 0.24)]],
        layout_mode="crop",
        has_captions=True,
    )
    assert 0.0 <= y_no_face <= 1.0
    assert 0.0 <= y_top_face <= 1.0
    margin = choose_margin_v(1920, [], layout_mode="crop", has_captions=True)
    assert margin >= 0


def test_edit_builder_normalization_and_filter():
    raw = [
        {"type": "flash", "start": 1.0, "end": 1.25},
        {"type": "flash", "start": 2.0, "end": 2.25},
        {"type": "flash", "start": 3.0, "end": 3.25},  # exceeds max 2 flashes
        {"type": "zoom_in", "start": 4.0, "end": 5.5, "intensity": 1.15},
        {"type": "zoom_in", "start": 4.5, "end": 6.0, "intensity": 1.15},  # overlapping zoom dropped
        {"type": "unknown_exec", "start": 7.0, "end": 8.0},  # rejected
    ]
    norm = normalize_edits(raw, duration=15.0)
    types = [e["type"] for e in norm]
    assert "unknown_exec" not in types
    assert types.count("flash") <= 2
    assert types.count("zoom_in") == 1
    flt, applied = build_edl_filter(norm, duration=15.0, width=1080, height=1920, fps=30.0)
    assert flt is None or isinstance(flt, str)
    assert isinstance(applied, list)


def test_encoder_defaults_to_libx264():
    reset_encoder_cache()
    args = video_encode_args("x264")
    assert "libx264" in args


def test_camera_inset_and_active_speaker():
    br_box = (1600.0, 820.0, 260.0, 220.0)
    tl_box = (40.0, 40.0, 260.0, 220.0)
    mid_box = (820.0, 420.0, 260.0, 220.0)
    assert nearest_corner(br_box, 1920.0, 1080.0) == "bottom_right"
    assert nearest_corner(tl_box, 1920.0, 1080.0) == "top_left"
    assert is_cornered(br_box, 1920.0, 1080.0) is True
    assert is_cornered(mid_box, 1920.0, 1080.0) is False
    assert pick_stable_corner([[br_box], [br_box], [tl_box], [br_box]], 1920.0, 1080.0) == "bottom_right"

    mx, my, mw, mh = mouth_region((100.0, 100.0, 120.0, 120.0), 1920, 1080)
    assert mw > 0 and mh > 0 and my > 100

    left = normalise_activity([0.1, 0.9, 0.1, 0.85])
    right = normalise_activity([0.85, 0.1, 0.9, 0.1])
    attr = attribute_windows(left, right, [0.9, 0.9, 0.9, 0.9])
    assert len(attr) == 4
    l_share, r_share, votes = speaker_shares(attr)
    assert votes >= 3 and l_share > 0 and r_share > 0
    assert is_conversation(attr) is True
    held = hold_speaker([0, 1, 0, 0, 1, 1, 1], min_hold=2)
    assert len(held) == 7


def test_heatmap_signals_and_twitch_parser():
    assert parse_twitch_vod_id("https://www.twitch.tv/videos/2184920194") == "2184920194"
    assert parse_twitch_vod_id("https://www.youtube.com/watch?v=abc") is None

    hm = extract_youtube_heatmap({
        "heatmap": [
            {"start_time": 0, "end_time": 10, "value": 0.1},
            {"start_time": 10, "end_time": 20, "value": 0.95},
            {"start_time": 20, "end_time": 30, "value": 0.2},
        ]
    })
    assert len(hm) == 3
    assert heat_for_span(hm, 10, 20) > heat_for_span(hm, 0, 10)
    cands = [
        {"start": 0, "end": 10, "score": 6.5},
        {"start": 10, "end": 20, "score": 6.5},
    ]
    boosted = boost_candidates_with_heatmap(cands, hm)
    assert boosted[1]["score"] > boosted[0]["score"]
    hot = best_hot_stretch(hm, total_seconds=30.0, length_seconds=10.0, lead_seconds=0.0)
    assert hot is not None and 5.0 <= hot[0] <= 12.0


def test_cine_caption_preset_and_sparse_speech_validation(tmp_path: Path):
    assert "cine" in PRESETS
    ass_path = tmp_path / "cine.ass"
    write_ass(
        [{"start": 0.5, "end": 2.5, "text": "Cinema caption test here", "words": [
            {"word": "Cinema", "start": 0.5, "end": 1.0},
            {"word": "caption", "start": 1.0, "end": 1.5},
            {"word": "test", "start": 1.5, "end": 2.0},
            {"word": "here", "start": 2.0, "end": 2.5},
        ]}],
        dest=ass_path,
        style="cine",
        width=1080,
        height=1920,
        clip_duration=3.0,
    )
    body = ass_path.read_text(encoding="utf-8")
    assert "Dialogue:" in body
    assert "FF5A1F" in body.upper() or "1F5AFF" in body.upper()

    silent_cand = [{"start": 10.0, "end": 35.0, "title": "Action Highlight", "score": 7.2}]
    accepted_strict, _ = validate(
        silent_cand, segments=[], duration=120.0, min_duration=15.0, max_duration=60.0, allow_sparse_speech=False
    )
    assert accepted_strict == []
    accepted_sparse, _ = validate(
        silent_cand, segments=[], duration=120.0, min_duration=15.0, max_duration=60.0, allow_sparse_speech=True
    )
    assert len(accepted_sparse) == 1
