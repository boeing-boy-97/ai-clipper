import { supabaseAdmin } from "../config/supabase.js";
import { decryptSecret, encryptSecret, fingerprint, maskSecret } from "../security/crypto.js";
import { badRequest, forbidden, notFound, serverError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";

export type Provider = "openai" | "gemini" | "groq" | "anthropic";

/**
 * A real verification call against the provider. Status is only ever `valid`
 * after an authenticated request succeeds — never because the field had text in it.
 */
export async function verifyProviderKey(provider: Provider, secret: string): Promise<{
  ok: boolean; status: number; errorCode?: string; message?: string;
}> {
  const checks: Record<Provider, () => Promise<Response>> = {
    openai: () =>
      fetch("https://api.openai.com/v1/models?limit=1", { headers: { Authorization: `Bearer ${secret}` } }),
    groq: () =>
      fetch("https://api.groq.com/openai/v1/models", { headers: { Authorization: `Bearer ${secret}` } }),
    anthropic: () =>
      fetch("https://api.anthropic.com/v1/models?limit=1", {
        headers: { "x-api-key": secret, "anthropic-version": "2023-06-01" },
      }),
    gemini: () =>
      fetch(
        `https://generativelanguage.googleapis.com/v1beta/models?pageSize=1&key=${encodeURIComponent(secret)}`,
      ),
  };

  try {
    const res = await checks[provider]();
    if (res.ok) return { ok: true, status: res.status };
    const body = await res.text().catch(() => "");
    if (res.status === 401 || res.status === 403) {
      return { ok: false, status: res.status, errorCode: "invalid_key", message: "The provider rejected this key." };
    }
    if (res.status === 429) {
      return { ok: false, status: res.status, errorCode: "quota_exhausted", message: "Key is valid but the quota is exhausted." };
    }
    return { ok: false, status: res.status, errorCode: "provider_error", message: body.slice(0, 200) };
  } catch (e) {
    return { ok: false, status: 0, errorCode: "provider_unreachable", message: String(e).slice(0, 200) };
  }
}

/**
 * Rotate-or-create. We do this explicitly rather than with PostgREST `upsert` because
 * the uniqueness guarantees for credentials are PARTIAL indexes (scope = 'platform_owner'),
 * and Postgres will not accept a partial index as an ON CONFLICT target.
 */
async function upsertCredentialRow(match: Record<string, unknown>, row: Record<string, unknown>) {
  let query = supabaseAdmin.from("ac_provider_credentials").select("id");
  for (const [k, v] of Object.entries(match)) {
    query = v === null ? query.is(k, null) : query.eq(k, v as string);
  }
  const { data: existing, error: findErr } = await query.maybeSingle();
  if (findErr) throw serverError(findErr.message);

  if (existing) {
    const { data, error } = await supabaseAdmin
      .from("ac_provider_credentials")
      .update(row)
      .eq("id", existing.id)
      .select("id, provider, status, masked_hint, enabled, last_verified_at")
      .single();
    if (error) throw serverError(error.message);
    return data;
  }

  const { data, error } = await supabaseAdmin
    .from("ac_provider_credentials")
    .insert({ ...match, ...row })
    .select("id, provider, status, masked_hint, enabled, last_verified_at")
    .single();
  if (error) throw serverError(error.message);
  return data;
}

export async function upsertPlatformCredential(provider: Provider, secret: string, label?: string) {
  const { ciphertext, version } = encryptSecret(secret);
  return upsertCredentialRow(
    { scope: "platform_owner", owner_user_id: null, provider },
    {
      label: label ?? `${provider} (platform)`,
      encrypted_secret: ciphertext,
      encryption_key_version: version,
      key_fingerprint: fingerprint(secret),
      masked_hint: maskSecret(secret),
      status: "pending",
      enabled: true,
    },
  );
}

export async function upsertUserCredential(userId: string, provider: Provider, secret: string) {
  const { data: profile } = await supabaseAdmin.from("ac_profiles").select("byok_allowed").eq("id", userId).maybeSingle();
  if (!profile?.byok_allowed) throw forbidden("Bring-your-own-key is not enabled for this account");

  const { ciphertext, version } = encryptSecret(secret);
  return upsertCredentialRow(
    { scope: "user", owner_user_id: userId, provider },
    {
      label: `${provider} (personal)`,
      encrypted_secret: ciphertext,
      encryption_key_version: version,
      key_fingerprint: fingerprint(secret),
      masked_hint: maskSecret(secret),
      status: "pending",
      enabled: true,
    },
  );
}

export async function verifyStoredCredential(id: string) {
  const { data: row, error } = await supabaseAdmin
    .from("ac_provider_credentials").select("*").eq("id", id).maybeSingle();
  if (error) throw serverError(error.message);
  if (!row) throw notFound("Credential not found");

  const secret = decryptSecret(row.encrypted_secret);
  const result = await verifyProviderKey(row.provider as Provider, secret);
  await supabaseAdmin
    .from("ac_provider_credentials")
    .update({
      status: result.ok ? "valid" : result.errorCode === "invalid_key" ? "invalid" : "invalid",
      last_verified_at: new Date().toISOString(),
      last_error_code: result.ok ? null : result.errorCode,
      last_error_message: result.ok ? null : result.message,
    })
    .eq("id", id);

  logger.info({ provider: row.provider, ok: result.ok }, "credential verified");
  return { id, provider: row.provider, ...result };
}

export async function listCredentials(userId: string, isOwner: boolean) {
  let q = supabaseAdmin
    .from("ac_provider_credentials")
    .select("id, provider, scope, label, masked_hint, status, enabled, last_verified_at, last_error_code, owner_user_id");
  if (isOwner) q = q.or(`scope.eq.platform_owner,owner_user_id.eq.${userId}`);
  else q = q.eq("owner_user_id", userId).eq("scope", "user");
  const { data, error } = await q;
  if (error) throw serverError(error.message);
  return data ?? [];
}

/** Never returns the secret. Rotation overwrites ciphertext and resets verification. */
export async function disableCredential(id: string) {
  const { error } = await supabaseAdmin
    .from("ac_provider_credentials").update({ enabled: false, status: "disabled" }).eq("id", id);
  if (error) throw serverError(error.message);
}

export async function deleteCredential(id: string) {
  const { error } = await supabaseAdmin.from("ac_provider_credentials").delete().eq("id", id);
  if (error) throw serverError(error.message);
}

/**
 * Credential priority for a job:
 *   1. the user's own valid key (BYOK), if the owner enabled BYOK
 *   2. the platform-owner key
 *   3. nothing -> the job must stop with a clear "configure this integration" error
 * We record WHICH source was used (never the secret) so a job is auditable.
 */
export async function resolveCredential(
  userId: string,
  provider: Provider,
): Promise<{ secret: string; source: "user" | "platform" } | null> {
  const { data: userKey } = await supabaseAdmin
    .from("ac_provider_credentials")
    .select("encrypted_secret, status, enabled")
    .eq("scope", "user").eq("owner_user_id", userId).eq("provider", provider)
    .maybeSingle();
  if (userKey?.enabled && userKey.status === "valid") {
    return { secret: decryptSecret(userKey.encrypted_secret), source: "user" };
  }

  const { data: platformKey } = await supabaseAdmin
    .from("ac_provider_credentials")
    .select("encrypted_secret, status, enabled")
    .eq("scope", "platform_owner").eq("provider", provider)
    .maybeSingle();
  if (platformKey?.enabled && platformKey.status === "valid") {
    return { secret: decryptSecret(platformKey.encrypted_secret), source: "platform" };
  }
  return null;
}
