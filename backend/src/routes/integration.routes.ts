import { Router } from "express";
import { z } from "zod";
import { requireRole } from "../middleware/requireRole.js";
import {
  deleteCredential, disableCredential, listCredentials, upsertPlatformCredential,
  upsertUserCredential, verifyStoredCredential,
} from "../services/credentialService.js";
import { supabaseAdmin } from "../config/supabase.js";
import { audit } from "../utils/audit.js";
import { badRequest, forbidden, notFound, serverError } from "../utils/errors.js";
import { getOauthAppConfig } from "../services/oauthService.js";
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
