import { Router } from "express";
import { z } from "zod";
import { supabaseAdmin } from "../config/supabase.js";
import { requireRole } from "../middleware/requireRole.js";
import { audit } from "../utils/audit.js";
import { badRequest, serverError } from "../utils/errors.js";
import { notify } from "../services/notificationService.js";
import { invalidateProfileCache } from "../middleware/authenticate.js";
import {
  applyRetention,
  deleteObjectsForKeys,
  findOrphansForUser,
  retentionPlan,
} from "../services/storageCleanupService.js";
import { runPublisherTick } from "../services/publisherService.js";
import { getWorkerFleetSummary } from "../services/workerHealthService.js";
import { runDueWorkflows } from "../services/automationService.js";

/**
 * Owner/admin surface for the owner control center.
 *
 * Every route is behind `requireRole("owner","admin")`, which reads the role from
 * ac_profiles server-side — the UI hiding a button is never the control here.
 */
export const adminRoutes = Router();

adminRoutes.use(requireRole("owner", "admin"));

/** Paginated user directory with the counters an operator actually needs. */
adminRoutes.get("/users", async (req, res, next) => {
  try {
    const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 25)));
    const offset = Math.max(0, Number(req.query.offset ?? 0));
    const search = typeof req.query.q === "string" ? req.query.q.replace(/[%,]/g, "") : "";

    let query = supabaseAdmin
      .from("ac_profiles")
      .select("id, display_name, plan_tier, role, byok_allowed, clips_quota, minutes_quota, suspended_at, suspended_reason, created_at", { count: "exact" })
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1);
    if (search) query = query.ilike("display_name", `%${search}%`);

    const { data: profiles, error, count } = await query;
    if (error) throw serverError(error.message);

    // Per-user activity in two grouped queries instead of N+1.
    const ids = (profiles ?? []).map((p) => p.id);
    const [projects, jobs] = await Promise.all([
      ids.length
        ? supabaseAdmin.from("ac_projects").select("user_id").in("user_id", ids)
        : Promise.resolve({ data: [], error: null }),
      ids.length
        ? supabaseAdmin.from("ac_jobs").select("user_id, status").in("user_id", ids)
        : Promise.resolve({ data: [], error: null }),
    ]);

    const projectCount = new Map<string, number>();
    for (const row of projects.data ?? []) {
      projectCount.set(row.user_id, (projectCount.get(row.user_id) ?? 0) + 1);
    }
    const failedByUser = new Map<string, number>();
    for (const row of jobs.data ?? []) {
      if (row.status === "failed") failedByUser.set(row.user_id, (failedByUser.get(row.user_id) ?? 0) + 1);
    }

    res.json({
      success: true,
      data: (profiles ?? []).map((p) => ({
        ...p,
        projects: projectCount.get(p.id) ?? 0,
        failed_jobs: failedByUser.get(p.id) ?? 0,
      })),
      total: count ?? 0,
      limit,
      offset,
    });
  } catch (e) { next(e); }
});

const roleSchema = z.object({
  role: z.enum(["user", "owner", "admin"]).optional(),
  byok_allowed: z.boolean().optional(),
  plan_tier: z.enum(["free", "creator", "studio", "starter", "pro", "team", "enterprise"]).optional(),
  clips_quota: z.number().int().min(0).max(1_000_000).optional(),
  minutes_quota: z.number().int().min(0).max(1_000_000).optional(),
});

