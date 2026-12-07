import { Router } from "express";
import { z } from "zod";
import { createProjectSchema, processSchema, settingsPatchSchema } from "../validators/schemas.js";
import { createProject, deleteProject, getProjectDetail, listProjects, assertProjectOwner } from "../services/projectService.js";
import { createProcessJob } from "../services/jobService.js";
import { fetchYoutubeMetadata } from "../services/youtubeService.js";
import { mapSupabaseErrorToHttp, supabaseAdmin } from "../config/supabase.js";
import { rateLimit } from "../middleware/rateLimit.js";
import { badRequest, notFound } from "../utils/errors.js";

export const projectRoutes = Router();

const uuidParam = z.string().uuid();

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
        }).eq("id", project.id).eq("user_id", req.user!.id).select("*").single();
        return res.status(201).json({ success: true, data: data ?? project });
      } catch { /* metadata is best-effort */ }
    }
    res.status(201).json({ success: true, data: project });
  } catch (e) { next(e); }
});

projectRoutes.get("/:id", async (req, res, next) => {
  try {
    const id = uuidParam.parse(req.params.id);
    res.json({ success: true, data: await getProjectDetail(id, req.user!.id) });
  } catch (e) { next(e); }
});

projectRoutes.patch("/:id", async (req, res, next) => {
  try {
    const id = uuidParam.parse(req.params.id);
    await assertProjectOwner(id, req.user!.id);
    const patch: Record<string, unknown> = {};
    if (req.body?.name !== undefined) {
      const cleaned = String(req.body.name).trim().slice(0, 120);
      if (!cleaned) throw badRequest("Project name cannot be empty");
      patch.name = cleaned;
    }
    if (req.body?.settings) patch.settings = settingsPatchSchema.parse(req.body.settings);
    if (Object.keys(patch).length === 0) throw badRequest("No fields to update");
    const { data, error } = await supabaseAdmin
      .from("ac_projects")
      .update(patch)
      .eq("id", id)
      .eq("user_id", req.user!.id)
      .select("*")
      .single();
    if (error) throw mapSupabaseErrorToHttp(error, "projects.patch");
    res.json({ success: true, data });
  } catch (e) { next(e); }
});

projectRoutes.delete("/:id", async (req, res, next) => {
  try {
    const id = uuidParam.parse(req.params.id);
    await deleteProject(id, req.user!.id);
    res.json({ success: true });
  } catch (e) { next(e); }
});

/** Start processing an already-imported source. */
projectRoutes.post("/:id/process", rateLimit({ windowMs: 60_000, max: 10 }), async (req, res, next) => {
  try {
    const id = uuidParam.parse(req.params.id);
    await assertProjectOwner(id, req.user!.id);
    const body = processSchema.parse(req.body);
    const { job, deduplicated } = await createProcessJob({
      userId: req.user!.id, projectId: id, sourceId: body.source_id,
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
    const id = uuidParam.parse(req.params.id);
    await assertProjectOwner(id, req.user!.id);
    const { listClips } = await import("../services/clipService.js");
    res.json({ success: true, data: await listClips(id, req.user!.id) });
  } catch (e) { next(e); }
});

/** Batch export manifest: signed MP4 download URLs + caption export paths for every completed clip. */
projectRoutes.get("/:id/clips/export", async (req, res, next) => {
  try {
    const id = uuidParam.parse(req.params.id);
    const project = await assertProjectOwner(id, req.user!.id);
    const { getDownloadUrl, listClips } = await import("../services/clipService.js");
    const clips = await listClips(id, req.user!.id);
    const ready = clips.filter((c) => c.status === "completed");
    const items = await Promise.all(
      ready.map(async (c) => {
        const dl = await getDownloadUrl(c.id, req.user!.id).catch(() => null);
        return {
          clip_id: c.id,
          title: c.title,
          duration_seconds: c.duration_seconds,
          aspect_ratio: c.aspect_ratio,
          score: c.score ?? null,
          filename: dl?.filename ?? `${c.id}.mp4`,
          download_url: dl?.url ?? null,
          captions: {
            srt: `/api/v1/clips/${c.id}/captions?format=srt`,
            vtt: `/api/v1/clips/${c.id}/captions?format=vtt`,
            txt: `/api/v1/clips/${c.id}/captions?format=txt`,
            json: `/api/v1/clips/${c.id}/captions?format=json`,
          },
        };
      }),
    );
    res.json({
      success: true,
      data: {
        project_id: project.id,
        project_name: project.name,
        total_ready: items.length,
        items,
      },
    });
  } catch (e) { next(e); }
});

projectRoutes.get("/:id/transcript", async (req, res, next) => {
  try {
    const id = uuidParam.parse(req.params.id);
    await assertProjectOwner(id, req.user!.id);
    const { data: transcript, error } = await supabaseAdmin
      .from("ac_transcripts").select("*").eq("project_id", id).eq("user_id", req.user!.id)
      .order("created_at", { ascending: false }).limit(1).maybeSingle();
    if (error) throw mapSupabaseErrorToHttp(error, "projects.transcript");
    if (!transcript) throw notFound("No transcript yet");
    const { data: segments, error: segErr } = await supabaseAdmin
      .from("ac_transcript_segments").select("idx, start_seconds, end_seconds, text, speaker_label, words")
      .eq("transcript_id", transcript.id).order("idx");
    if (segErr) throw mapSupabaseErrorToHttp(segErr, "projects.transcriptSegments");
    res.json({ success: true, data: { ...transcript, segments: segments ?? [] } });
  } catch (e) { next(e); }
});
