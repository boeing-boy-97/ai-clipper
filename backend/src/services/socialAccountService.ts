import { supabaseAdmin } from "../config/supabase.js";
import { forbidden, notFound, serverError } from "../utils/errors.js";

export async function listSocialAccounts(userId: string) {
  const { data, error } = await supabaseAdmin
    .from("ac_social_accounts")
    .select("id, platform, external_account_id, display_name, username, avatar_url, account_type, status, scopes, publishing_enabled, last_verified_at, last_error, created_at")
    .eq("user_id", userId)
    .order("created_at");
  if (error) throw serverError(error.message);
  return data ?? [];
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
  await assertAccountOwner(accountId, userId);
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
    if (account.platform === "youtube") {
      const res = await fetch("https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true", {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) throw new Error(`YouTube responded ${res.status}`);
      const json = (await res.json()) as { items?: { snippet?: { title?: string } }[] };
      name = json.items?.[0]?.snippet?.title ?? name;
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
      .update({ status: "connected", last_verified_at: new Date().toISOString(), last_error: null, display_name: name })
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
