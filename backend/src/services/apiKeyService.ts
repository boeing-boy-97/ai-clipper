import crypto from "node:crypto";
import { supabaseAdmin } from "../config/supabase.js";
import { badRequest, notFound, serverError } from "../utils/errors.js";

export const API_KEY_PREFIX = "cf_live_";
export const VALID_API_SCOPES = ["read", "write"] as const;
export type ApiKeyScope = (typeof VALID_API_SCOPES)[number];

const MAX_ACTIVE_KEYS_PER_USER = 10;
const LAST_USED_THROTTLE_MS = 60_000;
const lastUsedWrite = new Map<string, number>();

export function isApiKeyFormat(token: string): boolean {
  return token.startsWith(API_KEY_PREFIX) && /^cf_live_[a-f0-9]{48}$/.test(token);
}

export function hashApiKey(plaintext: string): string {
  return crypto.createHash("sha256").update(plaintext).digest("hex");
}

export function generateApiKey(): { plaintext: string; keyPrefix: string; keyHash: string } {
  const random = crypto.randomBytes(24).toString("hex"); // 48 hex chars = 192 bits entropy
  const plaintext = `${API_KEY_PREFIX}${random}`;
  return {
    plaintext,
    keyPrefix: plaintext.slice(0, 16), // e.g. cf_live_1a2b3c4d
    keyHash: hashApiKey(plaintext),
  };
}

export async function listApiKeys(userId: string) {
  const { data, error } = await supabaseAdmin
    .from("ac_api_keys")
    .select("id, name, key_prefix, scopes, last_used_at, expires_at, revoked_at, created_at")
    .eq("user_id", userId)
    .order("created_at", { ascending: false });
  if (error) throw serverError(error.message);
  return data ?? [];
}

export async function createApiKey(params: {
  userId: string;
  name: string;
  scopes?: ApiKeyScope[];
  expiresInDays?: number | null;
}) {
  const name = params.name.trim().slice(0, 80);
  if (!name) throw badRequest("API key name is required");

  const scopes: ApiKeyScope[] = (params.scopes?.length ? params.scopes : ["read", "write"]).filter(
    (s): s is ApiKeyScope => (VALID_API_SCOPES as readonly string[]).includes(s),
  );
  if (!scopes.length) throw badRequest("Select at least one scope (read or write)");

  const { count, error: cErr } = await supabaseAdmin
    .from("ac_api_keys")
    .select("id", { count: "exact", head: true })
    .eq("user_id", params.userId)
    .is("revoked_at", null);
  if (cErr) throw serverError(cErr.message);
  if ((count ?? 0) >= MAX_ACTIVE_KEYS_PER_USER) {
    throw badRequest(`Maximum ${MAX_ACTIVE_KEYS_PER_USER} active API keys per account. Revoke an unused key first.`);
  }

  const expiresAt =
    params.expiresInDays && params.expiresInDays > 0
      ? new Date(Date.now() + Math.min(365, params.expiresInDays) * 86_400_000).toISOString()
      : null;

  const { plaintext, keyPrefix, keyHash } = generateApiKey();
  const { data, error } = await supabaseAdmin
    .from("ac_api_keys")
    .insert({
      user_id: params.userId,
      name,
      key_prefix: keyPrefix,
      key_hash: keyHash,
      scopes,
      expires_at: expiresAt,
    })
    .select("id, name, key_prefix, scopes, last_used_at, expires_at, revoked_at, created_at")
    .single();
  if (error) throw serverError(error.message);

  // Plaintext is returned ONCE at creation time and never stored in Postgres.
  return { ...data, api_key: plaintext };
}

export async function revokeApiKey(keyId: string, userId: string) {
  const { data: existing, error: fErr } = await supabaseAdmin
    .from("ac_api_keys")
    .select("id, user_id, revoked_at")
    .eq("id", keyId)
    .maybeSingle();
  if (fErr) throw serverError(fErr.message);
  if (!existing || existing.user_id !== userId) throw notFound("API key not found");

  const { data, error } = await supabaseAdmin
    .from("ac_api_keys")
    .update({ revoked_at: existing.revoked_at ?? new Date().toISOString() })
    .eq("id", keyId)
    .eq("user_id", userId)
    .select("id, name, key_prefix, scopes, last_used_at, expires_at, revoked_at, created_at")
    .single();
  if (error) throw serverError(error.message);
  return data;
}

function touchLastUsed(keyId: string) {
  const now = Date.now();
  if (now - (lastUsedWrite.get(keyId) ?? 0) < LAST_USED_THROTTLE_MS) return;
  lastUsedWrite.set(keyId, now);
  if (lastUsedWrite.size > 5_000) lastUsedWrite.clear();
  void supabaseAdmin
    .from("ac_api_keys")
    .update({ last_used_at: new Date(now).toISOString() })
    .eq("id", keyId)
    .then(() => undefined, () => undefined);
}

export async function resolveApiKeyUser(
  rawKey: string,
): Promise<{ id: string; email?: string; scopes: ApiKeyScope[]; authMethod: "api_key"; apiKeyId: string } | null> {
  if (!isApiKeyFormat(rawKey)) return null;
  const keyHash = hashApiKey(rawKey);
  const { data, error } = await supabaseAdmin
    .from("ac_api_keys")
    .select("id, user_id, scopes, expires_at, revoked_at")
    .eq("key_hash", keyHash)
    .maybeSingle();
  if (error || !data) return null;
  if (data.revoked_at) return null;
  if (data.expires_at && new Date(data.expires_at).getTime() <= Date.now()) return null;

  touchLastUsed(data.id);
  return {
    id: data.user_id,
    scopes: (data.scopes ?? ["read"]) as ApiKeyScope[],
    authMethod: "api_key",
    apiKeyId: data.id,
  };
}
