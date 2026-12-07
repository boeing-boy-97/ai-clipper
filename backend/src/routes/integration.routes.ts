import { Router } from "express";
import { z } from "zod";
import { requireRole } from "../middleware/requireRole.js";
import {
  deleteCredential, disableCredential, listCredentials, upsertPlatformCredential,
  upsertUserCredential, verifyStoredCredential,
} from "../services/credentialService.js";
import { env } from "../config/env.js";
import { supabaseAdmin } from "../config/supabase.js";
import { audit } from "../utils/audit.js";
import { badRequest, forbidden, notFound, serverError } from "../utils/errors.js";
import { getOauthAppConfig } from "../services/oauthService.js";
import { getWorkerFleetSummary } from "../services/workerHealthService.js";
import { encryptSecret } from "../security/crypto.js";

export const integrationRoutes = Router();

const providerEnum = z.enum(["openai", "gemini", "groq", "anthropic"]);
const keySchema = z.object({
  provider: providerEnum,
  api_key: z.string().min(20).max(500),
  label: z.string().max(80).optional(),
});

/** Catalogue + whether the caller is an owner + what is configured (never the secrets). */
integrationRoutes.get("/providers", async (req, res, next) => {
  try {
    const { data: profile } = await supabaseAdmin
      .from("ac_profiles").select("role, byok_allowed").eq("id", req.user!.id).maybeSingle();
    const isOwner = profile?.role === "owner" || profile?.role === "admin";
    const creds = await listCredentials(req.user!.id, isOwner);

    const definitions = [
      { provider: "openai", label: "OpenAI", use: "Transcription (gpt-transcribe) and text", doc: "https://platform.openai.com/api-keys" },
      { provider: "groq", label: "Groq", use: "Fast, cheap Whisper transcription", doc: "https://console.groq.com/keys" },
      { provider: "gemini", label: "Google Gemini", use: "Moment detection and metadata", doc: "https://aistudio.google.com/apikey" },
      { provider: "anthropic", label: "Anthropic", use: "Optional text generation", doc: "https://console.anthropic.com/" },
    ];

    res.json({
      success: true,
      data: {
        role: profile?.role ?? "user",
        byok_allowed: !!profile?.byok_allowed,
        providers: definitions.map((d) => ({
          ...d,
          platform_credential: creds.find((c) => c.provider === d.provider && c.scope === "platform_owner") ?? null,
          user_credential: creds.find((c) => c.provider === d.provider && c.scope === "user") ?? null,
        })),
      },
    });
  } catch (e) { next(e); }
});

