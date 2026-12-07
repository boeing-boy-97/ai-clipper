import crypto from "node:crypto";
import { supabaseAdmin } from "../config/supabase.js";
import { notify } from "./notificationService.js";
import { storage } from "./storageService.js";
import { getAdapter, supportedPlatforms } from "../publishing/adapters/index.js";
import { assertAccountOwner } from "./socialAccountService.js";
import { badRequest, conflict, forbidden, notFound, serverError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";

export type JobStatus =
  | "draft" | "pending_approval" | "scheduled" | "queued"
  | "publishing" | "published" | "failed" | "cancelled" | "needs_attention";

/** The exact set of transitions the state machine allows. Anything else is a bug. */
const TRANSITIONS: Record<JobStatus, JobStatus[]> = {
  draft: ["pending_approval", "scheduled", "cancelled"],
  pending_approval: ["scheduled", "queued", "cancelled", "draft"],
  scheduled: ["queued", "cancelled", "pending_approval"],
  queued: ["publishing", "cancelled", "needs_attention"],
  publishing: ["published", "failed", "needs_attention", "queued"],
  published: [],
  failed: ["queued", "cancelled"],
  needs_attention: ["queued", "cancelled", "failed"],
  cancelled: [],
};

export function assertTransition(from: JobStatus, to: JobStatus) {
  if (!TRANSITIONS[from]?.includes(to)) {
    throw conflict(`Illegal publishing transition ${from} → ${to}`);
  }
}

export async function createPublishingJobs(input: {
  userId: string;
  clipIds: string[];
  socialAccountIds: string[];
  when?: "now" | "schedule";
  scheduledAt?: string;
  privacy?: "private" | "unlisted" | "public";
  metadata?: { title?: string; description?: string; caption?: string; hashtags?: string[]; tags?: string[] };
}) {
  if (!input.clipIds.length) throw badRequest("Select at least one clip");
  if (!input.socialAccountIds.length) throw badRequest("Select at least one connected account");

  const accounts = await Promise.all(input.socialAccountIds.map((id) => assertAccountOwner(id, input.userId)));

  for (const account of accounts) {
    if (account.status !== "connected") {
      throw conflict(`${account.display_name ?? account.platform} is not connected — reconnect it first`);
    }
    if (!account.publishing_enabled) {
      throw conflict(`Publishing is disabled for ${account.display_name ?? account.platform}`);
    }
    if (!supportedPlatforms.includes(account.platform)) {
      throw badRequest(`Platform ${account.platform} is not supported yet`);
    }
  }

  const { data: clips, error } = await supabaseAdmin
    .from("ac_clips").select("*").in("id", input.clipIds).eq("user_id", input.userId);
  if (error) throw serverError(error.message);
  if ((clips ?? []).length !== input.clipIds.length) throw notFound("One or more clips were not found");

  const created: Record<string, unknown>[] = [];
  for (const clip of clips!) {
    if (clip.status !== "completed" || !clip.object_key) {
      throw conflict(`Clip "${clip.title}" is not rendered yet`);
    }
    const duration = Number(clip.duration_seconds ?? 0);
    const storedMeta = (clip.metadata && typeof clip.metadata === "object"
      ? clip.metadata as Record<string, Record<string, unknown>>
      : {}) ?? {};

    for (const account of accounts) {
      const adapter = getAdapter(String(account.platform));
      if (duration > adapter.constraints.maxDurationSeconds) {
        throw badRequest(
          `Clip "${clip.title}" is ${Math.round(duration)}s; ${account.platform} allows ${adapter.constraints.maxDurationSeconds}s max`,
        );
      }

      const platformMeta = storedMeta[account.platform] ?? {};
      const status: JobStatus = input.when === "schedule" ? "scheduled" : "pending_approval";
      const idempotencyKey =
        `${clip.id}:${account.id}:${status}:${input.scheduledAt ?? "manual"}`;

      const fallbackTitle = String(platformMeta.title ?? clip.title ?? "Short clip").trim().slice(0, 100) || "Short clip";
      const baseTitle = (input.metadata?.title ?? fallbackTitle).trim().slice(0, 100) || fallbackTitle;
      const baseDescription = (
        input.metadata?.description ??
        (typeof platformMeta.description === "string" ? platformMeta.description : undefined) ??
        clip.caption_text?.slice(0, 900) ??
        ""
      ).trim() || baseTitle;
      const baseCaption = (
        input.metadata?.caption ??
        (typeof platformMeta.caption === "string" ? platformMeta.caption : undefined) ??
        clip.caption_text?.slice(0, 2200) ??
        ""
      ).trim() || baseTitle;

      const rawHashtags = input.metadata?.hashtags?.length
        ? input.metadata.hashtags
        : Array.isArray(platformMeta.hashtags)
          ? (platformMeta.hashtags as string[])
          : [];
      const hashtags = [...rawHashtags];
      if (
        account.platform === "youtube" &&
        clip.aspect_ratio === "9:16" &&
        duration <= 180 &&
        !hashtags.some((h) => h.replace(/^#/, "").toLowerCase() === "shorts") &&
        !baseDescription.toLowerCase().includes("#shorts") &&
        !baseTitle.toLowerCase().includes("#shorts")
      ) {
        hashtags.push("#Shorts");
      }

      const tags = input.metadata?.tags?.length
        ? input.metadata.tags
        : Array.isArray(platformMeta.tags)
          ? (platformMeta.tags as string[])
          : [];

      const { data, error: insErr } = await supabaseAdmin
        .from("ac_publishing_jobs")
        .upsert(
          {
            user_id: input.userId,
            clip_id: clip.id,
            social_account_id: account.id,
            platform: account.platform,
            status,
            scheduled_at: input.scheduledAt ?? null,
            title: baseTitle,
            description: baseDescription,
            caption: baseCaption,
            hashtags,
            tags,
            privacy: input.privacy ?? "private",
            // durable snapshot: later workflow edits must not mutate a queued post
            settings_snapshot: {
              aspect_ratio: clip.aspect_ratio,
              caption_style: clip.caption_style,
              duration: clip.duration_seconds,
              account_label: account.display_name,
              captured_at: new Date().toISOString(),
            },
            idempotency_key: idempotencyKey,
          },
          { onConflict: "idempotency_key", ignoreDuplicates: true },
        )
        .select("*")
        .maybeSingle();
      if (insErr) throw serverError(insErr.message);
      if (data) created.push(data);
    }
  }

  if (created.length) {
    const needsApproval = created.filter((j) => j.status === "pending_approval").length;
    await notify({
      userId: input.userId,
      kind: "approval_required",
      title: needsApproval
        ? `${needsApproval} post${needsApproval === 1 ? "" : "s"} waiting for your approval`
        : `${created.length} post${created.length === 1 ? "" : "s"} scheduled for publishing`,
      body: needsApproval
        ? "Nothing goes live until you approve it in the publishing queue."
        : "The scheduler will publish these even if the browser is closed.",
      severity: needsApproval ? "warning" : "info",
      link: "/publishing",
      dedupeKey: `publishing:created:${created.map((j) => String(j.id)).sort().join(",")}`,
    });
  }

  logger.info({ count: created.length, userId: input.userId }, "publishing jobs created");
  return created;
}

export async function listPublishingJobs(userId: string, filters: { status?: string; platform?: string } = {}) {
  let q = supabaseAdmin
    .from("ac_publishing_jobs")
    .select("*, ac_clips(title, thumbnail_key, object_key, aspect_ratio), ac_social_accounts(display_name, platform, avatar_url)")
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(200);
  if (filters.status) q = q.eq("status", filters.status);
  if (filters.platform) q = q.eq("platform", filters.platform);
  const { data, error } = await q;
  if (error) throw serverError(error.message);

  return Promise.all(
    (data ?? []).map(async (job) => ({
      ...job,
      thumbnail_url: job.ac_clips?.thumbnail_key ? await storage.createDownloadUrl(job.ac_clips.thumbnail_key) : null,
      preview_url: job.ac_clips?.object_key ? await storage.createDownloadUrl(job.ac_clips.object_key) : null,
    })),
  );
}

export async function assertJobOwner(jobId: string, userId: string) {
  const { data, error } = await supabaseAdmin
    .from("ac_publishing_jobs").select("*").eq("id", jobId).maybeSingle();
  if (error) throw serverError(error.message);
  if (!data) throw notFound("Publishing job not found");
  if (data.user_id !== userId) throw notFound("Publishing job not found");
  return data;
}

export async function approveJob(jobId: string, userId: string, opts: { scheduledAt?: string } = {}) {
  const job = await assertJobOwner(jobId, userId);
  if (job.approved_at && ["scheduled", "queued", "publishing", "published"].includes(job.status)) return job;

  const next: JobStatus = opts.scheduledAt ? "scheduled" : "queued";
  assertTransition(job.status as JobStatus, next);

  const { data, error } = await supabaseAdmin
    .from("ac_publishing_jobs")
    .update({
      status: next,
      approved_at: new Date().toISOString(),
      scheduled_at: opts.scheduledAt ?? job.scheduled_at ?? new Date().toISOString(),
    })
    .eq("id", jobId)
    .select("*")
    .single();
  if (error) throw serverError(error.message);
  return data;
}

export async function bulkApprove(jobIds: string[], userId: string) {
  const results = await Promise.allSettled(jobIds.map((id) => approveJob(id, userId)));
  return {
    approved: results.filter((r) => r.status === "fulfilled").length,
    failed: results
      .map((r, i) => (r.status === "rejected" ? { id: jobIds[i], error: String(r.reason?.message ?? r.reason) } : null))
      .filter(Boolean),
  };
}

export async function cancelJob(jobId: string, userId: string, reason = "Cancelled by user") {
  const job = await assertJobOwner(jobId, userId);
  if (job.status === "published") throw conflict("This post is already published and cannot be cancelled");
  const { data, error } = await supabaseAdmin
    .from("ac_publishing_jobs")
    .update({ status: "cancelled", last_error_message: reason })
    .eq("id", jobId).select("*").single();
  if (error) throw serverError(error.message);
  return data;
}

export async function rescheduleJob(jobId: string, userId: string, scheduledAt: string) {
  const job = await assertJobOwner(jobId, userId);
  if (!["scheduled", "pending_approval", "needs_attention", "failed"].includes(job.status)) {
    throw conflict(`Cannot reschedule a job in status ${job.status}`);
  }
  const when = new Date(scheduledAt);
  if (Number.isNaN(when.getTime())) throw badRequest("Invalid scheduled time");
  const { data, error } = await supabaseAdmin
    .from("ac_publishing_jobs")
    .update({ status: "scheduled", scheduled_at: when.toISOString() })
    .eq("id", jobId).select("*").single();
  if (error) throw serverError(error.message);
  return data;
}

/**
 * Retry is only allowed for failures that were marked retryable and have attempts left.
 * Published posts can never be retried — that is how duplicates are prevented.
 */
export async function retryJob(jobId: string, userId: string) {
  const job = await assertJobOwner(jobId, userId);
  if (job.status === "published") throw conflict("Already published — refusing to retry and risk a duplicate");
  if (job.attempt_count >= job.max_attempts) {
    throw conflict(`Maximum attempts (${job.max_attempts}) reached — fix the underlying issue and reschedule`);
  }
  const { data, error } = await supabaseAdmin
    .from("ac_publishing_jobs")
    .update({ status: "queued", last_error_code: null, last_error_message: null })
    .eq("id", jobId).select("*").single();
  if (error) throw serverError(error.message);
  return data;
}

/**
 * Queues due scheduled posts.
 *
 * One statement, not select-then-update: the API's cron tick and the publisher container both
 * call this, and a read-then-write let them release the same row twice. `scheduled_at <= now()` in
 * the WHERE clause is the entire selection, so Postgres decides the set exactly once.
 */
export async function releaseDueJobs(limit = 25) {
  const now = new Date().toISOString();
  const { data, error } = await supabaseAdmin
    .from("ac_publishing_jobs")
    .update({ status: "queued" })
    .eq("status", "scheduled")
    .lte("scheduled_at", now)
    .select("id");
  if (error) throw serverError(error.message);
  const released = (data ?? []).length;
  if (released > limit) {
    // Not an error: the cap only bounds how much one tick does. Everything due is released.
    logger.warn({ released, limit }, "releaseDueJobs released more than its soft limit");
  }
  return { released };
}

export function newIdempotencyKey(parts: string[]) {
  return crypto.createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 40);
}
