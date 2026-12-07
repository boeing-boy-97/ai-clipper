import { Router } from "express";
import { env } from "../config/env.js";
import {
  consumeOAuthState, createOAuthState, exchangeGoogleCode, getOauthAppConfig, saveTokens,
} from "../services/oauthService.js";
import {
  disconnectAccount, getOwnedAccount, listSocialAccounts, upsertAccount, verifyAccount,
} from "../services/socialAccountService.js";
import { getAccessToken } from "../services/oauthService.js";
import { audit } from "../utils/audit.js";
import { badRequest } from "../utils/errors.js";
import { supabaseAdmin } from "../config/supabase.js";

/** Authenticated routes (bearer token required). */
export const socialRoutes = Router();

/** OAuth callbacks — identity is proven by the one-time `state` row, not a bearer token. */
export const socialCallbackRoutes = Router();

/** Redirect browser back to Social Accounts with a safe, non-secret error summary. */
function redirectOauthError(platform: string, code: string, message: string): string {
  const target = new URL(`${env.frontendUrl.replace(/\/+$/, "")}/social-accounts`);
  target.searchParams.set("platform", platform);
  target.searchParams.set("oauth_error", code.slice(0, 64));
  target.searchParams.set("oauth_message", message.slice(0, 220));
  return target.toString();
}

socialRoutes.get("/accounts", async (req, res, next) => {
  try { res.json({ success: true, data: await listSocialAccounts(req.user!.id) }); } catch (e) { next(e); }
});

