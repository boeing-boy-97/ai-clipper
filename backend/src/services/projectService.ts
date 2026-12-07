import { mapSupabaseErrorToHttp, supabaseAdmin } from "../config/supabase.js";
import { notFound } from "../utils/errors.js";
import { DEFAULT_SETTINGS, type ClipSettings } from "../types/index.js";
import { collectProjectKeys, deleteObjectsForKeys } from "./storageCleanupService.js";
import { logger } from "../utils/logger.js";

export async function assertProjectOwner(projectId: string, userId: string) {
  const { data, error } = await supabaseAdmin
    .from("ac_projects")
    .select("*")
    .eq("id", projectId)
    .maybeSingle();
  if (error) throw mapSupabaseErrorToHttp(error, "projects.assertOwner");
  if (!data) throw notFound("Project not found");
  /**
   * `not_found`, not `forbidden`, when the row belongs to someone else.
   *
   * The distinction is itself a disclosure: 403 says "this id exists", 404 says nothing. Combined
   * with pagination-free UUIDs that is a slow enumeration oracle for how much data the platform
   * holds and when new projects appear. The automation service already answered `not_found`; this
   * makes the whole API consistent.
   */
  if (data.user_id !== userId) throw notFound("Project not found");
  return data;
}

export async function createProject(userId: string, input: {
  name: string;
  youtube_url?: string | null;
  settings?: Partial<ClipSettings>;
}) {
  const settings = { ...DEFAULT_SETTINGS, ...(input.settings ?? {}) };
  const { data, error } = await supabaseAdmin
    .from("ac_projects")
    .insert({ user_id: userId, name: input.name.trim(), settings, youtube_url: input.youtube_url ?? null })
    .select("*")
    .single();
  if (error) throw mapSupabaseErrorToHttp(error, "projects.create");
  return data;
}

export async function listProjects(userId: string) {
  const { data, error } = await supabaseAdmin
    .from("ac_projects")
    .select("*, ac_clips(count), ac_jobs(status, stage, progress, updated_at)")
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(100);
  if (error) throw mapSupabaseErrorToHttp(error, "projects.list");
  return data ?? [];
}

export async function getProjectDetail(projectId: string, userId: string) {
  const project = await assertProjectOwner(projectId, userId);
  const [{ data: sources }, { data: jobs }, { data: clips }] = await Promise.all([
    supabaseAdmin.from("ac_media_sources").select("*").eq("project_id", projectId).order("created_at"),
    supabaseAdmin.from("ac_jobs").select("*").eq("project_id", projectId).order("created_at", { ascending: false }).limit(5),
    supabaseAdmin.from("ac_clips").select("*").eq("project_id", projectId).order("created_at"),
  ]);
  return { project, sources: sources ?? [], jobs: jobs ?? [], clips: clips ?? [] };
}

export async function deleteProject(projectId: string, userId: string) {
  await assertProjectOwner(projectId, userId);

  /**
   * Two-phase delete: collect storage keys first, then delete rows, then delete objects.
   *
   * Order matters and is not interchangeable. Rows cascade, and when they do the `object_key` values
   * that pointed at the bucket vanish with them, leaving objects nothing can ever find again. So the
   * keys are read before the delete. Objects are removed *after* the rows so that a crash in between
   * leaves recoverable bytes rather than rows whose media is already gone; `findOrphansForUser()`
   * sweeps that case.
   *
   * A failure to collect keys must not block the delete — a user asking to delete their project has
   * to be able to delete it — but it is logged, because it means this delete may leak objects.
   */
  let keys: string[] = [];
  try {
    keys = await collectProjectKeys(projectId, userId);
  } catch (e) {
    logger.warn({ projectId, err: e instanceof Error ? e.message : String(e) }, "could not collect storage keys before delete");
  }

  const { error } = await supabaseAdmin.from("ac_projects").delete().eq("id", projectId).eq("user_id", userId);
  if (error) throw mapSupabaseErrorToHttp(error, "projects.delete");

  if (keys.length) {
    const result = await deleteObjectsForKeys(keys, userId).catch((e) => {
      logger.warn({ projectId, err: e instanceof Error ? e.message : String(e) }, "storage delete failed after project delete");
      return { deleted: 0, failed: keys, rejected: [] as string[] };
    });
    logger.info({ projectId, keys: keys.length, deleted: result.deleted, failed: result.failed.length }, "project storage cleaned");
  }
}