/** Live non-secret pipeline readiness status for UI setup checklists. */
integrationRoutes.get("/status", async (req, res, next) => {
  try {
    const userId = req.user!.id;
    const [{ data: profile }, { data: validCreds }, ytCfg, igCfg, driveCfg, fleet, { data: connectedAccounts }] =
      await Promise.all([
        supabaseAdmin.from("ac_profiles").select("role, byok_allowed").eq("id", userId).maybeSingle(),
        supabaseAdmin
          .from("ac_provider_credentials")
          .select("provider, scope, owner_user_id")
          .eq("enabled", true)
          .eq("status", "valid"),
        getOauthAppConfig("youtube").catch(() => null),
        getOauthAppConfig("instagram").catch(() => null),
        getOauthAppConfig("google_drive").catch(() => null),
        getWorkerFleetSummary(),
        supabaseAdmin
          .from("ac_social_accounts")
          .select("platform, status, publishing_enabled")
          .eq("user_id", userId)
          .eq("status", "connected"),
      ]);

    const usable = (validCreds ?? []).filter(
      (c) => c.scope === "platform_owner" || (profile?.byok_allowed && c.owner_user_id === userId),
    );
    const hasAi = (p: string, envName: string) =>
      usable.some((c) => c.provider === p) || Boolean(process.env[envName]?.trim());

    const connected = connectedAccounts ?? [];

    res.json({
      success: true,
      data: {
        role: profile?.role ?? "user",
        byok_allowed: Boolean(profile?.byok_allowed),
        api_public_url: env.apiPublicUrl,
        storage_driver: env.storageDriver,
        storage_bucket: env.storageDriver === "r2" ? env.r2.bucket : env.supabaseBucket,
        encryption_key_configured: Boolean(env.credentialEncryptionKey),
        redis_configured: Boolean(env.redisUrl),
        youtube_api_key_configured: Boolean(env.youtubeApiKey),
        youtube_download_enabled: env.youtubeDownloadEnabled,
        drive_download_enabled: env.driveDownloadEnabled,
        in_process_publisher_enabled: env.inProcessPublisher,
        internal_scheduler_enabled: env.internalSchedulerEnabled,
        oauth: {
          youtube: Boolean(ytCfg?.clientId && ytCfg?.clientSecret),
          instagram: Boolean(igCfg?.clientId && igCfg?.clientSecret),
          google_drive: Boolean(driveCfg?.clientId && driveCfg?.clientSecret),
        },
        oauth_callback_urls: {
          youtube: `${env.apiPublicUrl}/api/v1/social/youtube/callback`,
          google_drive: `${env.apiPublicUrl}/api/v1/social/google-drive/callback`,
          instagram: `${env.apiPublicUrl}/api/v1/social/instagram/callback`,
        },
        connected_accounts: {
          youtube: connected.filter((a) => a.platform === "youtube" && a.publishing_enabled).length,
          instagram: connected.filter((a) => a.platform === "instagram" && a.publishing_enabled).length,
          google_drive: connected.filter((a) => a.platform === "google_drive").length,
        },
        ai: {
          groq: hasAi("groq", "GROQ_API_KEY"),
          openai: hasAi("openai", "OPENAI_API_KEY"),
          gemini: hasAi("gemini", "GEMINI_API_KEY"),
          anthropic: hasAi("anthropic", "ANTHROPIC_API_KEY"),
        },
        worker: {
          seen: fleet.seen,
          online: fleet.online,
          status: fleet.status,
          active_workers: fleet.active_workers ?? 0,
          degraded_workers: fleet.degraded_workers,
          ffmpeg_available: fleet.ffmpeg_available,
          queue_connected: fleet.queue_connected,
          storage_ready: fleet.storage_ready,
          current_job_id: fleet.current_job_id,
          last_error: fleet.last_error,
          last_heartbeat_at: fleet.last_heartbeat_at,
        },
      },
    });
  } catch (e) { next(e); }
});

integrationRoutes.get("/credentials", async (req, res, next) => {
  try {
    const { data: profile } = await supabaseAdmin
      .from("ac_profiles").select("role").eq("id", req.user!.id).maybeSingle();
    const isOwner = profile?.role === "owner" || profile?.role === "admin";
    res.json({ success: true, data: await listCredentials(req.user!.id, isOwner) });
  } catch (e) { next(e); }
});

/** Owner: add/rotate a platform-wide key. Verifies before storing what it can. */
integrationRoutes.post("/credentials", requireRole("owner", "admin"), async (req, res, next) => {
  try {
    const body = keySchema.parse(req.body);
    const created = await upsertPlatformCredential(body.provider, body.api_key, body.label);
    const verified = await verifyStoredCredential(created.id);
    await audit(req, "credential.created", { type: "credential", id: created.id }, { provider: body.provider, scope: "platform_owner" });
    res.status(201).json({
      success: true,
      data: { ...created, status: verified.ok ? "valid" : "invalid", verification: verified },
    });
  } catch (e) { next(e); }
});

