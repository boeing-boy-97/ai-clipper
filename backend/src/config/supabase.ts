import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { env, supabaseConfigDiagnostics } from "./env.js";
import {
  type FirebaseClaims,
  FirebaseVerificationUnavailableError,
  firebaseUidToUuid,
  isFirebaseTokenIssuer,
  verifyFirebaseIdToken,
} from "./firebaseAuth.js";
import { logger } from "../utils/logger.js";
import { conflict, serverError, serviceUnavailable } from "../utils/errors.js";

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
  isValidHttpUrl(env.supabaseUrl) &&
  Boolean(env.supabaseServiceRoleKey.trim()) &&
  supabaseConfigDiagnostics.errors.length === 0;

export type SupabaseErrorKind =
  | "invalid_api_key"
  | "not_found"
  | "conflict"
  | "missing_table"
  | "unavailable"
  | "unknown";

type ErrorLike = {
  message?: string;
  code?: string;
  status?: number;
  hint?: string;
  details?: string;
} | null | undefined;

/**
 * Classifies errors returned by Supabase Kong gateway, GoTrue Auth Admin, and PostgREST
 * without leaking any secret material.
 */
export function classifySupabaseError(error: ErrorLike): SupabaseErrorKind {
  if (!error) return "unknown";
  const msg = String(error.message ?? "").toLowerCase();
  const code = String(error.code ?? "").toLowerCase();
  const status = typeof error.status === "number" ? error.status : 0;

  if (
    msg.includes("invalid api key") ||
    msg.includes("no api key found") ||
    msg.includes("invalid compact jws") ||
    msg.includes("user not allowed") ||
    msg.includes("not allowed") ||
    msg.includes("invalid signature") ||
    msg.includes("jwt expired") ||
    code === "invalid_api_key" ||
    code === "not_admin" ||
    code === "bad_jwt" ||
    code === "invalid_jwt" ||
    code === "pgrst301" ||
    status === 401 ||
    status === 403
  ) {
    return "invalid_api_key";
  }

  if (
    code === "42p01" ||
    code === "pgrst205" ||
    (msg.includes("relation") && msg.includes("does not exist")) ||
    msg.includes("could not find the table")
  ) {
    return "missing_table";
  }

  if (
    code === "user_not_found" ||
    code === "pgrst116" ||
    msg.includes("user not found") ||
    status === 404
  ) {
    return "not_found";
  }

  if (
    code === "23505" ||
    code === "email_exists" ||
    code === "user_already_exists" ||
    msg.includes("already been registered") ||
    msg.includes("already exists") ||
    msg.includes("duplicate key") ||
    msg.includes("unique constraint") ||
    status === 409 ||
    status === 422
  ) {
    return "conflict";
  }

  if (
    status >= 500 ||
    status === 429 ||
    msg.includes("fetch failed") ||
    msg.includes("timed out") ||
    msg.includes("timeout") ||
    msg.includes("econnrefused") ||
    msg.includes("enotfound") ||
    msg.includes("network") ||
    msg.includes("supabase is not configured") ||
    msg.includes("service unavailable")
  ) {
    return "unavailable";
  }

  return "unknown";
}

export class SupabaseDependencyError extends Error {
  reason: "not_configured" | "invalid_api_key" | "unavailable" | "provisioning_failed";
  constructor(
    reason: "not_configured" | "invalid_api_key" | "unavailable" | "provisioning_failed",
    message: string,
  ) {
    super(message);
    this.name = "SupabaseDependencyError";
    this.reason = reason;
  }
}

export function nonSecretSupabaseMeta() {
  return {
    projectRef: supabaseConfigDiagnostics.urlProjectRef,
    keyFormat: supabaseConfigDiagnostics.keyFormat,
    keyRole: supabaseConfigDiagnostics.keyRole,
    keyProjectRef: supabaseConfigDiagnostics.keyProjectRef,
    keyLength: supabaseConfigDiagnostics.keyLength,
    projectRefMismatch: supabaseConfigDiagnostics.projectRefMismatch,
  };
}

/**
 * Converts a Supabase PostgREST/Auth error into a safe HTTP AppError.
 * Invalid API keys and transient connectivity errors become HTTP 503 so clients
 * treat them as backend outages instead of invalid user sessions or opaque 500s.
 */
