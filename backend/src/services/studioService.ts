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

async function resolveGeminiKey(userId: string | null): Promise<{ apiKey: string; model: string } | null> {
  const envKey = (process.env.GEMINI_API_KEY ?? "").trim();
  const model = (process.env.GEMINI_MODEL ?? "gemini-2.5-flash").trim() || "gemini-2.5-flash";
  if (userId) {
    try {
      const cred = await resolveCredential(userId, "gemini");
      if (cred?.secret) return { apiKey: cred.secret, model };
    } catch {
      // Fall through to platform env key
    }
  }
  if (envKey) return { apiKey: envKey, model };
  return null;
}

/** Optional FREE OpenAI-compatible local/cloud LLM (Ollama, LM Studio, vLLM, Groq, OpenRouter). */
function resolveCompatLlm(): { baseUrl: string; apiKey: string; model: string } | null {
  const baseUrl = (process.env.LLM_BASE_URL ?? "").trim().replace(/\/+$/, "");
  if (!baseUrl) return null;
  const apiKey = (process.env.LLM_API_KEY ?? "").trim();
  const model = (process.env.LLM_MODEL ?? "llama3.1:8b").trim() || "llama3.1:8b";
  return { baseUrl, apiKey, model };
}

function extractBalancedJson<T>(raw: string): T | null {
  const trimmed = raw.trim();
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1)) as T;
      } catch {
        return null;
      }
    }
    return null;
  }
}

