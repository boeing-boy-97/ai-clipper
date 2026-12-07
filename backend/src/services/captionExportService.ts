/**
 * Multi-format caption exporter (`srt`, `vtt`, `txt`, `json`).
 *
 * Builds clip-rebased subtitles from `ac_transcript_segments` (including Whisper
 * word-level timestamps when persisted), falling back cleanly to the clip's own
 * `caption_text` if transcript segments were not stored.
 */

export type CaptionFormat = "srt" | "vtt" | "txt" | "json";

export type CaptionWord = {
  word: string;
  start: number;
  end: number;
};

export type CaptionCue = {
  index: number;
  start: number;
  end: number;
  text: string;
  words?: CaptionWord[];
};

export type RawSegment = {
  start_seconds: number;
  end_seconds: number;
  text: string;
  words?: Array<{ word?: string; text?: string; start?: number; end?: number }> | null;
};

function fmtSrtTime(sec: number): string {
  const t = Math.max(0, sec);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = Math.floor(t % 60);
  const ms = Math.round((t - Math.floor(t)) * 1000) % 1000;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(ms).padStart(3, "0")}`;
}

function fmtVttTime(sec: number): string {
  return fmtSrtTime(sec).replace(",", ".");
}

export function rebaseCuesForClip(
  segments: RawSegment[],
  clipStart: number,
  clipEnd: number,
  fallbackText?: string | null,
): CaptionCue[] {
  const start = Math.max(0, Number(clipStart) || 0);
  const end = Math.max(start, Number(clipEnd) || start);
  const cues: CaptionCue[] = [];

  for (const seg of segments) {
    const ss = Number(seg.start_seconds);
    const se = Number(seg.end_seconds);
    if (!Number.isFinite(ss) || !Number.isFinite(se)) continue;
    if (se <= start || ss >= end) continue;
    const text = String(seg.text ?? "").trim();
    if (!text) continue;
    const rs = Math.round((Math.max(ss, start) - start) * 1000) / 1000;
    const re = Math.round((Math.min(se, end) - start) * 1000) / 1000;
    if (re <= rs) continue;

    let words: CaptionWord[] | undefined;
    if (Array.isArray(seg.words) && seg.words.length > 0) {
      const rebasedWords: CaptionWord[] = [];
      for (const w of seg.words) {
        const wText = String(w?.word ?? w?.text ?? "").trim();
        const ws = Number(w?.start);
        const we = Number(w?.end);
        if (!wText || !Number.isFinite(ws) || !Number.isFinite(we)) continue;
        if (we <= start || ws >= end) continue;
        rebasedWords.push({
          word: wText,
          start: Math.round((Math.max(ws, start) - start) * 1000) / 1000,
          end: Math.round((Math.min(we, end) - start) * 1000) / 1000,
        });
      }
      if (rebasedWords.length) words = rebasedWords;
    }

    cues.push({ index: cues.length + 1, start: rs, end: re, text, ...(words ? { words } : {}) });
  }

  if (cues.length === 0 && fallbackText && fallbackText.trim()) {
    const dur = Math.max(1, end - start);
    cues.push({ index: 1, start: 0, end: Math.round(dur * 1000) / 1000, text: fallbackText.trim() });
  }
  return cues;
}

export function formatCaptions(
  cues: CaptionCue[],
  format: CaptionFormat,
  meta?: { clipId?: string; title?: string },
): { contentType: string; extension: string; body: string } {
  if (format === "vtt") {
    const lines = ["WEBVTT", ""];
    for (const c of cues) {
      lines.push(`${fmtVttTime(c.start)} --> ${fmtVttTime(c.end)}`);
      lines.push(c.text);
      lines.push("");
    }
    return { contentType: "text/vtt; charset=utf-8", extension: "vtt", body: lines.join("\n") };
  }

  if (format === "txt") {
    return {
      contentType: "text/plain; charset=utf-8",
      extension: "txt",
      body: cues.map((c) => c.text).join("\n") + (cues.length ? "\n" : ""),
    };
  }

  if (format === "json") {
    return {
      contentType: "application/json; charset=utf-8",
      extension: "json",
      body: JSON.stringify(
        {
          clip_id: meta?.clipId ?? null,
          title: meta?.title ?? null,
          cue_count: cues.length,
          cues,
        },
        null,
        2,
      ),
    };
  }

  // Default: SRT
  const lines: string[] = [];
  for (const c of cues) {
    lines.push(String(c.index));
    lines.push(`${fmtSrtTime(c.start)} --> ${fmtSrtTime(c.end)}`);
    lines.push(c.text);
    lines.push("");
  }
  return { contentType: "application/x-subrip; charset=utf-8", extension: "srt", body: lines.join("\n") };
}
