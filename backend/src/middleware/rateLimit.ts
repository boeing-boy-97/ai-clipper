import type { NextFunction, Request, Response } from "express";
import { supabaseAdmin } from "../config/supabase.js";
import { logger } from "../utils/logger.js";
import { tooMany } from "../utils/errors.js";

/**
 * Rate limiting.
 *
 * ## Why this is no longer a `Map`
 *
 * The previous implementation kept counters in process memory. With one Railway instance that is
 * exactly right, and with two it is silently wrong: each replica grants the full budget, so a caller
 * gets 2× the limit, and every deploy or crash resets every window. The endpoints guarded here exist
 * to protect paid quota — render minutes, provider tokens, platform API calls — so "approximately
 * correct per replica" is a billing bug rather than a UX nit.
 *
 * ## Why Postgres and not Redis
 *
 * Redis is the conventional answer, and `REDIS_URL` is still honoured for the job queue. But the queue
 * already degrades to database polling when Redis is absent, and requiring Redis for correctness of a
 * rate limit would turn an optional dependency into a mandatory one for every deployment. The database
 * is already a hard dependency, and `ac_consume_rate_limit()` does the increment in a single atomic
 * statement, which is the only property that actually matters: no replica can admit a request based on
 * a stale read.
 *
 * ## Degradation
 *
 * If the database call fails, the limiter falls back to in-process counting for that request and logs
 * a warning. Availability beats precision for a protective limit: refusing all traffic because the
 * counter store is briefly unavailable would be a worse failure than briefly over-admitting. The
 * fallback is per-replica and therefore weaker, which is why it is logged rather than hidden.
 */

type Bucket = { count: number; resetAt: number };
const fallbackBuckets = new Map<string, Bucket>();

/** Exposed for the health endpoint and tests: are we counting shared or per-process? */
export function rateLimitStore(): "postgres" | "process" {
  return process.env.RATE_LIMIT_STORE === "process" ? "process" : "postgres";
}

let warnedAboutFallback = false;

async function consumeShared(key: string, windowMs: number): Promise<number | null> {
  const { data, error } = await supabaseAdmin.rpc("ac_consume_rate_limit", {
    p_key: key,
    p_window_ms: windowMs,
  });
  if (error) return null;
  const count = typeof data === "number" ? data : Number(data);
  return Number.isFinite(count) ? count : null;
}

function consumeLocal(key: string, windowMs: number): number {
  const now = Date.now();
  const b = fallbackBuckets.get(key);
  if (!b || b.resetAt < now) {
    fallbackBuckets.set(key, { count: 1, resetAt: now + windowMs });
    // Bounded so a cache of counters can never become a memory leak.
    if (fallbackBuckets.size > 10_000) fallbackBuckets.clear();
    return 1;
  }
  b.count += 1;
  return b.count;
}

/**
 * Prunes windows that can no longer be counting. Opportunistic and idempotent: several replicas may
 * run it at once, and the delete only touches rows far enough in the past that no window is open.
 */
let lastPrune = 0;
async function pruneOccasionally(): Promise<void> {
  const now = Date.now();
  if (now - lastPrune < 10 * 60_000) return;
  lastPrune = now;
  const { error } = await supabaseAdmin.rpc("ac_prune_rate_limits", { p_older_than: "1 hour" });
  if (error) logger.warn({ err: error.message }, "rate limit prune failed");
}

/**
 * Limits a route per caller.
 *
 * `key` defaults to the authenticated user, then the peer address. The route's own path is always
 * appended, so two endpoints with different budgets never share a counter.
 */
export function rateLimit(opts: { windowMs: number; max: number; key?: (req: Request) => string }) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    const identity = opts.key?.(req) ?? req.user?.id ?? req.ip ?? "anonymous";
    const key = `${identity}:${req.method} ${req.baseUrl}${req.path}`.slice(0, 500);

    let count: number | null = null;
    if (rateLimitStore() === "postgres") {
      count = await consumeShared(key, opts.windowMs).catch(() => null);
      if (count === null && !warnedAboutFallback) {
        warnedAboutFallback = true;
        logger.warn("shared rate limit unavailable; counting per process until it recovers");
      }
    }
    if (count === null) count = consumeLocal(key, opts.windowMs);

    // Fire and forget: a prune must never add latency to a request.
    void pruneOccasionally();

    if (count > opts.max) {
      logger.warn({ key: identity, count, max: opts.max }, "rate limit hit");
      return next(tooMany());
    }
    next();
  };
}