adminRoutes.patch("/users/:id", async (req, res, next) => {
  try {
    const userId = z.string().uuid().parse(req.params.id);
    const patch = roleSchema.parse(req.body ?? {});
    if (!Object.keys(patch).length) throw badRequest("No changes supplied");

    // An admin may not strip the last owner's role — that would lock the platform out.
    if (patch.role && patch.role !== "owner") {
      const { count } = await supabaseAdmin
        .from("ac_profiles").select("id", { count: "exact", head: true }).eq("role", "owner");
      if ((count ?? 0) <= 1) {
        const { data: target } = await supabaseAdmin
          .from("ac_profiles").select("role").eq("id", userId).maybeSingle();
        if (target?.role === "owner") throw badRequest("This is the last owner account; promote another user first");
      }
    }

    const { data, error } = await supabaseAdmin
      .from("ac_profiles").update(patch).eq("id", userId).select("*").single();
    if (error) throw serverError(error.message);
    await audit(req, "admin.user.updated", { type: "user", id: userId }, patch);
    if (patch.role || patch.byok_allowed !== undefined) {
      await notify({
        userId,
        kind: "system",
        title: "Your workspace access changed",
        body: patch.role ? `Your role is now ${patch.role}.` : `Personal API keys are now ${patch.byok_allowed ? "enabled" : "disabled"}.`,
        severity: "info",
        link: "/settings",
      });
    }
    res.json({ success: true, data });
  } catch (e) { next(e); }
});

/** Suspend / reactivate: banned users are rejected by `authenticate` before any handler. */
adminRoutes.post("/users/:id/suspend", async (req, res, next) => {
  try {
    const userId = z.string().uuid().parse(req.params.id);
    const body = z.object({ suspended: z.boolean(), reason: z.string().max(300).optional() }).parse(req.body ?? {});
    if (userId === req.user!.id) throw badRequest("You cannot suspend your own account");

    const { data: profile } = await supabaseAdmin
      .from("ac_profiles").select("role").eq("id", userId).maybeSingle();
    if (profile?.role === "owner") throw badRequest("Owners cannot be suspended — demote the account first");

    const patch = body.suspended
      ? { suspended_at: new Date().toISOString(), suspended_reason: body.reason ?? null }
      : { suspended_at: null, suspended_reason: null };

    const { data, error } = await supabaseAdmin
      .from("ac_profiles").update(patch).eq("id", userId).select("id, suspended_at, suspended_reason").single();
    if (error) throw serverError(error.message);

    invalidateProfileCache(userId);
    await audit(req, body.suspended ? "admin.user.suspended" : "admin.user.reactivated", { type: "user", id: userId }, { reason: body.reason });
    await notify({
      userId,
      kind: "system",
      title: body.suspended ? "Your account has been suspended" : "Your account has been reactivated",
      body: body.suspended ? (body.reason ?? "Contact the workspace owner for details.") : "You can use the workspace again.",
      severity: body.suspended ? "error" : "success",
      link: "/overview",
    });
    res.json({ success: true, data });
  } catch (e) { next(e); }
});

/** Job monitor: what the worker is doing right now, plus recent failures. */
adminRoutes.get("/jobs", async (req, res, next) => {
  try {
    const status = typeof req.query.status === "string" ? req.query.status : undefined;
    const limit = Math.min(200, Math.max(1, Number(req.query.limit ?? 50)));

    let q = supabaseAdmin
      .from("ac_jobs")
      .select("id, user_id, project_id, kind, status, stage, progress, message, attempts, max_attempts, error_code, error_message, locked_by, created_at, heartbeat_at, finished_at")
      .order("created_at", { ascending: false })
      .limit(limit);
    if (status) q = q.eq("status", status);
    const { data, error } = await q;
    if (error) throw serverError(error.message);

    const staleLeases = (data ?? []).filter(
      (j) => j.status === "processing" && j.heartbeat_at
        && Date.now() - new Date(j.heartbeat_at).getTime() > 10 * 60 * 1000,
    ).length;

    res.json({ success: true, data: data ?? [], stale_leases: staleLeases });
  } catch (e) { next(e); }
});

adminRoutes.post("/jobs/:id/requeue", async (req, res, next) => {
  try {
    const id = z.string().uuid().parse(req.params.id);
    const { data: job, error } = await supabaseAdmin
      .from("ac_jobs").select("id, user_id, project_id, status").eq("id", id).maybeSingle();
    if (error) throw serverError(error.message);
    if (!job) throw badRequest("Job not found");

    const { data, error: upErr } = await supabaseAdmin
      .from("ac_jobs")
      .update({
        status: "queued", stage: "queued", progress: 0, attempts: 0,
        message: "Requeued by an administrator", error_code: null, error_message: null,
        locked_by: null, started_at: null, finished_at: null,
      })
      .eq("id", id).select("id, status").single();
    if (upErr) throw serverError(upErr.message);
    await audit(req, "admin.job.requeued", { type: "job", id }, { previous_status: job.status });
    res.json({ success: true, data });
  } catch (e) { next(e); }
});

