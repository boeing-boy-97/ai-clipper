import { supabaseAdmin } from "../config/supabase.js";
import { logger } from "../utils/logger.js";

/**
 * The single notification contract for the API.
 *
 * Every producer (API services, the Python worker, the publisher) writes through a
 * function shaped like `notify()` below, so the reader in notification.routes.ts can rely
 * on: `kind` = stable event name, `severity` in {info,success,warning,error},
 * `link` = an in-app path, and `dedupe_key` making a producer retry idempotent.
 *
 * Writes are best-effort by design: a notification failure must never roll back the
 * business operation that triggered it (a published post is published whether or not the
 * bell icon lights up).
 */
export type NotificationKind =
  | "processing_completed"
  | "processing_failed"
  | "processing_retrying"
  | "clips_generated"
  | "approval_required"
  | "publish_success"
  | "publish_failed"
  | "schedule_reminder"
  | "integration_expired"
  | "quota_warning"
  | "system"
  | "info";

export type NotificationSeverity = "info" | "success" | "warning" | "error";

export type NotifyInput = {
  userId: string;
  kind: NotificationKind;
  title: string;
  body?: string | null;
  severity?: NotificationSeverity;
  link?: string | null;
  dedupeKey?: string | null;
  jobId?: string | null;
};

export async function notify(input: NotifyInput): Promise<void> {
  if (!input.userId) return;
  try {
    const row = {
      user_id: input.userId,
      audience: "user",
      // `type` is the legacy column kept in sync; `kind` is the durable event identifier.
      type: input.kind,
      kind: input.kind,
      severity: input.severity ?? "info",
      title: input.title.slice(0, 200),
      body: input.body ? input.body.slice(0, 1000) : null,
      link: input.link ?? null,
      dedupe_key: input.dedupeKey ?? null,
      job_id: input.jobId ?? null,
    };

    if (input.dedupeKey) {
      const { data: existing } = await supabaseAdmin
        .from("ac_notifications")
        .select("id")
        .eq("user_id", input.userId)
        .eq("kind", input.kind)
        .eq("dedupe_key", input.dedupeKey)
        .maybeSingle();
      if (existing) return;
    }

    const { error } = await supabaseAdmin.from("ac_notifications").insert(row);
    if (error) {
      // A unique-index collision means another producer won the race; that is fine.
      if (!/duplicate key|unique/i.test(error.message)) {
        logger.warn({ error: error.message, kind: input.kind }, "notification insert failed");
      }
    }
  } catch (e) {
    logger.warn({ error: String(e), kind: input.kind }, "notification write threw");
  }
}
