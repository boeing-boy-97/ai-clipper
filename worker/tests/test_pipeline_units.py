"""Unit tests that need no network, no ffmpeg and no database."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.rendering.cropper import output_size, video_filter  # noqa: E402
from app.rendering.subtitles import clip_segments, write_srt  # noqa: E402
from app.scoring import clip_scorer  # noqa: E402
from app.scoring.candidate_validator import validate  # noqa: E402
from app.transcription.transcript_merger import merge  # noqa: E402


SEGMENTS = [
    {"start": 0.0, "end": 4.0, "text": "Welcome to the show, today we talk about mistakes.", "idx": 0},
    {"start": 4.0, "end": 9.5, "text": "The biggest mistake beginners make is skipping fundamentals.", "idx": 1},
    {"start": 10.0, "end": 18.0, "text": "You need to practise the basics every single day without exception.", "idx": 2},
    {"start": 19.0, "end": 30.0, "text": "That is how you build real skill over time and avoid burnout.", "idx": 3},
]


def test_crop_filter_has_target_dimensions():
    f = video_filter("9:16")
    assert "scale=1080:1920" in f and "crop=1080:1920" in f
    assert output_size("1:1") == (1080, 1080)
    assert output_size("16:9") == (1920, 1080)


def test_crop_bias_is_clamped():
    # bias is edge-based: 0 = left edge, 0.5 = centre, 1 = right edge; out-of-range clamps
    assert "(iw-1080)*1.000" in video_filter("9:16", 2.0)
    assert "(iw-1080)*0.000" in video_filter("9:16", -3)
    assert "(iw-1080)*0.500" in video_filter("9:16")


def test_validator_rejects_bad_ranges():
    valid, rejected = validate(
        [
            {"start": -5, "end": 20, "scores": {"hook": 5}},
            {"start": 10, "end": 10.5, "scores": {"hook": 5}},
            {"start": 0, "end": 9.5, "scores": {"hook": 9, "clarity": 9, "standalone": 8, "value": 8, "emotion": 4, "ending": 7}},
            {"start": 0, "end": 25, "scores": {"hook": 6, "clarity": 6, "standalone": 6, "value": 6, "emotion": 3, "ending": 5}},
        ],
        segments=SEGMENTS, duration=30.0, min_duration=8, max_duration=30,
    )
    assert len(valid) >= 1
    # negative starts are clamped to 0 rather than passed to ffmpeg
    assert all(v["start"] >= 0 for v in valid)
    assert any("too short" in r["rejected_reason"] for r in rejected)


def test_validator_drops_overlaps():
    base = {"hook": 8, "clarity": 8, "standalone": 8, "value": 8, "emotion": 5, "ending": 7}
    valid, _ = validate(
        [
            {"start": 0, "end": 20, "scores": base},
            {"start": 2, "end": 21, "scores": base},
        ],
        segments=SEGMENTS, duration=30.0, min_duration=8, max_duration=30,
    )
    assert len(valid) == 1


def test_validator_snaps_to_sentence_boundaries():
    valid, _ = validate(
        [{"start": 4.6, "end": 17.4, "scores": {"hook": 9, "clarity": 9, "standalone": 9, "value": 8, "emotion": 4, "ending": 8}}],
        segments=SEGMENTS, duration=30.0, min_duration=8, max_duration=30,
    )
    assert valid
    assert abs(valid[0]["start"] - 3.65) < 0.2  # snapped to 4.0 minus lead-in


def test_scorer_respects_weights():
    good = {"start": 0, "end": 40, "scores": {"hook": 10, "clarity": 10, "standalone": 10, "value": 10, "emotion": 10, "ending": 10}}
    bad = {"start": 0, "end": 40, "scores": {"hook": 2, "clarity": 3, "standalone": 2, "value": 3, "emotion": 2, "ending": 3}}
    assert clip_scorer.score_candidate(good)[0] > clip_scorer.score_candidate(bad)[0]


def test_select_best_dedupes_topics():
    same_topic = [
        {"start": 0, "end": 40, "hook": "the biggest mistake beginners make daily", "transcript_excerpt": "biggest mistake beginners make daily practice",
         "scores": {"hook": 9, "clarity": 9, "standalone": 9, "value": 9, "emotion": 9, "ending": 9}},
        {"start": 50, "end": 90, "hook": "the biggest mistake beginners make daily", "transcript_excerpt": "biggest mistake beginners make daily practice",
         "scores": {"hook": 9, "clarity": 9, "standalone": 9, "value": 9, "emotion": 9, "ending": 9}},
        {"start": 100, "end": 140, "hook": "how to price consulting work properly", "transcript_excerpt": "pricing consulting retainers clients value",
         "scores": {"hook": 8, "clarity": 8, "standalone": 8, "value": 8, "emotion": 8, "ending": 8}},
    ]
    picked = clip_scorer.select_best(same_topic, wanted=2)
    assert len(picked) == 2
    assert any("price" in (p.get("hook") or "") for p in picked)


def test_heuristic_fallback_produces_candidates():
    cands = clip_scorer.heuristic_candidates(SEGMENTS, min_d=8, max_d=30, wanted=2)
    assert cands and all(c["end"] > c["start"] for c in cands)


def test_caption_cues_are_rebased_and_readable():
    cues = clip_segments(SEGMENTS, 4.0, 30.0)
    assert cues and cues[0]["start"] >= 0
    assert max(len(c["text"].split()) for c in cues) <= 9


def test_srt_written(tmp_path):
    out = write_srt(clip_segments(SEGMENTS, 4.0, 20.0), tmp_path / "c.srt")
    body = out.read_text()
    assert "-->" in body and body.strip().endswith(cues_text_line := body.strip().splitlines()[-1])


def test_transcript_merge_restores_offsets():
    merged = merge([
        {"offset": 0.0, "payload": {"language": "en", "segments": [{"start": 1.0, "end": 3.0, "text": "hello there"}]}},
        {"offset": 600.0, "payload": {"language": "en", "segments": [{"start": 1.0, "end": 3.0, "text": "second chunk"}]}},
    ])
    assert merged["segments"][1]["start"] == 601.0
    assert merged["word_count"] == 4
    assert [s["idx"] for s in merged["segments"]] == [0, 1]