socialRoutes.get("/youtube/connect", async (req, res, next) => {
  try {
    const cfg = await getOauthAppConfig("youtube");
    if (!cfg) {
      return res.status(409).json({
        success: false,
        error: {
          code: "oauth_not_configured",
          message: "YouTube OAuth is not configured. An owner must add Google OAuth credentials in API Integrations.",
        },
      });
    }
    const state = await createOAuthState(req.user!.id, "youtube");
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.searchParams.set("client_id", cfg.clientId);
    url.searchParams.set("redirect_uri", cfg.redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("access_type", "offline");      // needed for a refresh token
    url.searchParams.set("prompt", "consent");
    url.searchParams.set("include_granted_scopes", "true");
    url.searchParams.set("state", state);
    url.searchParams.set("scope", cfg.scopes.join(" "));
    await audit(req, "social.connect.started", { type: "social", id: "youtube" });
    res.json({ success: true, data: { authorize_url: url.toString() } });
  } catch (e) { next(e); }
});

socialCallbackRoutes.get("/youtube/callback", async (req, res) => {
  try {
    const providerError = String(req.query.error ?? "");
    if (providerError) {
      const desc = providerError === "access_denied"
        ? "You cancelled the Google authorization request."
        : String(req.query.error_description ?? `Google returned error: ${providerError}`);
      return res.redirect(redirectOauthError("youtube", providerError, desc));
    }
    const code = String(req.query.code ?? "");
    const state = String(req.query.state ?? "");
    if (!code || !state) {
      return res.redirect(redirectOauthError("youtube", "missing_params", "Missing OAuth authorization code or state."));
    }
    const userId = await consumeOAuthState(state, "youtube");
    const cfg = await getOauthAppConfig("youtube");
    if (!cfg) {
      return res.redirect(redirectOauthError("youtube", "oauth_not_configured", "YouTube OAuth app is not configured."));
    }

    const tokens = await exchangeGoogleCode(code, cfg);
    const chRes = await fetch("https://www.googleapis.com/youtube/v3/channels?part=snippet,contentDetails&mine=true", {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });
    if (!chRes.ok) {
      return res.redirect(
        redirectOauthError("youtube", "channel_lookup_failed", `Could not read your YouTube channel (HTTP ${chRes.status}). Confirm YouTube Data API v3 is enabled in Google Cloud.`),
      );
    }
    const ch = (await chRes.json()) as {
      items?: {
        id: string;
        snippet?: {
          title?: string;
          customUrl?: string;
          thumbnails?: { medium?: { url?: string }; default?: { url?: string } };
        };
      }[];
    };
    const channel = ch.items?.[0];
    if (!channel) {
      return res.redirect(
        redirectOauthError("youtube", "no_channel", "No YouTube channel is attached to this Google account. Create a channel on YouTube first, then reconnect."),
      );
    }

    const account = await upsertAccount({
      userId,
      platform: "youtube",
      externalAccountId: channel.id,
      displayName: channel.snippet?.title ?? null,
      username: channel.snippet?.customUrl ?? null,
      avatarUrl: channel.snippet?.thumbnails?.medium?.url ?? channel.snippet?.thumbnails?.default?.url ?? null,
      accountType: "channel",
      scopes: (tokens.scope ?? "").split(" ").filter(Boolean),
    });
    await saveTokens(account.id, tokens);
    await audit({ ...req, user: { id: userId } } as typeof req, "social.connected", { type: "social", id: account.id }, { platform: "youtube", channel_id: channel.id });

    return res.redirect(`${env.frontendUrl.replace(/\/+$/, "")}/social-accounts?connected=youtube&account=${account.id}`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Could not complete YouTube connection.";
    return res.redirect(redirectOauthError("youtube", "callback_failed", msg));
  }
});

socialRoutes.get("/google-drive/connect", async (req, res, next) => {
  try {
    const cfg = await getOauthAppConfig("google_drive");
    if (!cfg) {
      return res.status(409).json({
        success: false,
        error: {
          code: "oauth_not_configured",
          message: "Google Drive OAuth is not configured. An owner must add Google Drive OAuth credentials in API Integrations.",
        },
      });
    }
    const state = await createOAuthState(req.user!.id, "google_drive");
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.searchParams.set("client_id", cfg.clientId);
    url.searchParams.set("redirect_uri", cfg.redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("access_type", "offline");      // needed for a refresh token
    url.searchParams.set("prompt", "consent");
    url.searchParams.set("include_granted_scopes", "true");
    url.searchParams.set("state", state);
    url.searchParams.set("scope", cfg.scopes.join(" "));
    await audit(req, "social.connect.started", { type: "social", id: "google_drive" });
    res.json({ success: true, data: { authorize_url: url.toString() } });
  } catch (e) { next(e); }
});

socialCallbackRoutes.get("/google-drive/callback", async (req, res, next) => {
  try {
    const code = String(req.query.code ?? "");
    const state = String(req.query.state ?? "");
    if (!code || !state) throw badRequest("Missing OAuth code or state");
    const userId = await consumeOAuthState(state, "google_drive");
    const cfg = await getOauthAppConfig("google_drive");
    if (!cfg) throw badRequest("Google Drive OAuth is not configured");

    const tokens = await exchangeGoogleCode(code, cfg);

    // Verify the grant actually has drive.readonly by reading about.me (cheap call
    // that requires the granted scope). If it fails, the user didn't grant Drive
    // access and the connection is meaningless.
    const meRes = await fetch("https://www.googleapis.com/drive/v3/about?fields=user", {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });
    if (!meRes.ok) {
      throw badRequest("Google Drive scope was not granted. Reconnect and grant drive.readonly access.");
    }

    // The external account id is the user's Drive-visible identity (email).
    const meJson = (await meRes.json()) as { user?: { emailAddress?: string } };
    const externalId = meJson.user?.emailAddress ?? `drive-${userId.slice(0, 8)}`;

    const account = await upsertAccount({
      userId,
      platform: "google_drive",
      externalAccountId: externalId,
      displayName: externalId,
      accountType: "drive",
      scopes: (tokens.scope ?? "").split(" ").filter(Boolean),
    });
    await saveTokens(account.id, tokens);
    await audit({ ...req, user: { id: userId } } as typeof req, "social.connected", { type: "social", id: account.id }, { platform: "google_drive" });

    res.redirect(`${env.frontendUrl}/social-accounts?connected=google_drive&account=${account.id}`);
  } catch (e) { next(e); }
});

socialRoutes.get("/instagram/connect", async (req, res, next) => {
  try {
    const cfg = await getOauthAppConfig("instagram");
    if (!cfg) {
      return res.status(409).json({
        success: false,
        error: {
          code: "oauth_not_configured",
          message: "Instagram OAuth is not configured. An owner must add Meta app credentials in API Integrations.",
        },
      });
    }
    const state = await createOAuthState(req.user!.id, "instagram");
    const url = new URL("https://www.facebook.com/v21.0/dialog/oauth");
    url.searchParams.set("client_id", cfg.clientId);
    url.searchParams.set("redirect_uri", cfg.redirectUri);
    url.searchParams.set("state", state);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", cfg.scopes.join(","));
    await audit(req, "social.connect.started", { type: "social", id: "instagram" });
    res.json({ success: true, data: { authorize_url: url.toString() } });
  } catch (e) { next(e); }
});

socialCallbackRoutes.get("/instagram/callback", async (req, res, next) => {
  try {
    const code = String(req.query.code ?? "");
    const state = String(req.query.state ?? "");
    if (!code || !state) throw badRequest("Missing OAuth code or state");
    const userId = await consumeOAuthState(state, "instagram");
    const cfg = await getOauthAppConfig("instagram");
    if (!cfg) throw badRequest("Instagram OAuth is not configured");

    // 1. code -> short-lived user token
    const tokenRes = await fetch(
      `https://graph.facebook.com/v21.0/oauth/access_token?client_id=${cfg.clientId}&client_secret=${cfg.clientSecret}` +
      `&redirect_uri=${encodeURIComponent(cfg.redirectUri)}&code=${encodeURIComponent(code)}`,
    );
    const tokenJson = (await tokenRes.json()) as { access_token?: string; error?: { message?: string } };
    if (!tokenRes.ok || !tokenJson.access_token) throw badRequest(tokenJson.error?.message ?? "Meta token exchange failed");

    // 2. exchange for a long-lived token (60 days)
    const llRes = await fetch(
      `https://graph.facebook.com/v21.0/oauth/access_token?grant_type=fb_exchange_token&client_id=${cfg.clientId}` +
      `&client_secret=${cfg.clientSecret}&fb_exchange_token=${encodeURIComponent(tokenJson.access_token)}`,
    );
    const ll = (await llRes.json()) as { access_token?: string; expires_in?: number };
    const longLived = ll.access_token ?? tokenJson.access_token;

    // 3. find the Instagram professional account behind the user's Pages
    const pagesRes = await fetch(
      `https://graph.facebook.com/v21.0/me/accounts?fields=id,name,instagram_business_account{id,username,name,profile_picture_url}&access_token=${encodeURIComponent(longLived)}`,
    );
    const pages = (await pagesRes.json()) as {
      data?: { id: string; name: string; instagram_business_account?: { id: string; username?: string; name?: string; profile_picture_url?: string } }[];
      error?: { message?: string };
    };
    if (!pagesRes.ok) throw badRequest(pages.error?.message ?? "Could not read Facebook Pages");

    const ig = (pages.data ?? []).find((p) => p.instagram_business_account)?.instagram_business_account;
    if (!ig) {
      throw badRequest(
        "No Instagram professional account found. Instagram publishing requires a Business or Creator account linked to a Facebook Page.",
      );
    }

    const account = await upsertAccount({
      userId,
      platform: "instagram",
      externalAccountId: ig.id,
      displayName: ig.name ?? ig.username ?? null,
      username: ig.username ?? null,
      avatarUrl: ig.profile_picture_url ?? null,
      accountType: "business",
      scopes: cfg.scopes,
    });
    await saveTokens(account.id, {
      access_token: longLived,
      refresh_token: longLived,          // refreshed via fb_exchange_token
      expires_in: ll.expires_in ?? 60 * 24 * 3600,
      scope: cfg.scopes.join(" "),
    });
    await audit({ ...req, user: { id: userId } } as typeof req, "social.connected", { type: "social", id: account.id }, { platform: "instagram" });
    res.redirect(`${env.frontendUrl}/social-accounts?connected=instagram&account=${account.id}`);
  } catch (e) { next(e); }
});

socialRoutes.post("/accounts/:id/verify", async (req, res, next) => {
  try {
    res.json({ success: true, data: await verifyAccount(req.params.id, req.user!.id, getAccessToken) });
  } catch (e) { next(e); }
});

socialRoutes.post("/accounts/:id/refresh", async (req, res, next) => {
  try {
    // Ownership is asserted before any token work: getAccessToken() uses the service role
    // and would happily refresh *another tenant's* account if we passed the id straight through.
    const account = await getOwnedAccount(req.params.id, req.user!.id);
    const token = await getAccessToken(account.id, { forceRefresh: true });
    const { data: tokMeta } = await supabaseAdmin
      .from("ac_oauth_tokens")
      .select("access_token_expires_at")
      .eq("social_account_id", account.id)
      .maybeSingle();
    await audit(req, "social.token_refreshed", { type: "social", id: account.id });
    res.json({
      success: true,
      data: {
        refreshed: true,
        token_still_valid: !!token,
        access_token_expires_at: tokMeta?.access_token_expires_at ?? null,
      },
    });
  } catch (e) { next(e); }
});

socialRoutes.patch("/accounts/:id", async (req, res, next) => {
  try {
    const account = await getOwnedAccount(req.params.id, req.user!.id);
    if (account.platform === "google_drive") {
      throw badRequest("Google Drive accounts are used for video imports, not publishing");
    }
    const enabled = req.body?.publishing_enabled;
    if (typeof enabled !== "boolean") throw badRequest("publishing_enabled boolean is required");
    const { data, error } = await supabaseAdmin
      .from("ac_social_accounts")
      .update({ publishing_enabled: enabled })
      .eq("id", account.id)
      .eq("user_id", req.user!.id)
      .select("id, platform, external_account_id, display_name, username, avatar_url, account_type, status, scopes, publishing_enabled, last_verified_at, last_error, created_at")
      .single();
    if (error) throw badRequest(error.message);
    await audit(req, "social.publishing_toggled", { type: "social", id: account.id }, { publishing_enabled: enabled });
    res.json({ success: true, data });
  } catch (e) { next(e); }
});

socialRoutes.delete("/accounts/:id", async (req, res, next) => {
  try {
    await disconnectAccount(req.params.id, req.user!.id);
    await audit(req, "social.disconnected", { type: "social", id: req.params.id });
    res.json({ success: true });
  } catch (e) { next(e); }
});

socialRoutes.get("/accounts/:id/token-debug", async (req, res, next) => {
  // deliberately exposes only metadata, never the token itself — and only to the owner
  try {
    const account = await getOwnedAccount(req.params.id, req.user!.id);
    const { data } = await supabaseAdmin.from("ac_oauth_tokens")
      .select("access_token_expires_at, scopes, updated_at").eq("social_account_id", account.id).maybeSingle();
    if (!data) { res.status(404).json({ success: false, error: { code: "not_found", message: "No tokens stored" } }); return; }
    res.json({ success: true, data });
  } catch (e) { next(e); }
});
