"""Caption styling + render-option validation.

These cover the paths the editor's controls now drive, so a regression shows up as a
failing test rather than as a broken MP4 in production.
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.pipeline.orchestrator import render_options  # noqa: E402
from app.rendering.subtitles import (  # noqa: E402
    clip_segments, hex_to_ass, resolve_font, write_ass, write_srt, write_vtt,
)

CUES = [
    {"start": 0.0, "end": 1.5, "text": "This is the first caption"},
    {"start": 1.5, "end": 3.0, "text": "and this second one is considerably longer than two lines of text will hold on screen"},
]


def test_hex_to_ass_converts_to_bgr():
    assert hex_to_ass("#FF0000") == "&H000000FF"
    assert hex_to_ass("#315e91") == "&H00915E31"
    assert hex_to_ass("not-a-colour", default="&H00FFFFFF") == "&H00FFFFFF"
    assert hex_to_ass(None) == "&H00FFFFFF"


def test_unknown_fonts_fall_back_instead_of_tofu():
    assert resolve_font("Comic Sans") == "DejaVu Sans"
    assert resolve_font("Inter") == "DejaVu Sans"
    assert resolve_font(None) == "DejaVu Sans"


def test_ass_uses_requested_font_size_colour_and_position(tmp_path):
    out = write_ass(CUES[:1], tmp_path / "a.ass", "clean", width=1080, height=1920,
                    font_size=90, text_color="#FFEE00", position="top")
    text = out.read_text()
    style = next(l for l in text.splitlines() if l.startswith("Style: Default"))
    fields = [f.strip() for f in style.split(": ", 1)[1].split(",")]
    assert fields[0] == "Default"
    assert fields[1] == "DejaVu Sans"      # Fontname
    assert fields[2] == "90"               # Fontsize (no scaling at 1080x1920)
    assert fields[3] == "&H0000EEFF"       # PrimaryColour, BGR of #FFEE00
    assert fields[18] == "8"               # Alignment 8 == top centre
    assert "Dialogue:" in text


def test_background_toggle_switches_border_style(tmp_path):
    plain = (tmp_path / "plain.ass", )
    a = write_ass(CUES[:1], tmp_path / "p.ass", "clean", background=False).read_text()
    b = write_ass(CUES[:1], tmp_path / "b.ass", "clean", background=True).read_text()
    assert ",1," in next(l for l in a.splitlines() if l.startswith("Style: Default"))
    assert ",3," in next(l for l in b.splitlines() if l.startswith("Style: Default"))


def test_keyword_highlight_uses_configured_colour(tmp_path):
    out = write_ass(CUES[:1], tmp_path / "k.ass", "bold_keyword", highlight_color="#00FF00")
    assert "\\c&H0000FF00&" in out.read_text()


def test_braces_in_transcript_cannot_inject_ass_overrides(tmp_path):
    cues = [{"start": 0.0, "end": 1.0, "text": "{\\an8\\pos(0,0)}hacked"}]
    text = write_ass(cues, tmp_path / "i.ass", "clean").read_text()
    dialogue = next(l for l in text.splitlines() if l.startswith("Dialogue:"))
    body = dialogue.rsplit(",,", 1)[1]
    assert "{" not in body and "}" not in body
    assert "\\an8" not in body and "\\pos" not in body
    assert "hacked" in body          # text survives, only the markup is neutralised


def test_cues_are_split_and_rebased_to_the_clip(tmp_path):
    segs = [
        {"start": 10.0, "end": 14.0, "text": "one two three"},
        {"start": 14.0, "end": 20.0, "text": " ".join(f"w{i}" for i in range(20))},
    ]
    cues = clip_segments(segs, 12.0, 20.0)
    assert cues[0]["start"] == 0.0                       # clipped at the clip start
    assert all(c["start"] >= 0 and c["end"] <= 8.0 for c in cues)
    assert max(len(c["text"].split()) for c in cues) <= 9


def test_srt_and_vtt_export_same_cues(tmp_path):
    srt = write_srt(CUES, tmp_path / "c.srt").read_text()
    vtt = write_vtt(CUES, tmp_path / "c.vtt").read_text()
    assert srt.startswith("1\n00:00:00,000 --> 00:00:01,500")
    assert vtt.startswith("WEBVTT")
    assert "00:00:01.500 --> 00:00:03.000" in vtt
    assert CUES[0]["text"] in srt and CUES[0]["text"] in vtt


def test_render_options_clamp_hostile_values():
    opts = render_options({"caption_size": 9999, "crop_bias": -5, "caption_position": "sideways"})
    assert opts["font_size"] == 120
    assert opts["crop_bias"] == 0.0
    assert opts["position"] == "bottom"

    opts = render_options({"caption_size": "abc", "crop_bias": "abc"})
    assert opts["font_size"] is None
    assert opts["crop_bias"] == 0.5


def test_render_options_pass_through_valid_values():
    opts = render_options({
        "caption_font": "Inter", "caption_size": 72, "caption_color": "#20242B",
        "caption_background": True, "keyword_highlight_color": "#238568",
        "caption_position": "middle", "crop_bias": 0.25,
    })
    assert opts == {
        "font": "Inter", "font_size": 72, "text_color": "#20242B",
        "highlight_color": "#238568", "background": True, "position": "middle",
        "crop_bias": 0.25,
    }
