"""Build SRT, VTT, and OpenShorts-inspired styled ASS captions + hook overlays.

Styling is parameterised so every control in the Clip Editor drives real ASS fields:
- Presets:
  * Classic: `clean`, `bold_keyword`, `minimal`, `large_social`
  * Word-level active-word (OpenShorts-inspired):
    - `word_pop`:  3–5 word lines where each spoken word lights up on time
    - `hormozi`:   bold uppercase 3-word punch chunks with crisp highlight pop
    - `pill`:      rounded dark box (`BorderStyle=3`) with bright accent active word
    - `one_word`:  rapid single-word high-retention Shorts/TikTok captioning
- Optional `hook_text` overlay burned into the top safe zone for the first N seconds.
- Optional word-level timestamps from Whisper (`seg["words"]`), with smooth
  character-weighted timing fallback when word timestamps are absent.
- Strict ASS brace escaping so hostile transcript/hook text can never inject overrides.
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
    # OpenShorts-inspired active-word & editorial presets
    "word_pop":      ("DejaVu Sans", 70, "&H00FFFFFF", 5, 1, 2, 220),
    "hormozi":       ("DejaVu Sans", 76, "&H00FFFFFF", 6, 1, 2, 240),
    "pill":          ("DejaVu Sans", 62, "&H00FFFFFF", 2, 1, 2, 200),
    "one_word":      ("DejaVu Sans", 88, "&H00FFFFFF", 6, 1, 5, 0),
    "lime":          ("DejaVu Sans", 72, "&H00FFFFFF", 5, 1, 2, 220),
    "cinema_serif":  ("DejaVu Serif", 60, "&H00F8F4EC", 3, 1, 2, 185),
    # OpenShorts Pro Mode caption preset: clean sentence case, soft shadow, warm orange active word
    "cine":          ("DejaVu Sans", 56, "&H33FFFFFF", 0, 1, 2, 195),
}

WORD_LEVEL_STYLES = frozenset({"word_pop", "hormozi", "pill", "one_word", "lime", "cine"})
SAFE_CAPTION_STYLES = frozenset(PRESETS.keys())

# Fonts we know are present in the worker image. Anything else falls back to DejaVu Sans
# rather than producing a render full of tofu boxes.
ALLOWED_FONTS = {
    "inter": "DejaVu Sans",
    "dejavu sans": "DejaVu Sans",
    "dejavu serif": "DejaVu Serif",
    "noto serif": "DejaVu Serif",
    "georgia": "DejaVu Serif",
    "roboto": "DejaVu Sans",
    "montserrat": "DejaVu Sans",
    "anton": "DejaVu Sans",
    "system": "DejaVu Sans",
}

SAFE_POSITIONS = {"bottom", "middle", "top", "seam"}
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
    """Approximate how many glyphs of this font size fit inside the safe area."""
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


def _extract_rebased_words(seg: dict, clip_start: float, clip_end: float, offset_shift: float = 0.0) -> list[dict]:
    raw_words = seg.get("words")
    if not isinstance(raw_words, list) or not raw_words:
        return []
    out: list[dict] = []
    for item in raw_words:
        if not isinstance(item, dict):
            continue
        w_text = str(item.get("word") or item.get("text") or "").strip()
        if not w_text:
            continue
        try:
            ws = float(item["start"])
            we = float(item["end"])
        except (KeyError, TypeError, ValueError):
            continue
        if we <= clip_start or ws >= clip_end:
            continue
        rs = round(max(ws, clip_start) - clip_start + offset_shift, 3)
        re_ = round(min(we, clip_end) - clip_start + offset_shift, 3)
        if re_ <= rs:
            re_ = round(rs + 0.08, 3)
        out.append({"word": w_text, "start": rs, "end": re_})
    return out


def _synthesize_words(text: str, start: float, end: float) -> list[dict]:
    """Proportional character-weighted word timings when Whisper word timestamps are absent."""
    tokens = text.split()
    if not tokens:
        return []
    span = max(0.1, float(end) - float(start))
    weights = [max(1, len(tok)) for tok in tokens]
    total = float(sum(weights))
    cursor = float(start)
    out: list[dict] = []
    for tok, w in zip(tokens, weights):
        dur = span * (w / total)
        out.append({"word": tok, "start": round(cursor, 3), "end": round(cursor + dur, 3)})
        cursor += dur
    if out:
        out[-1]["end"] = round(float(end), 3)
    return out


def clip_segments(segments: list[dict], start: float, end: float) -> list[dict]:
    """Re-base transcript segments (and optional word timestamps) onto the clip timeline."""
    out: list[dict] = []
    for seg in segments:
        s = max(float(seg["start"]), start)
        e = min(float(seg["end"]), end)
        if e - s < 0.25:
            continue
        text = (seg.get("text") or "").strip()
        if not text:
            continue
        rebased_words = _extract_rebased_words(seg, start, end)
        if rebased_words:
            for i in range(0, len(rebased_words), MAX_WORDS_PER_CUE):
                chunk = rebased_words[i : i + MAX_WORDS_PER_CUE]
                out.append({
                    "start": chunk[0]["start"],
                    "end": chunk[-1]["end"],
                    "text": " ".join(w["word"] for w in chunk),
                    "words": chunk,
                })
            continue
        words = text.split()
        if len(words) <= MAX_WORDS_PER_CUE:
            out.append({"start": round(s - start, 3), "end": round(e - start, 3), "text": text})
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


def clip_segments_multi(segments: list[dict], edit_segments: list[dict]) -> list[dict]:
    """Re-base transcript segments across multiple concatenated `[start, end]` jump-cut ranges."""
    out: list[dict] = []
    timeline_offset = 0.0
    for rng in edit_segments:
        r_start = float(rng["start"])
        r_end = float(rng["end"])
        if r_end <= r_start:
            continue
        part_cues = clip_segments(segments, r_start, r_end)
        for cue in part_cues:
            shifted: dict = {
                "start": round(cue["start"] + timeline_offset, 3),
                "end": round(cue["end"] + timeline_offset, 3),
                "text": cue["text"],
            }
            if cue.get("words"):
                shifted["words"] = [
                    {
                        "word": w["word"],
                        "start": round(w["start"] + timeline_offset, 3),
                        "end": round(w["end"] + timeline_offset, 3),
                    }
                    for w in cue["words"]
                ]
            out.append(shifted)
        timeline_offset += r_end - r_start
    return out


def cues_from_custom_text(text: str, duration: float, *, words_per_cue: int = 7) -> list[dict]:
    """Build evenly paced cues when a user edits custom caption text in the Clip Editor."""
    cleaned = " ".join((text or "").split()).strip()
    if not cleaned or duration <= 0.25:
        return []
    tokens = cleaned.split()
    total_chars = max(1, sum(len(t) for t in tokens))
    chunks = [tokens[i : i + words_per_cue] for i in range(0, len(tokens), words_per_cue)]
    out: list[dict] = []
    cursor = 0.0
    for chunk in chunks:
        weight = max(1, sum(len(t) for t in chunk))
        span = max(0.35, duration * (weight / total_chars))
        c_end = min(duration, cursor + span)
        c_text = " ".join(chunk)
        out.append({
            "start": round(cursor, 3),
            "end": round(c_end, 3),
            "text": c_text,
            "words": _synthesize_words(c_text, cursor, c_end),
        })
        cursor = c_end
        if cursor >= duration:
            break
    if out:
        out[-1]["end"] = round(duration, 3)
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
    """Neutralize characters ASS treats as override blocks or control escapes."""
    return text.replace("\\", "/").replace("{", "(").replace("}", ")").replace("\n", " ")


def _build_word_level_events(
    cues: list[dict],
    *,
    style: str,
    primary: str,
    highlight: str,
) -> list[str]:
    """Emit crisp per-word active-highlight Dialogue lines (OpenShorts style)."""
    chunk_size = 1 if style == "one_word" else (3 if style in {"hormozi", "lime"} else 4)
    uppercase = style in {"hormozi", "one_word", "lime"}
    all_words: list[dict] = []
    for cue in cues:
        words = cue.get("words") or _synthesize_words(cue.get("text") or "", cue["start"], cue["end"])
        for w in words:
            tok = _escape_ass_text(str(w.get("word") or "").strip())
            if not tok:
                continue
            if uppercase:
                tok = tok.upper()
            all_words.append({"word": tok, "start": float(w["start"]), "end": float(w["end"])})

    events: list[str] = []
    for i in range(0, len(all_words), chunk_size):
        group = all_words[i : i + chunk_size]
        for active_idx, active in enumerate(group):
            w_start = active["start"]
            w_end = max(w_start + 0.06, active["end"])
            if style == "one_word":
                rendered = f"{{\\c{highlight}&\\fscx108\\fscy108}}{active['word']}{{\\c{primary}&\\fscx100\\fscy100}}"
            else:
                rendered_tokens: list[str] = []
                for j, item in enumerate(group):
                    if j == active_idx:
                        pop = "\\fscx107\\fscy107" if style in {"hormozi", "lime"} else ""
                        rendered_tokens.append(
                            f"{{\\c{highlight}&{pop}}}{item['word']}{{\\c{primary}&\\fscx100\\fscy100}}"
                        )
                    else:
                        rendered_tokens.append(item["word"])
                rendered = " ".join(rendered_tokens)
            events.append(
                f"Dialogue: 0,{_fmt_ass(w_start)},{_fmt_ass(w_end)},Default,,0,0,0,,{rendered}"
            )
    return events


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
    hook_text: str | None = None,
    hook_duration: float = 3.5,
    hook_margin_v_override: int | None = None,
    watermark_text: str | None = None,
    watermark_position: str = "top_right",
    clip_duration: float | None = None,
) -> Path:
    """Write a styled ASS subtitle file with active-word timing, hook banner & optional watermark."""
    preset_font, preset_size, preset_primary, outline, bold, preset_align, margin_v = PRESETS.get(
        style, PRESETS["bold_keyword"]
    )
    scale = height / 1920
    size = max(24, int((font_size or preset_size) * scale))
    font_name = resolve_font(font or preset_font)
    primary = hex_to_ass(text_color, preset_primary) if text_color else preset_primary
    if style == "lime":
        default_hi = "&H0000FFAA"  # bright neon lime-green in ASS BGR
    elif style == "cine":
        default_hi = "&H001F5AFF"  # warm cinema orange (#FF5A1F in ASS BGR)
    elif style in {"hormozi", "word_pop"}:
        default_hi = "&H0000F5FF"
    else:
        default_hi = "&H0000FFFF"
    highlight = hex_to_ass(highlight_color, default_hi) if highlight_color else default_hi

    pos = position if position in SAFE_POSITIONS else "bottom"
    if style == "one_word" and position == "bottom":
        align = preset_align
        margin_v_px = 0
    else:
        align = {"bottom": 2, "middle": 5, "seam": 5, "top": 8}[pos]
        margin_v_px = {"bottom": int(margin_v * scale), "middle": 0, "seam": 0, "top": int(120 * scale)}[pos]

    use_box = bool(background or style == "pill")
    border_style = 3 if use_box else 1
    back_colour = "&H9A000000" if style == "pill" else "&H80000000"
    hook_size = max(26, int(52 * scale))
    hook_margin_v = (
        max(24, int(hook_margin_v_override))
        if hook_margin_v_override is not None
        else max(24, int(115 * scale))
    )
    shadow_depth = 3 if style == "cine" else 1
    wm_size = max(18, int(28 * scale))
    wm_align = {"top_left": 7, "top_right": 9, "bottom_left": 1, "bottom_right": 3}.get(
        (watermark_position or "top_right").strip().lower(), 9
    )
    wm_margin = max(18, int(44 * scale))

    header = f"""[Script Info]
