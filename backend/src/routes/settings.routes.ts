import { Router } from "express";
import { z } from "zod";
import { supabaseAdmin } from "../config/supabase.js";
import { badRequest, notFound, serverError } from "../utils/errors.js";
import { invalidateProfileCache } from "../middleware/authenticate.js";
import { audit } from "../utils/audit.js";
import { CAPTION_STYLES } from "../validators/schemas.js";

export const settingsRoutes = Router();

/**
 * Per-user defaults for AI, clip detection, captions, publishing and notifications.
 * Every column is validated here as well as in the database, so a bad payload is a 400
 * with a field-level message instead of a Postgres constraint error.
 */
const settingsSchema = z
  .object({
    ai_provider: z.enum(["platform", "openai", "gemini", "groq", "anthropic"]),
    transcription_provider: z.enum(["platform", "groq", "openai"]),
    analysis_provider: z.enum(["platform", "gemini", "openai"]),
    transcription_model: z.string().max(80).nullable(),
    analysis_model: z.string().max(80).nullable(),
    min_quality_score: z.number().min(0).max(10),
    default_clip_count: z.number().int().min(1).max(10),
    default_min_duration: z.number().int().min(10).max(120),
    default_max_duration: z.number().int().min(20).max(180),
    default_aspect_ratio: z.enum(["9:16", "1:1", "16:9"]),
    default_language: z.string().max(16),
    default_content_type: z.string().max(32),
    caption_style: z.enum(CAPTION_STYLES),
    caption_font: z.string().max(60),
    caption_size: z.number().int().min(12).max(96),
    caption_color: z.string().regex(/^#[0-9a-fA-F]{6}$/, "Use a #RRGGBB colour"),
    caption_background: z.string().max(60),
    keyword_highlight_color: z.string().regex(/^#[0-9a-fA-F]{6}$/, "Use a #RRGGBB colour"),
    generate_metadata: z.boolean(),
    metadata_language: z.string().max(16),
    default_publishing_mode: z.enum(["manual_approval", "schedule_approved", "auto_publish"]),
    default_privacy: z.enum(["private", "unlisted", "public"]),
    notify_on_complete: z.boolean(),
    notify_on_failure: z.boolean(),
    notify_on_approval_required: z.boolean(),
    clip_detection_prompt: z.string().max(4000).nullable(),
  })
  .partial()
  .refine((v) => {
    if (v.default_min_duration != null && v.default_max_duration != null) {
      return v.default_max_duration > v.default_min_duration;
    }
    return true;
  }, { message: "Maximum duration must be greater than the minimum", path: ["default_max_duration"] })
  // A PATCH that silently does nothing is a bug in the caller, not a no-op to accept.
  .refine((v) => Object.keys(v).length > 0, { message: "No settings supplied" });

/** Asserts the combined min/max pair stays coherent against what is already stored. */
function assertDurationPair(patch: Record<string, unknown>, current: Record<string, unknown>) {
  const min = Number(patch.default_min_duration ?? current.default_min_duration);
  const max = Number(patch.default_max_duration ?? current.default_max_duration);
  if (Number.isFinite(min) && Number.isFinite(max) && max <= min) {
    throw badRequest("Maximum duration must be greater than the minimum");
  }
}

/** Creates the row on first read so the frontend never sees a 404 for a new user. */
async function ensureSettings(userId: string) {
  const { data, error } = await supabaseAdmin
    .from("ac_user_settings").select("*").eq("user_id", userId).maybeSingle();
  if (error) throw serverError(error.message);
  if (data) return data;
  const { data: created, error: insErr } = await supabaseAdmin
    .from("ac_user_settings").insert({ user_id: userId }).select("*").single();
  if (insErr) throw serverError(insErr.message);
  return created;
}

settingsRoutes.get("/", async (req, res, next) => {
  try {
    res.json({ success: true, data: await ensureSettings(req.user!.id) });
  } catch (e) { next(e); }
});

/**
 * Workspace profile. Before this existed the "Save changes" button on Account settings only
 * updated React state, so a display name never actually persisted.
 */
settingsRoutes.get("/profile", async (req, res, next) => {
  try {
    const { data, error } = await supabaseAdmin
      .from("ac_profiles")
      .select("id, display_name, role, plan_tier, byok_allowed, clips_quota, minutes_quota, suspended_at, created_at")
      .eq("id", req.user!.id).maybeSingle();
    if (error) throw serverError(error.message);
    if (!data) throw notFound("Profile not found");
    res.json({ success: true, data });
  } catch (e) { next(e); }
});

settingsRoutes.patch("/profile", async (req, res, next) => {
  try {
    const { display_name } = z.object({
      display_name: z.string().trim().min(1, "Display name cannot be empty").max(60),
    }).parse(req.body ?? {});
    const { data, error } = await supabaseAdmin
      .from("ac_profiles").update({ display_name, updated_at: new Date().toISOString() })
      .eq("id", req.user!.id)
      .select("id, display_name, role, plan_tier, byok_allowed, clips_quota, minutes_quota, suspended_at, created_at")
      .single();
    if (error) throw serverError(error.message);
    invalidateProfileCache(req.user!.id);
    await audit(req, "profile.updated", { type: "profile", id: req.user!.id }, { field: "display_name" });
    res.json({ success: true, data });
  } catch (e) { next(e); }
});

settingsRoutes.patch("/", async (req, res, next) => {
  try {
    const patch = settingsSchema.parse(req.body ?? {});
    const current = await ensureSettings(req.user!.id);
    assertDurationPair(patch, current);
    const { data, error } = await supabaseAdmin
      .from("ac_user_settings").update(patch).eq("user_id", req.user!.id).select("*").single();
    if (error) throw serverError(error.message);
    await audit(req, "settings.updated", { type: "settings", id: req.user!.id }, { keys: Object.keys(patch) });
    res.json({ success: true, data });
  } catch (e) { next(e); }
});

/**
 * What the processing worker will actually use for the next job: the user's defaults,
 * with the platform (owner-configured) credential resolved server-side. The frontend uses
 * this to show "your choice" vs "platform default" truthfully.
 */
settingsRoutes.get("/effective", async (req, res, next) => {
  try {
    const settings = await ensureSettings(req.user!.id);
    const { data: profile } = await supabaseAdmin
      .from("ac_profiles").select("role, byok_allowed").eq("id", req.user!.id).maybeSingle();

    const { data: creds } = await supabaseAdmin
      .from("ac_provider_credentials")
      .select("provider, scope, status, enabled, owner_user_id")
      .eq("enabled", true)
      .eq("status", "valid");

    const usable = (creds ?? []).filter(
      (c) => c.scope === "platform_owner" || (profile?.byok_allowed && c.owner_user_id === req.user!.id),
    );

    const envKeyFor = (provider: string) => {
      if (provider === "groq") return Boolean(process.env.GROQ_API_KEY?.trim());
      if (provider === "openai") return Boolean(process.env.OPENAI_API_KEY?.trim());
      if (provider === "gemini") return Boolean(process.env.GEMINI_API_KEY?.trim());
      if (provider === "anthropic") return Boolean(process.env.ANTHROPIC_API_KEY?.trim());
      return false;
    };

    const resolve = (provider: string) => {
      const own = usable.find((c) => c.provider === provider && c.scope === "user");
      const platform = usable.find((c) => c.provider === provider && c.scope === "platform_owner");
      // Documented priority: a valid user key wins, otherwise the owner key (DB or env), otherwise stop.
      if (own) return { provider, source: "user" as const, available: true };
      if (platform || envKeyFor(provider)) return { provider, source: "platform_owner" as const, available: true };
      // Explicit string, never null: the UI renders this directly and "null" reads as a bug.
      return { provider, source: "unavailable" as const, available: false };
    };

    const transcription = settings.transcription_provider === "platform"
      ? ((usable.some((c) => c.provider === "groq") || envKeyFor("groq")) ? "groq" : "openai")
      : settings.transcription_provider;
    const analysis = settings.analysis_provider === "platform"
      ? ((usable.some((c) => c.provider === "gemini") || envKeyFor("gemini")) ? "gemini" : "openai")
      : settings.analysis_provider;

    res.json({
      success: true,
      data: {
        settings,
        byok_allowed: !!profile?.byok_allowed,
        role: profile?.role ?? "user",
        transcription: { ...resolve(transcription), model: settings.transcription_model },
        analysis: { ...resolve(analysis), model: settings.analysis_model },
      },
    });
  } catch (e) { next(e); }
});
