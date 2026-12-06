"""Build SRT + styled ASS captions from transcript segments (timings preserved).

Styling is parameterised so the editor's caption controls map to real ASS fields:
font, size, text colour, highlight colour, box background and vertical position.
Every value is validated/clamped here — ASS is a text format and a stray `{` or an
out-of-range number would corrupt the file or the render.
"""
from __future__ import annotations

import logging
import re
from pathlib import Path

log = logging.getLogger(__name__)

MAX_CHARS_PER_LINE = 42
MAX_WORDS_PER_CUE = 9

# name: (font, font_size, primary, outline, bold, alignment, margin_v)
PRESETS = {
    "clean":         ("DejaVu Sans", 58, "&H00FFFFFF", 3, 0, 2, 170),
    "bold_keyword":  ("DejaVu Sans", 66, "&H00FFFFFF", 4, 1, 2, 190),
    "minimal":       ("DejaVu Sans", 48, "&H00F0F0F0", 2, 0, 2, 140),
    "large_social":  ("DejaVu Sans", 78, "&H00FFFFFF", 6, 1, 2, 230),
}

# Fonts we know are present in the worker image. Anything else falls back to DejaVu Sans
# rather than producing a render full of tofu boxes.
ALLOWED_FONTS = {
    "inter": "DejaVu Sans",
    "dejavu sans": "DejaVu Sans",
    "roboto": "DejaVu Sans",
    "montserrat": "DejaVu Sans",
    "system": "DejaVu Sans",
}

SAFE_POSITIONS = {"bottom", "middle", "top"}
_HEX6 = re.compile(r"^#[0-9a-fA-F]{6}$")


def _fmt_srt(t: float) -> str:
    t = max(0.0, t)
    h, rem = divmod(t, 3600)
    m, s = divmod(rem, 60)
    return f"{int(h):02d}:{int(m):02d}:{int(s):02d},{int((s % 1) * 1000):03d}"


def _fmt_ass(t: float) -> str:
    t = max(0.0, t)
    h, rem = divmod(t, 3600)
    m, s = divmod(rem, 60)
    return f"{int(h):01d}:{int(m):02d}:{int(s):05.2f}"


def _wrap(text: str, max_chars: int = MAX_CHARS_PER_LINE) -> str:
    """Wrap to at most two lines. Keeps overflow off-screen by capping at max_chars."""
    words, lines, current = text.split(), [], ""
    for w in words:
        if len(current) + len(w) + 1 > max_chars and current:
            lines.append(current)
            current = w
        else:
            current = f"{current} {w}".strip()
    if current:
        lines.append(current)
    if len(lines) > 2:
        lines = lines[:2]
    return "\\N".join(lines)


def chars_per_line(width: int, font_size: int, margin: int = 80) -> int:
    """Approximate how many glyphs of this font size fit inside the safe area.

    DejaVu Sans averages ~0.52em per glyph; using the real frame width keeps captions
    inside the safe area on every aspect ratio instead of a fixed guess.
    """
    usable = max(1, width - margin * 2)
    return max(12, int(usable / (font_size * 0.52)))


def hex_to_ass(hex_colour: str | None, default: str = "&H00FFFFFF") -> str:
    """#RRGGBB -> ASS &HAABBGGRR (ASS is BGR with an alpha byte)."""
    if not hex_colour or not _HEX6.match(hex_colour.strip()):
        return default
    v = hex_colour.strip().lstrip("#")
    return f"&H00{v[4:6]}{v[2:4]}{v[0:2]}".upper()


def resolve_font(name: str | None) -> str:
    if not name:
        return "DejaVu Sans"
    return ALLOWED_FONTS.get(name.strip().lower(), "DejaVu Sans")


def clip_segments(segments: list[dict], start: float, end: float) -> list[dict]:
    """Re-base transcript segments onto the clip timeline and split long ones."""
    out: list[dict] = []
    for seg in segments:
        s = max(seg["start"], start)
        e = min(seg["end"], end)
        if e - s < 0.25:
            continue
        text = (seg.get("text") or "").strip()
        if not text:
            continue
        words = text.split()
        if len(words) <= MAX_WORDS_PER_CUE:
            out.append({"start": s - start, "end": e - start, "text": text})
            continue
        parts = [words[i : i + MAX_WORDS_PER_CUE] for i in range(0, len(words), MAX_WORDS_PER_CUE)]
        span = (e - s) / len(parts)
        for i, part in enumerate(parts):
            out.append({
                "start": round(s - start + i * span, 3),
                "end": round(s - start + (i + 1) * span, 3),
                "text": " ".join(part),
            })
    return out


