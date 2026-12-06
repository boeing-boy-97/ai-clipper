import { Router } from "express";
import { supabaseAdmin } from "../config/supabase.js";
import { serverError } from "../utils/errors.js";

export const usageRoutes = Router();

usageRoutes.get("/", async (req, res, next) => {
  try {
    const userId = req.user!.id;
    const [{ data: profile }, { data: usage }] = await Promise.all([
      supabaseAdmin.from("ac_profiles").select("*").eq("id", userId).maybeSingle(),
      supabaseAdmin.from("ac_usage_records").select("clips_generated, minutes_processed, created_at").eq("user_id", userId).limit(500),
    ]);
    if (!profile) throw serverError("Profile missing — try signing in again");
    const clips = (usage ?? []).reduce((s, r) => s + (r.clips_generated ?? 0), 0);
    const minutes = (usage ?? []).reduce((s, r) => s + Number(r.minutes_processed ?? 0), 0);
    res.json({
      success: true,
      data: {
        plan_tier: profile.plan_tier,
        clips_used: clips, clips_quota: profile.clips_quota,
        minutes_used: Math.round(minutes), minutes_quota: profile.minutes_quota,
      },
    });
  } catch (e) { next(e); }
});

/**
 * Itemised usage for the current cycle.
 *
 * `GET /usage` returns totals; this returns the per-job rows they are summed from, so a
 * customer can see exactly which run consumed what instead of trusting one number. Costs are
 * the recorded estimates, clearly labelled as estimates — providers bill on their own meters.
 */
usageRoutes.get("/records", async (req, res, next) => {
  try {
    const limit = Math.min(200, Math.max(1, Number(req.query.limit ?? 50)));
    const { data, error } = await supabaseAdmin
      .from("ac_usage_records")
      .select("id, job_id, project_id, minutes_processed, clips_generated, transcription_seconds, render_seconds, estimated_cost_usd, created_at, ac_projects(name)")
      .eq("user_id", req.user!.id)
      .order("created_at", { ascending: false })
      .limit(limit);
    if (error) throw serverError(error.message);

    const cycleStart = new Date();
    cycleStart.setUTCDate(1);
    cycleStart.setUTCHours(0, 0, 0, 0);

    const { data: cycleRows } = await supabaseAdmin
      .from("ac_usage_records")
      .select("clips_generated, minutes_processed, estimated_cost_usd, created_at")
      .eq("user_id", req.user!.id)
      .gte("created_at", cycleStart.toISOString());

    const totals = (cycleRows ?? []).reduce(
      (acc, r) => ({
        clips: acc.clips + (r.clips_generated ?? 0),
        minutes: acc.minutes + Number(r.minutes_processed ?? 0),
        cost: acc.cost + Number(r.estimated_cost_usd ?? 0),
      }),
      { clips: 0, minutes: 0, cost: 0 },
    );

    res.json({
      success: true,
      data: {
        cycle_start: cycleStart.toISOString(),
        totals: {
          clips_generated: totals.clips,
          minutes_processed: Number(totals.minutes.toFixed(1)),
          estimated_cost_usd: Number(totals.cost.toFixed(4)),
        },
        records: data ?? [],
      },
    });
  } catch (e) { next(e); }
});

usageRoutes.get("/health", (_req, res) => res.json({ success: true, service: "ai-clipper-api" }));