export function mapSupabaseErrorToHttp(error: ErrorLike, context: string) {
  const kind = classifySupabaseError(error);
  if (kind === "invalid_api_key") {
    logger.error(
      { context, reason: "invalid_supabase_api_key", ...nonSecretSupabaseMeta() },
      "Supabase rejected SUPABASE_SERVICE_ROLE_KEY (Invalid API key or insufficient admin role). Verify SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY belong to the same project in Render Environment.",
    );
    return serviceUnavailable("Database authentication temporarily unavailable");
  }
  if (kind === "unavailable") {
    logger.error(
      { context, reason: "supabase_unavailable", err: error?.message },
      "Supabase dependency unreachable",
    );
    return serviceUnavailable("Database service temporarily unavailable");
  }
  logger.error({ context, code: error?.code, err: error?.message }, "Supabase query failed");
  return serverError("Database operation failed");
}

/**
 * Custom fetch wrapper for opaque `sb_secret_...` Supabase keys.
 * New-format Supabase secret keys are NOT JWTs: @supabase/supabase-js sends them as
 * `Authorization: Bearer sb_secret_...` on Auth Admin requests, which some gateway/GoTrue
 * versions reject as an invalid JWS. When using `sb_secret_...`, keep `apikey` and omit
 * the synthetic self-Bearer header while preserving real user JWT Bearer headers (e.g.
 * `auth.getUser(userAccessToken)`).
 */
export function createAdminFetch(
  serviceKey: string,
  baseFetch: typeof fetch = globalThis.fetch,
): typeof fetch {
  if (!serviceKey.startsWith("sb_secret_")) return baseFetch;
  const selfBearer = `Bearer ${serviceKey}`;
  return (input, init) => {
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    if (!headers.has("apikey")) headers.set("apikey", serviceKey);
    if (headers.get("authorization") === selfBearer) {
      headers.delete("authorization");
    }
    return baseFetch(input, { ...init, headers });
  };
}

export function createAdminSupabaseClient(url: string, serviceKey: string): SupabaseClient {
  return createClient(url, serviceKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    global: {
      headers: { "X-Client-Info": "ai-clipper-api" },
      fetch: createAdminFetch(serviceKey),
    },
  });
}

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
    { issues: supabaseConfigDiagnostics.errors },
    "Supabase is not configured (missing or invalid SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY); database-backed endpoints will return 503 until configured.",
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
  ? createAdminSupabaseClient(env.supabaseUrl, env.supabaseServiceRoleKey)
  : createUnconfiguredSupabaseClient();

export type ResolvedUser = { id: string; email?: string };

export type IdentityMappingRow = {
  firebase_uid: string;
  user_id: string;
  email: string | null;
  email_verified?: boolean;
};

export type FirebaseProvisioningStore = {
  findIdentityMapping: (firebaseUid: string) => Promise<{
    row: IdentityMappingRow | null;
    error: ErrorLike;
  }>;
  saveIdentityMapping: (row: {
    firebase_uid: string;
    user_id: string;
    email: string | null;
    email_verified: boolean;
  }) => Promise<{ error: ErrorLike }>;
  getAuthUserById: (id: string) => Promise<{
    user: { id: string; email?: string | null } | null;
    error: ErrorLike;
  }>;
  createAuthUser: (input: {
    id: string;
    email?: string;
    email_confirm: boolean;
    user_metadata: Record<string, unknown>;
  }) => Promise<{
    user: { id: string; email?: string | null } | null;
    error: ErrorLike;
  }>;
  listAuthUsers: (page: number, perPage: number) => Promise<{
    users: { id: string; email?: string | null }[];
    error: ErrorLike;
  }>;
  ensureProfileAndSettings: (userId: string, claims: FirebaseClaims) => Promise<{ error: ErrorLike }>;
};

const CACHE_TTL_MS = 15 * 60_000;
const MAX_CACHE_ENTRIES = 5_000;
const MISSING_TABLE_RETRY_MS = 5 * 60_000;

