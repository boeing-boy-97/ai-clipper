import { env } from "../config/env.js";
import { supabaseAdmin } from "../config/supabase.js";
import { logger } from "../utils/logger.js";
import { resolveCredential } from "./credentialService.js";

/**
 * Per-platform social copy for a clip.
 *
 * The API calls the same analysis provider the pipeline uses (Gemini by default), so there is
 * one place where AI credentials live and one place where prompt/limits are enforced.
 *
 * Two deliberate properties:
 *  1. Limits are enforced here, after generation. A model that ignores "under 100 characters"
 *     cannot produce a post the platform rejects.
 *  2. When no AI key is configured, or the call fails, we return copy derived from the clip
 *     itself and mark it `source: "fallback"`. We never invent claims, statistics or hooks.
 */

export type Platform = "youtube" | "instagram" | "tiktok";

export type MetadataSuggestion = {
  source: "ai" | "fallback";
  youtube?: { title: string; description: string; hashtags: string[]; tags: string[] };
  instagram?: { caption: string; hashtags: string[] };
  tiktok?: { caption: string; hashtags: string[] };
};

const LIMITS = {
  youtube: { title: 100, description: 4900, hashtags: 15, tags: 30, tagLen: 60 },
  instagram: { caption: 2200, hashtags: 30 },
  tiktok: { caption: 2200, hashtags: 20 },
} as const;

type ClipInput = { id?: string; title?: string | null; caption_text?: string | null; aspect_ratio?: string | null };

function clamp(text: unknown, limit: number): string {
  const value = String(text ?? "").replace(/\s+/g, " ").trim();
  if (value.length <= limit) return value;
  const cut = value.slice(0, limit);
  const atWord = cut.lastIndexOf(" ");
  return (atWord > limit * 0.6 ? cut.slice(0, atWord) : cut).replace(/[,;:\-–]+$/, "").trim();
}

function toHashtags(values: unknown, limit: number): string[] {
  const out: string[] = [];
  for (const raw of Array.isArray(values) ? values : []) {
    const tag = String(raw ?? "").replace(/[^\p{L}\p{N}_]/gu, "");
    if (!tag) continue;
    const withHash = `#${tag.slice(0, 40)}`;
    if (!out.some((t) => t.toLowerCase() === withHash.toLowerCase())) out.push(withHash);
    if (out.length >= limit) break;
  }
  return out;
}

function toTags(values: unknown, limit: number, tagLen: number): string[] {
  const out: string[] = [];
  for (const raw of Array.isArray(values) ? values : []) {
    const tag = clamp(raw, tagLen);
    if (tag && !out.some((t) => t.toLowerCase() === tag.toLowerCase())) out.push(tag);
    if (out.length >= limit) break;
  }
  return out;
}

export function fallbackMetadata(clip: ClipInput, platforms: Platform[]): MetadataSuggestion {
  const title = clamp(clip.title ?? "Clip", LIMITS.youtube.title);
  const body = clamp(clip.caption_text ?? "", 900);
  const out: MetadataSuggestion = { source: "fallback" };
  if (platforms.includes("youtube")) {
    out.youtube = { title, description: clamp(body, LIMITS.youtube.description), hashtags: [], tags: [] };
  }
  if (platforms.includes("instagram")) {
    out.instagram = { caption: clamp([title, body].filter(Boolean).join("\n\n"), LIMITS.instagram.caption), hashtags: [] };
  }
  if (platforms.includes("tiktok")) {
    out.tiktok = { caption: clamp(title, LIMITS.tiktok.caption), hashtags: [] };
  }
  return out;
}

const SYSTEM = `You write social copy for short vertical videos.

You receive one clip: its working title and the clip transcript.
Write copy a human editor would publish unchanged.

Rules:
- The first line is the hook, works standalone and is not clickbait.
- Never promise something the clip does not deliver.
- No emoji spam, no "LIKE AND SUBSCRIBE", no invented statistics or quotes.
- Hashtags: 3-8 specific tags, never generic ones like #viral #fyp #trending.
- Output JSON only.`;

function buildPrompt(clip: ClipInput, platforms: Platform[], language: string): string {
  const isVerticalShort = clip.aspect_ratio === "9:16" && platforms.includes("youtube");
  return `${SYSTEM}

Language for all copy: ${language}
Platforms to include: ${platforms.join(", ")}${isVerticalShort ? "\nYouTube format: 9:16 vertical Short — include #Shorts in youtube.hashtags and keep the title punchy for Shorts feed." : ""}

Working title: ${clip.title ?? ""}
CLIP TRANSCRIPT:
${(clip.caption_text ?? "").slice(0, 4000)}

Respond with JSON in this exact shape (omit platforms that were not requested):
{
  "youtube": { "title": "<=100 chars", "description": "2-4 short paragraphs, plain text", "hashtags": ["#specific"], "tags": ["search phrase"] },
  "instagram": { "caption": "1-3 sentences, conversational", "hashtags": ["#specific"] },
  "tiktok": { "caption": "one punchy sentence", "hashtags": ["#specific"] }
}`;
}