async function callCompatLlmJson<T>(
  cfg: { baseUrl: string; apiKey: string; model: string },
  prompt: string,
): Promise<T | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 35_000);
  try {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
    const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: cfg.model,
        temperature: 0.5,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: "Return strictly valid JSON only, with no markdown fences." },
          { role: "user", content: prompt },
        ],
      }),
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    const body = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = body.choices?.[0]?.message?.content;
    return content ? extractBalancedJson<T>(content) : null;
  } catch (err) {
    logger.warn({ err }, "studio openai-compatible llm request error");
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function callStudioLlmJson<T>(
  userId: string | null,
  prompt: string,
): Promise<{ data: T | null; model: string | null; attempted: boolean }> {
  const gemini = await resolveGeminiKey(userId);
  if (gemini) {
    const data = await callGeminiJson<T>(gemini.apiKey, gemini.model, prompt);
    if (data) return { data, model: gemini.model, attempted: true };
  }
  const compat = resolveCompatLlm();
  if (compat) {
    const data = await callCompatLlmJson<T>(compat, prompt);
    return { data, model: compat.model, attempted: true };
  }
  return { data: null, model: gemini?.model ?? null, attempted: Boolean(gemini) };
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
  userId: string | null;
  projectTitle: string;
  transcript: string;
  language?: string;
  refinementPrompt?: string;
  previousTitles?: string[];
}): Promise<StudioTitlesResult> {
  const excerpt = input.transcript.slice(0, 6000);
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

  const llm = await callStudioLlmJson<{ options?: Array<Record<string, unknown>> }>(input.userId, prompt);
  if (!llm.attempted) {
    return {
      source: "deterministic_fallback",
      model: null,
      options: buildDeterministicTitles(input.projectTitle, excerpt),
      note: "No Gemini or free local LLM configured — showing transcript-derived fallback titles (configure GEMINI_API_KEY or LLM_BASE_URL for AI brainstorming).",
    };
  }
  const raw = llm.data;
  if (!raw || !Array.isArray(raw.options) || raw.options.length === 0) {
    return {
      source: "deterministic_fallback",
      model: llm.model,
      options: buildDeterministicTitles(input.projectTitle, excerpt),
      note: "LLM did not return structured titles — showing transcript-derived fallback options.",
    };
  }

  const creds = { model: llm.model ?? "unknown" };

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

  const llm = await callStudioLlmJson<{ chapters?: Array<{ start_seconds?: unknown; title?: unknown }> }>(
    input.userId || null,
    prompt,
  );
  const raw = llm.data;
  if (!llm.attempted || !raw || !Array.isArray(raw.chapters) || raw.chapters.length === 0) {
    const chapters = buildDeterministicChapters(input.segments, maxChapters);
    return {
      source: "deterministic_fallback",
      model: llm.model,
      chapters,
      formatted: chapters.map((c) => `${c.timestamp} ${c.title}`).join("\n"),
    };
  }
  const creds = { model: llm.model ?? "unknown" };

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

/** Supported languages for 100% free multi-language caption translation (zero ElevenLabs cost). */
export const SUPPORTED_TRANSLATION_LANGUAGES = [
  { code: "en", label: "English" },
  { code: "hi", label: "Hindi (हिन्दी)" },
  { code: "mr", label: "Marathi (मराठी)" },
  { code: "es", label: "Spanish (Español)" },
  { code: "fr", label: "French (Français)" },
  { code: "de", label: "German (Deutsch)" },
  { code: "pt", label: "Portuguese (Português)" },
  { code: "it", label: "Italian (Italiano)" },
  { code: "ar", label: "Arabic (العربية)" },
  { code: "ja", label: "Japanese (日本語)" },
  { code: "ko", label: "Korean (한국어)" },
  { code: "zh", label: "Chinese (中文)" },
  { code: "ru", label: "Russian (Русский)" },
  { code: "tr", label: "Turkish (Türkçe)" },
  { code: "id", label: "Indonesian (Bahasa)" },
  { code: "bn", label: "Bengali (বাংলা)" },
  { code: "ta", label: "Tamil (தமிழ்)" },
  { code: "te", label: "Telugu (తెలుగు)" },
  { code: "nl", label: "Dutch (Nederlands)" },
  { code: "pl", label: "Polish (Polski)" },
] as const;

export type StudioDescriptionResult = {
  source: "ai" | "deterministic_fallback";
  model: string | null;
  description: string;
  summary: string;
  takeaways: string[];
  hashtags: string[];
  chapters: ChapterItem[];
};

/** Generate a complete SEO-ready YouTube description with chapters, key takeaways & hashtags. */
export async function generateStudioDescription(input: {
  userId: string | null;
  projectTitle: string;
  segments: Array<{ start_seconds: number; end_seconds: number; text: string }>;
  language?: string;
}): Promise<StudioDescriptionResult> {
  const chaptersRes = await generateStudioChapters({
    userId: input.userId ?? "",
    projectTitle: input.projectTitle,
    segments: input.segments,
    maxChapters: 8,
  });
  const excerpt = input.segments
    .slice(0, 120)
    .map((s) => s.text.trim())
    .filter(Boolean)
    .join(" ")
    .slice(0, 5000);

  const fallbackSummary = excerpt
    ? `${input.projectTitle.trim()} — ${excerpt.split(/(?<=[.!?])\s+/).slice(0, 2).join(" ").slice(0, 260)}`
    : `${input.projectTitle.trim()} — full breakdown and key highlights.`;
  const fallbackTakeaways = chaptersRes.chapters.slice(0, 4).map((c) => `${c.title} (${c.timestamp})`);
  const tagWords = `${input.projectTitle} ${excerpt}`
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !["this", "that", "with", "from", "your", "have", "about", "there", "their", "what", "when", "they"].includes(w));
  const fallbackTags = Array.from(new Set(["shorts", "youtube", ...tagWords])).slice(0, 8).map((w) => `#${w}`);

  const buildText = (summary: string, takeaways: string[], tags: string[]) => {
    const parts = [summary.trim()];
    if (takeaways.length) {
      parts.push("Key takeaways:\n" + takeaways.map((t) => `• ${t}`).join("\n"));
    }
    if (chaptersRes.formatted) {
      parts.push("Chapters:\n" + chaptersRes.formatted);
    }
    if (tags.length) parts.push(tags.join(" "));
    return parts.join("\n\n");
  };

  const prompt = `Write a concise, engaging, honest YouTube video description based strictly on this title and transcript (${input.language || "auto"}).
Title: ${JSON.stringify(input.projectTitle.slice(0, 160))}
Transcript excerpt: ${excerpt || "(none)"}
Return strictly JSON:
{"summary": "2 crisp sentences (<= 280 chars)", "takeaways": ["3 to 5 bullet points without leading symbols"], "hashtags": ["#tag1", "#tag2", "#tag3", "#tag4", "#tag5"]}`;

  const llm = await callStudioLlmJson<{ summary?: unknown; takeaways?: unknown; hashtags?: unknown }>(
    input.userId,
    prompt,
  );
  if (llm.data && typeof llm.data.summary === "string" && llm.data.summary.trim()) {
    const summary = llm.data.summary.trim().slice(0, 400);
    const takeaways = Array.isArray(llm.data.takeaways)
      ? llm.data.takeaways.map((x) => String(x ?? "").replace(/^[•\-*]\s*/, "").trim()).filter(Boolean).slice(0, 6)
      : fallbackTakeaways;
    const hashtags = Array.isArray(llm.data.hashtags)
      ? llm.data.hashtags
          .map((x) => String(x ?? "").trim().replace(/\s+/g, ""))
          .filter(Boolean)
          .map((x) => (x.startsWith("#") ? x : `#${x}`))
          .slice(0, 10)
      : fallbackTags;
    return {
      source: "ai",
      model: llm.model,
      summary,
      takeaways,
      hashtags,
      chapters: chaptersRes.chapters,
      description: buildText(summary, takeaways, hashtags),
    };
  }

  return {
    source: "deterministic_fallback",
    model: llm.model,
    summary: fallbackSummary,
    takeaways: fallbackTakeaways,
    hashtags: fallbackTags,
    chapters: chaptersRes.chapters,
    description: buildText(fallbackSummary, fallbackTakeaways, fallbackTags),
  };
}

