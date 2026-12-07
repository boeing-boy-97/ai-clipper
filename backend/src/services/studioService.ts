import { resolveCredential } from "./credentialService.js";
import { logger } from "../utils/logger.js";

/**
 * YouTube Studio intelligence (inspired by OpenShorts `thumbnails.md`):
 * - Generates 10 ranked title options across distinct hook angles, each paired with a
 *   complementary 1-4 word `thumbnail_text` (never repeating the title verbatim) and a
 *   mobile 50-character payoff indicator (`mobile_safe`).
 * - Supports interactive title refinement prompts (`refinement_prompt` + `previous_titles`).
 * - Generates clean YouTube timestamped chapter markers (`00:00 ...`) from real transcript segments.
 *
 * Strict honesty rule: when Gemini is unavailable or no key is configured, returns
 * deterministic options derived strictly from the clip/project's own transcript text
 * and ALWAYS marks `source: "deterministic_fallback"` — never invents claims or poses as AI.
 */

export type TitleOption = {
  title: string;
  thumbnail_text: string;
  angle: string;
  score: number;
  char_count: number;
  mobile_safe: boolean;
};

export type StudioTitlesResult = {
  source: "ai" | "deterministic_fallback";
  model: string | null;
  options: TitleOption[];
  note?: string;
};

export type ChapterItem = {
  timestamp: string;
  start_seconds: number;
  title: string;
};

export type StudioChaptersResult = {
  source: "ai" | "deterministic_fallback";
  model: string | null;
  chapters: ChapterItem[];
  formatted: string;
};

const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta/models";