def write_srt(cues: list[dict], dest: Path) -> Path:
    dest.parent.mkdir(parents=True, exist_ok=True)
    blocks = []
    for i, cue in enumerate(cues, 1):
        blocks.append(f"{i}\n{_fmt_srt(cue['start'])} --> {_fmt_srt(cue['end'])}\n{cue['text'].strip()}\n")
    dest.write_text("\n".join(blocks), encoding="utf-8")
    return dest


def write_vtt(cues: list[dict], dest: Path) -> Path:
    """WebVTT export — same cues as the burned-in captions, for players and platforms."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    def stamp(t: float) -> str:
        t = max(0.0, t)
        h, rem = divmod(t, 3600)
        m, s = divmod(rem, 60)
        return f"{int(h):02d}:{int(m):02d}:{s:06.3f}"
    lines = ["WEBVTT", ""]
    for i, cue in enumerate(cues, 1):
        lines.append(str(i))
        lines.append(f"{stamp(cue['start'])} --> {stamp(cue['end'])}")
        lines.append(cue["text"].strip())
        lines.append("")
    dest.write_text("\n".join(lines), encoding="utf-8")
    return dest


def _escape_ass_text(text: str) -> str:
    """The only characters ASS treats specially are braces (override blocks)."""
    return text.replace("\\", "/").replace("{", "(").replace("}", ")").replace("\n", " ")


def write_ass(
    cues: list[dict],
    dest: Path,
    style: str = "bold_keyword",
    *,
    width: int = 1080,
    height: int = 1920,
    font: str | None = None,
    font_size: int | None = None,
    text_color: str | None = None,
    highlight_color: str | None = None,
    background: bool = False,
    position: str = "bottom",
) -> Path:
    """Write a styled ASS subtitle file.

    `background=True` switches to BorderStyle=3 (opaque box) using BackColour, which is the
    ASS equivalent of the "caption background" toggle in the editor.
    """
    preset_font, preset_size, preset_primary, outline, bold, align, margin_v = PRESETS.get(
        style, PRESETS["bold_keyword"]
    )
    scale = height / 1920
    size = max(24, int((font_size or preset_size) * scale))
    font_name = resolve_font(font or preset_font)
    primary = hex_to_ass(text_color, preset_primary) if text_color else preset_primary
    highlight = hex_to_ass(highlight_color, "&H0000FFFF") if highlight_color else "&H0000FFFF"

    pos = position if position in SAFE_POSITIONS else "bottom"
    align = {"bottom": 2, "middle": 5, "top": 8}[pos]
    margin_v = {"bottom": int(margin_v * scale), "middle": 0, "top": int(120 * scale)}[pos]

    border_style = 3 if background else 1
    back_colour = "&H80000000" if background else "&H80000000"

    header = f"""[Script Info]
ScriptType: v4.00+
PlayResX: {width}
PlayResY: {height}
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,{font_name},{size},{primary},&H00FFFFFF,&H00000000,{back_colour},{bold},0,0,0,100,100,0,0,{border_style},{outline if not background else 1},1,{align},80,80,{margin_v},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""
    lines = [header]
    per_line = chars_per_line(width, size)
    for cue in cues:
        raw = (cue.get("text") or "").strip()
        text = _wrap(_escape_ass_text(raw), per_line)
        if style in ("bold_keyword", "large_social"):
            # emphasise the longest word — cheap, effective "keyword pop" look
            words = raw.split()
            if words:
                kw = max(words, key=len)
                if len(kw) > 3 and kw in text:
                    text = text.replace(kw, f"{{\\c{highlight}&}}{kw}{{\\c{primary}&}}", 1)
        lines.append(
            f"Dialogue: 0,{_fmt_ass(cue['start'])},{_fmt_ass(cue['end'])},Default,,0,0,0,,{text}"
        )
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return dest
