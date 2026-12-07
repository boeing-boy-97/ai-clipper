import { Router } from "express";
import { z } from "zod";
import { supabaseAdmin } from "../config/supabase.js";
import { assertProjectOwner } from "../services/projectService.js";
import { generateStudioChapters, generateStudioTitles } from "../services/studioService.js";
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
