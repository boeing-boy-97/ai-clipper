import { Router } from "express";
import { z } from "zod";
import {
  approveJob, bulkApprove, cancelJob, createPublishingJobs, listPublishingJobs,
  rescheduleJob, retryJob, assertJobOwner,
} from "../services/publishingService.js";
import { logger } from "../utils/logger.js";
import { env } from "../config/env.js";
import { syncRecentlyPublishedMetrics } from "../services/metricsService.js";
import { runPublisherTick } from "../services/publisherService.js";
import { audit } from "../utils/audit.js";
import { rateLimit } from "../middleware/rateLimit.js";
import { supabaseAdmin } from "../config/supabase.js";
import { forbidden, serverError } from "../utils/errors.js";

export const publishingRoutes = Router();

const createSchema = z.object({
  clip_ids: z.array(z.string().uuid()).min(1).max(20),
  social_account_ids: z.array(z.string().uuid()).min(1).max(10),
  when: z.enum(["now", "schedule"]).default("now"),
  scheduled_at: z.string().datetime().optional(),
  privacy: z.enum(["private", "unlisted", "public"]).default("private"),
  metadata: z.object({
    title: z.string().max(150).optional(),
    description: z.string().max(5000).optional(),
    caption: z.string().max(2200).optional(),
    hashtags: z.array(z.string().max(60)).max(30).optional(),
    tags: z.array(z.string().max(60)).max(50).optional(),
  }).optional(),
});

publishingRoutes.post("/jobs", rateLimit({ windowMs: 60_000, max: 30 }), async (req, res, next) => {
  try {
    const body = createSchema.parse(req.body);
    const jobs = await createPublishingJobs({
      userId: req.user!.id,
      clipIds: body.clip_ids,
      socialAccountIds: body.social_account_ids,
      when: body.when,
      scheduledAt: body.scheduled_at,
      privacy: body.privacy,
      metadata: body.metadata,
    });
    await audit(req, "publishing.jobs.created", undefined, { count: jobs.length, when: body.when });
    res.status(201).json({ success: true, data: jobs, count: jobs.length });
  } catch (e) { next(e); }
});

publishingRoutes.get("/jobs", async (req, res, next) => {
  try {
    res.json({
      success: true,
      data: await listPublishingJobs(req.user!.id, {
        status: req.query.status as string | undefined,
        platform: req.query.platform as string | undefined,
      }),
    });
  } catch (e) { next(e); }
});

publishingRoutes.get("/jobs/:id", async (req, res, next) => {
  try {
    const job = await assertJobOwner(req.params.id, req.user!.id);
    const { data: attempts } = await supabaseAdmin
      .from("ac_publishing_attempts")
      .select("attempt_number, status, error_code, error_message, started_at, finished_at")
      .eq("publishing_job_id", job.id).order("attempt_number");
    res.json({ success: true, data: { ...job, attempts: attempts ?? [] } });
  } catch (e) { next(e); }
});

publishingRoutes.post("/jobs/:id/approve", async (req, res, next) => {
  try {
    const scheduledAt = typeof req.body?.scheduled_at === "string" ? req.body.scheduled_at : undefined;
    const job = await approveJob(req.params.id, req.user!.id, { scheduledAt });
    await audit(req, "publishing.approved", { type: "publishing_job", id: job.id }, { status: job.status });
    res.json({ success: true, data: job });
  } catch (e) { next(e); }
});

publishingRoutes.post("/jobs/bulk-approve", async (req, res, next) => {
  try {
    const ids = z.object({ job_ids: z.array(z.string().uuid()).min(1).max(50) }).parse(req.body).job_ids;
    const result = await bulkApprove(ids, req.user!.id);
    await audit(req, "publishing.bulk_approved", undefined, { approved: result.approved, failed: result.failed.length });
    res.json({ success: true, data: result });
  } catch (e) { next(e); }
});

publishingRoutes.post("/jobs/:id/cancel", async (req, res, next) => {
  try {
    const job = await cancelJob(req.params.id, req.user!.id);
    await audit(req, "publishing.cancelled", { type: "publishing_job", id: job.id });
    res.json({ success: true, data: job });
  } catch (e) { next(e); }
});

publishingRoutes.post("/jobs/:id/retry", async (req, res, next) => {
  try {
    const job = await retryJob(req.params.id, req.user!.id);
    await audit(req, "publishing.retried", { type: "publishing_job", id: job.id });
    res.json({ success: true, data: job });
  } catch (e) { next(e); }
});

publishingRoutes.patch("/jobs/:id/schedule", async (req, res, next) => {
  try {
    const { scheduled_at } = z.object({ scheduled_at: z.string().datetime() }).parse(req.body);
    const job = await rescheduleJob(req.params.id, req.user!.id, scheduled_at);
    res.json({ success: true, data: job });
  } catch (e) { next(e); }
});

/**
 * Internal tick, called by the publisher worker (or a Railway cron) with the shared
 * worker token. Normal users cannot trigger publishing out of band.
 *
 * The tick also refreshes platform metrics for recently published posts, so analytics
 * stay current without a separate cron entry point. Metrics failures never fail the tick:
 * publishing must keep working even when a platform's metrics API is unavailable.
 */
publishingRoutes.post("/tick", async (req, res, next) => {
  try {
    const token = req.headers["x-worker-token"];
    const expected = env.workerToken;
    if (!expected || token !== expected) throw forbidden("Worker token required");
    const workerId = String(req.body?.worker_id ?? "api-tick");
    const result = await runPublisherTick(workerId);

    const metrics = Boolean(req.body?.metrics ?? true);
    let metricsResult: Awaited<ReturnType<typeof syncRecentlyPublishedMetrics>> | null = null;
    if (metrics) {
      try {
        metricsResult = await syncRecentlyPublishedMetrics();
      } catch (e) {
        logger.warn({ err: e instanceof Error ? e.message : e }, "scheduled metrics sync failed");
      }
    }
    res.json({ success: true, data: { ...result, metrics: metricsResult } });
  } catch (e) { next(e); }
});

/** Calendar feed: everything scheduled or published in a window. */
publishingRoutes.get("/calendar", async (req, res, next) => {
  try {
    const from = String(req.query.from ?? new Date(Date.now() - 7 * 864e5).toISOString());
    const to = String(req.query.to ?? new Date(Date.now() + 30 * 864e5).toISOString());
    const { data, error } = await supabaseAdmin
      .from("ac_publishing_jobs")
      .select("id, platform, status, scheduled_at, published_at, title, external_post_url, social_account_id, ac_clips(title)")
      .eq("user_id", req.user!.id)
      .or(`scheduled_at.gte.${from},published_at.gte.${from}`)
      .lte("scheduled_at", to)
      .order("scheduled_at");
    if (error) throw serverError(error.message);
    res.json({ success: true, data: data ?? [] });
  } catch (e) { next(e); }
});
