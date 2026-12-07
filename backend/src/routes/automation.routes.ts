import { Router } from "express";
import { z } from "zod";
import {
  cancelRun, createWorkflow, deleteWorkflow, getRun, getWorkflow, handOffRunToPublishing,
  listWorkflows, runDueWorkflows, setEnabled, startRun, updateWorkflow,
} from "../services/automationService.js";
import { serviceAuth, serviceRateLimit, requireScope } from "../middleware/serviceAuth.js";
import { audit } from "../utils/audit.js";
import { rateLimit } from "../middleware/rateLimit.js";
import { CAPTION_STYLES, LAYOUT_MODES, COLOR_GRADES } from "../validators/schemas.js";

export const automationRoutes = Router();

const settingsSchema = z.object({
  clip_count: z.number().int().min(1).max(10).optional(),
  min_duration: z.number().min(10).max(120).optional(),
  max_duration: z.number().min(20).max(180).optional(),
  aspect_ratio: z.enum(["9:16", "1:1", "16:9"]).optional(),
  captions: z.boolean().optional(),
  caption_style: z.enum(CAPTION_STYLES).optional(),
  layout_mode: z.enum(LAYOUT_MODES).optional(),
  hook_overlay: z.boolean().optional(),
  punch_in: z.boolean().optional(),
  color_grade: z.enum(COLOR_GRADES).optional(),
  language: z.string().max(16).optional(),
  content_type: z.string().max(32).optional(),
  keywords: z.array(z.string().max(60)).max(20).optional(),
  privacy: z.enum(["private", "unlisted", "public"]).optional(),
  default_hashtags: z.array(z.string().max(60)).max(20).optional(),
}).partial();

const createSchema = z.object({
  name: z.string().trim().min(1).max(120),
  project_id: z.string().uuid().nullish(),
  source_id: z.string().uuid().nullish(),
  settings: settingsSchema.optional(),
  target_account_ids: z.array(z.string().uuid()).max(20).optional(),
  mode: z.enum(["manual", "bulk", "auto"]).default("manual"),
  enabled: z.boolean().optional(),
  /**
   * Cadence for unattended runs. Omitting the schedule (or omitting `intervalMinutes`) means the
   * workflow only ever runs when a human presses Run — the safe default.
   */
  schedule: z.object({
    intervalMinutes: z.number().int().min(15).max(10080).optional(),
    timezone: z.string().max(64).optional(),
    maxPerDay: z.number().int().min(1).max(50).optional(),
    minIntervalMinutes: z.number().int().min(0).max(1440).optional(),
  }).nullish(),
});

const updateSchema = createSchema.partial().omit({ mode: true }).extend({
  mode: z.enum(["manual", "bulk", "auto"]).optional(),
});

automationRoutes.post("/", rateLimit({ windowMs: 60_000, max: 20 }), async (req, res, next) => {
  try {
    const body = createSchema.parse(req.body ?? {});
    const workflow = await createWorkflow(req.user!.id, {
      name: body.name,
      projectId: body.project_id ?? null,
      sourceId: body.source_id ?? null,
      settings: body.settings,
      targetAccountIds: body.target_account_ids,
      mode: body.mode,
      enabled: body.enabled,
      schedule: body.schedule ?? null,
    });
    await audit(req, "automation.created", { type: "automation", id: workflow.id }, { mode: body.mode });
    res.status(201).json({ success: true, data: workflow });
  } catch (e) { next(e); }
});

automationRoutes.get("/", async (req, res, next) => {
  try {
    res.json({ success: true, data: await listWorkflows(req.user!.id) });
  } catch (e) { next(e); }
});

automationRoutes.get("/:id", async (req, res, next) => {
  try {
    res.json({ success: true, data: await getWorkflow(req.params.id, req.user!.id) });
  } catch (e) { next(e); }
});

