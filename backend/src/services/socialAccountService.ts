import { supabaseAdmin } from "../config/supabase.js";
import { decryptSecret } from "../security/crypto.js";
import { notFound, serverError } from "../utils/errors.js";
import { revokeGoogleToken } from "./oauthService.js";

export async function listSocialAccounts(userId: string) {
  const { data, error } = await supabaseAdmin
    .from("ac_social_accounts")
    .select("id, platform, external_account_id, display_name, username, avatar_url, account_type, status, scopes, publishing_enabled, last_verified_at, last_error, created_at")
    .eq("user_id", userId)
    .order("created_at");
  if (error) throw serverError(error.message);
  const rows = data ?? [];
  if (!rows.length) return [];

  // Attach strictly non-secret token expiry metadata (never return ciphertext or tokens).
  const ids = rows.map((r) => r.id);
  const { data: tokenMeta } = await supabaseAdmin
    .from("ac_oauth_tokens")
    .select("social_account_id, access_token_expires_at, encrypted_refresh_token")
    .in("social_account_id", ids);
  const metaMap = new Map(
    (tokenMeta ?? []).map((t) => [
      t.social_account_id as string,
      {
        token_expires_at: (t.access_token_expires_at as string | null) ?? null,
        has_refresh_token: Boolean(t.encrypted_refresh_token),
      },
    ]),
  );

  return rows.map((r) => ({
    ...r,
    token_expires_at: metaMap.get(r.id)?.token_expires_at ?? null,
    has_refresh_token: metaMap.get(r.id)?.has_refresh_token ?? false,
  }));
}

export async function assertAccountOwner(accountId: string, userId: string) {
  const { data, error } = await supabaseAdmin
    .from("ac_social_accounts").select("*").eq("id", accountId).maybeSingle();
  if (error) throw serverError(error.message);
  if (!data) throw notFound("Social account not found");
  if (data.user_id !== userId) throw notFound("Social account not found");
  return data;
}

export async function upsertAccount(input: {
  userId: string;
  platform: "youtube" | "instagram" | "google_drive";
  externalAccountId: string;
  displayName?: string | null;
  username?: string | null;
  avatarUrl?: string | null;
  accountType?: string | null;
  scopes: string[];
}) {
  const { data, error } = await supabaseAdmin
    .from("ac_social_accounts")
    .upsert(
      {
        user_id: input.userId,
        platform: input.platform,
        external_account_id: input.externalAccountId,
        display_name: input.displayName ?? null,
        username: input.username ?? null,
        avatar_url: input.avatarUrl ?? null,
        account_type: input.accountType ?? null,
        scopes: input.scopes,
        status: "connected",
        last_verified_at: new Date().toISOString(),
        last_error: null,
      },
      { onConflict: "user_id,platform,external_account_id" },
    )
    .select("*")
    .single();
  if (error) throw serverError(error.message);
  return data;
}

/** Owner check used by any route that acts on a single connected account. */
export async function getOwnedAccount(accountId: string, userId: string) {
  return assertAccountOwner(accountId, userId);
}

export async function disconnectAccount(accountId: string, userId: string) {
  const account = await assertAccountOwner(accountId, userId);

  // Best-effort OAuth revocation at Google so disconnecting also invalidates the grant remotely.
  if (account.platform === "youtube" || account.platform === "google_drive") {
    try {
      const { data: tok } = await supabaseAdmin
        .from("ac_oauth_tokens")
        .select("encrypted_refresh_token, encrypted_access_token")
        .eq("social_account_id", accountId)
        .maybeSingle();
      const rawCipher = tok?.encrypted_refresh_token || tok?.encrypted_access_token;
      if (rawCipher) {
        await revokeGoogleToken(decryptSecret(rawCipher));
      }
    } catch {
      // Never block user-requested disconnect on remote revocation errors.
    }
  }

  // cancel anything pending for this account so nothing publishes silently later
  await supabaseAdmin.from("ac_publishing_jobs")
    .update({ status: "cancelled", last_error_message: "Account disconnected" })
    .eq("social_account_id", accountId)
    .in("status", ["pending_approval", "scheduled", "queued"]);
  await supabaseAdmin.from("ac_social_accounts").delete().eq("id", accountId).eq("user_id", userId);
}

/** Live check: can we still read this account from the platform? */
export async function verifyAccount(accountId: string, userId: string, getToken: (id: string) => Promise<string>) {
  const account = await assertAccountOwner(accountId, userId);
  try {
    const token = await getToken(accountId);
    let name = account.display_name;
    let username = account.username;
    let avatarUrl = account.avatar_url;
    if (account.platform === "youtube") {
      const res = await fetch("https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true", {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) throw new Error(`YouTube responded ${res.status}`);
      const json = (await res.json()) as {
        items?: {
          snippet?: {
            title?: string;
            customUrl?: string;
            thumbnails?: { medium?: { url?: string }; default?: { url?: string } };
          };
        }[];
      };
      const snippet = json.items?.[0]?.snippet;
      name = snippet?.title ?? name;
      username = snippet?.customUrl ?? username;
      avatarUrl = snippet?.thumbnails?.medium?.url ?? snippet?.thumbnails?.default?.url ?? avatarUrl;
    } else if (account.platform === "google_drive") {
      const res = await fetch("https://www.googleapis.com/drive/v3/about?fields=user", {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) throw new Error(`Google Drive responded ${res.status}`);
      const json = (await res.json()) as { user?: { emailAddress?: string } };
      name = json.user?.emailAddress ?? name;
    } else {
      const res = await fetch(
        `https://graph.facebook.com/v21.0/${account.external_account_id}?fields=username,name&access_token=${encodeURIComponent(token)}`,
      );
      if (!res.ok) throw new Error(`Instagram responded ${res.status}`);
    }
    await supabaseAdmin.from("ac_social_accounts")
      .update({
        status: "connected",
        last_verified_at: new Date().toISOString(),
        last_error: null,
        display_name: name,
        username,
        avatar_url: avatarUrl,
      })
      .eq("id", accountId);
    return { ok: true, display_name: name };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    await supabaseAdmin.from("ac_social_accounts")
      .update({ status: "needs_reconnect", last_error: message.slice(0, 400) })
      .eq("id", accountId);
    return { ok: false, error: message };
  }
}
