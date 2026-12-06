import type { Request } from "express";
import { supabaseAdmin } from "../config/supabase.js";
import { logger } from "./logger.js";

/** Append-only audit trail for sensitive actions (credential, OAuth, publishing). */
export async function audit(
  req: Request,
  action: string,
  target?: { type: string; id: string },
  metadata: Record<string, unknown> = {},
) {
  const profile = (req as Request & { profile?: { role?: string } }).profile;
  try {
    await supabaseAdmin.from("ac_audit_logs").insert({
      actor_user_id: req.user?.id ?? null,
      actor_role: profile?.role ?? "user",
      action,
      target_type: target?.type ?? null,
      target_id: target?.id ?? null,
      // never include secrets — callers pass only ids, counts and outcomes
      metadata,
      ip: (req.headers["x-forwarded-for"] as string | undefined)?.split(",")[0]?.trim() ?? req.ip ?? null,
    });
  } catch (e) {
    logger.warn({ err: String(e), action }, "audit write failed");
  }
}
