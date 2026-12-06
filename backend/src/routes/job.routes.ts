import { Router } from "express";
import { getJob, cancelJob, createRenderJob } from "../services/jobService.js";

export const jobRoutes = Router();

jobRoutes.get("/:id", async (req, res, next) => {
  try { res.json({ success: true, data: await getJob(req.params.id, req.user!.id) }); } catch (e) { next(e); }
});

jobRoutes.post("/:id/cancel", async (req, res, next) => {
  try { res.json({ success: true, data: await cancelJob(req.params.id, req.user!.id) }); } catch (e) { next(e); }
});

/**
 * Server-Sent Events progress stream — no polling needed in the UI.
 * Falls back gracefully: the browser can poll GET /jobs/:id if SSE is blocked.
 */
jobRoutes.get("/:id/events", async (req, res, next) => {
  try {
    const first = await getJob(req.params.id, req.user!.id);
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    let last = JSON.stringify({ stage: first.stage, progress: first.progress, status: first.status });
    const send = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
    send(first);

    const timer = setInterval(async () => {
      try {
        const job = await getJob(req.params.id, req.user!.id);
        const snap = JSON.stringify({ stage: job.stage, progress: job.progress, status: job.status });
        if (snap !== last) { last = snap; send(job); }
        if (["completed", "failed", "cancelled"].includes(job.status)) {
          clearInterval(timer); res.write("event: done\ndata: {}\n\n"); res.end();
        }
      } catch { clearInterval(timer); res.end(); }
    }, 2500);

    req.on("close", () => clearInterval(timer));
  } catch (e) { next(e); }
});
