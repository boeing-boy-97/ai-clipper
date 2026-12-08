import { Router } from "express";
import { z } from "zod";
import { supabaseAdmin } from "../config/supabase.js";
import { assertProjectOwner } from "../services/projectService.js";
import {
  generateShortScript,
  generateStudioChapters,
  generateStudioDescription,
  generateStudioTitles,
  SUPPORTED_TRANSLATION_LANGUAGES,
  translateCaptionCues,
} from "../services/studioService.js";
import { getClip } from "../services/clipService.js";
import { formatCaptions, rebaseCuesForClip, type CaptionFormat } from "../services/captionExportService.js";
import { rateLimit } from "../middleware/rateLimit.js";
import { notFound, serverError } from "../utils/errors.js";

export const studioRoutes = Router();

const titlesSchema = z.object({
  project_id: z.string().uuid().optional(),
  clip_id: z.string().uuid().optional(),
  title: z.string().max(160).optional(),
  transcript: z.string().max(12_000).optional(),
  language: z.string().max(16).optional(),
  refinement_prompt: z.string().max(300).optional(),
  previous_titles: z.array(z.string().max(160)).max(15).optional(),
});

/** Generate 10 ranked YouTube titles + complementary thumbnail text (with explicit AI/fallback source). */
studioRoutes.post("/titles", rateLimit({ windowMs: 60_000, max: 15 }), async (req, res, next) => {
  try {
    const body = titlesSchema.parse(req.body ?? {});
    let projectTitle = body.title ?? "";
    let transcript = body.transcript ?? "";
    let language = body.language ?? "auto";

    if (body.clip_id) {
      const { data: clip, error } = await supabaseAdmin
        .from("ac_clips")
        .select("id, user_id, title, caption_text")
        .eq("id", body.clip_id)
        .eq("user_id", req.user!.id)
        .maybeSingle();
      if (error) throw serverError(error.message);
      if (!clip) throw notFound("Clip not found");
      projectTitle = projectTitle || clip.title || "Untitled clip";
      transcript = transcript || clip.caption_text || "";
    } else if (body.project_id) {
      const project = await assertProjectOwner(body.project_id, req.user!.id);
      projectTitle = projectTitle || project.youtube_title || project.name || "Untitled project";
      if (!transcript) {
        const { data: tr } = await supabaseAdmin
          .from("ac_transcripts")
          .select("full_text, language")
          .eq("project_id", body.project_id)
          .eq("user_id", req.user!.id)
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        if (tr?.full_text) transcript = tr.full_text;
        if (tr?.language && language === "auto") language = tr.language;
      }
    }

    const result = await generateStudioTitles({
      userId: req.user!.id,
      projectTitle: projectTitle || "Untitled video",
      transcript,
      language,
      refinementPrompt: body.refinement_prompt,
      previousTitles: body.previous_titles,
    });
    res.json({ success: true, data: result });
  } catch (e) {
    next(e);
  }
});

/** Auto-generate YouTube timestamped chapter markers from a project's transcript segments. */
studioRoutes.post("/chapters", rateLimit({ windowMs: 60_000, max: 15 }), async (req, res, next) => {
  try {
    const { project_id, max_chapters } = z
      .object({
        project_id: z.string().uuid(),
        max_chapters: z.number().int().min(3).max(20).optional(),
      })
      .parse(req.body ?? {});

    const project = await assertProjectOwner(project_id, req.user!.id);
    const { data: tr } = await supabaseAdmin
      .from("ac_transcripts")
      .select("id")
      .eq("project_id", project_id)
      .eq("user_id", req.user!.id)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (!tr) throw notFound("Transcript not available for this project yet");

    const { data: segs, error } = await supabaseAdmin
      .from("ac_transcript_segments")
      .select("start_seconds, end_seconds, text")
      .eq("transcript_id", tr.id)
      .order("idx", { ascending: true });
    if (error) throw serverError(error.message);

    const result = await generateStudioChapters({
      userId: req.user!.id,
      projectTitle: project.youtube_title || project.name || "Untitled video",
      segments: (segs ?? []) as Array<{ start_seconds: number; end_seconds: number; text: string }>,
      maxChapters: max_chapters,
    });
    res.json({ success: true, data: result });
  } catch (e) {
    next(e);
  }
});

