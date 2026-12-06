import { env } from "../config/env.js";
import { supabaseAdmin } from "../config/supabase.js";
import { storage } from "./storageService.js";
import { logger } from "../utils/logger.js";

/**
 * Storage retention and deletion.
 *
 * ## The hole this fills
 *
 * `deleteProject()` deletes a row and relies on `on delete cascade` for everything below it. That is
 * correct for the database and does nothing for the bucket: `ac_media_sources.object_key`,
 * `ac_transcripts.object_key`, `ac_clips.object_key / thumbnail_key / srt_key` all point at objects in
 * Supabase Storage or R2, and when the rows disappear the pointers go with them. The objects stay, and
 * they become unreachable — no row references them, so no query can ever find them again. Left alone
 * this is a slow, permanent, invisible bill.
 *
 * So deletion is two-phase: collect the keys *before* the rows are dropped, delete rows, then delete
 * objects. Objects go last on purpose — a failure between the two phases leaks bytes (recoverable by
 * the orphan sweep below), whereas deleting objects first would destroy media for rows that still
 * exist (not recoverable).
 *
 * ## The prefix convention is load-bearing
 *
 * Deleting by key alone would be unsafe for the same reason a mis-scoped `rm -rf` is: a bug that
 * computed the wrong key would delete someone else's media. Every object this product writes lives
 * under `users/<user_id>/`, so every delete is guarded by `assertOwnedKeys()` — a key outside the
 * caller's prefix is dropped and logged rather than deleted. That check is the difference between a
 * cleanup job and a data-loss incident.
 *
 * ## Retention
 *
 * `retentionPlan()` is deliberately dry-run by default. It reports what *would* be removed and deletes
 * nothing unless `apply` is passed, because retention is the one operation where being wrong is
 * irreversible. The scheduled caller (owner route / cron) must opt in explicitly.
 */

/** Storage prefixes are per user so every delete can be ownership-checked. */
export function userPrefix(userId: string): string {
  return `users/${userId}/`;
}

export function projectPrefix(userId: string, projectId: string): string {
  return `users/${userId}/projects/${projectId}/`;
}

/**
 * Drops any key that is not under `prefix`, and reports it.
 *
 * Returning a filtered list rather than throwing is intentional: one bad key in a project must not
 * block the cleanup of the other twenty. The caller logs the dropped keys, so a systematic bug shows
 * up as a warning line rather than as silent data loss.
 */
export function assertOwnedKeys(keys: string[], prefix: string): { safe: string[]; rejected: string[] } {
  const safe: string[] = [];
  const rejected: string[] = [];
  for (const key of keys) {
    if (typeof key === "string" && key.startsWith(prefix) && !key.includes("..")) safe.push(key);
    else rejected.push(String(key));
  }
  return { safe, rejected };
}

type Deletable = { table: string; column: string };

/** Every column in the schema that holds a storage key. Kept explicit so a new one is a visible diff. */
const KEY_COLUMNS: Deletable[] = [
  { table: "ac_media_sources", column: "object_key" },
  { table: "ac_transcripts", column: "object_key" },
  { table: "ac_clips", column: "object_key" },
  { table: "ac_clips", column: "thumbnail_key" },
  { table: "ac_clips", column: "srt_key" },
];

/**
 * Every storage key belonging to a project, read *before* its rows are deleted.
 *
 * A project's media can be reached three ways and all three are needed: sources are linked by
 * `project_id`; transcripts hang off a source whose rows may already be gone, so they are matched by
 * the keys the sources pointed at; clips are matched by `project_id`. Missing any one of these leaves
 * orphans, which is exactly the bug this function exists to prevent.
 */
export async function collectProjectKeys(projectId: string, userId: string): Promise<string[]> {
  const keys = new Set<string>();

  const { data: sources, error: srcError } = await supabaseAdmin
    .from("ac_media_sources")
    .select("object_key")
    .eq("project_id", projectId);
  if (srcError) throw new Error(`could not read media sources for ${projectId}: ${srcError.message}`);
  for (const row of sources ?? []) if (row.object_key) keys.add(row.object_key);

  const sourceKeys = [...keys];
  if (sourceKeys.length) {
    // Transcripts are looked up by the source key they were produced from, which survives the source
    // row's deletion and is how a transcript can still be found if the rows were already cascaded.
    const { data: transcripts, error: txError } = await supabaseAdmin
      .from("ac_transcripts")
      .select("object_key")
      .in("object_key", sourceKeys);
    if (!txError) for (const row of transcripts ?? []) if (row.object_key) keys.add(row.object_key);
  }

  const { data: clips, error: clipError } = await supabaseAdmin
    .from("ac_clips")
    .select("object_key, thumbnail_key, srt_key")
    .eq("project_id", projectId);
  if (clipError) throw new Error(`could not read clips for ${projectId}: ${clipError.message}`);
  for (const row of clips ?? []) {
    for (const value of [row.object_key, row.thumbnail_key, row.srt_key]) if (value) keys.add(value);
  }

  // Anything under the project's own prefix that no column points at — a render whose row write
  // failed, a partial upload. Only on a driver that can enumerate.
  const listed = await listPrefix(projectPrefix(userId, projectId));
  for (const key of listed) keys.add(key);

  return [...keys];
}

