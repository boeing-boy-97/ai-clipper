/**
 * Fast transcript-driven dead-air / silence jump-cut EDL calculator.
 *
 * Inspired by OpenShorts `pro_mode.py` + `recut.py`: given a clip's time bounds and
 * Whisper transcript segments (with optional word-level timestamps), detects long
 * pauses between spoken words and emits source-absolute `edit_segments` ready for
 * instant FFmpeg concat re-rendering — zero GPU, zero paid API, sub-millisecond compute.
 */

export type TranscriptWord = {
  word: string;
  start: number;
  end: number;
};

export type TranscriptSegment = {
  start_seconds: number;
  end_seconds: number;
  text: string;
  words?: TranscriptWord[] | null;
};

export type EditSegment = {
  start: number;
  end: number;
};

export type AutoTrimResult = {
  edit_segments: EditSegment[];
  original_duration: number;
  trimmed_duration: number;
  seconds_saved: number;
  pauses_removed: number;
  basis: "words" | "segments" | "none";
};

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

export function computeAutoTrimEdl(input: {
  clipStart: number;
  clipEnd: number;
  segments: TranscriptSegment[];
  minGapSeconds?: number;
  padSeconds?: number;
  maxSegments?: number;
}): AutoTrimResult {
  const clipStart = Math.max(0, Number(input.clipStart) || 0);
  const clipEnd = Math.max(clipStart, Number(input.clipEnd) || clipStart);
  const originalDuration = round3(clipEnd - clipStart);
  const fallback: AutoTrimResult = {
    edit_segments: originalDuration >= 0.5 ? [{ start: round3(clipStart), end: round3(clipEnd) }] : [],
    original_duration: originalDuration,
    trimmed_duration: originalDuration,
    seconds_saved: 0,
    pauses_removed: 0,
    basis: "none",
  };

  if (originalDuration < 3 || !Array.isArray(input.segments) || input.segments.length === 0) {
    return fallback;
  }

  const minGap = Math.max(0.35, Math.min(3.0, Number(input.minGapSeconds ?? 0.65)));
  const pad = Math.max(0.05, Math.min(0.35, Number(input.padSeconds ?? 0.14)));
  const maxSegs = Math.max(2, Math.min(12, Math.floor(Number(input.maxSegments ?? 12))));

  // Prefer word-level spans whenever Whisper provided them; otherwise use segment spans.
  const wordSpans: Array<[number, number]> = [];
  const segSpans: Array<[number, number]> = [];

  for (const seg of input.segments) {
    const ss = Math.max(clipStart, Number(seg.start_seconds));
    const se = Math.min(clipEnd, Number(seg.end_seconds));
    if (!Number.isFinite(ss) || !Number.isFinite(se) || se <= ss) continue;
    segSpans.push([ss, se]);
    if (Array.isArray(seg.words)) {
      for (const w of seg.words) {
        const ws = Math.max(clipStart, Number(w.start));
        const we = Math.min(clipEnd, Number(w.end));
        if (Number.isFinite(ws) && Number.isFinite(we) && we > ws) {
          wordSpans.push([ws, we]);
        }
      }
    }
  }

  const basis: "words" | "segments" = wordSpans.length >= 4 ? "words" : "segments";
  const spans = (basis === "words" ? wordSpans : segSpans).sort((a, b) => a[0] - b[0]);
  if (spans.length < 2) return fallback;

  // Identify gaps larger than minGap + 2*pad so breathing room stays intact around every word.
  const gaps: Array<{ start: number; end: number; dur: number }> = [];
  let runningEnd = spans[0][1];
  for (let i = 1; i < spans.length; i++) {
    const [s, e] = spans[i];
    const gapDur = s - runningEnd;
    if (gapDur >= minGap) {
      const cutStart = runningEnd + pad;
      const cutEnd = s - pad;
      if (cutEnd - cutStart >= 0.25) {
        gaps.push({ start: cutStart, end: cutEnd, dur: cutEnd - cutStart });
      }
    }
    if (e > runningEnd) runningEnd = e;
  }

  if (gaps.length === 0) return fallback;

  // Keep only the largest pauses if cutting all of them would exceed maxSegs (worker cap = 12).
  const chosenGaps =
    gaps.length >= maxSegs
      ? gaps
          .slice()
          .sort((a, b) => b.dur - a.dur)
          .slice(0, maxSegs - 1)
          .sort((a, b) => a.start - b.start)
      : gaps;

  const kept: EditSegment[] = [];
  let cursor = clipStart;
  for (const g of chosenGaps) {
    if (g.start - cursor >= 0.5) {
      kept.push({ start: round3(cursor), end: round3(g.start) });
      cursor = g.end;
    }
  }
  if (clipEnd - cursor >= 0.5) {
    kept.push({ start: round3(cursor), end: round3(clipEnd) });
  }

  const trimmedDuration = round3(kept.reduce((acc, s) => acc + (s.end - s.start), 0));
  // Safety guard: never drop more than 55% of the clip or shrink below 2s
  if (kept.length < 2 || trimmedDuration < Math.max(2, originalDuration * 0.45)) {
    return fallback;
  }

  return {
    edit_segments: kept,
    original_duration: originalDuration,
    trimmed_duration: trimmedDuration,
    seconds_saved: round3(Math.max(0, originalDuration - trimmedDuration)),
    pauses_removed: kept.length - 1,
    basis,
  };
}