/** 100% free multi-language subtitle cue translation via BYOK Gemini or local Ollama/Groq. */
export async function translateCaptionCues(input: {
  userId: string | null;
  targetLanguage: string;
  cues: Array<{ index?: number; start: number; end: number; text: string }>;
}): Promise<{
  source: "ai" | "deterministic_fallback";
  model: string | null;
  target_language: string;
  cues: Array<{ index: number; start: number; end: number; text: string }>;
  note?: string;
}> {
  const target = input.targetLanguage.trim().toLowerCase();
  const langLabel =
    SUPPORTED_TRANSLATION_LANGUAGES.find((l) => l.code === target)?.label ?? input.targetLanguage.trim();

  if (!input.cues.length) {
    return { source: "deterministic_fallback", model: null, target_language: target, cues: [] };
  }

  const bounded = input.cues.slice(0, 160).map((c, idx) => ({
    index: c.index ?? idx + 1,
    start: c.start,
    end: c.end,
    text: c.text,
  }));
  const indexed = bounded.map((c, idx) => ({ i: idx, t: c.text }));
  const prompt = `Translate each subtitle cue into ${langLabel} (code: ${target}).
Keep translations concise for mobile video captions, preserve meaning and tone, and return the EXACT same number of items and indices.
Input JSON:
${JSON.stringify(indexed)}
Return strictly JSON: {"lines": [{"i": 0, "t": "translated text"}]}`;

  const llm = await callStudioLlmJson<{ lines?: Array<{ i?: unknown; t?: unknown }> }>(input.userId, prompt);
  if (!llm.attempted) {
    return {
      source: "deterministic_fallback",
      model: null,
      target_language: target,
      cues: bounded,
      note: "Configure a free Gemini key (API Integrations) or local Ollama (LLM_BASE_URL) to translate captions automatically. Original cues preserved unchanged.",
    };
  }
  const translatedMap = new Map<number, string>();
  for (const row of llm.data?.lines ?? []) {
    const idx = Number(row?.i);
    const txt = String(row?.t ?? "").replace(/\s+/g, " ").trim();
    if (Number.isInteger(idx) && idx >= 0 && idx < bounded.length && txt) {
      translatedMap.set(idx, txt);
    }
  }
  if (translatedMap.size === 0) {
    return {
      source: "deterministic_fallback",
      model: llm.model,
      target_language: target,
      cues: bounded,
      note: "LLM did not return translated lines — original cues preserved unchanged.",
    };
  }
  return {
    source: "ai",
    model: llm.model,
    target_language: target,
    cues: bounded.map((c, idx) => ({
      index: c.index,
      start: c.start,
      end: c.end,
      text: translatedMap.get(idx) ?? c.text,
    })),
  };
}

export type ShortScriptBeat = {
  section: string;
  start_seconds: number;
  end_seconds: number;
  spoken_line: string;
  visual_note: string;
  on_screen_text: string;
};

export type ShortScriptResult = {
  source: "ai" | "deterministic_fallback";
  model: string | null;
  title: string;
  hook_line: string;
  duration_seconds: number;
  beats: ShortScriptBeat[];
  full_voiceover: string;
};

