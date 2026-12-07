import { supabaseAdmin } from "../config/supabase.js";
import { notify } from "../services/notificationService.js";
import { env } from "../config/env.js";
import { getAdapter } from "../publishing/adapters/index.js";
import { getAccessToken, markNeedsReconnect } from "./oauthService.js";
import { storage } from "./storageService.js";
import { dispatchWebhookEvent } from "./webhookService.js";
import { logger } from "../utils/logger.js";
import { serverError } from "../utils/errors.js";

/**
 * Lease fencing.
 *
 * A publish has two writers in play at any moment: the worker that claimed the row and, if the
 * lease lapsed, whatever claims it next. The claim itself is atomic (a single SQL update), but the
 * *terminal* write used to be `where id = $1` — so both writers could commit and the loser would
 * overwrite the winner's external_post_id. The platform call has already happened at that point,
 * so the duplicate is real and the database hides the evidence.
 *
 * Every terminal transition is therefore conditioned on still holding the lease. Zero rows
 * affected means we no longer own this job, which is not a retryable condition: retrying an upload
 * that may have landed is exactly how duplicates are made.
 */
const PUBLISHED = "published";
const FENCE_MISS = "lease_lost";

function fenceLost(updated: unknown[] | null | undefined) {
  return !updated || updated.length === 0;
}

/**
 * Publisher tick — the same logic the publisher worker runs.
 *
 * Design notes that matter:
 *  - Claims use an explicit lease (locked_by + lease_expires_at) so two workers can
 *    never publish the same job.
 *  - A job already marked `published` is never retried: that is the duplicate guard.
 *  - Every attempt is recorded in ac_publishing_attempts with a request summary that
 *    contains no secrets.
 *  - "Upload accepted" != "post live": Instagram is polled until media_publish returns,
 *    and a container that is still processing stays `publishing`, not `published`.
 */
export async function claimDueJobs(workerId: string, limit = 5) {
  const now = new Date();
  const { data, error } = await supabaseAdmin
    .from("ac_publishing_jobs")
    .select("id, status, locked_by, lease_expires_at, attempt_count")
    .in("status", ["queued"])
    .or(`next_attempt_at.is.null,next_attempt_at.lte.${now.toISOString()}`)
    .order("created_at", { ascending: true })
    .limit(limit * 3);
  if (error) throw serverError(error.message);

  const claimed: string[] = [];
  for (const row of data ?? []) {
    if (claimed.length >= limit) break;
    // expired lease or unclaimed
    if (row.locked_by && row.lease_expires_at && new Date(row.lease_expires_at) > now) continue;
    const lease = new Date(now.getTime() + env.publisherLeaseSeconds * 1000).toISOString();
    const nextAttempt = Number(row.attempt_count ?? 0) + 1;
    const { data: updated } = await supabaseAdmin
      .from("ac_publishing_jobs")
      .update({
        locked_by: workerId,
        lease_expires_at: lease,
        status: "publishing",
        attempt_count: nextAttempt,
        next_attempt_at: null,
      })
      .eq("id", row.id)
      .eq("status", "queued")
      .select("id, locked_by");
    if (updated?.length) claimed.push(row.id);
  }
  return claimed;
}

type JobRow = {
  id: string; user_id: string; clip_id: string; social_account_id: string; platform: string;
  title: string | null; description: string | null; caption: string | null;
  hashtags: string[]; tags: string[]; privacy: "private" | "unlisted" | "public";
  category_id?: string | null;
  attempt_count: number; max_attempts: number; external_post_id: string | null;
  /** Set by claimDueJobs; the fence for every terminal write on this job. */
  locked_by: string | null;
};

