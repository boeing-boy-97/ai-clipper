import type { NextFunction, Request, Response } from "express";
import { tooMany } from "../utils/errors.js";

type Bucket = { count: number; resetAt: number };
const buckets = new Map<string, Bucket>();

/** Tiny in-memory limiter — swap for Upstash Ratelimit when running multi-instance. */
export function rateLimit(opts: { windowMs: number; max: number; key?: (req: Request) => string }) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const key = `${opts.key?.(req) ?? req.user?.id ?? req.ip}:${req.baseUrl}${req.path}`;
    const now = Date.now();
    const b = buckets.get(key);
    if (!b || b.resetAt < now) {
      buckets.set(key, { count: 1, resetAt: now + opts.windowMs });
      return next();
    }
    if (++b.count > opts.max) return next(tooMany());
    next();
  };
}