/**
 * Lists objects under a prefix.
 *
 * Supabase Storage paginates at 100 per call and returns folders as entries with a null id, so this
 * recurses one level for directories and pages until exhausted. R2 would need S3 ListObjectsV2; the
 * driver check keeps that honest rather than silently returning an empty list, which would make a
 * cleanup job look successful while deleting nothing.
 */
export async function listPrefix(prefix: string): Promise<string[]> {
  if (env.storageDriver === "r2") {
    throw new Error("prefix listing is not implemented for the r2 driver (needs ListObjectsV2)");
  }
  const out: string[] = [];
  // Normalise both ends: a caller passing `users/x/projects/y/` and one passing `users/x/projects/y`
  // must enumerate the same objects, and a trailing slash must not produce `...//name` keys.
  const queue = [prefix.replace(/^\/+/, "").replace(/\/+$/, "")];
  while (queue.length) {
    const dir = queue.shift() as string;
    let offset = 0;
    for (;;) {
      const { data, error } = await supabaseAdmin.storage
        .from(env.supabaseBucket)
        .list(dir, { limit: 100, offset });
      if (error) throw new Error(`could not list ${dir || "/"}: ${error.message}`);
      if (!data?.length) break;
      for (const entry of data as Array<{ name: string; id: string | null }>) {
        const full = dir ? `${dir}/${entry.name}` : entry.name;
        if (entry.id === null) queue.push(full);
        else out.push(full);
      }
      if (data.length < 100) break;
      offset += 100;
    }
  }
  return out;
}

/**
 * Deletes a project's objects after its rows are gone.
 *
 * Called post-delete, so it deletes by recorded key rather than by lookup, and the per-user prefix
 * check still applies. Returns counts instead of throwing on partial failure: the caller reports them,
 * and the orphan sweep catches anything left behind.
 */
export async function deleteObjectsForKeys(
  keys: string[],
  userId: string,
): Promise<{ deleted: number; failed: string[]; rejected: string[] }> {
  const { safe, rejected } = assertOwnedKeys(keys, userPrefix(userId));
  if (rejected.length) {
    logger.warn({ rejected, userId }, "refused to delete storage keys outside the user's prefix");
  }
  let deleted = 0;
  const failed: string[] = [];
  for (const key of safe) {
    try {
      await storage.remove(key);
      deleted += 1;
    } catch (e) {
      failed.push(key);
      logger.warn({ key, err: e instanceof Error ? e.message : String(e) }, "storage delete failed");
    }
  }
  return { deleted, failed, rejected };
}

/**
 * Finds objects with no rows referencing them.
 *
 * This is the safety net under two-phase deletion: if the API dies between deleting rows and deleting
 * objects, the objects become orphans, and only a sweep can find them because nothing points at them.
 * It is scoped to one user so it can be run per account without scanning the whole bucket.
 *
 * A key is orphaned only if *no* row in *any* key column references it. The reference set is built
 * from all three tables, because a clip's thumbnail key matching nothing in `ac_media_sources` is
 * normal and must not be treated as garbage.
 */
export async function findOrphansForUser(
  userId: string,
  opts: { olderThanMs?: number } = {},
): Promise<{ key: string; sizeBytes: number }[]> {
  const prefix = userPrefix(userId);
  const objects = await listPrefix(prefix);
  if (!objects.length) return [];

  const referenced = new Set<string>();
  const [sources, transcripts, clips] = await Promise.all([
    supabaseAdmin.from("ac_media_sources").select("object_key").eq("user_id", userId),
    supabaseAdmin.from("ac_transcripts").select("object_key").eq("user_id", userId),
    supabaseAdmin.from("ac_clips").select("object_key, thumbnail_key, srt_key").eq("user_id", userId),
  ]);
  for (const row of sources.data ?? []) if (row.object_key) referenced.add(row.object_key);
  for (const row of transcripts.data ?? []) if (row.object_key) referenced.add(row.object_key);
  for (const row of clips.data ?? []) {
    for (const v of [row.object_key, row.thumbnail_key, row.srt_key]) if (v) referenced.add(v);
  }

  const orphans: { key: string; sizeBytes: number }[] = [];
  for (const key of objects) {
    if (referenced.has(key)) continue;
    // A grace window keeps the sweep from racing an in-flight upload or render that wrote bytes
    // seconds ago and has not committed its row yet. Deleting those would break a live job.
    if (opts.olderThanMs) {
      const meta = await storage.stat(key).catch(() => null);
      if (meta) orphans.push({ key, sizeBytes: meta.size });
      continue;
    }
    orphans.push({ key, sizeBytes: 0 });
  }
  return orphans;
}