automationRoutes.patch("/:id", async (req, res, next) => {
  try {
    const body = updateSchema.parse(req.body ?? {});
    const workflow = await updateWorkflow(req.params.id, req.user!.id, {
      name: body.name,
      enabled: body.enabled,
      mode: body.mode,
      settings: body.settings,
      targetAccountIds: body.target_account_ids,
      sourceId: body.source_id ?? undefined,
      schedule: body.schedule,
    });
    await audit(req, "automation.updated", { type: "automation", id: req.params.id }, { keys: Object.keys(body) });
    res.json({ success: true, data: workflow });
  } catch (e) { next(e); }
});

automationRoutes.delete("/:id", async (req, res, next) => {
  try {
    await deleteWorkflow(req.params.id, req.user!.id);
    await audit(req, "automation.deleted", { type: "automation", id: req.params.id });
    res.json({ success: true });
  } catch (e) { next(e); }
});

/** Starting a run queues real processing; it is rate limited to stop accidental double spend. */
automationRoutes.post("/:id/run", rateLimit({ windowMs: 60_000, max: 5 }), async (req, res, next) => {
  try {
    const run = await startRun(req.params.id, req.user!.id);
    await audit(req, "automation.run.started", { type: "automation", id: req.params.id }, { run_id: run.run_id });
    res.status(202).json({ success: true, data: run });
  } catch (e) { next(e); }
});

automationRoutes.post("/:id/pause", async (req, res, next) => {
  try {
    const wf = await setEnabled(req.params.id, req.user!.id, false);
    await audit(req, "automation.paused", { type: "automation", id: req.params.id });
    res.json({ success: true, data: wf });
  } catch (e) { next(e); }
});

automationRoutes.post("/:id/resume", async (req, res, next) => {
  try {
    const wf = await setEnabled(req.params.id, req.user!.id, true);
    await audit(req, "automation.resumed", { type: "automation", id: req.params.id });
    res.json({ success: true, data: wf });
  } catch (e) { next(e); }
});

automationRoutes.post("/:id/cancel", async (req, res, next) => {
  try {
    const { run_id } = z.object({ run_id: z.string().uuid() }).parse(req.body ?? {});
    const result = await cancelRun(run_id, req.user!.id);
    await audit(req, "automation.run.cancelled", { type: "automation", id: req.params.id }, { run_id });
    res.json({ success: true, data: { ...result, principal: req.service?.name } });
  } catch (e) { next(e); }
});

automationRoutes.get("/runs/:runId", async (req, res, next) => {
  try {
    res.json({ success: true, data: await getRun(req.params.runId, req.user!.id) });
  } catch (e) { next(e); }
});

/**
 * Internal scheduler surface.
 *
 * Mounted *outside* `authenticate` in app.ts — exactly like the OAuth callback router — because
 * the caller is the publisher container or a Railway cron, which holds the shared worker token and
 * no user session. Registering it before the authenticated router on the same prefix keeps the
 * user-facing paths untouched: anything this router does not match falls through.
 *
 * Both endpoints can act on other tenants' workflows, so the worker token is the only acceptable
 * identity here. Never expose them from a browser session.
 */
export const automationInternalRoutes = Router();

/** Start every workflow that is due. Safe to call as often as you like — claims are compare-and-set. */
automationInternalRoutes.post(
  "/tick",
  serviceAuth,
  serviceRateLimit({ windowMs: 60_000, max: 120 }),
  requireScope("automation:tick"),
  async (req, res, next) => {
  try {
    const limit = Number(req.body?.limit ?? 5);
    const result = await runDueWorkflows({ limit: Number.isFinite(limit) ? limit : 5 });
    res.json({ success: true, data: { ...result, principal: req.service?.name } });
  } catch (e) { next(e); }
});



/** Apply a workflow's consent mode once its run's clips exist. */
automationInternalRoutes.post(
  "/runs/:runId/handoff",
  serviceAuth,
  serviceRateLimit({ windowMs: 60_000, max: 300 }),
  requireScope("automation:handoff"),
  async (req, res, next) => {
  try {
    const result = await handOffRunToPublishing(req.params.runId);
    await audit(req, "automation.run.handoff", { type: "automation_run", id: req.params.runId },
      { queued: result.queued, reason: result.reason });
    res.json({ success: true, data: result });
  } catch (e) { next(e); }
});
