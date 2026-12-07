import crypto from "node:crypto";
import { supabaseAdmin } from "../config/supabase.js";
import { env } from "../config/env.js";
import { decryptSecret, encryptSecret } from "../security/crypto.js";
import { badRequest, serverError } from "../utils/errors.js";

const STATE_TTL_MS = 10 * 60 * 1000;

/** CSRF-safe OAuth state, bound to the user, single-use, 10-minute expiry. */
export async function createOAuthState(userId: string, platform: string) {
  const state = crypto.randomBytes(24).toString("base64url");
  await supabaseAdmin.from("ac_oauth_states").insert({ state, user_id: userId, platform });
  return state;
}

export async function consumeOAuthState(state: string, platform: string) {
  const { data, error } = await supabaseAdmin
    .from("ac_oauth_states").select("*").eq("state", state).eq("platform", platform).maybeSingle();
  if (error) throw serverError(error.message);
  if (!data) throw badRequest("Invalid or already-used OAuth state");
  await supabaseAdmin.from("ac_oauth_states").delete().eq("state", state);
  if (Date.now() - new Date(data.created_at).getTime() > STATE_TTL_MS) {
    throw badRequest("OAuth state expired — please reconnect");
  }
  return data.user_id as string;
}

export async function getOauthAppConfig(provider: "youtube" | "instagram" | "google_drive") {
  const { data } = await supabaseAdmin
    .from("ac_oauth_app_configs").select("*").eq("provider", provider).eq("enabled", true).maybeSingle();
  if (data) {
    return {
      clientId: data.client_id,
      clientSecret: decryptSecret(data.encrypted_client_secret),
      redirectUri: data.redirect_uri,
      scopes: data.scopes as string[],
      status: data.status as string,
    };
  }
  // fall back to env for local development
  if (provider === "youtube" && env.youtubeOauth.clientId) {
    return {
      clientId: env.youtubeOauth.clientId,
      clientSecret: env.youtubeOauth.clientSecret,
      redirectUri: env.youtubeOauth.redirectUri || `${env.apiPublicUrl}/api/v1/social/youtube/callback`,
      scopes: ["https://www.googleapis.com/auth/youtube.upload", "https://www.googleapis.com/auth/youtube.readonly"],
      status: "development",
    };
  }
  if (provider === "google_drive" && env.googleDriveOauth.clientId) {
    return {
      clientId: env.googleDriveOauth.clientId,
      clientSecret: env.googleDriveOauth.clientSecret,
      redirectUri: env.googleDriveOauth.redirectUri || `${env.apiPublicUrl}/api/v1/social/google-drive/callback`,
      // drive.readonly is the minimal scope to import a user's Drive media.
      scopes: ["https://www.googleapis.com/auth/drive.readonly"],
      status: "development",
    };
  }
  if (provider === "instagram" && env.metaOauth.appId) {
    return {
      clientId: env.metaOauth.appId,
      clientSecret: env.metaOauth.appSecret,
      redirectUri: env.metaOauth.redirectUri || `${env.apiPublicUrl}/api/v1/social/instagram/callback`,
      scopes: [
        "instagram_basic",
        "instagram_content_publish",
        "pages_show_list",
        "pages_read_engagement",
        "business_management",
      ],
      status: "development",
    };
  }
  return null;
}

/** googleapis token endpoint — authorization_code and refresh_token grants. */
export async function exchangeGoogleCode(code: string, cfg: { clientId: string; clientSecret: string; redirectUri: string }) {
  const body = new URLSearchParams({
    code, client_id: cfg.clientId, client_secret: cfg.clientSecret,
    redirect_uri: cfg.redirectUri, grant_type: "authorization_code",
  });
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body,
  });
  const json = (await res.json()) as Record<string, unknown>;
  if (!res.ok) throw badRequest(`Google token exchange failed: ${json.error_description ?? res.status}`);
  return json as {
    access_token: string; refresh_token?: string; expires_in?: number; scope?: string; token_type?: string;
  };
}

export async function refreshGoogleToken(refreshToken: string, cfg: { clientId: string; clientSecret: string }) {
  const body = new URLSearchParams({
    refresh_token: refreshToken, client_id: cfg.clientId,
    client_secret: cfg.clientSecret, grant_type: "refresh_token",
  });
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body,
  });
  const json = (await res.json()) as Record<string, unknown>;
  if (!res.ok) throw badRequest(`Google refresh failed: ${json.error_description ?? res.status}`);
  return json as { access_token: string; expires_in?: number };
}