export function createFirebaseUserResolver(store: FirebaseProvisioningStore, opts?: { cacheTtlMs?: number }) {
  const cacheTtlMs = opts?.cacheTtlMs ?? CACHE_TTL_MS;
  const cache = new Map<string, { user: ResolvedUser; expiresAt: number }>();
  const inflight = new Map<string, Promise<ResolvedUser>>();
  let identityTableMissingUntil = 0;

  function cacheSet(uid: string, user: ResolvedUser) {
    if (cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) cache.delete(oldestKey);
    }
    cache.set(uid, { user, expiresAt: Date.now() + cacheTtlMs });
  }

  function throwIfFatalSupabaseError(error: ErrorLike, step: string, uid: string): void {
    const kind = classifySupabaseError(error);
    if (kind === "invalid_api_key") {
      logger.error(
        { uid, step, reason: "invalid_supabase_api_key", ...nonSecretSupabaseMeta() },
        "Supabase rejected SUPABASE_SERVICE_ROLE_KEY during Firebase user resolution (Invalid API key or non-admin role)",
      );
      throw new SupabaseDependencyError(
        "invalid_api_key",
        "Supabase rejected the configured API key during user provisioning",
      );
    }
    if (kind === "unavailable") {
      logger.error(
        { uid, step, reason: "supabase_unavailable", err: error?.message },
        "Supabase unavailable during Firebase user resolution",
      );
      throw new SupabaseDependencyError(
        "unavailable",
        "Supabase service temporarily unavailable",
      );
    }
  }

  async function readIdentityMapping(uid: string): Promise<IdentityMappingRow | null> {
    if (Date.now() < identityTableMissingUntil) return null;
    const { row, error } = await store.findIdentityMapping(uid);
    if (error) {
      const kind = classifySupabaseError(error);
      if (kind === "missing_table") {
        identityTableMissingUntil = Date.now() + MISSING_TABLE_RETRY_MS;
        logger.info(
          "ac_firebase_identities table not yet present; falling back to auth.admin deterministic UUID lookup (apply database/migrations/011_firebase_identity_map.sql)",
        );
        return null;
      }
      throwIfFatalSupabaseError(error, "find_identity_mapping", uid);
      logger.warn({ uid, err: error.message }, "ac_firebase_identities lookup error; continuing fallback");
      return null;
    }
    return row;
  }

  async function persistIdentityMapping(user: ResolvedUser, claims: FirebaseClaims): Promise<void> {
    if (Date.now() < identityTableMissingUntil) return;
    const { error } = await store.saveIdentityMapping({
      firebase_uid: claims.uid,
      user_id: user.id,
      email: user.email ?? claims.email ?? null,
      email_verified: claims.emailVerified,
    });
    if (!error) return;
    const kind = classifySupabaseError(error);
    if (kind === "missing_table") {
      identityTableMissingUntil = Date.now() + MISSING_TABLE_RETRY_MS;
      return;
    }
    throwIfFatalSupabaseError(error, "save_identity_mapping", claims.uid);
    if (kind !== "conflict") {
      logger.warn({ uid: claims.uid, userId: user.id, err: error.message }, "could not persist firebase identity mapping");
    }
  }

  async function finalizeUser(user: ResolvedUser, claims: FirebaseClaims, saveMapping: boolean): Promise<ResolvedUser> {
    const { error: profileErr } = await store.ensureProfileAndSettings(user.id, claims);
    if (profileErr) {
      throwIfFatalSupabaseError(profileErr, "ensure_profile_and_settings", claims.uid);
      logger.warn({ uid: claims.uid, userId: user.id, err: profileErr.message }, "profile/settings upsert warning");
    }
    if (saveMapping) {
      await persistIdentityMapping(user, claims);
    }
    cacheSet(claims.uid, user);
    return user;
  }

  async function findByVerifiedEmail(email: string, uid: string): Promise<ResolvedUser | null> {
    const target = email.toLowerCase();
    for (let page = 1; page <= 25; page += 1) {
      const { users, error } = await store.listAuthUsers(page, 200);
      if (error) {
        throwIfFatalSupabaseError(error, "list_users_by_email", uid);
        logger.warn({ uid, page, err: error.message }, "Supabase listUsers failed during email link lookup");
        break;
      }
      if (!users.length) break;
      const hit = users.find((u) => u.email?.toLowerCase() === target);
      if (hit) return { id: hit.id, email: hit.email ?? email };
      if (users.length < 200) break;
    }
    return null;
  }

  async function resolve(claims: FirebaseClaims): Promise<ResolvedUser> {
    const cached = cache.get(claims.uid);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.user;
    }
    if (cached) cache.delete(claims.uid);

    const existingPromise = inflight.get(claims.uid);
    if (existingPromise) return existingPromise;

    const work = (async (): Promise<ResolvedUser> => {
      // 1. O(1) persistent mapping lookup (preserves legacy Supabase UUIDs across cold starts).
      const mappedRow = await readIdentityMapping(claims.uid);
      if (mappedRow?.user_id) {
        const user: ResolvedUser = {
          id: mappedRow.user_id,
          email: claims.email ?? mappedRow.email ?? undefined,
        };
        const needsSync =
          (claims.email && mappedRow.email !== claims.email) ||
          (claims.emailVerified && mappedRow.email_verified === false);
        return finalizeUser(user, claims, Boolean(needsSync));
      }

      // 2. Deterministic UUIDv5 lookup in Supabase Auth.
      const mappedId = firebaseUidToUuid(claims.uid);
      const { user: existingById, error: getErr } = await store.getAuthUserById(mappedId);
      if (getErr && classifySupabaseError(getErr) !== "not_found") {
        throwIfFatalSupabaseError(getErr, "get_user_by_id", claims.uid);
        logger.warn({ uid: claims.uid, err: getErr.message }, "unexpected getUserById error; attempting safe resolution");
      }
      if (existingById) {
        const user: ResolvedUser = { id: existingById.id, email: existingById.email ?? claims.email };
        return finalizeUser(user, claims, true);
      }

      // 3. Provision a new Supabase Auth user with deterministic UUIDv5.
      const { user: created, error: createErr } = await store.createAuthUser({
        id: mappedId,
        email: claims.email,
        email_confirm: claims.emailVerified,
        user_metadata: {
          firebase_uid: claims.uid,
          full_name: claims.name ?? claims.email?.split("@")[0] ?? "Creator",
          avatar_url: claims.picture ?? null,
        },
      });
      if (created) {
        const user: ResolvedUser = { id: created.id, email: created.email ?? claims.email };
        logger.info({ uid: claims.uid, userId: user.id }, "provisioned Supabase user for Firebase identity");
        return finalizeUser(user, claims, true);
      }

      // 4. Stop immediately on invalid API key or outage — never cascade into listUsers().
      throwIfFatalSupabaseError(createErr, "create_user", claims.uid);

      // 5. Handle conflicts / concurrent multi-instance races / pre-existing email accounts.
      const createKind = classifySupabaseError(createErr);
      if (createKind === "conflict") {
        // 5a. Another replica may have written the persistent mapping milliseconds ago.
        const racedMapping = await readIdentityMapping(claims.uid);
        if (racedMapping?.user_id) {
          return finalizeUser(
            { id: racedMapping.user_id, email: claims.email ?? racedMapping.email ?? undefined },
            claims,
            false,
          );
        }

        // 5b. Another replica may have created the exact same deterministic UUIDv5.
        const { user: racedById, error: racedErr } = await store.getAuthUserById(mappedId);
        if (racedErr && classifySupabaseError(racedErr) !== "not_found") {
          throwIfFatalSupabaseError(racedErr, "get_user_by_id_after_conflict", claims.uid);
        }
        if (racedById) {
          return finalizeUser({ id: racedById.id, email: racedById.email ?? claims.email }, claims, true);
        }

        // 5c. Existing Supabase user with the same email: ONLY link if Firebase verified the email.
        if (claims.email) {
          if (!claims.emailVerified) {
            logger.warn(
              { uid: claims.uid },
              "refusing to link unverified Firebase email to pre-existing Supabase account",
            );
            throw conflict("An account with this email already exists. Please verify your email address before signing in.");
          }
          const byEmail = await findByVerifiedEmail(claims.email, claims.uid);
          if (byEmail) {
            logger.info({ uid: claims.uid, userId: byEmail.id }, "linked Firebase identity to existing Supabase user by verified email");
            return finalizeUser(byEmail, claims, true);
          }
        }
      }

      logger.error(
        { uid: claims.uid, code: createErr?.code, status: createErr?.status, err: createErr?.message },
        "failed to provision Supabase user for Firebase identity",
      );
      throw new SupabaseDependencyError(
        "provisioning_failed",
        createErr?.message ?? "Failed to provision Supabase user",
      );
    })().finally(() => {
      inflight.delete(claims.uid);
    });

    inflight.set(claims.uid, work);
    return work;
  }

  return {
    resolve,
    clearCache() {
      cache.clear();
      identityTableMissingUntil = 0;
    },
    cacheSize() {
      return cache.size;
    },
  };
}

