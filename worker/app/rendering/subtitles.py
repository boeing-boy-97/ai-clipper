"""Build SRT + styled ASS captions from transcript segments (timings preserved)."""
from __future__ import annotations

import logging
from pathlib import Path

log = logging.getLogger(__name__)

MAX_CHARS_PER_LINE = 42
MAX_WORDS_PER_CUE = 9

PRESETS = {
    # name: (font, font_size, primary, outline, back, bold, alignment, margin_v)
    "clean":         ("DejaVu Sans", 58, "&H00FFFFFF", "&H00000000", 3, 0, 2, 170),
    "bold_keyword":  ("DejaVu Sans", 66, "&H00FFFFFF", "&H00000000", 4, 1, 2, 190),
    "minimal":       ("DejaVu Sans", 48, "&H00F0F0F0", "&H50000000", 2, 0, 2, 140),
    "large_social":  ("DejaVu Sans", 78, "&H00FFFFFF", "&H000000FF", 6, 1, 2, 230),
}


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
    # If the cue was still too long for two lines, trim rather than let ass clip it mid-glyph.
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


def clip_segments(segments: list[dict], start: float, end: float) -> list[dict]:
    """Re-base transcript segments onto the clip timeline and split long ones."""
    out: list[dict] = []
    for seg in segments:
        s = max(seg["start"], start)
        e = min(seg["end"], end)
        if e - s < 0.25:
            continue
        text = seg["text"].strip()
        if not text:
            continue
        words = text.split()
        if len(words) <= MAX_WORDS_PER_CUE:
            out.append({"start": s - start, "end": e - start, "text": text})
            continue
        # split long segments into even cues so captions stay readable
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


def write_ass(cues: list[dict], dest: Path, style: str = "bold_keyword", *,
              width: int = 1080, height: int = 1920) -> Path:
    font, size, primary, outline_c, outline, bold, align, margin_v = PRESETS.get(style, PRESETS["bold_keyword"])
    scale = height / 1920
    header = f"""[Script Info]
ScriptType: v4.00+
PlayResX: {width}
PlayResY: {height}
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,{font},{max(24, int(size * scale))},{primary},&H00FFFFFF,{outline_c},&H80000000,{bold},0,0,0,100,100,0,0,1,{outline},1,{align},80,80,{int(margin_v * scale)},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""
    lines = [header]
    per_line = chars_per_line(width, max(24, int(size * scale)))
    for cue in cues:
        text = _wrap(cue["text"].strip(), per_line)
        if style in ("bold_keyword", "large_social"):
            # emphasise the longest word — cheap, effective "keyword pop" look
            words = cue["text"].split()
            if words:
                kw = max(words, key=len)
                if len(kw) > 3:
                    text = text.replace(kw, "{\\c&H00FFFF&}" + kw + "{\\c&HFFFFFF&}", 1)
        lines.append(
            f"Dialogue: 0,{_fmt_ass(cue['start'])},{_fmt_ass(cue['end'])},Default,,0,0,0,,{text}"
        )
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return dest
