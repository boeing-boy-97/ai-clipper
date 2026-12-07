import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { env } from "./env.js";
import {
  type FirebaseClaims,
  firebaseUidToUuid,
  isFirebaseTokenIssuer,
  verifyFirebaseIdToken,
} from "./firebaseAuth.js";
import { logger } from "../utils/logger.js";
import { serviceUnavailable } from "../utils/errors.js";

/**
 * Node 20 has no native WebSocket, which supabase-js touches when it initialises the
 * realtime client. We never use realtime on the server, so polyfill it once to avoid a
 * hard crash on older Node runtimes (Railway images < Node 22).
 */
if (typeof (globalThis as { WebSocket?: unknown }).WebSocket === "undefined") {
  const ws = await import("ws");
  (globalThis as { WebSocket?: unknown }).WebSocket = ws.default ?? ws.WebSocket;
}

const NOT_CONFIGURED_ERROR = { message: "Supabase is not configured" };

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export const isSupabaseConfigured =
  isValidHttpUrl(env.supabaseUrl) && Boolean(env.supabaseServiceRoleKey.trim());

function createUnconfiguredQuery(): unknown {
  const result = { data: null, error: NOT_CONFIGURED_ERROR, count: null };
  const proxy: unknown = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === "then") {
          return (onFulfilled?: (v: typeof result) => unknown, onRejected?: (e: unknown) => unknown) =>
            Promise.resolve(result).then(onFulfilled, onRejected);
        }
        if (prop === "catch") {
          return (onRejected?: (e: unknown) => unknown) => Promise.resolve(result).catch(onRejected);
        }
        if (prop === "finally") {
          return (onFinally?: () => void) => Promise.resolve(result).finally(onFinally);
        }
        return () => proxy;
      },
    },
  );
  return proxy;
}

function createUnconfiguredSupabaseClient(): SupabaseClient {
  logger.warn(
    "Supabase is not configured (missing or invalid SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY); database-backed endpoints will return errors until configured.",
  );
  const authResult = { data: { user: null }, error: NOT_CONFIGURED_ERROR };
  const listUsersResult = { data: { users: [] }, error: NOT_CONFIGURED_ERROR };
  const storageResult = { data: null, error: NOT_CONFIGURED_ERROR };
  const storageBucket = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === "getPublicUrl") return () => ({ data: { publicUrl: "" } });
        return async () => storageResult;
      },
    },
  );
  return {
    from: () => createUnconfiguredQuery(),
    rpc: async () => ({ data: null, error: NOT_CONFIGURED_ERROR }),
    auth: {
      getUser: async () => authResult,
      admin: {
        getUserById: async () => authResult,
        createUser: async () => authResult,
        updateUserById: async () => authResult,
        deleteUser: async () => authResult,
        listUsers: async () => listUsersResult,
      },
    },
    storage: {
      from: () => storageBucket,
    },
  } as unknown as SupabaseClient;
}

/** Service-role client — backend only. Bypasses RLS; never expose to the browser. */
export const supabaseAdmin: SupabaseClient = isSupabaseConfigured
  ? createClient(env.supabaseUrl, env.supabaseServiceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    })
  : createUnconfiguredSupabaseClient();

const firebaseUserCache = new Map<string, { id: string; email?: string }>();
const inflightProvisions = new Map<string, Promise<{ id: string; email?: string } | null>>();

async function ensureProfileAndSettings(userId: string, claims: FirebaseClaims) {
  const displayName = (claims.name?.trim() || claims.email?.split("@")[0] || "Creator").slice(0, 120);
  await supabaseAdmin
    .from("ac_profiles")
    .upsert(
      {
        id: userId,
        display_name: displayName,
        avatar_url: claims.picture ?? null,
      },
      { onConflict: "id", ignoreDuplicates: true },
    );
  await supabaseAdmin
    .from("ac_user_settings")
    .upsert({ user_id: userId }, { onConflict: "user_id", ignoreDuplicates: true });
}

async function findSupabaseUserByVerifiedEmail(email: string): Promise<{ id: string; email?: string } | null> {
  const target = email.toLowerCase();
  for (let page = 1; page <= 10; page += 1) {
    const { data, error } = await supabaseAdmin.auth.admin.listUsers({ page, perPage: 200 });
    if (error || !data?.users?.length) break;
    const hit = data.users.find((u) => u.email?.toLowerCase() === target);
    if (hit) return { id: hit.id, email: hit.email ?? email };
    if (data.users.length < 200) break;
  }
  return null;
}

