"""Per-platform metadata generation: clamping, fallbacks and hostile model output."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.ai import metadata_generator as mg  # noqa: E402

CLIP = {"id": "c1", "title": "Why most intros fail", "caption_text": "Because they start with a greeting."}


def test_fallback_reuses_the_clip_and_invents_nothing():
    out = mg.fallback_metadata(CLIP)
    assert out["source"] == "fallback"
    assert out["youtube"]["title"] == "Why most intros fail"
    assert "greeting" in out["youtube"]["description"]
    assert out["youtube"]["hashtags"] == []


def test_fallback_clamps_every_platform():
    long = "word " * 900
    out = mg.fallback_metadata({"title": long, "caption_text": long})
    assert len(out["youtube"]["title"]) <= mg.LIMITS["youtube"]["title"]
    assert len(out["youtube"]["description"]) <= mg.LIMITS["youtube"]["description"]
    assert len(out["instagram"]["caption"]) <= mg.LIMITS["instagram"]["caption"]
    assert len(out["tiktok"]["caption"]) <= mg.LIMITS["tiktok"]["caption"]


def test_hashtags_are_normalised_deduped_and_capped():
    out = mg._hashtags(["#good tag", "##bad", "ok_one", "ok_one", "second"], 3)
    assert out == ["#goodtag", "#bad", "#ok_one"]
    out = mg._hashtags([f"tag{i}" for i in range(40)], 5)
    assert len(out) == 5


def test_clean_cuts_on_a_word_boundary():
    assert mg._clean("alpha beta gamma delta", 12) == "alpha beta"
    assert mg._clean("short", 50) == "short"
    assert mg._clean(None, 10) == ""


def test_no_ai_key_returns_fallback(monkeypatch=None):
    # CONFIG_AI_AVAILABLE reads the real config; force it false for this assertion.
    original = mg.CONFIG_AI_AVAILABLE
    mg.CONFIG_AI_AVAILABLE = lambda: False
    try:
        out = mg.generate_metadata(clip=CLIP, platforms=["youtube", "instagram"])
        assert out["source"] == "fallback"
    finally:
        mg.CONFIG_AI_AVAILABLE = original


def test_ai_failure_falls_back_instead_of_raising():
    original_avail = mg.CONFIG_AI_AVAILABLE
    original_gen = mg.gemini_client.generate_json

    def boom(*_a, **_k):
        raise mg.gemini_client.AIError("upstream 503")

    mg.CONFIG_AI_AVAILABLE = lambda: True
    mg.gemini_client.generate_json = boom
    try:
        out = mg.generate_metadata(clip=CLIP, platforms=["youtube"])
        assert out["source"] == "fallback"
        assert out["youtube"]["title"] == CLIP["title"]
    finally:
        mg.CONFIG_AI_AVAILABLE = original_avail
        mg.gemini_client.generate_json = original_gen


def test_ai_output_is_clamped_and_marked_generated():
    original_avail = mg.CONFIG_AI_AVAILABLE
    original_gen = mg.gemini_client.generate_json
    mg.CONFIG_AI_AVAILABLE = lambda: True
    mg.gemini_client.generate_json = lambda *a, **k: {
        "youtube": {"title": "x" * 400, "description": "d", "hashtags": ["#a"], "tags": ["t"]},
        "instagram": {"caption": "y" * 5000, "hashtags": ["#b"]},
    }
    try:
        out = mg.generate_metadata(clip=CLIP, platforms=["youtube", "instagram"])
        assert out["source"] == "ai"
        assert len(out["youtube"]["title"]) == mg.LIMITS["youtube"]["title"]
        assert len(out["instagram"]["caption"]) <= mg.LIMITS["instagram"]["caption"]
    finally:
        mg.CONFIG_AI_AVAILABLE = original_avail
        mg.gemini_client.generate_json = original_gen


def test_empty_ai_response_prefers_the_honest_fallback():
    original_avail = mg.CONFIG_AI_AVAILABLE
    original_gen = mg.gemini_client.generate_json
    mg.CONFIG_AI_AVAILABLE = lambda: True
    mg.gemini_client.generate_json = lambda *a, **k: {"youtube": {}}
    try:
        out = mg.generate_metadata(clip=CLIP, platforms=["youtube"])
        # An empty title falls back to the clip's own title, so this is usable, not blank.
        assert out["youtube"]["title"] == CLIP["title"]
    finally:
        mg.CONFIG_AI_AVAILABLE = original_avail
        mg.gemini_client.generate_json = original_gen
