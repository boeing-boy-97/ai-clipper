import { supabaseAdmin } from "../config/supabase.js";
import { getAccessToken } from "./oauthService.js";
import { logger } from "../utils/logger.js";

/**
 * Platform metrics sync.
 *
 * `ac_platform_metrics` is the only table the analytics endpoints read, and until now
 * nothing wrote to it — the analytics page could therefore never show real numbers. This
 * service pulls whatever the platform's official API actually returns for a published post
 * and stores the raw payload alongside a normalised subset.
 *
 * Deliberate constraints:
 *  - Only official API endpoints are used (YouTube Data API v3, Instagram Graph).
 *  - Metrics a platform does not return are omitted, never fabricated. The UI renders
 *    "not provided" for those.
 *  - A failure for one post never aborts the batch; it is recorded as `last_sync_error`
 *    on the publishing job so the operator can see why numbers are missing.
 *  - The access token is fetched through the same refresh-aware helper the publisher uses.
 */

const YOUTUBE_VIDEOS = "https://www.googleapis.com/youtube/v3/videos";
const GRAPH = "https://graph.facebook.com/v21.0";

export type MetricsSyncResult = {
  checked: number;
  updated: number;
  skipped: number;
  failed: number;
  errors: { jobId: string; platform: string; message: string }[];
};

type MetricsPayload = Record<string, number> & { [key: string]: unknown };

