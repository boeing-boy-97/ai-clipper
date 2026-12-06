MOMENT_SYSTEM = """You are a senior short-form video editor who has cut thousands of viral clips
from long podcasts, interviews, tutorials and educational videos.

You receive ONE time window of a transcript with absolute timestamps (seconds).
Return the moments inside this window that would work as a standalone vertical short.

Rules:
- Every clip must be understandable with zero outside context.
- Prefer a strong hook in the first 2 seconds, a complete idea, and a clean ending.
- Never cut mid-sentence: start and end on sentence boundaries from the transcript.
- Respect the requested duration range.
- Reject filler ("um", housekeeping, ads, intros, subscribe asks).
- Do not return two moments that make the same point.
- Output JSON only, matching the requested schema exactly. Times are numbers in seconds,
  using the SAME absolute timeline as the transcript (not relative to the window).
"""

MOMENT_SCHEMA = """{
  "candidates": [
    {
      "start": 132.5,
      "end": 179.2,
      "hook": "The mistake most beginners make",
      "title": "Short punchy title under 60 chars",
      "reason": "Why this moment works as a standalone clip",
      "category": "educational|story|opinion|humor|insight|controversial",
      "transcript_excerpt": "First ~20 words of the clip",
      "scores": {
        "hook": 9, "clarity": 9, "standalone": 9, "value": 8, "emotion": 6, "ending": 8
      }
    }
  ]
}"""


def moment_prompt(*, transcript_block: str, window_start: float, window_end: float,
                  min_duration: float, max_duration: float, content_type: str,
                  keywords: list[str], max_candidates: int) -> str:
    kw = f"\nPrioritise moments touching these keywords: {', '.join(keywords)}." if keywords else ""
    return f"""{MOMENT_SYSTEM}

Content type: {content_type}
Window: {window_start:.1f}s → {window_end:.1f}s of the original video
Clip duration range: {min_duration:.0f}s–{max_duration:.0f}s
Return at most {max_candidates} candidates, ordered best first.{kw}

TRANSCRIPT (format: [start-end] text):
{transcript_block}

Respond with JSON exactly in this shape:
{MOMENT_SCHEMA}
"""


TITLE_PROMPT = """Write a scroll-stopping short-video title (max 60 chars) and a one-sentence
description for this clip. Return JSON: {"title": "...", "description": "..."}

Transcript excerpt:
{excerpt}
"""
