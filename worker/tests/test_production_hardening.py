"""Offline unit tests for production hardening fixes in worker/app."""
from __future__ import annotations

from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.ai import moment_detector
from app.pipeline import state_manager
from app.pipeline.state_manager import JobTimeoutError, StageCancelled, StateManager, set_abort_check
from app.rendering import output_validator
from app.media.probe import MediaError


def test_state_manager_aborts_when_lease_is_lost(monkeypatch):
    monkeypatch.setattr(state_manager.repository, "cancelled", lambda _jid: False)
    sm = StateManager({"id": "job-1", "stage": "transcribing", "progress": 40})
    set_abort_check(lambda: "lease_lost")
    try:
        with pytest.raises(StageCancelled, match="lease lost"):
            sm.check_cancelled()
    finally:
        set_abort_check(None)


def test_state_manager_aborts_on_job_timeout(monkeypatch):
    monkeypatch.setattr(state_manager.repository, "cancelled", lambda _jid: False)
    sm = StateManager({"id": "job-2", "stage": "rendering", "progress": 75})
    set_abort_check(lambda: "timeout")
    try:
        with pytest.raises(JobTimeoutError, match="timeout"):
            sm.check_cancelled()
    finally:
        set_abort_check(None)


def test_moment_detector_drops_out_of_window_hallucinated_timestamps(monkeypatch):
    monkeypatch.setattr(
        moment_detector,
        "CONFIG",
        replace(moment_detector.CONFIG, analyze_provider="gemini", ai_section_seconds=120),
    )

    def _fake_generate_json(prompt, **kwargs):
        return {
            "candidates": [
                {"start_seconds": 10.0, "end_seconds": 45.0, "title": "Valid clip"},
                {"start_seconds": 500.0, "end_seconds": 540.0, "title": "Hallucinated future"},
                {"start_seconds": 50.0, "end_seconds": 40.0, "title": "Reversed"},
                {"start_seconds": "bad", "end_seconds": 30.0, "title": "Non-numeric"},
            ]
        }

    monkeypatch.setattr(moment_detector.gemini_client, "generate_json", _fake_generate_json)
    segments = [
        {"start": float(i * 10), "end": float(i * 10 + 9), "text": "word " * 12}
        for i in range(6)
    ]
    out = moment_detector.detect_moments(
        segments=segments,
        duration=60.0,
        settings={"min_duration": 20, "max_duration": 50, "clip_count": 3},
        api_key="test-key",
    )
    assert len(out) == 1
    assert out[0]["title"] == "Valid clip"


def test_output_validator_checks_fps_and_required_captions(tmp_path: Path, monkeypatch):
    fake_mp4 = tmp_path / "clip.mp4"
    fake_mp4.write_bytes(b"0" * 20_000)

    good_info = SimpleNamespace(
        width=1080,
        height=1920,
        duration_seconds=15.0,
        video_codec="h264",
        has_audio=True,
        frame_rate=30.0,
        as_dict=lambda: {"width": 1080, "height": 1920, "duration_seconds": 15.0, "has_audio": True},
    )
    monkeypatch.setattr(output_validator, "probe", lambda _p: good_info)

    # Missing required subtitle file raises MediaError
    missing_srt = tmp_path / "missing.srt"
    with pytest.raises(MediaError, match="subtitle"):
        output_validator.validate_output(
            fake_mp4,
            expected_width=1080,
            expected_height=1920,
            expected_duration=15.0,
            srt_path=missing_srt,
            require_captions=True,
        )

    # Present non-empty subtitle file succeeds
    good_srt = tmp_path / "clip.srt"
    good_srt.write_text("1\n00:00:00,000 --> 00:00:02,000\nHello world\n", encoding="utf-8")
    res = output_validator.validate_output(
        fake_mp4,
        expected_width=1080,
        expected_height=1920,
        expected_duration=15.0,
        srt_path=good_srt,
        require_captions=True,
    )
    assert res["width"] == 1080

    # Zero frame rate raises MediaError
    zero_fps = SimpleNamespace(**{**good_info.__dict__, "frame_rate": 0.0})
    monkeypatch.setattr(output_validator, "probe", lambda _p: zero_fps)
    with pytest.raises(MediaError, match="frame rate"):
        output_validator.validate_output(
            fake_mp4,
            expected_width=1080,
            expected_height=1920,
            expected_duration=15.0,
        )


def test_config_exposes_timeout_and_fallback_flag():
    from app.config import CONFIG

    assert CONFIG.job_timeout_seconds >= 60
    assert isinstance(CONFIG.allow_heuristic_fallback, bool)