export async function processJob(jobId: string) {
  const { data: job, error } = await supabaseAdmin
    .from("ac_publishing_jobs").select("*").eq("id", jobId).single<JobRow>();
  if (error || !job) throw serverError(`Job ${jobId} not found`);

  // hard duplicate guard
  if (job.external_post_id) {
    await supabaseAdmin.from("ac_publishing_jobs")
      .update({ status: PUBLISHED, locked_by: null, lease_expires_at: null })
      .eq("id", job.id)
      .eq("locked_by", job.locked_by ?? "")
      .select("id");
    return { skipped: true, reason: "already has an external post id" };
  }

  const attemptNumber = job.attempt_count;
  const { data: attempt } = await supabaseAdmin
    .from("ac_publishing_attempts")
    .insert({ publishing_job_id: job.id, attempt_number: attemptNumber, status: "started" })
    .select("id").single();

  try {
    const [{ data: account }, { data: clip }] = await Promise.all([
      supabaseAdmin.from("ac_social_accounts").select("*").eq("id", job.social_account_id).single(),
      supabaseAdmin.from("ac_clips").select("*").eq("id", job.clip_id).single(),
    ]);
    if (!account || account.status !== "connected") throw new Error("ACCOUNT_NOT_CONNECTED");
    if (!clip?.object_key) throw new Error("CLIP_NOT_READY");

    const adapter = getAdapter(job.platform);
    const accessToken = await getAccessToken(account.id);

    // Provide a short-lived signed storage download URL for all platforms:
    // Instagram passes it to Meta; YouTube downloads the bytes and performs a resumable upload.
    const videoUrl = clip.object_key
      ? await storage.createDownloadUrl(clip.object_key)
      : undefined;

    const result = await adapter.publish({
      accessToken,
      accountId: account.external_account_id,
      videoUrl,
      title: job.title ?? clip.title ?? "Untitled clip",
      description: job.description ?? "",
      captionOrDescription: job.caption ?? job.description ?? "",
      hashtags: job.hashtags ?? [],
      tags: job.tags ?? [],
      privacy: job.privacy ?? "private",
      categoryId: job.category_id ?? "22",
    });

    if (result.ok && result.pending) {
      // accepted but not live yet — keep it claimed, no retry, no duplicate
      await supabaseAdmin.from("ac_publishing_jobs").update({
        status: "publishing",
        external_container_id: result.containerId ?? null,
        lease_expires_at: new Date(Date.now() + env.publisherLeaseSeconds * 1000).toISOString(),
      }).eq("id", job.id).eq("status", "publishing").eq("locked_by", job.locked_by ?? "");
      await finishAttempt(attempt?.id, "succeeded", { stage: result.stage ?? "pending" });
      return { pending: true, container: result.containerId };
    }

    if (!result.ok) {
      const retry = result.retryable && attemptNumber < job.max_attempts;
      await supabaseAdmin.from("ac_publishing_jobs").update({
        status: retry ? "queued" : "failed",
        locked_by: null,
        lease_expires_at: null,
        // Backoff: a retryable failure must not be re-claimed on the next tick, or the whole
        // attempt budget burns in seconds against a provider that is rate-limiting us.
        next_attempt_at: retry ? new Date(Date.now() + backoffMs(attemptNumber)).toISOString() : null,
        last_error_code: result.errorCode ?? "publish_failed",
        last_error_message: (result.errorMessage ?? "").slice(0, 800),
        external_container_id: result.containerId ?? null,
      }).eq("id", job.id).eq("status", "publishing").eq("locked_by", job.locked_by ?? "");
      await finishAttempt(attempt?.id, result.retryable ? "retryable" : "failed", {
        errorCode: result.errorCode, errorMessage: result.errorMessage,
      });
      if (result.errorCode === "token_invalid") await markNeedsReconnect(account.id, "Platform rejected the token");
      if (!retry && job.user_id) {
        void dispatchWebhookEvent(job.user_id, "publish.failed", {
          publishing_job_id: job.id,
          clip_id: job.clip_id,
          platform: job.platform,
          error_code: result.errorCode ?? "publish_failed",
          error_message: (result.errorMessage ?? "").slice(0, 300),
        }).catch(() => undefined);
      }
      return { ok: false, error: result.errorCode };
    }

    // success — fenced on the lease. If this affects no rows we no longer own the job and must
    // NOT claim success loudly; the post exists at the platform but the row belongs to someone else.
    const { data: won } = await supabaseAdmin.from("ac_publishing_jobs").update({
      status: PUBLISHED,
      external_post_id: result.externalPostId ?? null,
      external_post_url: result.externalPostUrl ?? null,
      external_container_id: result.containerId ?? null,
      published_at: new Date().toISOString(),
      locked_by: null,
      lease_expires_at: null,
      next_attempt_at: null,
      last_error_code: null,
      last_error_message: null,
    }).eq("id", job.id).eq("status", "publishing").eq("locked_by", job.locked_by ?? "").select("id");

    if (fenceLost(won)) {
      logger.warn({ jobId: job.id, postId: result.externalPostId },
        "lease lost before the publish could be recorded — NOT retrying (the post may be live)");
      await finishAttempt(attempt?.id, "succeeded", {
        postId: result.externalPostId, note: FENCE_MISS,
      });
      return { ok: false, error: FENCE_MISS, ambiguous: true };
    }

    await finishAttempt(attempt?.id, "succeeded", { postId: result.externalPostId });
    await notify({
      userId: job.user_id ?? "",
      kind: "publish_success",
      title: "Clip published",
      body: `${job.title ?? "Your clip"} is now live on ${job.platform}.`,
      severity: "success",
      link: result.externalPostUrl ?? undefined,
      dedupeKey: `job:${job.id}:published`,
      jobId: job.id,
    });
    logger.info({ jobId: job.id, platform: job.platform }, "published");
    if (job.user_id) {
      void dispatchWebhookEvent(job.user_id, "publish.completed", {
        publishing_job_id: job.id,
        clip_id: job.clip_id,
        platform: job.platform,
        external_post_id: result.externalPostId ?? null,
        external_post_url: result.externalPostUrl ?? null,
      }).catch(() => undefined);
    }
    return { ok: true, url: result.externalPostUrl };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const isFatal = ["ACCOUNT_NOT_CONNECTED", "CLIP_NOT_READY"].includes(message);
    await supabaseAdmin.from("ac_publishing_jobs").update({
      status: isFatal ? "needs_attention" : "failed",
      locked_by: null,
      lease_expires_at: null,
      last_error_code: isFatal ? message.toLowerCase() : "publish_exception",
      last_error_message: message.slice(0, 800),
    }).eq("id", job.id).eq("status", "publishing").eq("locked_by", job.locked_by ?? "");
    await finishAttempt(attempt?.id, "failed", { errorMessage: message });
    await notify({
      userId: job.user_id ?? "",
      kind: "publish_failed",
      title: "Publishing failed",
      body: `${job.platform}: ${message.slice(0, 200)}`,
      severity: "error",
      link: "/publishing",
      dedupeKey: `job:${job.id}:failed`,
      jobId: job.id,
    });
    if (job.user_id) {
      void dispatchWebhookEvent(job.user_id, "publish.failed", {
        publishing_job_id: job.id,
        clip_id: job.clip_id,
        platform: job.platform,
        error_code: isFatal ? message.toLowerCase() : "publish_exception",
        error_message: message.slice(0, 300),
      }).catch(() => undefined);
    }
    return { ok: false, error: message };
  }
}