/** Publishing monitor across all tenants. */
adminRoutes.get("/publishing", async (_req, res, next) => {
  try {
    const { data, error } = await supabaseAdmin
      .from("ac_publishing_jobs")
      .select("id, user_id, platform, status, attempt_count, last_error_code, last_error_message, scheduled_at, published_at, created_at")
      .order("created_at", { ascending: false })
      .limit(100);
    if (error) throw serverError(error.message);

    const byStatus: Record<string, number> = {};
    for (const row of data ?? []) byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;
    res.json({ success: true, data: data ?? [], by_status: byStatus });
  } catch (e) { next(e); }
});

/** System health used by the owner panel header. */
adminRoutes.get("/health", async (_req, res, next) => {
  try {
    const started = Date.now();
    const [
      { count: queued },
      { count: processing },
      { count: completed },
      { count: failed },
      { count: duePublishes },
      { data: lastJob },
      { data: oldestQueued },
      fleet,
    ] = await Promise.all([
      supabaseAdmin.from("ac_jobs").select("id", { count: "exact", head: true }).in("status", ["queued", "retrying"]),
      supabaseAdmin.from("ac_jobs").select("id", { count: "exact", head: true }).eq("status", "processing"),
      supabaseAdmin.from("ac_jobs").select("id", { count: "exact", head: true }).eq("status", "completed"),
      supabaseAdmin.from("ac_jobs").select("id", { count: "exact", head: true }).eq("status", "failed"),
      supabaseAdmin.from("ac_publishing_jobs").select("id", { count: "exact", head: true })
        .in("status", ["queued", "scheduled"]).or(`status.eq.queued,scheduled_at.lte.${new Date().toISOString()}`),
      supabaseAdmin.from("ac_jobs").select("created_at").order("created_at", { ascending: false }).limit(1).maybeSingle(),
      supabaseAdmin.from("ac_jobs").select("created_at").in("status", ["queued", "retrying"]).order("created_at", { ascending: true }).limit(1).maybeSingle(),
      getWorkerFleetSummary(),
    ]);

    const oldestQueuedSeconds = oldestQueued?.created_at
      ? Math.max(0, Math.floor((Date.now() - new Date(oldestQueued.created_at).getTime()) / 1000))
      : null;

    res.json({
      success: true,
      data: {
        database_latency_ms: Date.now() - started,
        queued_jobs: queued ?? 0,
        processing_jobs: processing ?? 0,
        completed_jobs: completed ?? 0,
        failed_jobs: failed ?? 0,
        due_publishing: duePublishes ?? 0,
        oldest_queued_seconds: oldestQueuedSeconds,
        queue_channel: fleet.queue_channel,
        redis_configured: fleet.redis_configured,
        redis_connected: fleet.redis_connected,
        last_job_at: lastJob?.created_at ?? null,
        last_worker_heartbeat_at: fleet.last_heartbeat_at,
        worker_seen: fleet.seen,
        worker_online: fleet.online,
        worker_status: fleet.status,
        active_workers: fleet.active_workers ?? 0,
        degraded_workers: fleet.degraded_workers,
        ffmpeg_available: fleet.ffmpeg_available,
        queue_connected: fleet.queue_connected,
        storage_ready: fleet.storage_ready,
        current_job_id: fleet.current_job_id,
        last_worker_error: fleet.last_error,
        workers: fleet.workers,
      },
    });
  } catch (e) { next(e); }
});

/** Owner manual trigger: run one lease-fenced publishing queue tick right now. */
adminRoutes.post("/ticks/publishing", async (req, res, next) => {
  try {
    const result = await runPublisherTick(`owner:${req.user!.id.slice(0, 8)}`);
    await audit(req, "admin.tick.publishing", undefined, {
      released: result.released,
      claimed: result.claimed,
      recovered: result.recovered,
    });
    res.json({ success: true, data: result });
  } catch (e) { next(e); }
});