export async function saveTokens(
  socialAccountId: string,
  tokens: { access_token: string; refresh_token?: string; expires_in?: number; scope?: string },
) {
  const access = encryptSecret(tokens.access_token);
  const refresh = tokens.refresh_token ? encryptSecret(tokens.refresh_token) : null;
  const expiresAt = tokens.expires_in ? new Date(Date.now() + tokens.expires_in * 1000).toISOString() : null;

  const { data: existing } = await supabaseAdmin
    .from("ac_oauth_tokens").select("id, encrypted_refresh_token").eq("social_account_id", socialAccountId).maybeSingle();

  const row = {
    social_account_id: socialAccountId,
    encrypted_access_token: access.ciphertext,
    // a refresh grant may not return a new refresh_token — keep the old one
    encrypted_refresh_token: refresh?.ciphertext ?? existing?.encrypted_refresh_token ?? null,
    access_token_expires_at: expiresAt,
    scopes: (tokens.scope ?? "").split(" ").filter(Boolean),
    encryption_key_version: access.version,
    updated_at: new Date().toISOString(),
  };

  const { error } = await supabaseAdmin
    .from("ac_oauth_tokens").upsert(row, { onConflict: "social_account_id" });
  if (error) throw serverError(error.message);
}

/** Best-effort token revocation on Google OAuth endpoint during disconnect. Never throws. */
export async function revokeGoogleToken(token: string): Promise<void> {
  if (!token) return;
  try {
    const body = new URLSearchParams({ token });
    await fetch("https://oauth2.googleapis.com/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
  } catch {
    // Disconnecting locally must still succeed even if Google's revoke endpoint is unreachable.
  }
}

/** Returns a usable access token, refreshing transparently when expired (or when forceRefresh is true). */
export async function getAccessToken(
  socialAccountId: string,
  options: { forceRefresh?: boolean } = {},
): Promise<string> {
  const { data: row, error } = await supabaseAdmin
    .from("ac_oauth_tokens").select("*").eq("social_account_id", socialAccountId).maybeSingle();
  if (error) throw serverError(error.message);
  if (!row) throw badRequest("This account has no stored tokens — reconnect it");

  const expiresAt = row.access_token_expires_at ? new Date(row.access_token_expires_at).getTime() : 0;
  const stillValid = !options.forceRefresh && (expiresAt === 0 || expiresAt - Date.now() > 60_000);
  if (stillValid) return decryptSecret(row.encrypted_access_token);

  if (!row.encrypted_refresh_token) {
    await markNeedsReconnect(socialAccountId, "Access token expired and no refresh token is stored");
    throw badRequest("This account needs to be reconnected");
  }

  const { data: account } = await supabaseAdmin
    .from("ac_social_accounts").select("platform").eq("id", socialAccountId).single();
  const platform = account!.platform;
  const cfg = await getOauthAppConfig(platform === "instagram" ? "instagram" : platform);
  if (!cfg) throw badRequest("OAuth app is not configured");

  const refreshToken = decryptSecret(row.encrypted_refresh_token);
  // google_drive and youtube both refresh through the Google token endpoint.
  if (platform === "youtube" || platform === "google_drive") {
    try {
      const fresh = await refreshGoogleToken(refreshToken, cfg);
      await saveTokens(socialAccountId, { access_token: fresh.access_token, expires_in: fresh.expires_in });
      await supabaseAdmin
        .from("ac_social_accounts")
        .update({ status: "connected", last_verified_at: new Date().toISOString(), last_error: null })
        .eq("id", socialAccountId);
      return fresh.access_token;
    } catch (e) {
      const reason = e instanceof Error ? e.message : "Google token refresh failed";
      await markNeedsReconnect(socialAccountId, reason);
      throw badRequest(`${platform === "youtube" ? "YouTube" : "Google Drive"} authorization expired — please reconnect`);
    }
  }
  // Instagram long-lived token refresh
  const res = await fetch(
    `https://graph.facebook.com/v21.0/oauth/access_token?grant_type=fb_exchange_token&client_id=${cfg.clientId}&client_secret=${cfg.clientSecret}&fb_exchange_token=${encodeURIComponent(refreshToken)}`,
  );
  if (!res.ok) {
    await markNeedsReconnect(socialAccountId, "Meta token refresh failed");
    throw badRequest("Instagram connection needs to be renewed");
  }
  const json = (await res.json()) as { access_token: string; expires_in?: number };
  await saveTokens(socialAccountId, { access_token: json.access_token, expires_in: json.expires_in });
  return json.access_token;
}

export async function markNeedsReconnect(socialAccountId: string, reason: string) {
  await supabaseAdmin.from("ac_social_accounts")
    .update({ status: "needs_reconnect", last_error: reason.slice(0, 400) })
    .eq("id", socialAccountId);
}