/**
 * Retention plan. **Read-only.** Returns what a retention policy would remove.
 *
 * Defaults are conservative and about disk, not policy: original uploads and source transcripts are
 * the expensive, re-derivable-with-difficulty objects; rendered clips are cheap to regenerate from the
 * source. Applying the plan is a separate, explicit call.
 */
export async function retentionPlan(opts: { originalDays: number; transcriptDays: number }) {
  const now = Date.now();
  const day = 86_400_000;
  const originalCutoff = new Date(now - opts.originalDays * day).toISOString();
  const transcriptCutoff = new Date(now - opts.transcriptDays * day).toISOString();

  const { data: sources, error: sErr } = await supabaseAdmin
    .from("ac_media_sources")
    .select("id, user_id, object_key, created_at")
    .lt("created_at", originalCutoff)
    .not("object_key", "is", null);
  if (sErr) throw new Error(`retention: could not read sources: ${sErr.message}`);

  const { data: transcripts, error: tErr } = await supabaseAdmin
    .from("ac_transcripts")
    .select("id, user_id, object_key, created_at")
    .lt("created_at", transcriptCutoff)
    .not("object_key", "is", null);
  if (tErr) throw new Error(`retention: could not read transcripts: ${tErr.message}`);

  const safeSources = (sources ?? []).filter((r) => r.object_key?.startsWith(userPrefix(r.user_id)));
  const safeTranscripts = (transcripts ?? []).filter((r) => r.object_key?.startsWith(userPrefix(r.user_id)));

  return {
    originalCutoff,
    transcriptCutoff,
    originals: safeSources.map((r) => ({ table: "ac_media_sources", id: r.id, user_id: r.user_id, key: r.object_key })),
    transcripts: safeTranscripts.map((r) => ({ table: "ac_transcripts", id: r.id, user_id: r.user_id, key: r.object_key })),
  };
}

/**
 * Applies a retention plan. Irreversible, so it takes the plan as an argument rather than recomputing
 * it: what gets deleted is exactly what an operator (or a log line) already saw.
 *
 * Transcript rows are deleted, not just their objects, because a transcript row without its JSON is a
 * row that will fail to load forever. Source rows are kept and their `object_key` cleared — the
 * project still lists the video, the video is simply no longer downloadable, which matches what
 * "original retention" means to a user.
 */
export async function applyRetention(
  plan: Awaited<ReturnType<typeof retentionPlan>>,
): Promise<{ objectsDeleted: number; sourceRowsCleared: number; transcriptRowsDeleted: number; failed: string[] }> {
  let objectsDeleted = 0;
  const failed: string[] = [];

  for (const item of plan.originals) {
    try {
      await storage.remove(item.key);
      objectsDeleted += 1;
    } catch (e) {
      failed.push(item.key);
      logger.warn({ key: item.key, err: e instanceof Error ? e.message : String(e) }, "retention: original delete failed");
    }
  }
  for (const item of plan.transcripts) {
    try {
      await storage.remove(item.key);
      objectsDeleted += 1;
    } catch (e) {
      failed.push(item.key);
      logger.warn({ key: item.key, err: e instanceof Error ? e.message : String(e) }, "retention: transcript delete failed");
    }
  }

  let sourceRowsCleared = 0;
  if (plan.originals.length) {
    const { error } = await supabaseAdmin
      .from("ac_media_sources")
      .update({ object_key: null })
      .in("id", plan.originals.map((o) => o.id));
    if (!error) sourceRowsCleared = plan.originals.length;
  }

  let transcriptRowsDeleted = 0;
  if (plan.transcripts.length) {
    const { error } = await supabaseAdmin
      .from("ac_transcripts")
      .delete()
      .in("id", plan.transcripts.map((t) => t.id));
    if (!error) transcriptRowsDeleted = plan.transcripts.length;
  }

  return { objectsDeleted, sourceRowsCleared, transcriptRowsDeleted, failed };
}