function formatChapterTimestamp(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
  return `${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

async function resolveGeminiKey(userId: string): Promise<{ apiKey: string; model: string } | null> {
  const envKey = (process.env.GEMINI_API_KEY ?? "").trim();
  const model = (process.env.GEMINI_MODEL ?? "gemini-2.5-flash").trim() || "gemini-2.5-flash";
  try {
    const cred = await resolveCredential(userId, "gemini");
    if (cred?.secret) return { apiKey: cred.secret, model };
  } catch {
    // Fall through to platform env key
  }
  if (envKey) return { apiKey: envKey, model };
  return null;
}

async function callGeminiJson<T>(apiKey: string, model: string, prompt: string): Promise<T | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 30_000);
  try {
    const res = await fetch(`${GEMINI_BASE}/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.55,
          responseMimeType: "application/json",
        },
      }),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      logger.warn({ status: res.status }, "studio gemini request failed");
      return null;
    }
    const body = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const raw = body.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch (err) {
    logger.warn({ err }, "studio gemini request error");
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function clampTitle(raw: string): string {
  const clean = raw.replace(/\s+/g, " ").trim();
  return clean.length <= 100 ? clean : `${clean.slice(0, 97).trimEnd()}...`;
}

function clampThumbText(raw: string): string {
  return raw
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .slice(0, 4)
    .join(" ")
    .slice(0, 32)
    .toUpperCase();
}

export function buildDeterministicTitles(baseTitle: string, transcript: string): TitleOption[] {
  const cleanBase = clampTitle(baseTitle || "Untitled video");
  const sentences = transcript
    .split(/[.!?]+/)
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter((s) => s.length >= 16);

  const candidates: Array<{ title: string; thumb: string; angle: string; score: number }> = [
    { title: cleanBase, thumb: cleanBase.split(" ").slice(0, 3).join(" "), angle: "Direct", score: 7.4 },
  ];

  for (let i = 0; i < sentences.length && candidates.length < 6; i++) {
    const s = clampTitle(sentences[i].slice(0, 68));
    if (candidates.some((c) => c.title.toLowerCase() === s.toLowerCase())) continue;
    const words = s.split(" ").filter((w) => w.length > 2);
    const thumb = clampThumbText(words.slice(0, 3).join(" ") || "KEY MOMENT");
    candidates.push({
      title: s,
      thumb,
      angle: i === 0 ? "Opening line" : `Excerpt ${i + 1}`,
      score: Math.round((7.2 - i * 0.25) * 10) / 10,
    });
  }

  return candidates.map((c) => ({
    title: c.title,
    thumbnail_text: clampThumbText(c.thumb),
    angle: c.angle,
    score: c.score,
    char_count: c.title.length,
    mobile_safe: c.title.length <= 50,
  }));
}

export async function generateStudioTitles(input: {
  userId: string;
  projectTitle: string;
  transcript: string;
  language?: string;
  refinementPrompt?: string;
  previousTitles?: string[];
}): Promise<StudioTitlesResult> {
  const excerpt = input.transcript.slice(0, 6000);
  const creds = await resolveGeminiKey(input.userId);
  if (!creds) {
    return {
      source: "deterministic_fallback",
      model: null,
      options: buildDeterministicTitles(input.projectTitle, excerpt),
      note: "No Gemini API key configured — showing transcript-derived fallback titles (configure GEMINI_API_KEY or add your key in API Integrations for AI brainstorming).",
    };
  }

  const refineBlock = input.refinementPrompt
    ? `\nRefinement instruction from creator: ${JSON.stringify(input.refinementPrompt.slice(0, 300))}\nPrevious titles to improve on: ${JSON.stringify((input.previousTitles ?? []).slice(0, 10))}\n`
    : "";

  const prompt = `You are a YouTube packaging strategist. First brainstorm 25 diverse titles mentally, then critique and return the TOP 10 deduplicated titles across distinct angles (curiosity, contrarian, how-to, data/proof, story, mistake, speed, comparison, direct, takeaway).

Strict rules:
- Match the language of the transcript (${input.language || "auto"}).
- Front-load the main keyword in the first 3 words and put the payoff inside the first 50 characters (mobile truncation).
- Hard limit: <= 90 characters per title.
- Pair each title with a 1-4 word ALL-CAPS \`thumbnail_text\` that COMPLEMENTS the title (never repeats the same words).
- Never invent facts, metrics, or claims absent from the source title or transcript.

Source title: ${JSON.stringify(input.projectTitle.slice(0, 160))}
Transcript excerpt:
${excerpt || "(empty transcript — rely strictly on source title)"}
${refineBlock}
Return strictly JSON:
{"options": [{"title": "...", "thumbnail_text": "2-4 WORDS", "angle": "Curiosity", "score": 8.9}]}`;

  const raw = await callGeminiJson<{ options?: Array<Record<string, unknown>> }>(
    creds.apiKey,
    creds.model,
    prompt,
  );
  if (!raw || !Array.isArray(raw.options) || raw.options.length === 0) {
    return {
      source: "deterministic_fallback",
      model: creds.model,
      options: buildDeterministicTitles(input.projectTitle, excerpt),
      note: "Gemini did not return structured titles — showing transcript-derived fallback options.",
    };
  }

  const seen = new Set<string>();
  const options: TitleOption[] = [];
  for (const item of raw.options) {
    const title = clampTitle(String(item.title ?? ""));
    if (!title || seen.has(title.toLowerCase())) continue;
    seen.add(title.toLowerCase());
    const scoreNum = Number(item.score);
    options.push({
      title,
      thumbnail_text: clampThumbText(String(item.thumbnail_text ?? title.split(" ").slice(0, 3).join(" "))),
      angle: String(item.angle ?? "Direct").slice(0, 40),
      score: Number.isFinite(scoreNum) ? Math.round(Math.min(10, Math.max(1, scoreNum)) * 10) / 10 : 7.5,
      char_count: title.length,
      mobile_safe: title.length <= 50,
    });
    if (options.length >= 10) break;
  }

  if (options.length === 0) {
    return {
      source: "deterministic_fallback",
      model: creds.model,
      options: buildDeterministicTitles(input.projectTitle, excerpt),
    };
  }

  options.sort((a, b) => b.score - a.score);
  return { source: "ai", model: creds.model, options };
}

export function buildDeterministicChapters(
  segments: Array<{ start_seconds: number; end_seconds: number; text: string }>,
  maxChapters = 8,
): ChapterItem[] {
  if (!segments.length) return [];
  const totalEnd = Math.max(...segments.map((s) => Number(s.end_seconds) || 0));
  const desired = Math.min(maxChapters, Math.max(1, Math.min(segments.length, Math.ceil(totalEnd / 120))));
  const step = Math.max(1, Math.floor(segments.length / desired));
  const chapters: ChapterItem[] = [];

  for (let i = 0; i < segments.length && chapters.length < desired; i += step) {
    const seg = segments[i];
    const start = chapters.length === 0 ? 0 : Math.max(1, Math.floor(Number(seg.start_seconds) || 0));
    if (chapters.length > 0 && start <= chapters[chapters.length - 1].start_seconds + 9) continue;
    const words = String(seg.text ?? "").replace(/\s+/g, " ").trim().split(" ").slice(0, 7).join(" ");
    const title = (chapters.length === 0 && !words ? "Introduction" : words || `Section ${chapters.length + 1}`).slice(0, 64);
    chapters.push({ timestamp: formatChapterTimestamp(start), start_seconds: start, title });
  }
  return chapters;
}

export async function generateStudioChapters(input: {
  userId: string;
  projectTitle: string;
  segments: Array<{ start_seconds: number; end_seconds: number; text: string }>;
  maxChapters?: number;
}): Promise<StudioChaptersResult> {
  const maxChapters = Math.min(20, Math.max(3, input.maxChapters ?? 10));
  if (!input.segments.length) {
    return { source: "deterministic_fallback", model: null, chapters: [], formatted: "" };
  }

  const creds = await resolveGeminiKey(input.userId);
  if (!creds) {
    const chapters = buildDeterministicChapters(input.segments, maxChapters);
    return {
      source: "deterministic_fallback",
      model: null,
      chapters,
      formatted: chapters.map((c) => `${c.timestamp} ${c.title}`).join("\n"),
    };
  }

  // Sample evenly down to <= 120 lines so long transcripts stay compact
  const stride = Math.max(1, Math.ceil(input.segments.length / 120));
  const transcriptLines = input.segments
    .filter((_, idx) => idx % stride === 0)
    .map((s) => `[${Math.floor(s.start_seconds)}s] ${String(s.text ?? "").slice(0, 140)}`)
    .join("\n");

  const maxSec = Math.max(...input.segments.map((s) => Number(s.end_seconds) || 0));
  const prompt = `Create clean YouTube chapter markers for this video.
Rules:
- First chapter MUST start at 0 seconds.
- Minimum 10 seconds between chapters (YouTube requirement).
- Return between 3 and ${maxChapters} chapters, sorted ascending by \`start_seconds\`, all strictly < ${Math.floor(maxSec)} seconds.
- Titles must be concise (2-6 words), descriptive, accurate to the transcript, and match the transcript's language.

Title: ${JSON.stringify(input.projectTitle.slice(0, 160))}
Transcript:
${transcriptLines}

Return strictly JSON: {"chapters": [{"start_seconds": 0, "title": "Intro"}]}`;

  const raw = await callGeminiJson<{ chapters?: Array<{ start_seconds?: unknown; title?: unknown }> }>(
    creds.apiKey,
    creds.model,
    prompt,
  );
  if (!raw || !Array.isArray(raw.chapters) || raw.chapters.length === 0) {
    const chapters = buildDeterministicChapters(input.segments, maxChapters);
    return {
      source: "deterministic_fallback",
      model: creds.model,
      chapters,
      formatted: chapters.map((c) => `${c.timestamp} ${c.title}`).join("\n"),
    };
  }

  const cleaned: ChapterItem[] = [];
  for (const item of raw.chapters) {
    const s = Math.max(0, Math.floor(Number(item.start_seconds)));
    const title = String(item.title ?? "").replace(/\s+/g, " ").trim().slice(0, 64);
    if (!Number.isFinite(s) || !title || (maxSec > 10 && s >= maxSec)) continue;
    if (cleaned.length === 0) {
      cleaned.push({ timestamp: formatChapterTimestamp(0), start_seconds: 0, title });
    } else if (s >= cleaned[cleaned.length - 1].start_seconds + 10) {
      cleaned.push({ timestamp: formatChapterTimestamp(s), start_seconds: s, title });
    }
    if (cleaned.length >= maxChapters) break;
  }

  if (cleaned.length === 0) {
    const chapters = buildDeterministicChapters(input.segments, maxChapters);
    return {
      source: "deterministic_fallback",
      model: creds.model,
      chapters,
      formatted: chapters.map((c) => `${c.timestamp} ${c.title}`).join("\n"),
    };
  }

  return {
    source: "ai",
    model: creds.model,
    chapters: cleaned,
    formatted: cleaned.map((c) => `${c.timestamp} ${c.title}`).join("\n"),
  };
}
