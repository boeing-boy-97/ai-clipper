import { supabaseAdmin } from "../config/supabase.js";
import { getRedis, QUEUE_CHANNEL } from "../config/redis.js";
import { logger } from "../utils/logger.js";
import { conflict, notFound, forbidden, serverError } from "../utils/errors.js";
import type { ClipSettings } from "../types/index.js";

export const STAGES = [
  "queued", "validating", "importing", "inspecting", "extracting_audio",
  "transcribing", "detecting_moments", "scoring", "rendering", "uploading", "completed",
] as const;

async function enqueueSignal(jobId: string, kind: "process" | "render", projectId: string) {
  const redis = await getRedis();
  if (!redis) {
    logger.info(
      { jobId, projectId, kind, queueChannel: QUEUE_CHANNEL, redisNotified: false },
      "job queued in Postgres ac_jobs (Redis unset — worker polls DB)",
    );
    return;
  }
  try {
    const subscribers = await redis.publish(QUEUE_CHANNEL, JSON.stringify({ job_id: jobId }));
    logger.info(
      { jobId, projectId, kind, queueChannel: QUEUE_CHANNEL, redisNotified: true, subscribers },
      "job queued and wake-up signal published",
    );
  } catch (e) {
    logger.warn(
      { jobId, projectId, kind, queueChannel: QUEUE_CHANNEL, err: e instanceof Error ? e.message : String(e) },
      "queue publish failed; worker will claim via Postgres polling",
    );
  }
}

/**
 * Creates a process job. Idempotent per (user, idempotency_key) so a double
 * click cannot enqueue — or pay for — the same video twice.
 */
export async function createProcessJob(params: {
  userId: string;
  projectId: string;
  sourceId: string;
  settings: Partial<ClipSettings>;
  idempotencyKey?: string;
  /** Links the job to an automation run so checkpoints are visible on the run. */
  workflowRunId?: string;
}) {
  const { data: source, error: sErr } = await supabaseAdmin
    .from("ac_media_sources")
    .select("*")
    .eq("id", params.sourceId)
    .maybeSingle();
  if (sErr) throw serverError(sErr.message);
  if (!source) throw notFound("Media source not found");
  if (source.user_id !== params.userId) throw notFound("Media source not found");
  if (source.project_id !== params.projectId) throw conflict("Source does not belong to this project");

  // Idempotency first: a double click (or a retried request) must return the job that is
  // already running instead of a conflict — and must never queue (or bill) a second run.
  const { data: active } = await supabaseAdmin
    .from("ac_jobs")
    .select("id, status")
    .eq("project_id", params.projectId)
    .in("status", ["queued", "processing", "retrying"])
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (active) return { job: active, deduplicated: true };

  // A source still importing is only acceptable while that job owns the import.
  if (!["ready", "importing"].includes(source.import_status)) {
    throw conflict(`Source is not ready (status: ${source.import_status})`);
  }

  const { data: job, error } = await supabaseAdmin
    .from("ac_jobs")
    .insert({
      project_id: params.projectId,
      user_id: params.userId,
      source_id: params.sourceId,
      kind: "process",
      status: "queued",
      stage: "queued",
      progress: 0,
      message: "Waiting for a worker",
      idempotency_key: params.idempotencyKey ?? null,
      workflow_run_id: params.workflowRunId ?? null,
      payload: { settings: params.settings },
    })
    .select("*")
    .single();

  if (error) {
    /**
     * 23505 is either the idempotency key or the partial unique index
     * `ac_jobs_one_active_process_idx` (one active process job per project). Both mean "this work
     * is already queued", so both return the existing row instead of an error.
     *
     * The SELECT above cannot prevent the race by itself — two requests can both see no active job
     * and both insert — so the index is the real guarantee and this branch is how we honour it.
     */
    if (error.code === "23505") {
      const byKey = params.idempotencyKey
        ? await supabaseAdmin.from("ac_jobs").select("*")
            .eq("idempotency_key", params.idempotencyKey).eq("user_id", params.userId).maybeSingle()
        : { data: null };
      if (byKey.data) return { job: byKey.data, deduplicated: true };

      const { data: running } = await supabaseAdmin.from("ac_jobs").select("*")
        .eq("project_id", params.projectId).eq("user_id", params.userId)
        .in("status", ["queued", "processing", "retrying"])
        .order("created_at", { ascending: false }).limit(1).maybeSingle();
      if (running) return { job: running, deduplicated: true };

      throw conflict("A job for this project is already being created. Try again in a moment.");
    }
    throw serverError(error.message);
  }

  await supabaseAdmin.from("ac_projects").update({ status: "processing" }).eq("id", params.projectId);
  await enqueueSignal(job.id, "process", params.projectId);
  return { job, deduplicated: false };
}

