import { supabaseConfigDiagnostics } from "../config/env.js";
import { classifySupabaseError, isSupabaseConfigured, supabaseAdmin } from "../config/supabase.js";

/**
 * Readiness probe for required production dependencies.
 *
 * A readiness check must be honest: it returns not_ready (HTTP 503 from the
 * route) whenever a required dependency cannot be reached or rejects our API key,
 * so orchestrators and operators know immediately whether PostgREST or Supabase
 * Auth Admin is failing. Responses contain only booleans and safe non-secret text.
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

function formatSafeSupabaseProbeError(error: { message?: string; code?: string; status?: number }, surface: string): string {
  const kind = classifySupabaseError(error);
  if (kind === "invalid_api_key") {
    const refHint = supabaseConfigDiagnostics.urlProjectRef
      ? ` for project ${supabaseConfigDiagnostics.urlProjectRef}`
      : "";
    return `Invalid Supabase API key on ${surface}${refHint} — check SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY`;
  }
  return error.message || `${surface} probe failed`;
}

export async function checkSupabaseDb(): Promise<ReadinessCheck> {
  const start = Date.now();
  if (!isSupabaseConfigured) {
    return {
      ok: false,
      error: supabaseConfigDiagnostics.errors[0] ?? "Supabase is not configured",
      latencyMs: 0,
    };
  }
  try {
    const { error } = await withTimeout(
      supabaseAdmin.from("ac_profiles").select("id", { head: true, count: "exact" }),
      READINESS_TIMEOUT_MS,
      "Supabase DB probe",
    );
    if (error) {
      return {
        ok: false,
        error: formatSafeSupabaseProbeError(error, "PostgREST"),
        latencyMs: Date.now() - start,
      };
    }
    return { ok: true, latencyMs: Date.now() - start };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Supabase DB probe failed",
      latencyMs: Date.now() - start,
    };
  }
}

export async function checkSupabaseAuthAdmin(): Promise<ReadinessCheck> {
  const start = Date.now();
  if (!isSupabaseConfigured) {
    return {
      ok: false,
      error: supabaseConfigDiagnostics.errors[0] ?? "Supabase is not configured",
      latencyMs: 0,
    };
  }
  try {
    const { error } = await withTimeout(
      supabaseAdmin.auth.admin.listUsers({ page: 1, perPage: 1 }),
      READINESS_TIMEOUT_MS,
      "Supabase Auth Admin probe",
    );
    if (error) {
      return {
        ok: false,
        error: formatSafeSupabaseProbeError(error, "Auth Admin"),
        latencyMs: Date.now() - start,
      };
    }
    return { ok: true, latencyMs: Date.now() - start };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Supabase Auth Admin probe failed",
      latencyMs: Date.now() - start,
    };
  }
}

/** Backwards-compatible aggregate Supabase probe. */
export async function checkSupabase(): Promise<ReadinessCheck> {
  const start = Date.now();
  const [db, authAdmin] = await Promise.all([checkSupabaseDb(), checkSupabaseAuthAdmin()]);
  if (db.ok && authAdmin.ok) {
    return { ok: true, latencyMs: Date.now() - start };
  }
  return {
    ok: false,
    error: !db.ok ? db.error : authAdmin.error,
    latencyMs: Date.now() - start,
  };
}

/**
 * Full readiness evaluation. Probes both Supabase PostgREST and Auth Admin
 * (needed for Firebase-to-Supabase user provisioning). Keeps `checks.supabase`
 * as the aggregate boolean for backwards compatibility.
 */
export async function evaluateReadiness(): Promise<{
  ready: boolean;
  checks: Record<string, { ok: boolean; error?: string }>;
}> {
  const [db, authAdmin] = await Promise.all([checkSupabaseDb(), checkSupabaseAuthAdmin()]);
  const aggregateOk = db.ok && authAdmin.ok;
  const checks: Record<string, { ok: boolean; error?: string }> = {
    supabase: aggregateOk ? { ok: true } : { ok: false, error: !db.ok ? db.error : authAdmin.error },
    supabase_db: db.ok ? { ok: true } : { ok: false, error: db.error },
    supabase_auth_admin: authAdmin.ok ? { ok: true } : { ok: false, error: authAdmin.error },
  };
  return { ready: aggregateOk, checks };
}
