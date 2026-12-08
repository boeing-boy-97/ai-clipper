import type { NextFunction, Request, Response } from "express";
import { getUserFromToken, mapSupabaseErrorToHttp, supabaseAdmin } from "../config/supabase.js";
import { API_KEY_PREFIX, resolveApiKeyUser } from "../services/apiKeyService.js";
import { forbidden, unauthorized } from "../utils/errors.js";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: { id: string; email?: string; authMethod?: "session" | "api_key"; scopes?: string[] };
    }
  }
}

/**
 * Verifies the Firebase ID token (or Supabase access token), maps it to the
 * canonical Supabase user UUID, and enforces account suspension state.
 *
 * The suspension check is here rather than in individual routes so that a suspended
 * account is rejected uniformly — a client cannot reach a handler, an SSE stream or a
 * job trigger by picking a different endpoint.
 *
 * Profiles are cached for a few seconds per user because this runs on every request and
 * a ban takes effect within the TTL window rather than instantly. The TTL is deliberately
 * short (5s) so revocation is effectively immediate from a user's perspective.
 */
const PROFILE_TTL_MS = 5_000;
const profileCache = new Map<string, { at: number; suspended: boolean }>();

async function isSuspended(userId: string): Promise<boolean> {
  const hit = profileCache.get(userId);
  if (hit && Date.now() - hit.at < PROFILE_TTL_MS) return hit.suspended;

  const { data, error } = await supabaseAdmin
    .from("ac_profiles")
    .select("suspended_at")
    .eq("id", userId)
    .maybeSingle();
  if (error) {
    throw mapSupabaseErrorToHttp(error, "authenticate.isSuspended");
  }

  const suspended = !!data?.suspended_at;
  profileCache.set(userId, { at: Date.now(), suspended });
  if (profileCache.size > 5_000) profileCache.clear();
  return suspended;
}

/** Exposed for tests and for admin routes that just changed another user's state. */
export function invalidateProfileCache(userId?: string) {
  if (userId) profileCache.delete(userId);
  else profileCache.clear();
}

export function extractBearerToken(header: string | undefined): string {
  if (!header) return "";
  const match = header.match(/^Bearer\s+(\S+)\s*$/i);
  return match ? match[1] : "";
}

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function createAuthenticateMiddleware(deps: {
  resolveToken: (token: string) => Promise<{ id: string; email?: string } | null>;
  resolveApiKey?: (
    rawKey: string,
  ) => Promise<{ id: string; email?: string; scopes?: string[] } | null>;
  checkSuspended: (userId: string) => Promise<boolean>;
  /** Set false on JSON-RPC endpoints (e.g. `POST /mcp`) that enforce per-tool read/write/publish scopes directly. */
  enforceMethodScope?: boolean;
}) {
  const enforceMethodScope = deps.enforceMethodScope !== false;
  return async function authenticateMiddleware(req: Request, _res: Response, next: NextFunction) {
    try {
      const apiKeyHeader = typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"].trim() : "";
      const bearer = extractBearerToken(req.headers.authorization);
      const presentedApiKey = apiKeyHeader || (bearer.startsWith(API_KEY_PREFIX) ? bearer : "");

      if (presentedApiKey) {
        if (!deps.resolveApiKey) throw unauthorized("API keys are not enabled");
        const keyUser = await deps.resolveApiKey(presentedApiKey);
        if (!keyUser) throw unauthorized("Invalid, revoked, or expired API key");
        if (await deps.checkSuspended(keyUser.id)) {
          throw forbidden("This account is suspended. Contact the workspace owner.");
        }
        const scopes = keyUser.scopes ?? ["read"];
        const needed = enforceMethodScope && MUTATING_METHODS.has(req.method.toUpperCase()) ? "write" : "read";
        if (!scopes.includes(needed)) {
          throw forbidden(`API key lacks required '${needed}' scope`);
        }
        req.user = { id: keyUser.id, email: keyUser.email, authMethod: "api_key", scopes };
        return next();
      }

      if (!bearer) throw unauthorized("Missing bearer token");
      const user = await deps.resolveToken(bearer);
      if (!user) throw unauthorized("Invalid or expired session");
      if (await deps.checkSuspended(user.id)) {
        throw forbidden("This account is suspended. Contact the workspace owner.");
      }
      req.user = { id: user.id, email: user.email, authMethod: "session" };
      next();
    } catch (e) {
      next(e);
    }
  };
}

export const authenticate = createAuthenticateMiddleware({
  resolveToken: getUserFromToken,
  resolveApiKey: resolveApiKeyUser,
  checkSuspended: isSuspended,
});

/** Allows read-only `cf_live_*` keys onto JSON-RPC `POST /mcp` so per-tool scopes govern. */
export const authenticateMcp = createAuthenticateMiddleware({
  resolveToken: getUserFromToken,
  resolveApiKey: resolveApiKeyUser,
  checkSuspended: isSuspended,
  enforceMethodScope: false,
});