/** User BYOK — only if the owner enabled it. */
integrationRoutes.post("/credentials/personal", async (req, res, next) => {
  try {
    const body = keySchema.parse(req.body);
    const created = await upsertUserCredential(req.user!.id, body.provider, body.api_key);
    const verified = await verifyStoredCredential(created.id);
    await audit(req, "credential.created", { type: "credential", id: created.id }, { provider: body.provider, scope: "user" });
    res.status(201).json({ success: true, data: { ...created, verification: verified } });
  } catch (e) { next(e); }
});

integrationRoutes.post("/credentials/:id/verify", async (req, res, next) => {
  try {
    await assertCredentialAccess(req.params.id, req.user!.id, req);
    const result = await verifyStoredCredential(req.params.id);
    await audit(req, "credential.verified", { type: "credential", id: req.params.id }, { ok: result.ok });
    res.json({ success: true, data: result });
  } catch (e) { next(e); }
});

integrationRoutes.post("/credentials/:id/disable", async (req, res, next) => {
  try {
    await assertCredentialAccess(req.params.id, req.user!.id, req);
    await disableCredential(req.params.id);
    await audit(req, "credential.disabled", { type: "credential", id: req.params.id });
    res.json({ success: true });
  } catch (e) { next(e); }
});

integrationRoutes.delete("/credentials/:id", async (req, res, next) => {
  try {
    await assertCredentialAccess(req.params.id, req.user!.id, req);
    await deleteCredential(req.params.id);
    await audit(req, "credential.deleted", { type: "credential", id: req.params.id });
    res.json({ success: true });
  } catch (e) { next(e); }
});

/** Owner: OAuth app configuration for social platforms. */
integrationRoutes.put("/oauth-apps/:provider", requireRole("owner", "admin"), async (req, res, next) => {
  try {
    const provider = z.enum(["youtube", "instagram", "tiktok", "facebook", "google_drive"]).parse(req.params.provider);
    const body = z.object({
      client_id: z.string().min(10),
      client_secret: z.string().min(10),
      redirect_uri: z.string().url(),
      scopes: z.array(z.string()).default([]),
      enabled: z.boolean().default(true),
      status: z.enum(["unconfigured", "development", "review_pending", "approved", "disabled"]).default("development"),
    }).parse(req.body);

    const secret = encryptSecret(body.client_secret);
    const { error } = await supabaseAdmin.from("ac_oauth_app_configs").upsert({
      provider,
      client_id: body.client_id,
      encrypted_client_secret: secret.ciphertext,
      redirect_uri: body.redirect_uri,
      scopes: body.scopes,
      enabled: body.enabled,
      status: body.status,
      last_verified_at: new Date().toISOString(),
    }, { onConflict: "provider" });
    if (error) throw serverError(error.message);
    await audit(req, "oauth_app.configured", { type: "oauth_app", id: provider }, { enabled: body.enabled, status: body.status });
    res.json({ success: true, data: { provider, configured: true, status: body.status } });
  } catch (e) { next(e); }
});

integrationRoutes.get("/oauth-apps", requireRole("owner", "admin"), async (_req, res, next) => {
  try {
    const { data, error } = await supabaseAdmin
      .from("ac_oauth_app_configs")
      .select("provider, client_id, redirect_uri, scopes, enabled, status, last_verified_at, last_error");
    if (error) throw serverError(error.message);
    res.json({ success: true, data: data ?? [] });
  } catch (e) { next(e); }
});

async function assertCredentialAccess(id: string, userId: string, req: { user?: { id: string } }) {
  const { data } = await supabaseAdmin
    .from("ac_provider_credentials").select("id, scope, owner_user_id").eq("id", id).maybeSingle();
  if (!data) throw badRequest("Credential not found");
  if (data.scope === "user" && data.owner_user_id !== userId) throw notFound("Credential not found");
  if (data.scope === "platform_owner") {
    const { data: profile } = await supabaseAdmin.from("ac_profiles").select("role").eq("id", userId).maybeSingle();
    if (!["owner", "admin"].includes(profile?.role ?? "")) throw forbidden("Owner access required");
  }
  void req;
}
