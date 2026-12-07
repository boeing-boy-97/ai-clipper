import { Router } from "express";
import { supabaseAdmin } from "../config/supabase.js";
import { serverError } from "../utils/errors.js";
import { rateLimit } from "../middleware/rateLimit.js";
import { syncMetricsForUser } from "../services/metricsService.js";
import { audit } from "../utils/audit.js";

export const analyticsRoutes = Router();

/**
 * Overview metrics come only from data we actually hold. Platform-side reach/impressions
 * are shown only when a metrics fetch has produced them (ac_platform_metrics.raw).
 */
analyticsRoutes.get("/overview", async (req, res, next) => {
  try {
    const userId = req.user!.id;
    const [{ count: clips }, { count: published }, { count: scheduled }, { count: failed }, { data: accounts }, { data: usage }] =
      await Promise.all([
        supabaseAdmin.from("ac_clips").select("id", { count: "exact", head: true }).eq("user_id", userId),
        supabaseAdmin.from("ac_publishing_jobs").select("id", { count: "exact", head: true }).eq("user_id", userId).eq("status", "published"),
        supabaseAdmin.from("ac_publishing_jobs").select("id", { count: "exact", head: true }).eq("user_id", userId).eq("status", "scheduled"),
        supabaseAdmin.from("ac_publishing_jobs").select("id", { count: "exact", head: true }).eq("user_id", userId).in("status", ["failed", "needs_attention"]),
        supabaseAdmin.from("ac_social_accounts").select("platform, status").eq("user_id", userId),
        supabaseAdmin.from("ac_usage_records").select("minutes_processed, clips_generated, estimated_cost_usd").eq("user_id", userId).limit(1000),
      ]);

    const connected = (accounts ?? []).filter((a) => a.status === "connected").length;
    const needsReconnect = (accounts ?? []).filter((a) => a.status === "needs_reconnect").length;
    const minutes = (usage ?? []).reduce((s, u) => s + Number(u.minutes_processed ?? 0), 0);
    const cost = (usage ?? []).reduce((s, u) => s + Number(u.estimated_cost_usd ?? 0), 0);

    res.json({
      success: true,
      data: {
        clips_generated: clips ?? 0,
        posts_published: published ?? 0,
        posts_scheduled: scheduled ?? 0,
        posts_failed: failed ?? 0,
        accounts_connected: connected,
        accounts_needing_reconnect: needsReconnect,
        minutes_processed: Math.round(minutes),
        estimated_cost_usd: Number(cost.toFixed(4)),
      },
    });
  } catch (e) { next(e); }
});

/**
 * Pull fresh metrics from the platforms for the caller's published posts.
 * This is what turns the analytics page from "no data" into real numbers; it only ever
 * calls official APIs and records per-post failures instead of failing the whole request.
 */
analyticsRoutes.post("/sync", rateLimit({ windowMs: 60_000, max: 6 }), async (req, res, next) => {
  try {
    const result = await syncMetricsForUser(req.user!.id, 40);
    await audit(req, "analytics.metrics.synced", undefined, { ...result, errors: result.errors.length });
    res.json({ success: true, data: result });
  } catch (e) { next(e); }
});

/** Per-post metrics, normalised where the platform provides them. */
analyticsRoutes.get("/posts", async (req, res, next) => {
  try {
    const { data, error } = await supabaseAdmin
      .from("ac_platform_metrics")
      .select("id, platform, external_post_id, fetched_at, metrics, publishing_job_id")
      .eq("user_id", req.user!.id)
      .order("fetched_at", { ascending: false })
      .limit(100);
    if (error) throw serverError(error.message);
    res.json({ success: true, data: data ?? [] });
  } catch (e) { next(e); }
});

function readMetric(metrics: Record<string, unknown> | null | undefined, ...keys: string[]): number {
  if (!metrics) return 0;
  for (const k of keys) {
    const n = Number(metrics[k]);
    if (Number.isFinite(n)) return n;
  }
  return 0;
}

analyticsRoutes.get("/top-performing", async (req, res, next) => {
  try {
    const { data, error } = await supabaseAdmin
      .from("ac_platform_metrics")
      .select("platform, external_post_id, metrics, publishing_job_id, ac_publishing_jobs(title, external_post_url)")
      .eq("user_id", req.user!.id)
      .order("fetched_at", { ascending: false })
      .limit(200);
    if (error) throw serverError(error.message);
    const scored = (data ?? [])
      .map((m) => ({
        ...m,
        engagement:
          readMetric(m.metrics, "likes", "likeCount") +
          readMetric(m.metrics, "comments", "commentCount") +
          readMetric(m.metrics, "shares", "shareCount"),
      }))
      .sort((a, b) => b.engagement - a.engagement)
      .slice(0, 10);
    res.json({ success: true, data: scored });
  } catch (e) { next(e); }
});

analyticsRoutes.get("/platform-comparison", async (req, res, next) => {
  try {
    const { data, error } = await supabaseAdmin
      .from("ac_platform_metrics").select("platform, metrics").eq("user_id", req.user!.id).limit(1000);
    if (error) throw serverError(error.message);
    const byPlatform: Record<string, { posts: number; likes: number; comments: number; views: number }> = {};
    for (const row of data ?? []) {
      const p = (byPlatform[row.platform] ??= { posts: 0, likes: 0, comments: 0, views: 0 });
      p.posts += 1;
      p.likes += readMetric(row.metrics, "likes", "likeCount");
      p.comments += readMetric(row.metrics, "comments", "commentCount");
      p.views += readMetric(row.metrics, "views", "viewCount", "plays");
    }
    res.json({ success: true, data: byPlatform });
  } catch (e) { next(e); }
});