async function resolveFirebaseUser(claims: FirebaseClaims): Promise<{ id: string; email?: string } | null> {
  const cached = firebaseUserCache.get(claims.uid);
  if (cached) return cached;

  const existing = inflightProvisions.get(claims.uid);
  if (existing) return existing;

  const work = (async () => {
    const mappedId = firebaseUidToUuid(claims.uid);
    const { data: existingById } = await supabaseAdmin.auth.admin.getUserById(mappedId);
    if (existingById?.user) {
      await ensureProfileAndSettings(existingById.user.id, claims);
      const user = { id: existingById.user.id, email: existingById.user.email ?? claims.email };
      firebaseUserCache.set(claims.uid, user);
      return user;
    }

    const { data: created, error: createErr } = await supabaseAdmin.auth.admin.createUser({
      id: mappedId,
      email: claims.email,
      email_confirm: claims.emailVerified,
      user_metadata: {
        firebase_uid: claims.uid,
        full_name: claims.name ?? claims.email?.split("@")[0] ?? "Creator",
        avatar_url: claims.picture ?? null,
      },
    });

    if (created?.user) {
      await ensureProfileAndSettings(created.user.id, claims);
      const user = { id: created.user.id, email: created.user.email ?? claims.email };
      firebaseUserCache.set(claims.uid, user);
      return user;
    }

    // If an account with the same verified email already existed in Supabase Auth, link to it.
    if (claims.email && claims.emailVerified) {
      const byEmail = await findSupabaseUserByVerifiedEmail(claims.email);
      if (byEmail) {
        await ensureProfileAndSettings(byEmail.id, claims);
        firebaseUserCache.set(claims.uid, byEmail);
        return byEmail;
      }
    }

    logger.error({ uid: claims.uid, err: createErr?.message }, "failed to provision Supabase user for Firebase identity");
    return null;
  })().finally(() => {
    inflightProvisions.delete(claims.uid);
  });

  inflightProvisions.set(claims.uid, work);
  if (firebaseUserCache.size > 5_000) firebaseUserCache.clear();
  return work;
}

/**
 * Verifies either a Firebase ID token or a Supabase access token and returns `{ id, email }`,
 * or null.
 *
 * Every rejection reason is logged server-side (never the token itself) so an
 * "Invalid or expired session" 401 is debuggable from the logs instead of a mystery. The
 * client still only ever sees the generic message — these details are operational only.
 */
export async function getUserFromToken(token: string): Promise<{ id: string; email?: string } | null> {
  if (isFirebaseTokenIssuer(token)) {
    const claims = await verifyFirebaseIdToken(token);
    if (!claims) {
      // Genuinely invalid/expired token or project/audience mismatch — this IS an
      // invalid session, so 401 is correct and the client should sign out.
      logger.warn("auth: Firebase ID token presented but failed verification (expired, bad signature, or project/audience mismatch)");
      return null;
    }
    // The Firebase token is valid. Any failure to resolve/provision the Supabase user
    // here is a BACKEND DEPENDENCY outage (Supabase unreachable / stale service key),
    // NOT an invalid session. Return 503 so the client surfaces a transient error
    // instead of signing the user out — a Supabase blip must never kick a logged-in
    // user back to the login screen.
    if (!isSupabaseConfigured) {
      logger.warn({ uid: claims.uid }, "auth: Firebase token verified, but Supabase is not configured");
      throw serviceUnavailable("Authentication service temporarily unavailable");
    }
    const user = await resolveFirebaseUser(claims).catch((err: unknown) => {
      logger.error({ uid: claims.uid, err: err instanceof Error ? err.message : String(err) }, "auth: Supabase user resolution threw for a verified Firebase token");
      throw serviceUnavailable("Authentication service temporarily unavailable");
    });
    if (!user) {
      logger.warn({ uid: claims.uid }, "auth: Firebase token verified but no Supabase user could be resolved/provisioned");
      throw serviceUnavailable("Authentication service temporarily unavailable");
    }
    return user;
  }
  // Not a Firebase token: treat it as a Supabase access token.
  const { data, error } = await supabaseAdmin.auth.getUser(token);
  if (error) {
    logger.warn({ err: error.message }, "auth: Supabase access token rejected");
    return null;
  }
  if (!data?.user) {
    logger.warn("auth: Supabase access token presented but no user found");
    return null;
  }
  return { id: data.user.id, email: data.user.email };
}