/** 100% free short-form UGC / Reels / Shorts script builder (no paid video-actor SaaS needed). */
export async function generateShortScript(input: {
  userId: string | null;
  topic: string;
  audience?: string;
  tone?: string;
  durationSeconds?: number;
  cta?: string;
}): Promise<ShortScriptResult> {
  const dur = Math.max(15, Math.min(90, Math.round(input.durationSeconds ?? 30)));
  const topic = input.topic.trim().slice(0, 200);
  const audience = (input.audience ?? "").trim().slice(0, 120) || "creators and builders";
  const tone = (input.tone ?? "energetic").trim();
  const cta = (input.cta ?? "").trim().slice(0, 120) || "Save this and try it on your next video.";

  const t1 = Math.round(dur * 0.13);
  const t2 = Math.round(dur * 0.36);
  const t3 = Math.round(dur * 0.72);
  const t4 = Math.round(dur * 0.88);

  const fallbackBeats: ShortScriptBeat[] = [
    {
      section: "Hook",
      start_seconds: 0,
      end_seconds: t1,
      spoken_line: `Stop scrolling — here is the fastest way to nail ${topic}.`,
      visual_note: "Tight talking-head crop, punch-in zoom on first phrase.",
      on_screen_text: "WAIT FOR THIS",
    },
    {
      section: "Problem",
      start_seconds: t1,
      end_seconds: t2,
      spoken_line: `Most ${audience} waste hours doing this manually and still miss the payoff.`,
      visual_note: "Quick cut or B-roll showing the slow workflow.",
      on_screen_text: "THE OLD WAY",
    },
    {
      section: "Solution / Demo",
      start_seconds: t2,
      end_seconds: t3,
      spoken_line: `Instead, simplify ${topic} into one repeatable step so every output stays sharp and consistent.`,
      visual_note: "Screencast layout: full-width demo on top, webcam bottom.",
      on_screen_text: "STEP BY STEP",
    },
    {
      section: "Payoff",
      start_seconds: t3,
      end_seconds: t4,
      spoken_line: `You get clean, ready-to-post results in minutes at zero extra cost.`,
      visual_note: "Side-by-side before/after comparison.",
      on_screen_text: "ZERO COST",
    },
    {
      section: "CTA",
      start_seconds: t4,
      end_seconds: dur,
      spoken_line: cta,
      visual_note: "Eye-contact close-up, fade out gently.",
      on_screen_text: "TRY IT NOW",
    },
  ];

  const prompt = `Write a punchy ${dur}-second vertical short-form video script (YouTube Shorts / Reels / TikTok).
Topic/Product: ${JSON.stringify(topic)}
Target audience: ${JSON.stringify(audience)}
Tone: ${tone}
CTA: ${JSON.stringify(cta)}
Return strictly JSON:
{
  "title": "short working title",
  "hook_line": "scroll-stopping first sentence",
  "beats": [
    {"section": "Hook|Problem|Demo|Payoff|CTA", "start_seconds": 0, "end_seconds": 4, "spoken_line": "...", "visual_note": "...", "on_screen_text": "2-4 CAPS"}
  ]
}`;

  const llm = await callStudioLlmJson<{
    title?: unknown;
    hook_line?: unknown;
    beats?: Array<Record<string, unknown>>;
  }>(input.userId, prompt);

  if (llm.data && Array.isArray(llm.data.beats) && llm.data.beats.length >= 3) {
    const beats: ShortScriptBeat[] = llm.data.beats.slice(0, 8).map((b, i) => ({
      section: String(b.section ?? `Beat ${i + 1}`).slice(0, 32),
      start_seconds: Math.max(0, Math.round(Number(b.start_seconds ?? 0))),
      end_seconds: Math.max(1, Math.min(dur, Math.round(Number(b.end_seconds ?? dur)))),
      spoken_line: String(b.spoken_line ?? "").trim().slice(0, 320),
      visual_note: String(b.visual_note ?? "").trim().slice(0, 200),
      on_screen_text: clampThumbText(String(b.on_screen_text ?? "")),
    })).filter((b) => b.spoken_line);

    if (beats.length >= 3) {
      return {
        source: "ai",
        model: llm.model,
        title: clampTitle(String(llm.data.title ?? topic)),
        hook_line: String(llm.data.hook_line ?? beats[0].spoken_line).trim().slice(0, 180),
        duration_seconds: dur,
        beats,
        full_voiceover: beats.map((b) => b.spoken_line).join(" "),
      };
    }
  }

  return {
    source: "deterministic_fallback",
    model: llm.model,
    title: clampTitle(`${topic} (${dur}s Short)`),
    hook_line: fallbackBeats[0].spoken_line,
    duration_seconds: dur,
    beats: fallbackBeats,
    full_voiceover: fallbackBeats.map((b) => b.spoken_line).join(" "),
  };
}