/** Owner manual trigger: start any due scheduled automation workflows right now. */
adminRoutes.post("/ticks/automation", async (req, res, next) => {
  try {
    const result = await runDueWorkflows({ limit: 5 });
    await audit(req, "admin.tick.automation", undefined, {
      due: result.due,
      started: result.started.length,
      skipped: result.skipped.length,
    });
    res.json({ success: true, data: result });
  } catch (e) { next(e); }
});

/**
 * Storage orphans for one user — objects the bucket holds that no row points at.
 *
 * Read-only by default. This exists because storage leaks are invisible: nothing in the product ever
 * shows an object that has no row, so without an endpoint an operator has no way to even measure the
 * problem, let alone decide to act on it.
 *
 * `?purge=true` deletes them, and is a separate opt-in for the same reason retention is: an orphan
 * sweep is only safe once it has been *seen*. A user whose upload is mid-flight has bytes in the
 * bucket with no row yet, which is why the sweep reports before it removes.
 */
adminRoutes.get("/storage/orphans", async (req, res, next) => {
  try {
    const userId = typeof req.query.user_id === "string" ? req.query.user_id : "";
    if (!userId) throw badRequest("user_id is required");
    const purge = req.query.purge === "true";

    const orphans = await findOrphansForUser(userId);
    if (!purge) {
      return res.json({ success: true, data: { user_id: userId, orphan_count: orphans.length, orphans, purged: false } });
    }
    const result = await deleteObjectsForKeys(orphans.map((o) => o.key), userId);
    await audit(req, "storage.orphans_purged", { type: "user", id: userId }, { deleted: result.deleted, failed: result.failed.length });
    res.json({ success: true, data: { user_id: userId, orphan_count: orphans.length, purged: true, ...result } });
  } catch (e) { next(e); }
});

/**
 * Retention preview. **Never deletes.** Applying is a second call with `?apply=true` and an explicit
 * window, so an accidental `GET` cannot destroy customer media — retention is the one operation here
 * where a mistake cannot be undone by re-running the job.
 */
adminRoutes.post("/storage/retention", async (req, res, next) => {
  try {
    const body = z
      .object({
        original_days: z.number().int().min(1).max(3650).default(90),
        transcript_days: z.number().int().min(1).max(3650).default(365),
        apply: z.boolean().default(false),
      })
      .parse(req.body ?? {});

    const plan = await retentionPlan({ originalDays: body.original_days, transcriptDays: body.transcript_days });
    if (!body.apply) {
      return res.json({
        success: true,
        data: {
          applied: false,
          original_cutoff: plan.originalCutoff,
          transcript_cutoff: plan.transcriptCutoff,
          originals: plan.originals.length,
          transcripts: plan.transcripts.length,
          sample: plan.originals.slice(0, 10),
        },
      });
    }
    const result = await applyRetention(plan);
    await audit(
      req,
      "storage.retention_applied",
      { type: "system", id: "retention" },
      { original_days: body.original_days, transcript_days: body.transcript_days, ...result },
    );
    res.json({ success: true, data: { applied: true, ...result } });
  } catch (e) { next(e); }
});

/** Audit trail (newest first, filterable by action prefix). */
adminRoutes.get("/audit-logs", async (req, res, next) => {
  try {
    const limit = Math.min(200, Math.max(1, Number(req.query.limit ?? 50)));
    let q = supabaseAdmin
      .from("ac_audit_logs")
      .select("id, actor_user_id, actor_role, action, target_type, target_id, metadata, ip, created_at")
      .order("created_at", { ascending: false })
      .limit(limit);
    if (typeof req.query.action === "string" && req.query.action) {
      q = q.ilike("action", `${req.query.action.replace(/[%,]/g, "")}%`);
    }
    const { data, error } = await q;
    if (error) throw serverError(error.message);
    res.json({ success: true, data: data ?? [] });
  } catch (e) { next(e); }
});