async function finishAttempt(id: string | undefined, status: string, summary: Record<string, unknown>) {
  if (!id) return;
  await supabaseAdmin.from("ac_publishing_attempts").update({
    status,
    response_summary: summary,
    error_code: (summary.errorCode as string) ?? null,
    error_message: (summary.errorMessage as string) ?? null,
    finished_at: new Date().toISOString(),
  }).eq("id", id);
}

/**
 * Retry backoff: 15s, 60s, 4m, 16m, capped at 30m.
 *
 * Deliberately identical to `publisher/app/retry.py::backoff_seconds` — both processes must agree
 * on when a retry becomes claimable, otherwise the API's scheduler and the publisher container
 * disagree about whether a job is due.
 */
export function backoffMs(attempt: number): number {
  const seconds = Math.min(1800, 15 * 4 ** Math.max(0, attempt - 1));
  return seconds * 1000;
}

/**
 * Recover jobs whose lease expired while they were being published.
 *
 * These are ambiguous: the upload may have landed. They are NOT requeued — retrying could post
 * twice — they are parked in `needs_attention` for a human, which is the only safe answer.
 */
export async function recoverExpiredLeases(): Promise<{ recovered: number }> {
  const now = new Date().toISOString();
  const { data, error } = await supabaseAdmin
    .from("ac_publishing_jobs")
    .select("id, user_id, platform, title")
    .eq("status", "publishing")
    .lt("lease_expires_at", now)
    .limit(50);
  if (error) throw serverError(error.message);
  if (!data?.length) return { recovered: 0 };

  let recovered = 0;
  for (const row of data) {
    const { data: updated } = await supabaseAdmin
      .from("ac_publishing_jobs")
      .update({
        status: "needs_attention",
        locked_by: null,
        lease_expires_at: null,
        last_error_code: "lease_expired",
        last_error_message: "The worker stopped mid-publish. Check the platform before retrying — the post may already be live.",
      })
      .eq("id", row.id)
      .eq("status", "publishing")
      .lt("lease_expires_at", now)
      .select("id");
    if (updated?.length) {
      recovered += 1;
      await notify({
        userId: row.user_id ?? "",
        kind: "publish_failed",
        title: "Publishing needs your attention",
        body: `${row.platform}: the upload was interrupted. Check your channel before retrying.`,
        severity: "warning",
        link: "/publishing",
        dedupeKey: `job:${row.id}:lease_expired`,
        jobId: row.id,
      });
    }
  }
  if (recovered) logger.warn({ recovered }, "recovered expired publish leases");
  return { recovered };
}

