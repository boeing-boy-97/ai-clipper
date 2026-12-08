import { Router } from "express";
import { z } from "zod";
import { clipPatchSchema, renderSchema } from "../validators/schemas.js";
import { deleteClip, getClip, getDownloadUrl, listUserClips, updateClip } from "../services/clipService.js";
import { createRenderJob } from "../services/jobService.js";
import { formatCaptions, rebaseCuesForClip, type CaptionFormat } from "../services/captionExportService.js";
import { computeAutoTrimEdl, type TranscriptSegment } from "../services/silenceTrimService.js";
import { rateLimit } from "../middleware/rateLimit.js";

export const clipRoutes = Router();

clipRoutes.get("/", async (req, res, next) => {
  try {
    const projectId =
      typeof req.query.project_id === "string" && req.query.project_id
        ? z.string().uuid().parse(req.query.project_id)
        : undefined;
    const status =
      typeof req.query.status === "string" && req.query.status
        ? z.enum(["queued", "rendering", "completed", "failed"]).parse(req.query.status)
        : undefined;
    const rawLimit = Number(req.query.limit ?? 50);
    const limit = Number.isFinite(rawLimit) ? rawLimit : 50;
    res.json({ success: true, data: await listUserClips(req.user!.id, { projectId, status, limit }) });
  } catch (e) { next(e); }
});

clipRoutes.get("/:id", async (req, res, next) => {
  try { res.json({ success: true, data: await getClip(req.params.id, req.user!.id) }); } catch (e) { next(e); }
});

clipRoutes.patch("/:id", async (req, res, next) => {
  try {
    const patch = clipPatchSchema.parse(req.body);
    res.json({ success: true, data: await updateClip(req.params.id, req.user!.id, patch) });
  } catch (e) { next(e); }
});

/** Re-render is always a new background job — never an in-browser render. */
clipRoutes.post("/:id/render", rateLimit({ windowMs: 60_000, max: 20 }), async (req, res, next) => {
  try {
    const overrides = renderSchema.parse(req.body ?? {});
    if (Object.keys(overrides).length) await updateClip(req.params.id, req.user!.id, overrides);
    const job = await createRenderJob({ userId: req.user!.id, clipId: req.params.id, overrides });
    res.status(202).json({ success: true, data: { job_id: job.id, status: job.status }, job_id: job.id, status: job.status });
  } catch (e) { next(e); }
});

clipRoutes.get("/:id/download", async (req, res, next) => {
  try { res.json({ success: true, data: await getDownloadUrl(req.params.id, req.user!.id) }); } catch (e) { next(e); }
});

/** Export clip-rebased captions in `srt`, `vtt`, `txt`, or word-timestamped `json`. */
clipRoutes.get("/:id/captions", async (req, res, next) => {
  try {
    const fmt = z.enum(["srt", "vtt", "txt", "json"]).default("srt").parse(req.query.format ?? "srt");
    const clip = await getClip(req.params.id, req.user!.id);
    const cues = rebaseCuesForClip(
      (clip.segments ?? []) as Array<{ start_seconds: number; end_seconds: number; text: string; words?: null }>,
      Number(clip.start_seconds ?? 0),
      Number(clip.end_seconds ?? 0),
      clip.caption_text,
    );
    const out = formatCaptions(cues, fmt as CaptionFormat, { clipId: clip.id, title: clip.title });
    const safeName = (clip.title || "clip").replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, 60) || "clip";
    res.setHeader("Content-Type", out.contentType);
    res.setHeader("Content-Disposition", `attachment; filename="${safeName}.${out.extension}"`);
    res.send(out.body);
  } catch (e) { next(e); }
});

/** Pro Mode 1-click pause remover: computes source-absolute jump-cut `edit_segments` from transcript gaps. */
clipRoutes.post("/:id/auto-trim-silences", rateLimit({ windowMs: 60_000, max: 30 }), async (req, res, next) => {
  try {
    const opts = z
      .object({
        min_gap_seconds: z.number().min(0.35).max(3.0).optional(),
        pad_seconds: z.number().min(0.05).max(0.35).optional(),
        apply: z.boolean().optional(),
      })
      .parse(req.body ?? {});
    const clip = await getClip(req.params.id, req.user!.id);
    const result = computeAutoTrimEdl({
      clipStart: Number(clip.start_seconds ?? 0),
      clipEnd: Number(clip.end_seconds ?? 0),
      segments: (clip.segments ?? []) as TranscriptSegment[],
      minGapSeconds: opts.min_gap_seconds,
      padSeconds: opts.pad_seconds,
    });
    if (opts.apply && result.pauses_removed > 0) {
      await updateClip(req.params.id, req.user!.id, { edit_segments: result.edit_segments });
    }
    res.json({ success: true, data: result });
  } catch (e) { next(e); }
});

clipRoutes.delete("/:id", async (req, res, next) => {
  try { await deleteClip(req.params.id, req.user!.id); res.json({ success: true }); } catch (e) { next(e); }
});