ScriptType: v4.00+
PlayResX: {width}
PlayResY: {height}
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,{font_name},{size},{primary},&H00FFFFFF,&H00000000,{back_colour},{bold},0,0,0,100,100,0,0,{border_style},{outline if not use_box else 10 if style == 'pill' else 1},{shadow_depth},{align},80,80,{margin_v_px},1
Style: Hook,{font_name},{hook_size},&H00FFFFFF,&H00FFFFFF,&H00121212,&HCC121212,1,0,0,0,100,100,0,0,3,14,0,8,72,72,{hook_margin_v},1
Style: Watermark,DejaVu Sans,{wm_size},&H66FFFFFF,&H66FFFFFF,&H99000000,&H00000000,1,0,0,0,100,100,0.6,0,1,2,0,{wm_align},{wm_margin},{wm_margin},{wm_margin},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""
    lines = [header]

    # Optional non-destructive corner brand watermark (ASS-rendered for universal FFmpeg support)
    clean_wm = " ".join((watermark_text or "").split()).strip()[:48]
    if clean_wm:
        end_t = float(clip_duration or 0.0)
        if end_t <= 0 and cues:
            end_t = max(float(c.get("end") or 0.0) for c in cues)
        end_t = max(end_t, 3600.0) if end_t <= 0 else end_t
        lines.append(
            f"Dialogue: 2,{_fmt_ass(0.0)},{_fmt_ass(end_t)},Watermark,,0,0,0,,{_escape_ass_text(clean_wm)}"
        )

    # Optional hook banner rendered at top safe area for first N seconds
    clean_hook = " ".join((hook_text or "").split()).strip()[:120]
    if clean_hook:
        dur = max(1.0, min(10.0, float(hook_duration or 3.5)))
        wrapped_hook = _wrap(_escape_ass_text(clean_hook), chars_per_line(width, hook_size, margin=90))
        lines.append(
            f"Dialogue: 1,{_fmt_ass(0.0)},{_fmt_ass(dur)},Hook,,0,0,0,,{{\\fad(120,280)}}{wrapped_hook}"
        )

    if style in WORD_LEVEL_STYLES:
        lines.extend(
            _build_word_level_events(cues, style=style, primary=primary, highlight=highlight)
        )
    else:
        per_line = chars_per_line(width, size)
        for cue in cues:
            raw = (cue.get("text") or "").strip()
            text = _wrap(_escape_ass_text(raw), per_line)
            if style in ("bold_keyword", "large_social"):
                words = raw.split()
                if words:
                    kw = max(words, key=len)
                    escaped_kw = _escape_ass_text(kw)
                    if len(escaped_kw) > 3 and escaped_kw in text:
                        text = text.replace(
                            escaped_kw,
                            f"{{\\c{highlight}&}}{escaped_kw}{{\\c{primary}&}}",
                            1,
                        )
            lines.append(
                f"Dialogue: 0,{_fmt_ass(cue['start'])},{_fmt_ass(cue['end'])},Default,,0,0,0,,{text}"
            )

    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return dest