export async function createRenderJob(params: {
  userId: string;
  clipId: string;
  overrides: Record<string, unknown>;
}) {
  const { data: clip, error } = await supabaseAdmin.from("ac_clips").select("*").eq("id", params.clipId).maybeSingle();
  if (error) throw serverError(error.message);
  if (!clip) throw notFound("Clip not found");
  if (clip.user_id !== params.userId) throw notFound("Clip not found");

  const { data: job, error: jErr } = await supabaseAdmin
    .from("ac_jobs")
    .insert({
      project_id: clip.project_id,
      user_id: params.userId,
      source_id: null,
      kind: "render",
      status: "queued",
      stage: "queued",
      progress: 0,
      message: "Waiting for a worker to re-render",
      payload: { clip_id: clip.id, overrides: params.overrides },
    })
    .select("*")
    .single();
  if (jErr) throw serverError(jErr.message);

  await supabaseAdmin.from("ac_render_jobs").insert({
    clip_id: clip.id, job_id: job.id, user_id: params.userId, overrides: params.overrides,
  });
  await supabaseAdmin.from("ac_clips").update({ status: "queued" }).eq("id", clip.id);
  await enqueueSignal(job.id, "render", clip.project_id);
  return job;
}

export async function getJob(jobId: string, userId: string) {
  const { data: job, error } = await supabaseAdmin.from("ac_jobs").select("*").eq("id", jobId).maybeSingle();
  if (error) throw serverError(error.message);
  if (!job) throw notFound("Job not found");
  if (job.user_id !== userId) throw notFound("Job not found");

  const [{ count: clipCount }, { data: clips }] = await Promise.all([
    supabaseAdmin.from("ac_clips").select("id", { count: "exact", head: true }).eq("job_id", jobId),
    supabaseAdmin.from("ac_clips").select("id, title, status, object_key, duration_seconds").eq("job_id", jobId),
  ]);
  return { ...job, completed_clips: clipCount ?? 0, clips: clips ?? [] };
}

export async function listJobs(
  userId: string,
  filters?: { projectId?: string; status?: string; limit?: number },
) {
  let query = supabaseAdmin
    .from("ac_jobs")
    .select("*")
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(Math.max(1, Math.min(100, filters?.limit ?? 40)));
  if (filters?.projectId) query = query.eq("project_id", filters.projectId);
  if (filters?.status) query = query.eq("status", filters.status);
  const { data, error } = await query;
  if (error) throw serverError(error.message);
  return data ?? [];
}

export async function retryJob(jobId: string, userId: string) {
  const { data: job, error } = await supabaseAdmin.from("ac_jobs").select("*").eq("id", jobId).maybeSingle();
  if (error) throw serverError(error.message);
  if (!job || job.user_id !== userId) throw notFound("Job not found");
  if (!["failed", "cancelled"].includes(job.status)) {
    throw conflict(`Only failed or cancelled jobs can be retried (current status: ${job.status})`);
  }
  const { data: updated, error: uErr } = await supabaseAdmin
    .from("ac_jobs")
    .update({
      status: "queued",
      stage: "queued",
      progress: 0,
      attempts: 0,
      locked_by: null,
      locked_at: null,
      heartbeat_at: null,
      next_attempt_at: null,
      finished_at: null,
      error_code: null,
      error_message: null,
      message: "Re-queued by user",
      updated_at: new Date().toISOString(),
    })
    .eq("id", jobId)
    .eq("user_id", userId)
    .select("*")
    .single();
  if (uErr) throw serverError(uErr.message);

  if (job.kind === "process" && job.project_id) {
    await supabaseAdmin
      .from("ac_projects")
      .update({ status: "processing" })
      .eq("id", job.project_id)
      .eq("user_id", userId);
  }
  await enqueueSignal(jobId, (job.kind === "render" ? "render" : "process"), job.project_id);
  return updated;
}

export async function cancelJob(jobId: string, userId: string) {
  const { data: job, error } = await supabaseAdmin.from("ac_jobs").select("*").eq("id", jobId).maybeSingle();
  if (error) throw serverError(error.message);
  if (!job) throw notFound("Job not found");
  if (job.user_id !== userId) throw notFound("Job not found");
  if (!["queued", "processing", "retrying"].includes(job.status)) throw conflict("Job already finished");
  await supabaseAdmin.from("ac_jobs").update({ status: "cancelled", message: "Cancelled by user", finished_at: new Date().toISOString() }).eq("id", jobId);
  return { id: jobId, status: "cancelled" };
}
