import { Router } from "express";
import { createProjectSchema, processSchema, settingsPatchSchema } from "../validators/schemas.js";
import { createProject, deleteProject, getProjectDetail, listProjects, assertProjectOwner } from "../services/projectService.js";
import { createProcessJob } from "../services/jobService.js";
import { fetchYoutubeMetadata } from "../services/youtubeService.js";
import { supabaseAdmin } from "../config/supabase.js";
import { rateLimit } from "../middleware/rateLimit.js";
import { notFound, serverError } from "../utils/errors.js";

export const projectRoutes = Router();

projectRoutes.use(rateLimit({ windowMs: 60_000, max: 120 }));

projectRoutes.get("/", async (req, res, next) => {
  try { res.json({ success: true, data: await listProjects(req.user!.id) }); } catch (e) { next(e); }
});

projectRoutes.post("/", async (req, res, next) => {
  try {
    const body = createProjectSchema.parse(req.body);
    const project = await createProject(req.user!.id, body);
    if (body.youtube_url) {
      try {
        const meta = await fetchYoutubeMetadata(body.youtube_url);
        const { data } = await supabaseAdmin.from("ac_projects").update({
          youtube_url: meta.url, youtube_video_id: meta.video_id, youtube_title: meta.title,
          youtube_channel: meta.channel, youtube_thumbnail: meta.thumbnail, youtube_duration: meta.duration_seconds,
        }).eq("id", project.id).select("*").single();
        return res.status(201).json({ success: true, data: data ?? project });
      } catch { /* metadata is best-effort */ }
    }
    res.status(201).json({ success: true, data: project });
  } catch (e) { next(e); }
});

projectRoutes.get("/:id", async (req, res, next) => {
  try { res.json({ success: true, data: await getProjectDetail(req.params.id, req.user!.id) }); } catch (e) { next(e); }
});

projectRoutes.patch("/:id", async (req, res, next) => {
  try {
    await assertProjectOwner(req.params.id, req.user!.id);
    const patch: Record<string, unknown> = {};
    if (req.body?.name) patch.name = String(req.body.name).slice(0, 120);
    if (req.body?.settings) patch.settings = settingsPatchSchema.parse(req.body.settings);
    const { data, error } = await supabaseAdmin.from("ac_projects").update(patch).eq("id", req.params.id).select("*").single();
    if (error) throw serverError(error.message);
    res.json({ success: true, data });
  } catch (e) { next(e); }
});

projectRoutes.delete("/:id", async (req, res, next) => {
  try { await deleteProject(req.params.id, req.user!.id); res.json({ success: true }); } catch (e) { next(e); }
});

/** Start processing an already-imported source. */
projectRoutes.post("/:id/process", rateLimit({ windowMs: 60_000, max: 10 }), async (req, res, next) => {
  try {
    await assertProjectOwner(req.params.id, req.user!.id);
    const body = processSchema.parse(req.body);
    const { job, deduplicated } = await createProcessJob({
      userId: req.user!.id, projectId: req.params.id, sourceId: body.source_id,
      settings: body.settings ?? {}, idempotencyKey: body.idempotency_key,
    });
    res.status(deduplicated ? 200 : 202).json({
      success: true,
      data: { job_id: job.id, status: job.status, deduplicated, message: deduplicated ? "This project is already being processed." : "Your video has been added to the processing queue." },
      job_id: job.id, status: job.status,
      deduplicated,
      message: deduplicated ? "This project is already being processed." : "Your video has been added to the processing queue.",
    });
  } catch (e) { next(e); }
});

projectRoutes.get("/:id/clips", async (req, res, next) => {
  try {
    await assertProjectOwner(req.params.id, req.user!.id);
    const { listClips } = await import("../services/clipService.js");
    res.json({ success: true, data: await listClips(req.params.id, req.user!.id) });
  } catch (e) { next(e); }
});

projectRoutes.get("/:id/transcript", async (req, res, next) => {
  try {
    await assertProjectOwner(req.params.id, req.user!.id);
    const { data: transcript } = await supabaseAdmin
      .from("ac_transcripts").select("*").eq("project_id", req.params.id)
      .order("created_at", { ascending: false }).limit(1).maybeSingle();
    if (!transcript) throw notFound("No transcript yet");
    const { data: segments } = await supabaseAdmin
      .from("ac_transcript_segments").select("idx, start_seconds, end_seconds, text, speaker_label, words")
      .eq("transcript_id", transcript.id).order("idx");
    res.json({ success: true, data: { ...transcript, segments: segments ?? [] } });
  } catch (e) { next(e); }
});
