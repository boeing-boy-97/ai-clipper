"""Split the transcript into overlapping windows, ask Gemini per window, aggregate."""
from __future__ import annotations

import logging

from app.ai import gemini_client
from app.ai.prompt_templates import moment_prompt
from app.config import CONFIG

log = logging.getLogger(__name__)


def _window_block(segments: list[dict], start: float, end: float, context: float = 15.0) -> str:
    lines = []
    for seg in segments:
        if seg["end"] < start - context or seg["start"] > end + context:
            continue
        lines.append(f"[{seg['start']:.1f}-{seg['end']:.1f}] {seg['text']}")
    return "\n".join(lines)


def detect_moments(*, segments: list[dict], duration: float, settings: dict,
                   on_progress=None, api_key: str | None = None, model: str | None = None) -> list[dict]:
    # The local/free workflow intentionally has no remote generative call.  The
    # orchestrator receives an empty result and uses its deterministic scorer.
    if CONFIG.analyze_provider == "heuristic":
        log.info("using built-in heuristic moment scorer")
        return []
    window = CONFIG.ai_section_seconds
    min_d = float(settings.get("min_duration", 30))
    max_d = float(settings.get("max_duration", 60))
    wanted = int(settings.get("clip_count", 5))
    content_type = settings.get("content_type", "podcast")
    keywords = settings.get("keywords") or []
    per_window = max(3, min(8, wanted))

    windows: list[tuple[float, float]] = []
    cursor = 0.0
    while cursor < duration:
        windows.append((cursor, min(cursor + window, duration)))
        cursor += window - 20  # small overlap keeps ideas from being split

    all_candidates: list[dict] = []
    for i, (ws, we) in enumerate(windows):
        block = _window_block(segments, ws, we)
        if len(block.split()) < 40:
            continue
        prompt = moment_prompt(
            transcript_block=block, window_start=ws, window_end=we,
            min_duration=min_d, max_duration=max_d, content_type=content_type,
            keywords=keywords, max_candidates=per_window,
        )
        try:
            payload = gemini_client.generate_json(prompt, schema_hint="candidates[]", api_key=api_key, model=model)
        except gemini_client.AIError as exc:
            log.warning("moment detection failed for window %.0f-%.0f: %s", ws, we, exc)
            if not exc.retryable:
                raise
            continue
        for c in (payload.get("candidates") or []):
            if not isinstance(c, dict):
                continue
            try:
                cs = float(c.get("start_seconds", c.get("start", -1)))
                ce = float(c.get("end_seconds", c.get("end", -1)))
            except (TypeError, ValueError):
                continue
            # Reject cross-window hallucinated timestamps outside this window's context band
            if ce <= cs or cs < ws - 25.0 or ce > we + 25.0:
                log.debug("dropped out-of-window candidate [%.1f-%.1f] for window [%.1f-%.1f]", cs, ce, ws, we)
                continue
            c["_window"] = [ws, we]
            all_candidates.append(c)
        if on_progress:
            on_progress(i + 1, len(windows))

    log.info("gemini proposed %d raw candidates", len(all_candidates))
    return all_candidates