const defaultStore: FirebaseProvisioningStore = {
  async findIdentityMapping(firebaseUid) {
    const { data, error } = await supabaseAdmin
      .from("ac_firebase_identities")
      .select("firebase_uid, user_id, email, email_verified")
      .eq("firebase_uid", firebaseUid)
      .maybeSingle<IdentityMappingRow>();
    return { row: data ?? null, error };
  },
  async saveIdentityMapping(row) {
    const { error } = await supabaseAdmin
      .from("ac_firebase_identities")
      .upsert(row, { onConflict: "firebase_uid" });
    return { error };
  },
  async getAuthUserById(id) {
    const { data, error } = await supabaseAdmin.auth.admin.getUserById(id);
    return { user: data?.user ? { id: data.user.id, email: data.user.email } : null, error };
  },
  async createAuthUser(input) {
    const { data, error } = await supabaseAdmin.auth.admin.createUser(input);
    return { user: data?.user ? { id: data.user.id, email: data.user.email } : null, error };
  },
  async listAuthUsers(page, perPage) {
    const { data, error } = await supabaseAdmin.auth.admin.listUsers({ page, perPage });
    return {
      users: (data?.users ?? []).map((u) => ({ id: u.id, email: u.email })),
      error,
    };
  },
  async ensureProfileAndSettings(userId, claims) {
    const displayName = (claims.name?.trim() || claims.email?.split("@")[0] || "Creator").slice(0, 120);
    const { error: profErr } = await supabaseAdmin
      .from("ac_profiles")
      .upsert(
        {
          id: userId,
          display_name: displayName,
          avatar_url: claims.picture ?? null,
        },
        { onConflict: "id", ignoreDuplicates: true },
      );
    if (profErr) return { error: profErr };
    const { error: settingsErr } = await supabaseAdmin
      .from("ac_user_settings")
      .upsert({ user_id: userId }, { onConflict: "user_id", ignoreDuplicates: true });
    return { error: settingsErr };
  },
};