/** One scheduler tick: release due posts, then publish what is queued. */
export async function runPublisherTick(workerId: string) {
  const { releaseDueJobs } = await import("./publishingService.js");
  const recovered = await recoverExpiredLeases();
  const released = await releaseDueJobs();
  const claimed = await claimDueJobs(workerId, 3);
  const results = [];
  for (const id of claimed) results.push({ id, ...(await processJob(id)) });
  return { recovered: recovered.recovered, released: released.released, claimed: claimed.length, results };
}

/** Claim and publish one specific queued job owned by the caller (used by "Upload now"). */
export async function claimAndPublishSingleJob(jobId: string, workerId: string) {
  const now = new Date();
  const { data: row, error } = await supabaseAdmin
    .from("ac_publishing_jobs")
    .select("id, status, attempt_count, external_post_id")
    .eq("id", jobId)
    .maybeSingle();
  if (error) throw serverError(error.message);
  if (!row) return { ok: false, error: "not_found" };
  if (row.external_post_id || row.status === PUBLISHED) return { skipped: true, reason: "already published" };
  if (row.status !== "queued") return { skipped: true, reason: `job is ${row.status}` };

  const lease = new Date(now.getTime() + env.publisherLeaseSeconds * 1000).toISOString();
  const { data: claimed } = await supabaseAdmin
    .from("ac_publishing_jobs")
    .update({
      locked_by: workerId,
      lease_expires_at: lease,
      status: "publishing",
      attempt_count: Number(row.attempt_count ?? 0) + 1,
      next_attempt_at: null,
    })
    .eq("id", jobId)
    .eq("status", "queued")
    .select("id");
  if (!claimed?.length) return { skipped: true, reason: "already claimed by another publisher" };
  return processJob(jobId);
}

let immediateTickInFlight = false;

/**
 * Best-effort non-blocking dispatch after an immediate user approval or auto-publish handoff.
 * Safe alongside the standalone Python publisher container because claiming is atomic and
 * terminal writes are lease-fenced on `locked_by`.
 */
export function triggerImmediatePublish(reason: string): void {
  if (!env.inProcessPublisher || immediateTickInFlight) return;
  immediateTickInFlight = true;
  setImmediate(async () => {
    try {
      const outcome = await runPublisherTick(`api-inline:${reason}:${process.pid}`);
      if (outcome.claimed > 0) {
        logger.info({ reason, claimed: outcome.claimed }, "in-process publish tick finished");
      }
    } catch (e) {
      logger.warn({ reason, err: e instanceof Error ? e.message : e }, "in-process publish tick failed");
    } finally {
      immediateTickInFlight = false;
    }
  });
}