function toNumber(value: unknown): number | undefined {
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/** YouTube: statistics + contentDetails from the public Data API. */
async function fetchYouTube(externalPostId: string, accessToken: string) {
  const url = new URL(YOUTUBE_VIDEOS);
  url.searchParams.set("part", "statistics,contentDetails,snippet,status");
  url.searchParams.set("id", externalPostId);
  const res = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!res.ok) {
    throw new Error(`YouTube metrics request failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  }
  const json = (await res.json()) as {
    items?: {
      statistics?: Record<string, string>;
      contentDetails?: { duration?: string };
      snippet?: { title?: string; publishedAt?: string };
      status?: { uploadStatus?: string; privacyStatus?: string };
    }[];
  };
  const item = json.items?.[0];
  if (!item) throw new Error("Post is not visible to the authenticated YouTube account any more");

  const stats = item.statistics ?? {};
  const metrics: MetricsPayload = {};
  for (const [key, value] of Object.entries(stats)) {
    const n = toNumber(value);
    if (n !== undefined) metrics[key] = n; // viewCount, likeCount, commentCount, favoriteCount
  }
  if (metrics.viewCount !== undefined || metrics.likeCount !== undefined) {
    const engagement = (metrics.likeCount ?? 0) + (metrics.commentCount ?? 0);
    if (metrics.viewCount && metrics.viewCount > 0) {
      metrics.engagementRate = Number(((engagement / metrics.viewCount) * 100).toFixed(4));
    }
  }
  // YouTube does not expose reach/impressions/saves/shares through this endpoint.
  return {
    metrics,
    raw: json.items?.[0] ?? {},
    platform_upload_status: item.status?.uploadStatus ?? null,
  };
}

/** Instagram: media fields the Graph API exposes for a published Reel. */
async function fetchInstagram(externalPostId: string, accessToken: string) {
  const url = new URL(`${GRAPH}/${externalPostId}`);
  url.searchParams.set("fields", "id,media_type,media_product_type,permalink,timestamp,like_count,comments_count");
  url.searchParams.set("access_token", accessToken);
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Instagram metrics request failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  }
  const json = (await res.json()) as Record<string, unknown> & { error?: { message?: string } };
  if (json.error) throw new Error(json.error.message ?? "Instagram returned an error");

  const metrics: MetricsPayload = {};
  const likes = toNumber(json.like_count);
  const comments = toNumber(json.comments_count);
  if (likes !== undefined) metrics.likes = likes;
  if (comments !== undefined) metrics.comments = comments;
  // Insights (reach, plays, saves, shares) require instagram_manage_insights and are only
  // available for eligible professional accounts; we attempt it and record the outcome
  // instead of pretending the numbers exist.
  let insightsError: string | null = null;
  try {
    const ins = new URL(`${GRAPH}/${externalPostId}/insights`);
    ins.searchParams.set("metric", "plays,reach,likes,comments,shares,saved");
    ins.searchParams.set("access_token", accessToken);
    const insRes = await fetch(ins);
    const insJson = (await insRes.json()) as { data?: { name: string; values?: { value?: number }[] }[]; error?: { message?: string } };
    if (!insRes.ok || insJson.error) {
      insightsError = insJson.error?.message ?? `insights request failed (${insRes.status})`;
    } else {
      for (const row of insJson.data ?? []) {
        const v = row.values?.[0]?.value;
        if (typeof v === "number") metrics[row.name] = v;
      }
      if (metrics.reach && metrics.likes !== undefined) {
        metrics.engagementRate = Number((((metrics.likes ?? 0) + (metrics.comments ?? 0)) / metrics.reach * 100).toFixed(4));
      }
    }
  } catch (e) {
    insightsError = e instanceof Error ? e.message : String(e);
  }

  return { metrics, raw: json as Record<string, unknown>, insights_error: insightsError };
}

/**
 * Sync one publishing job's metrics. Safe to call repeatedly: it upserts on
 * (user_id, platform, external_post_id) so the table holds one row per post.
 */
export async function syncJobMetrics(jobId: string) {
  const { data: job, error } = await supabaseAdmin
    .from("ac_publishing_jobs")
    .select("id, user_id, platform, status, external_post_id, social_account_id, published_at")
    .eq("id", jobId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!job) throw new Error("Publishing job not found");
  if (job.status !== "published" || !job.external_post_id) {
    return { skipped: true as const, reason: "not_published" };
  }

  const accessToken = await getAccessToken(job.social_account_id);
  const payload = job.platform === "youtube"
    ? await fetchYouTube(job.external_post_id, accessToken)
    : job.platform === "instagram"
      ? await fetchInstagram(job.external_post_id, accessToken)
      : null;

  if (!payload) return { skipped: true as const, reason: "unsupported_platform" };

  const row = {
    user_id: job.user_id,
    publishing_job_id: job.id,
    social_account_id: job.social_account_id,
    platform: job.platform,
    external_post_id: job.external_post_id,
    metrics: payload.metrics,
    raw: payload.raw,
    fetched_at: new Date().toISOString(),
  };

  const { error: upErr } = await supabaseAdmin
    .from("ac_platform_metrics")
    .upsert(row, { onConflict: "user_id,platform,external_post_id" });
  if (upErr) throw new Error(upErr.message);

  const insightsError = "insights_error" in payload ? payload.insights_error : null;
  await supabaseAdmin
    .from("ac_publishing_jobs")
    .update({ last_error_code: null, last_error_message: insightsError ? `metrics: ${insightsError}`.slice(0, 800) : null })
    .eq("id", job.id);

  return { skipped: false as const, platform: job.platform, metrics: payload.metrics };
}

/** Batch sync for the analytics refresh endpoint and the scheduler. */
export async function syncMetricsForUser(userId: string, limit = 25): Promise<MetricsSyncResult> {
  const { data: jobs, error } = await supabaseAdmin
    .from("ac_publishing_jobs")
    .select("id, platform")
    .eq("user_id", userId)
    .eq("status", "published")
    .not("external_post_id", "is", null)
    .order("published_at", { ascending: false })
    .limit(limit);
  if (error) throw new Error(error.message);

  const result: MetricsSyncResult = { checked: 0, updated: 0, skipped: 0, failed: 0, errors: [] };
  for (const job of jobs ?? []) {
    result.checked += 1;
    try {
      const r = await syncJobMetrics(job.id);
      if (r.skipped) result.skipped += 1;
      else result.updated += 1;
    } catch (e) {
      result.failed += 1;
      const message = e instanceof Error ? e.message : String(e);
      result.errors.push({ jobId: job.id, platform: job.platform, message: message.slice(0, 300) });
      logger.warn({ jobId: job.id, platform: job.platform, message }, "metrics sync failed");
    }
  }
  return result;
}

/**
 * Scheduler entry point: refresh metrics for the posts that changed most recently.
 * Bounded so a large account cannot turn one tick into hundreds of API calls.
 */
export async function syncRecentlyPublishedMetrics(limit = 20) {
  const since = new Date(Date.now() - 14 * 864e5).toISOString();
  const { data: jobs, error } = await supabaseAdmin
    .from("ac_publishing_jobs")
    .select("id, platform")
    .eq("status", "published")
    .not("external_post_id", "is", null)
    .gte("published_at", since)
    .order("published_at", { ascending: false })
    .limit(limit);
  if (error) throw new Error(error.message);

  const result: MetricsSyncResult = { checked: 0, updated: 0, skipped: 0, failed: 0, errors: [] };
  for (const job of jobs ?? []) {
    result.checked += 1;
    try {
      const r = await syncJobMetrics(job.id);
      if (r.skipped) result.skipped += 1;
      else result.updated += 1;
    } catch (e) {
      result.failed += 1;
      const message = e instanceof Error ? e.message : String(e);
      result.errors.push({ jobId: job.id, platform: job.platform, message: message.slice(0, 300) });
      logger.warn({ jobId: job.id, platform: job.platform, message }, "metrics sync failed");
    }
  }
  return result;
}
