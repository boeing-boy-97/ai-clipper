import { env } from "../config/env.js";
import { isSupabaseConfigured, supabaseAdmin } from "../config/supabase.js";

/** A worker heartbeat older than 120 seconds is treated as offline. */
export const WORKER_HEARTBEAT_TTL_MS = 120_000;

export type WorkerInstanceStatus = "online" | "degraded" | "offline";

export type WorkerHeartbeatInfo = {
  worker_id: string;
  status: WorkerInstanceStatus;
  raw_status: string;
  processing_status: string;
  current_job_id: string | null;
  queue_channel: string;
  queue_connected: boolean;
  ffmpeg_available: boolean;
  storage_ready: boolean;
  redis_connected: boolean;
  concurrency: number;
  active_jobs: number;
  jobs_completed: number;
  jobs_failed: number;
  youtube_enabled: boolean;
  drive_enabled: boolean;
  last_error: string | null;
  started_at: string | null;
  last_heartbeat_at: string;
  stale_seconds: number;
};

export type WorkerFleetSummary = {
  /** Aggregate fleet health: online when >=1 worker is fresh & dependency-healthy. */
  status: WorkerInstanceStatus;
  seen: boolean;
  online: boolean;
  table_available: boolean;
  active_workers: number | null;
  degraded_workers: number;
  last_heartbeat_at: string | null;
  ffmpeg_available: boolean | null;
  queue_connected: boolean | null;
  storage_ready: boolean | null;
  redis_connected: boolean;
  current_job_id: string | null;
  last_error: string | null;
  queue_channel: string;
  redis_configured: boolean;
  workers: WorkerHeartbeatInfo[];
};

export function classifyWorkerHeartbeat(
  row: Record<string, unknown>,
  nowMs: number = Date.now(),
): WorkerHeartbeatInfo {
  const lastHb = String(row.last_heartbeat_at ?? "");
  const hbMs = lastHb ? new Date(lastHb).getTime() : 0;
  const staleSeconds = hbMs > 0 ? Math.max(0, Math.floor((nowMs - hbMs) / 1000)) : Number.MAX_SAFE_INTEGER;
  const rawStatus = String(row.status ?? "offline");
  const isFresh = hbMs > 0 && nowMs - hbMs <= WORKER_HEARTBEAT_TTL_MS;
  const queueConnected = row.queue_connected !== false;
  const ffmpegAvailable = row.ffmpeg_available !== false;
  const storageReady = row.storage_ready !== false;

  let status: WorkerInstanceStatus;
  if (!isFresh || rawStatus === "offline") {
    status = "offline";
  } else if (rawStatus === "degraded" || !queueConnected || !ffmpegAvailable || !storageReady) {
    status = "degraded";
  } else {
    status = "online";
  }

  return {
    worker_id: String(row.worker_id ?? "unknown"),
    status,
    raw_status: rawStatus,
    processing_status: String(row.processing_status ?? (status === "offline" ? "offline" : rawStatus === "busy" ? "processing" : "idle")),
    current_job_id: typeof row.current_job_id === "string" ? row.current_job_id : null,
    queue_channel: String(row.queue_channel ?? env.queueChannel),
    queue_connected: queueConnected,
    ffmpeg_available: ffmpegAvailable,
    storage_ready: storageReady,
    redis_connected: Boolean(row.redis_connected),
    concurrency: Number(row.concurrency ?? 1),
    active_jobs: Number(row.active_jobs ?? 0),
    jobs_completed: Number(row.jobs_completed ?? 0),
    jobs_failed: Number(row.jobs_failed ?? 0),
    youtube_enabled: Boolean(row.youtube_enabled),
    drive_enabled: Boolean(row.drive_enabled),
    last_error: typeof row.last_error === "string" ? row.last_error : null,
    started_at: typeof row.started_at === "string" ? row.started_at : null,
    last_heartbeat_at: lastHb,
    stale_seconds: staleSeconds,
  };
}

