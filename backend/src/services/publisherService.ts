import { supabaseAdmin } from "../config/supabase.js";
import { notify } from "../services/notificationService.js";
import { env } from "../config/env.js";
import { getAdapter } from "../publishing/adapters/index.js";
import { getAccessToken, markNeedsReconnect } from "./oauthService.js";
import { storage } from "./storageService.js";
import { logger } from "../utils/logger.js";
import { serverError } from "../utils/errors.js";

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
    .select("id, status, locked_by, lease_expires_at")
    .in("status", ["queued"])
    .order("created_at", { ascending: true })
    .limit(limit * 3);
  if (error) throw serverError(error.message);

  const claimed: string[] = [];
  for (const row of data ?? []) {
    if (claimed.length >= limit) break;
    // expired lease or unclaimed
    if (row.locked_by && row.lease_expires_at && new Date(row.lease_expires_at) > now) continue;
    const lease = new Date(now.getTime() + env.publisherLeaseSeconds * 1000).toISOString();
    const { data: updated } = await supabaseAdmin
      .from("ac_publishing_jobs")
      .update({ locked_by: workerId, lease_expires_at: lease, status: "publishing", attempt_count: 1 })
      .eq("id", row.id)
      .eq("status", "queued")
      .select("id");
    if (updated?.length) claimed.push(row.id);
  }
  return claimed;
}

type JobRow = {
  id: string; user_id: string; clip_id: string; social_account_id: string; platform: string;
  title: string | null; description: string | null; caption: string | null;
  hashtags: string[]; tags: string[]; privacy: "private" | "unlisted" | "public";
  attempt_count: number; max_attempts: number; external_post_id: string | null;
};

export async function processJob(jobId: string) {
  const { data: job, error } = await supabaseAdmin
    .from("ac_publishing_jobs").select("*").eq("id", jobId).single<JobRow>();
  if (error || !job) throw serverError(`Job ${jobId} not found`);

  // hard duplicate guard
  if (job.external_post_id) {
    await supabaseAdmin.from("ac_publishing_jobs")
      .update({ status: "published", locked_by: null }).eq("id", job.id);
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

    // Instagram needs a URL Meta can fetch; YouTube uploads bytes in the worker.
    const videoUrl =
      adapter.constraints.requiresPublicUrl && clip.object_key
        ? await storage.createDownloadUrl(clip.object_key)
        : undefined;

    const result = await adapter.publish({
      accessToken,
      accountId: account.external_account_id,
      videoUrl,
      title: job.title ?? "Untitled clip",
      description: job.description ?? "",
      captionOrDescription: job.caption ?? job.description ?? "",
      hashtags: job.hashtags ?? [],
      tags: job.tags ?? [],
      privacy: job.privacy,
    });

    if (result.ok && result.pending) {
      // accepted but not live yet — keep it claimed, no retry, no duplicate
      await supabaseAdmin.from("ac_publishing_jobs").update({
        status: "publishing",
        external_container_id: result.containerId ?? null,
        lease_expires_at: new Date(Date.now() + env.publisherLeaseSeconds * 1000).toISOString(),
      }).eq("id", job.id);
      await finishAttempt(attempt?.id, "succeeded", { stage: result.stage ?? "pending" });
      return { pending: true, container: result.containerId };
    }

    if (!result.ok) {
      await supabaseAdmin.from("ac_publishing_jobs").update({
        status: result.retryable && attemptNumber < job.max_attempts ? "queued" : "failed",
        locked_by: null,
        last_error_code: result.errorCode ?? "publish_failed",
        last_error_message: (result.errorMessage ?? "").slice(0, 800),
        external_container_id: result.containerId ?? null,
      }).eq("id", job.id);
      await finishAttempt(attempt?.id, result.retryable ? "retryable" : "failed", {
        errorCode: result.errorCode, errorMessage: result.errorMessage,
      });
      if (result.errorCode === "token_invalid") await markNeedsReconnect(account.id, "Platform rejected the token");
      return { ok: false, error: result.errorCode };
    }

    // success
    await supabaseAdmin.from("ac_publishing_jobs").update({
      status: "published",
      external_post_id: result.externalPostId ?? null,
      external_post_url: result.externalPostUrl ?? null,
      external_container_id: result.containerId ?? null,
      published_at: new Date().toISOString(),
      locked_by: null,
      lease_expires_at: null,
      last_error_code: null,
      last_error_message: null,
    }).eq("id", job.id);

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
    return { ok: true, url: result.externalPostUrl };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const isFatal = ["ACCOUNT_NOT_CONNECTED", "CLIP_NOT_READY"].includes(message);
    await supabaseAdmin.from("ac_publishing_jobs").update({
      status: isFatal ? "needs_attention" : "failed",
      locked_by: null,
      last_error_code: isFatal ? message.toLowerCase() : "publish_exception",
      last_error_message: message.slice(0, 800),
    }).eq("id", job.id);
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

/** One scheduler tick: release due posts, then publish what is queued. */
export async function runPublisherTick(workerId: string) {
  const { releaseDueJobs } = await import("./publishingService.js");
  const released = await releaseDueJobs();
  const claimed = await claimDueJobs(workerId, 3);
  const results = [];
  for (const id of claimed) results.push({ id, ...(await processJob(id)) });
  return { released: released.released, claimed: claimed.length, results };
}
