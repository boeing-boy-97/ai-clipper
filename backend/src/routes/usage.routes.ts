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

usageRoutes.get("/health", (_req, res) => res.json({ success: true, service: "ai-clipper-api" }));