/**
 * Single source of truth for background media worker liveness across
 * `/api/ready`, `/api/v1/integrations/status`, and `/api/v1/admin/health`.
 *
 * Reads `ac_worker_heartbeats` when migration 012 is applied, and degrades cleanly
 * to `ac_jobs.heartbeat_at` if the table is missing. Never fabricates healthy status.
 */
export async function getWorkerFleetSummary(timeoutMs = 4000): Promise<WorkerFleetSummary> {
  const empty: WorkerFleetSummary = {
    status: "offline",
    seen: false,
    online: false,
    table_available: false,
    active_workers: null,
    degraded_workers: 0,
    last_heartbeat_at: null,
    ffmpeg_available: null,
    queue_connected: null,
    storage_ready: null,
    redis_connected: false,
    current_job_id: null,
    last_error: null,
    queue_channel: env.queueChannel,
    redis_configured: Boolean(env.redisUrl),
    workers: [],
  };
  if (!isSupabaseConfigured) return empty;

  const race = <T,>(p: PromiseLike<T>) =>
    new Promise<T>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("worker heartbeat query timed out")), timeoutMs);
      t.unref?.();
      p.then(
        (v) => { clearTimeout(t); resolve(v); },
        (e) => { clearTimeout(t); reject(e); },
      );
    });

  try {
    const res = await race(
      supabaseAdmin
        .from("ac_worker_heartbeats")
        .select("*")
        .order("last_heartbeat_at", { ascending: false })
        .limit(20),
    );
    if (!res.error && Array.isArray(res.data)) {
      const nowMs = Date.now();
      const workers = res.data.map((r) => classifyWorkerHeartbeat(r as Record<string, unknown>, nowMs));
      const healthy = workers.filter((w) => w.status === "online");
      const degraded = workers.filter((w) => w.status === "degraded");
      const active = workers.filter((w) => w.status !== "offline");
      const newest = workers[0] ?? null;

      let status: WorkerInstanceStatus = "offline";
      if (healthy.length > 0) status = "online";
      else if (degraded.length > 0) status = "degraded";

      return {
        status,
        seen: Boolean(newest),
        online: healthy.length > 0,
        table_available: true,
        active_workers: healthy.length,
        degraded_workers: degraded.length,
        last_heartbeat_at: newest?.last_heartbeat_at ?? null,
        ffmpeg_available: active.length > 0 ? active.some((w) => w.ffmpeg_available) : newest ? newest.ffmpeg_available : null,
        queue_connected: active.length > 0 ? active.some((w) => w.queue_connected) : newest ? newest.queue_connected : null,
        storage_ready: active.length > 0 ? active.some((w) => w.storage_ready) : newest ? newest.storage_ready : null,
        redis_connected: active.some((w) => w.redis_connected),
        current_job_id: active.find((w) => w.current_job_id)?.current_job_id ?? null,
        last_error: (degraded[0] ?? newest)?.last_error ?? null,
        queue_channel: env.queueChannel,
        redis_configured: Boolean(env.redisUrl),
        workers,
      };
    }
  } catch {
    // Fall back to last job heartbeat if migration 012 is unavailable or timed out.
  }

  try {
    const lastBeat = await race(
      supabaseAdmin
        .from("ac_jobs")
        .select("heartbeat_at")
        .not("heartbeat_at", "is", null)
        .order("heartbeat_at", { ascending: false })
        .limit(1)
        .maybeSingle(),
    );
    const ts = (lastBeat.data?.heartbeat_at as string | null) ?? null;
    if (ts) {
      const fresh = Date.now() - new Date(ts).getTime() <= WORKER_HEARTBEAT_TTL_MS;
      return {
        ...empty,
        seen: true,
        online: fresh,
        status: fresh ? "online" : "offline",
        last_heartbeat_at: ts,
      };
    }
  } catch {
    // Advisory only.
  }

  return empty;
}