/** List supported languages for zero-cost multi-language caption translation. */
studioRoutes.get("/languages", (_req, res) => {
  res.json({ success: true, data: SUPPORTED_TRANSLATION_LANGUAGES });
});

/** Auto-generate a full SEO YouTube description (summary + takeaways + chapters + hashtags). */
studioRoutes.post("/description", rateLimit({ windowMs: 60_000, max: 15 }), async (req, res, next) => {
  try {
    const { project_id, language } = z
      .object({
        project_id: z.string().uuid(),
        language: z.string().max(16).optional(),
      })
      .parse(req.body ?? {});

    const project = await assertProjectOwner(project_id, req.user!.id);
    const { data: tr } = await supabaseAdmin
      .from("ac_transcripts")
      .select("id, language")
      .eq("project_id", project_id)
      .eq("user_id", req.user!.id)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (!tr) throw notFound("Transcript not available for this project yet");

    const { data: segs, error } = await supabaseAdmin
      .from("ac_transcript_segments")
      .select("start_seconds, end_seconds, text")
      .eq("transcript_id", tr.id)
      .order("idx", { ascending: true });
    if (error) throw serverError(error.message);

    const result = await generateStudioDescription({
      userId: req.user!.id,
      projectTitle: project.youtube_title || project.name || "Untitled video",
      segments: (segs ?? []) as Array<{ start_seconds: number; end_seconds: number; text: string }>,
      language: language ?? tr.language ?? "auto",
    });
    res.json({ success: true, data: result });
  } catch (e) {
    next(e);
  }
});

/** Translate a clip's captions into 20+ languages (free via BYOK Gemini or local Ollama/Groq). */
studioRoutes.post("/translate-captions", rateLimit({ windowMs: 60_000, max: 15 }), async (req, res, next) => {
  try {
    const { clip_id, target_language, format } = z
      .object({
        clip_id: z.string().uuid(),
        target_language: z.string().trim().min(2).max(16),
        format: z.enum(["srt", "vtt", "txt", "json"]).default("srt"),
      })
      .parse(req.body ?? {});

    const clip = await getClip(clip_id, req.user!.id);
    const rebased = rebaseCuesForClip(
      (clip.segments ?? []) as Array<{ start_seconds: number; end_seconds: number; text: string; words?: null }>,
      Number(clip.start_seconds ?? 0),
      Number(clip.end_seconds ?? 0),
      clip.caption_text,
    );
    const translated = await translateCaptionCues({
      userId: req.user!.id,
      targetLanguage: target_language,
      cues: rebased,
    });
    const formatted = formatCaptions(translated.cues, format as CaptionFormat, {
      clipId: clip.id,
      title: `${clip.title || "clip"}_${translated.target_language}`,
    });
    res.json({
      success: true,
      data: {
        ...translated,
        format,
        extension: formatted.extension,
        content_type: formatted.contentType,
        body: formatted.body,
      },
    });
  } catch (e) {
    next(e);
  }
});

/** Generate a free short-form UGC / Reels / Shorts beat script. */
studioRoutes.post("/script", rateLimit({ windowMs: 60_000, max: 15 }), async (req, res, next) => {
  try {
    const body = z
      .object({
        topic: z.string().trim().min(3).max(200),
        audience: z.string().trim().max(120).optional(),
        tone: z.enum(["energetic", "educational", "story", "contrarian", "minimal"]).default("energetic"),
        duration_seconds: z.number().int().min(15).max(90).default(30),
        cta: z.string().trim().max(120).optional(),
      })
      .parse(req.body ?? {});

    const result = await generateShortScript({
      userId: req.user!.id,
      topic: body.topic,
      audience: body.audience,
      tone: body.tone,
      durationSeconds: body.duration_seconds,
      cta: body.cta,
    });
    res.json({ success: true, data: result });
  } catch (e) {
    next(e);
  }
});
