import { Router } from "express";
import crypto from "node:crypto";
import { z } from "zod";
import { supabaseAdmin } from "../config/supabase.js";
import { storage, assertUploadAllowed } from "../services/storageService.js";
import { assertProjectOwner } from "../services/projectService.js";
import { createProcessJob } from "../services/jobService.js";
import { fetchYoutubeMetadata } from "../services/youtubeService.js";
import { fetchDriveMetadata } from "../services/driveService.js";
import { uploadUrlSchema, completeUploadSchema, youtubeSourceSchema, driveSourceSchema, settingsPatchSchema } from "../validators/schemas.js";
import { env } from "../config/env.js";
import { badRequest, conflict, forbidden, notFound, serverError } from "../utils/errors.js";
import { rateLimit } from "../middleware/rateLimit.js";

export const sourceRoutes = Router();

/** Step A of manual upload: issue a short-lived signed PUT. */
sourceRoutes.post("/upload-url", rateLimit({ windowMs: 60_000, max: 20 }), async (req, res, next) => {
  try {
    const body = uploadUrlSchema.parse(req.body);
    await assertProjectOwner(body.project_id, req.user!.id);
    assertUploadAllowed(body.content_type, body.size_bytes);

    const ext = body.filename.split(".").pop()?.replace(/[^a-z0-9]/gi, "").slice(0, 5) || "mp4";
    const objectKey = `users/${req.user!.id}/projects/${body.project_id}/source/${crypto.randomUUID()}.${ext}`;

    const { data: source, error } = await supabaseAdmin.from("ac_media_sources").insert({
      project_id: body.project_id, user_id: req.user!.id, provider: "upload",
      object_key: objectKey, original_filename: body.filename.slice(0, 255),
      mime_type: body.content_type, size_bytes: body.size_bytes,
      authorization_status: "verified", import_status: "pending",
    }).select("*").single();
    if (error) throw serverError(error.message);

    const signed = await storage.createUploadUrl(objectKey, body.content_type);
    res.status(201).json({ success: true, data: { source_id: source.id, object_key: objectKey, ...signed } });
  } catch (e) { next(e); }
});

/** Step B: the browser confirms; we verify the object really landed and belongs to this project. */
sourceRoutes.post("/complete-upload", rateLimit({ windowMs: 60_000, max: 30 }), async (req, res, next) => {
  try {
    const body = completeUploadSchema.parse(req.body);
    await assertProjectOwner(body.project_id, req.user!.id);
    const { data: source, error } = await supabaseAdmin
      .from("ac_media_sources").select("*").eq("id", body.source_id).maybeSingle();
    if (error) throw serverError(error.message);
    if (!source) throw notFound("Source not found");
    if (source.user_id !== req.user!.id) throw notFound("Source not found");
    if (source.project_id !== body.project_id) throw conflict("Source does not belong to this project");

    const stat = await storage.stat(source.object_key);
    if (!stat) throw badRequest("Uploaded file was not found in storage. Try uploading again.");

    const { data: updated } = await supabaseAdmin.from("ac_media_sources").update({
      import_status: "ready", size_bytes: stat.size || source.size_bytes,
    }).eq("id", source.id).eq("user_id", req.user!.id).select("*").single();

    await supabaseAdmin
      .from("ac_projects")
      .update({ status: "ready" })
      .eq("id", body.project_id)
      .eq("user_id", req.user!.id);
    res.json({ success: true, data: updated });
  } catch (e) { next(e); }
});

/**
 * FULLY AUTOMATED PATH — one call from the browser:
 *   YouTube URL → metadata → source row → processing job.
 * Requires YOUTUBE_DOWNLOAD_ENABLED=true and the user to hold rights to the media
 * (they accept this in the UI; we store the attestation on the project).
 */
