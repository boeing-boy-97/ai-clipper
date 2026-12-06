import crypto from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { supabaseAdmin } from "../config/supabase.js";
import { tooMany, unauthorized } from "../utils/errors.js";
import { logger } from "../utils/logger.js";

/**
 * Service-token authentication for internal endpoints.
 *
 * ## Why this replaced a static comparison
 *
 * `if (token !== env.workerToken)` has three operational problems that only show up in production:
 *
 *  1. **Rotation is a coordinated outage.** The secret lives in the API and in every worker. Changing
 *     it requires restarting both in lockstep; whichever is second restarts into a window where every
 *     internal call 403s — tick calls stall, and a hand-off that fails is a run that never publishes.
 *  2. **No identity.** One secret for every caller means the API cannot tell the publisher from a
 *     scheduler cron from a compromised container, and an audit log can only say "the worker".
 *  3. **No revocation.** If a token leaks you can only rotate *everything*, which is (1) again.
 *
 * ## How it works
 *
 * Tokens live in `ac_service_tokens` as a SHA-256 hash — the plaintext is never stored, so a database
 * read cannot mint a token. A row carries a `name` (who), `scopes` (what), `expires_at` (when) and
 * `revoked_at` (kill switch).
 *
 * **Rotation without downtime** is the important part: `WORKER_TOKEN` and `WORKER_TOKEN_NEXT` are
 * both accepted during a changeover window. The procedure is:
 *
 *   1. Generate a new secret, set `WORKER_TOKEN_NEXT` on the API, restart the API.
 *      Both old and new are now valid; nothing is broken yet.
 *   2. Roll the workers to send the new token.
 *   3. Promote: set `WORKER_TOKEN` to the new value, clear `WORKER_TOKEN_NEXT`, restart the API.
 *   4. Old secret is dead. No window in which internal calls fail.
 *
 * The curated env values are seeded lazily into the table so that revocation and per-caller identity
 * work even on a deployment that has never run the CLI. See `scripts/rotate-worker-token.mjs` for the
 * operator-facing version of that flow.
 */

export type ServiceScope =
  | "publishing:tick"      // release + claim + publish due posts
  | "automation:tick"      // start due workflows
  | "automation:handoff"   // create publishing jobs for a finished run
  | "metrics:sync";        // refresh platform metrics

type ServiceTokenRow = {
  id: string;
  name: string;
  token_hash: string;
  scopes: string[];
  expires_at: string | null;
  revoked_at: string | null;
  last_used_at: string | null;
};

const TOKEN_RE = /^[A-Za-z0-9._~+/=-]{16,200}$/;
const USAGE_WRITE_INTERVAL_MS = 60_000;
/**
 * The database lookup in resolveServiceToken must be bounded. A presented-but-unknown
 * token skips the fast env comparison and queries ac_service_tokens; if Supabase is slow
 * or down, an unbounded fetch hangs the request (and every internal call behind it)
 * instead of failing. The timeout turns a dependency outage into an honest error rather
 * than an indefinite hang.
 */
const DB_LOOKUP_TIMEOUT_MS = 5_000;

