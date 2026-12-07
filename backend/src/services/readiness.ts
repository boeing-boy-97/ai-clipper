import { isSupabaseConfigured, supabaseAdmin } from "../config/supabase.js";

/**
 * Readiness probe for required production dependencies.
 *
 * A readiness check must be honest: it returns not_ready (HTTP 503 from the
 * route) whenever a required dependency cannot be reached, so orchestrators
 * and load balancers stop routing traffic to a degraded instance.
 *
 * The Supabase probe is deliberately minimal and side-effect free: a HEAD
 * select with `count: "exact"` on a small core table. It verifies database
 * connectivity, authentication, and schema reachability while transferring
 * zero user rows. The probe is time-boxed so a hung connection cannot stall
 * the request or Render's health checks.
 */
export type ReadinessCheck = { ok: boolean; error?: string; latencyMs: number };

const READINESS_TIMEOUT_MS = 4000;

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

export async function checkSupabase(): Promise<ReadinessCheck> {
  const start = Date.now();
  if (!isSupabaseConfigured) {
    return { ok: false, error: "Supabase is not configured", latencyMs: 0 };
  }
  try {
    // head:true + count: "exact" performs a request that returns no rows —
    // perfect for a liveness probe of the database without touching data.
    const { error } = await withTimeout(
      supabaseAdmin.from("ac_profiles").select("id", { head: true, count: "exact" }),
      READINESS_TIMEOUT_MS,
      "Supabase probe",
    );
    if (error) {
      return { ok: false, error: error.message, latencyMs: Date.now() - start };
    }
    return { ok: true, latencyMs: Date.now() - start };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Supabase probe failed",
      latencyMs: Date.now() - start,
    };
  }
}

/**
 * Full readiness evaluation. Currently the required production dependency is
 * Supabase (database + auth + storage all live there). Extend this map as new
 * hard dependencies are introduced; every entry must be probed, never assumed.
 */
export async function evaluateReadiness(): Promise<{
  ready: boolean;
  checks: Record<string, { ok: boolean; error?: string }>;
}> {
  const supabase = await checkSupabase();
  const checks: Record<string, { ok: boolean; error?: string }> = {
    supabase: supabase.ok ? { ok: true } : { ok: false, error: supabase.error },
  };
  return { ready: Object.values(checks).every((c) => c.ok), checks };
}