sourceRoutes.post("/youtube", rateLimit({ windowMs: 60_000, max: 20 }), async (req, res, next) => {
  try {
    if (!env.youtubeDownloadEnabled) throw conflict("YouTube import is disabled on this deployment");
    const body = youtubeSourceSchema.extend({
      // zod 4 renamed the second argument's `errorMap` to `error`.
      rights_confirmed: z.literal(true, { error: "You must confirm you have rights to this video" }),
      settings: settingsPatchSchema.optional(),
      auto_start: z.boolean().default(true),
    }).parse(req.body);

    const project = await assertProjectOwner(body.project_id, req.user!.id);
    const meta = await fetchYoutubeMetadata(body.url);

    const { data: source, error } = await supabaseAdmin.from("ac_media_sources").insert({
      project_id: project.id, user_id: req.user!.id, provider: "youtube",
      external_file_id: meta.video_id, original_filename: `${meta.video_id}.mp4`,
      mime_type: "video/mp4", authorization_status: "verified",
      // For YouTube the worker performs the import, so the source is "ready" as soon as
      // the link is validated + rights attested. Upload sources only become ready after
      // /sources/complete-upload confirms the bytes landed in storage.
      import_status: "ready",
      duration_seconds: meta.duration_seconds,
    }).select("*").single();
    if (error) throw serverError(error.message);

    await supabaseAdmin.from("ac_projects").update({
      status: "processing", youtube_url: meta.url, youtube_video_id: meta.video_id,
      youtube_title: meta.title, youtube_channel: meta.channel,
      youtube_thumbnail: meta.thumbnail, youtube_duration: meta.duration_seconds,
    }).eq("id", project.id);

    if (!body.auto_start) {
      return res.status(201).json({ success: true, data: { source, metadata: meta, job_id: null } });
    }

    const { job } = await createProcessJob({
      userId: req.user!.id, projectId: project.id, sourceId: source.id,
      settings: body.settings ?? {},
    });
    await supabaseAdmin.from("ac_media_sources").update({ import_status: "importing" }).eq("id", source.id);

    res.status(202).json({
      success: true,
      data: { source, metadata: meta, job_id: job.id, status: job.status },
      message: "Import started. Clips will appear in your dashboard automatically.",
    });
  } catch (e) { next(e); }
});

sourceRoutes.get("/:id", async (req, res, next) => {
  try {
    const { data, error } = await supabaseAdmin.from("ac_media_sources").select("*").eq("id", req.params.id).maybeSingle();
    if (error) throw serverError(error.message);
    if (!data) throw notFound("Source not found");
    if (data.user_id !== req.user!.id) throw notFound("Source not found");
    res.json({ success: true, data });
  } catch (e) { next(e); }
});

// Google Drive import — FULLY AUTOMATED PATH, mirroring the YouTube route.
// Drive files are private by default, so this requires a drive.readonly OAuth
// grant distinct from the YouTube publish grant: the user connects a Google
// account with drive.readonly (see /social/google-drive/connect) before they
// can import. The worker then downloads the bytes via the Drive API v3.
sourceRoutes.post("/drive", rateLimit({ windowMs: 60_000, max: 20 }), async (req, res, next) => {
  try {
    if (!env.driveDownloadEnabled) throw conflict("Google Drive import is disabled on this deployment");
    const body = driveSourceSchema.extend({
      rights_confirmed: z.literal(true, { error: "You must confirm you have rights to this media" }),
      settings: settingsPatchSchema.optional(),
      auto_start: z.boolean().default(true),
    }).parse(req.body);

    const project = await assertProjectOwner(body.project_id, req.user!.id);
    const { meta } = await fetchDriveMetadata(body.url, req.user!.id);

    const { data: source, error } = await supabaseAdmin.from("ac_media_sources").insert({
      project_id: project.id, user_id: req.user!.id, provider: "drive",
      external_file_id: meta.file_id, original_filename: `${meta.file_id}.mp4`,
      mime_type: meta.mime_type ?? "video/mp4",
      size_bytes: meta.size_bytes,
      authorization_status: "verified",
      // Like YouTube, the worker performs the import, so the source is "ready" as
      // soon as the link is validated + rights attested. The worker downloads the
      // bytes and lands them in storage before processing.
      import_status: "ready",
    }).select("*").single();
    if (error) throw serverError(error.message);

    await supabaseAdmin.from("ac_projects").update({
      status: "processing", drive_url: body.url, drive_file_id: meta.file_id, drive_title: meta.title,
    }).eq("id", project.id);

    if (!body.auto_start) {
      return res.status(201).json({ success: true, data: { source, metadata: meta, job_id: null } });
    }

    const { job } = await createProcessJob({
      userId: req.user!.id, projectId: project.id, sourceId: source.id,
      settings: body.settings ?? {},
    });
    await supabaseAdmin.from("ac_media_sources").update({ import_status: "importing" }).eq("id", source.id);

    res.status(202).json({
      success: true,
      data: { source, metadata: meta, job_id: job.id, status: job.status },
      message: "Drive import started. Clips will appear in your dashboard automatically.",
    });
  } catch (e) { next(e); }
});