const defaultResolver = createFirebaseUserResolver(defaultStore);

export function clearFirebaseUserCache() {
  defaultResolver.clearCache();
}

/**
 * Verifies either a Firebase ID token or a Supabase access token and returns `{ id, email }`,
 * or `null` when the token itself is genuinely invalid or expired (caller responds 401).
 *
 * Backend dependency failures (Google cert fetch outage, invalid/misconfigured Supabase API key,
 * Supabase outage) throw HTTP 503 (`serviceUnavailable`) so an authenticated user is NEVER logged
 * out by a server-side failure.
 */
export async function getUserFromToken(token: string): Promise<ResolvedUser | null> {
  if (isFirebaseTokenIssuer(token)) {
    let claims: FirebaseClaims | null;
    try {
      claims = await verifyFirebaseIdToken(token);
    } catch (err) {
      if (err instanceof FirebaseVerificationUnavailableError) {
        logger.error({ err: err.message }, "auth: Firebase public key verification temporarily unavailable");
        throw serviceUnavailable("Authentication service temporarily unavailable");
      }
      throw err;
    }

    if (!claims) {
      logger.warn("auth: Firebase ID token presented but failed verification (expired, bad signature, or project/audience mismatch)");
      return null;
    }

    if (!isSupabaseConfigured) {
      logger.error(
        { uid: claims.uid, issues: supabaseConfigDiagnostics.errors, ...nonSecretSupabaseMeta() },
        "auth: Firebase token verified, but Supabase configuration is missing or invalid",
      );
      throw serviceUnavailable("Authentication service temporarily unavailable");
    }

    try {
      return await defaultResolver.resolve(claims);
    } catch (err) {
      if (err instanceof SupabaseDependencyError) {
        logger.warn(
          { uid: claims.uid, reason: err.reason },
          "auth: Firebase token verified but Supabase user could not be resolved/provisioned",
        );
        throw serviceUnavailable("Authentication service temporarily unavailable");
      }
      // Preserve explicit AppError (e.g. 409 unverified email conflict)
      if (err && typeof err === "object" && "status" in err) {
        throw err;
      }
      logger.error(
        { uid: claims.uid, err: err instanceof Error ? err.message : String(err) },
        "auth: unexpected error resolving Supabase user for verified Firebase token",
      );
      throw serviceUnavailable("Authentication service temporarily unavailable");
    }
  }

  // Not a Firebase token: treat it as a Supabase access token.
  if (!isSupabaseConfigured) {
    throw serviceUnavailable("Authentication service temporarily unavailable");
  }
  const { data, error } = await supabaseAdmin.auth.getUser(token);
  if (error) {
    const kind = classifySupabaseError(error);
    if (
      String(error.message ?? "").toLowerCase().includes("invalid api key") ||
      kind === "unavailable"
    ) {
      logger.error(
        { reason: kind, ...nonSecretSupabaseMeta() },
        "auth: Supabase unavailable or API key rejected while verifying Supabase token",
      );
      throw serviceUnavailable("Authentication service temporarily unavailable");
    }
    logger.warn({ err: error.message }, "auth: Supabase access token rejected");
    return null;
  }
  if (!data?.user) {
    logger.warn("auth: Supabase access token presented but no user found");
    return null;
  }
  return { id: data.user.id, email: data.user.email };
}
