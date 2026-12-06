import { Router } from "express";
import { clipPatchSchema, renderSchema } from "../validators/schemas.js";
import { deleteClip, getClip, getDownloadUrl, updateClip } from "../services/clipService.js";
import { createRenderJob } from "../services/jobService.js";
import { rateLimit } from "../middleware/rateLimit.js";

export const clipRoutes = Router();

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

clipRoutes.delete("/:id", async (req, res, next) => {
  try { await deleteClip(req.params.id, req.user!.id); res.json({ success: true }); } catch (e) { next(e); }
});
