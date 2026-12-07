import { supabaseAdmin } from "../config/supabase.js";
import { createPublishingJobs } from "./publishingService.js";
import { badRequest, serverError } from "../utils/errors.js";

/**
 * Smart "Schedule a Week" slot distributor (inspired by OpenShorts `ScheduleWeekModal`).
 *
 * Spreads a batch of completed clips across upcoming calendar days at the creator's
 * chosen UTC hour & interval, automatically skipping any day/hour slot that already has
 * a scheduled post on the target accounts so channels never double-publish.
 */

export type SlotPlan = {
  clip_id: string;
  scheduled_at: string;
};

export function computeStaggeredSlots(input: {
  clipIds: string[];
  startDateIso?: string;
  preferredHourUtc: number;
  preferredMinuteUtc?: number;
  daysInterval: number;
  occupiedIsoDates?: string[];
  now?: Date;
}): SlotPlan[] {
  const now = input.now ?? new Date();
  const hour = Math.min(23, Math.max(0, Math.floor(input.preferredHourUtc)));
  const minute = Math.min(59, Math.max(0, Math.floor(input.preferredMinuteUtc ?? 0)));
  const stepDays = Math.min(14, Math.max(1, Math.floor(input.daysInterval)));

  const occupiedDayKeys = new Set<string>();
  for (const raw of input.occupiedIsoDates ?? []) {
    const d = new Date(raw);
    if (!Number.isNaN(d.getTime())) {
      occupiedDayKeys.add(`${d.getUTCFullYear()}-${d.getUTCMonth()}-${d.getUTCDate()}-${d.getUTCHours()}`);
    }
  }

  let cursor: Date;
  if (input.startDateIso) {
    const parsed = new Date(input.startDateIso);
    if (Number.isNaN(parsed.getTime())) {
      throw badRequest("Invalid start_date");
    }
    cursor = new Date(Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), parsed.getUTCDate(), hour, minute, 0, 0));
  } else {
    cursor = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hour, minute, 0, 0));
  }

  // Always schedule at least 5 minutes in the future
  const minTime = now.getTime() + 5 * 60_000;
  while (cursor.getTime() < minTime) {
    cursor = new Date(cursor.getTime() + 24 * 3600_000);
  }

  const plan: SlotPlan[] = [];
  let safety = 0;
  for (const clipId of input.clipIds) {
    while (safety < 365) {
      safety++;
      const key = `${cursor.getUTCFullYear()}-${cursor.getUTCMonth()}-${cursor.getUTCDate()}-${cursor.getUTCHours()}`;
      if (!occupiedDayKeys.has(key)) {
        occupiedDayKeys.add(key);
        plan.push({ clip_id: clipId, scheduled_at: cursor.toISOString() });
        cursor = new Date(cursor.getTime() + stepDays * 24 * 3600_000);
        break;
      }
      cursor = new Date(cursor.getTime() + 24 * 3600_000);
    }
  }
  return plan;
}

export async function scheduleWeekBatch(input: {
  userId: string;
  clipIds: string[];
  socialAccountIds: string[];
  startDateIso?: string;
  preferredHourUtc?: number;
  preferredMinuteUtc?: number;
  daysInterval?: number;
  privacy?: "private" | "unlisted" | "public";
}) {
  if (!input.clipIds.length) throw badRequest("Provide at least one clip_id");
  if (!input.socialAccountIds.length) throw badRequest("Provide at least one social_account_id");

  // Fetch existing upcoming scheduled slots for these accounts so we avoid double-booking
  const nowIso = new Date().toISOString();
  const { data: existing, error } = await supabaseAdmin
    .from("ac_publishing_jobs")
    .select("scheduled_at")
    .eq("user_id", input.userId)
    .in("social_account_id", input.socialAccountIds)
    .in("status", ["scheduled", "queued", "publishing"])
    .gte("scheduled_at", nowIso);
  if (error) throw serverError(error.message);

  const occupied = (existing ?? [])
    .map((r) => r.scheduled_at as string | null)
    .filter((v): v is string => Boolean(v));

  const slots = computeStaggeredSlots({
    clipIds: input.clipIds,
    startDateIso: input.startDateIso,
    preferredHourUtc: input.preferredHourUtc ?? 15,
    preferredMinuteUtc: input.preferredMinuteUtc ?? 0,
    daysInterval: input.daysInterval ?? 1,
    occupiedIsoDates: occupied,
  });

  const createdJobs: unknown[] = [];
  for (const slot of slots) {
    const jobs = await createPublishingJobs({
      userId: input.userId,
      clipIds: [slot.clip_id],
      socialAccountIds: input.socialAccountIds,
      when: "schedule",
      scheduledAt: slot.scheduled_at,
      privacy: input.privacy ?? "private",
    });
    createdJobs.push(...jobs);
  }

  return { slots, jobs: createdJobs, count: createdJobs.length };
}