function withTimeout<T>(promise: PromiseLike<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

/** Constant-time comparison. Length is compared first because timingSafeEqual throws on mismatch. */
function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/** The transport source of the presented token. Header first, then a bearer token. */
function presentedToken(req: Request): string {
  const header = req.headers["x-worker-token"];
  if (typeof header === "string" && header) return header;
  const auth = req.headers.authorization ?? "";
  if (auth.startsWith("Bearer ")) return auth.slice(7);
  return "";
}

/**
 * Env-provided tokens, seeded into the table on demand.
 *
 * `WORKER_TOKEN` is the active secret; `WORKER_TOKEN_NEXT` is an optional second secret accepted
 * during a rotation window. Both are only ever compared against their hash after being stored.
 */
function configuredTokens(): Array<{ name: string; secret: string }> {
  const out: Array<{ name: string; secret: string }> = [];
  const current = process.env.WORKER_TOKEN ?? "";
  const next = process.env.WORKER_TOKEN_NEXT ?? "";
  if (current.length >= 16) out.push({ name: "worker-primary", secret: current });
  if (next.length >= 16) out.push({ name: "worker-next", secret: next });
  return out;
}

let seeded = false;

/** Ensures the env tokens exist as rows so the lookup path is uniform. */
async function seedConfiguredTokens(): Promise<void> {
  if (seeded) return;
  seeded = true;
  const tokens = configuredTokens();
  if (!tokens.length) return;
  try {
    const rows = tokens.map((t) => ({
      name: t.name,
      token_hash: sha256(t.secret),
      scopes: ["publishing:tick", "automation:tick", "automation:handoff", "metrics:sync"],
    }));
    await supabaseAdmin
      .from("ac_service_tokens")
      .upsert(rows, { onConflict: "name", ignoreDuplicates: false });
  } catch (e) {
    // A failure here must not break authentication: the env comparison below still works.
    logger.warn({ err: e instanceof Error ? e.message : e }, "could not seed service tokens");
  }
}

const lastUseWrite = new Map<string, number>();

async function touch(id: string): Promise<void> {
  const now = Date.now();
  if (now - (lastUseWrite.get(id) ?? 0) < USAGE_WRITE_INTERVAL_MS) return;
  lastUseWrite.set(id, now);
  try {
    await supabaseAdmin
      .from("ac_service_tokens")
      .update({ last_used_at: new Date().toISOString() })
      .eq("id", id);
  } catch {
    /* usage tracking is best effort */
  }
}

export type ServicePrincipal = { id: string; name: string; scopes: ServiceScope[] };

export async function resolveServiceToken(raw: string): Promise<ServicePrincipal | null> {
  if (!raw || !TOKEN_RE.test(raw)) return null;

  // Fast path: compare against the configured secrets directly. This keeps internal calls working
  // when the database is briefly unavailable, and means a rotation never depends on a write.
  const configured = configuredTokens();
  for (const candidate of configured) {
    if (safeEqual(raw, candidate.secret)) {
      return {
        id: `env:${candidate.name}`,
        name: candidate.name,
        scopes: ["publishing:tick", "automation:tick", "automation:handoff", "metrics:sync"],
      };
    }
  }

  // Database path: named tokens issued by the rotation CLI, with scopes and revocation.
  // A wrong token must be rejected as 401 even when the database is degraded: returning
  // 500 here would leak dependency health to an unauthenticated caller. Fail closed
  // (return null, which becomes 401) and log the real error for operators instead.
  const hash = sha256(raw);
  let data: ServiceTokenRow | null = null;
  let error: { message: string } | null = null;
  try {
    const result = await withTimeout(
      supabaseAdmin
        .from("ac_service_tokens")
        .select("id, name, token_hash, scopes, expires_at, revoked_at, last_used_at")
        .eq("token_hash", hash)
        .maybeSingle<ServiceTokenRow>(),
      DB_LOOKUP_TIMEOUT_MS,
      "Service token lookup",
    );
    data = result?.data ?? null;
    error = result?.error ?? null;
  } catch (e) {
    logger.warn({ err: e instanceof Error ? e.message : e }, "service token lookup failed");
    return null;
  }
  if (error || !data) return null;
  if (data.revoked_at) {
    logger.warn({ tokenName: data.name }, "revoked service token presented");
    return null;
  }
  if (data.expires_at && new Date(data.expires_at).getTime() <= Date.now()) {
    logger.warn({ tokenName: data.name }, "expired service token presented");
    return null;
  }
  await touch(data.id);
  return {
    id: data.id,
    name: data.name,
    scopes: (data.scopes ?? []) as ServiceScope[],
  };
}

/**
 * Per-token rate limit for internal endpoints.
 *
 * A leaked token is otherwise a free denial-of-service against every tenant's publishing queue, and
 * a buggy loop in one worker can starve the other. Sliding window is unnecessary here: internal
 * callers are machines on a fixed cadence, so a fixed window with a generous ceiling is enough.
 */
const windows = new Map<string, { count: number; resetAt: number }>();

export function serviceRateLimit(opts: { windowMs: number; max: number }) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const key = req.service?.id ?? req.ip ?? "anonymous";
    const now = Date.now();
    const w = windows.get(key);
    if (!w || w.resetAt < now) {
      windows.set(key, { count: 1, resetAt: now + opts.windowMs });
      if (windows.size > 5_000) windows.clear();
      return next();
    }
    if (++w.count > opts.max) {
      logger.warn({ principal: key }, "internal endpoint rate limit hit");
      return next(tooMany("Too many internal calls from this token"));
    }
    next();
  };
}

/** Requires one of the given scopes. Must run after `serviceAuth`. */
export function requireScope(...scopes: ServiceScope[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const held = req.service?.scopes ?? [];
    if (!scopes.some((s) => held.includes(s))) {
      return next(unauthorized(`This token does not carry the ${scopes.join(" or ")} scope`));
    }
    next();
  };
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      service?: ServicePrincipal;
    }
  }
}

/**
 * Authenticates an internal caller.
 *
 * Responds 401 (not 403) so that "no valid credential" is distinct from "credential is valid but
 * lacks the scope". Both are refusals; the split is what makes an operator's 401-vs-403 report
 * actionable.
 */
export async function serviceAuth(req: Request, _res: Response, next: NextFunction) {
  try {
    await seedConfiguredTokens();
    const raw = presentedToken(req);
    const principal = await resolveServiceToken(raw);
    if (!principal) return next(unauthorized("Worker token required"));
    req.service = principal;
    next();
  } catch (e) {
    next(e);
  }
}