/** Minimal Gemini JSON call. Returns null on any failure so the caller can fall back. */
async function callGemini(prompt: string, apiKey?: string, modelOverride?: string | null): Promise<Record<string, unknown> | null> {
  const key = apiKey ?? process.env.GEMINI_API_KEY ?? "";
  if (!key) return null;
  const model = modelOverride || process.env.GEMINI_MODEL || "gemini-2.5-flash";
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  try {
    const res = await fetch(`${url}?key=${encodeURIComponent(key)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.6, responseMimeType: "application/json", maxOutputTokens: 2048 },
      }),
    });
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 200);
      logger.warn({ status: res.status, detail }, "metadata generation failed");
      return null;
    }
    const json = (await res.json()) as {
      candidates?: { content?: { parts?: { text?: string }[] } }[];
    };
    const text = json.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) return null;
    return JSON.parse(text) as Record<string, unknown>;
  } catch (e) {
    logger.warn({ err: e instanceof Error ? e.message : e }, "metadata generation threw");
    return null;
  }
}

export async function suggestMetadata(input: {
  clip: ClipInput; platforms: Platform[]; language?: string; userId?: string;
}): Promise<MetadataSuggestion> {
  const { clip } = input;
  const platforms = input.platforms.length ? input.platforms : (["youtube", "instagram"] as Platform[]);
  const language = input.language ?? "en";

  let apiKey = process.env.GEMINI_API_KEY ?? "";
  let modelOverride: string | null = null;
  if (input.userId) {
    if (!apiKey) {
      try {
        const resolved = await resolveCredential(input.userId, "gemini");
        if (resolved?.secret) apiKey = resolved.secret;
      } catch (e) {
        logger.warn({ err: e instanceof Error ? e.message : e }, "could not resolve stored gemini credential");
      }
    }
    try {
      const { data: userSettings } = await supabaseAdmin
        .from("ac_user_settings")
        .select("analysis_model")
        .eq("user_id", input.userId)
        .maybeSingle();
      if (userSettings?.analysis_model && typeof userSettings.analysis_model === "string") {
        modelOverride = userSettings.analysis_model.trim() || null;
      }
    } catch {
      // ignore if user settings table/row unavailable; default model applies
    }
  }

  // No key at all: skip the round trip, but still say why.
  if (!apiKey) return fallbackMetadata(clip, platforms);

  const raw = await callGemini(buildPrompt(clip, platforms, language), apiKey, modelOverride);
  if (!raw) return fallbackMetadata(clip, platforms);

  const out: MetadataSuggestion = { source: "ai" };
  const block = (name: string) => (raw[name] && typeof raw[name] === "object" ? raw[name] as Record<string, unknown> : {});

  if (platforms.includes("youtube")) {
    const yt = block("youtube");
    out.youtube = {
      title: clamp(yt.title || clip.title || "Clip", LIMITS.youtube.title),
      description: clamp(yt.description ?? "", LIMITS.youtube.description),
      hashtags: toHashtags(yt.hashtags, LIMITS.youtube.hashtags),
      tags: toTags(yt.tags, LIMITS.youtube.tags, LIMITS.youtube.tagLen),
    };
  }
  if (platforms.includes("instagram")) {
    const ig = block("instagram");
    out.instagram = {
      caption: clamp(ig.caption || clip.title || "", LIMITS.instagram.caption),
      hashtags: toHashtags(ig.hashtags, LIMITS.instagram.hashtags),
    };
  }
  if (platforms.includes("tiktok")) {
    const tt = block("tiktok");
    out.tiktok = {
      caption: clamp(tt.caption || clip.title || "", LIMITS.tiktok.caption),
      hashtags: toHashtags(tt.hashtags, LIMITS.tiktok.hashtags),
    };
  }

  // An empty response is not better than the honest fallback.
  const hasCopy = [out.youtube?.title, out.instagram?.caption, out.tiktok?.caption].some((v) => (v ?? "").trim());
  return hasCopy ? out : fallbackMetadata(clip, platforms);
}

export const metadataLimits = LIMITS;
export const apiPublicUrl = env.apiPublicUrl;
