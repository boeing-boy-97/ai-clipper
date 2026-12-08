import { supabaseAdmin } from "../config/supabase.js";
import { storage } from "./storageService.js";
import { notFound, forbidden, serverError, badRequest } from "../utils/errors.js";

/** Keys that only affect rendering; they live in `pending_style` / render job overrides, not columns on ac_clips. */
const STYLE_KEYS = [
  "caption_font", "caption_size", "caption_color", "caption_background",
  "keyword_highlight_color", "caption_position", "crop_bias",
  "layout_mode", "speaker_corner", "auto_reframe", "hook_text", "hook_duration", "edit_segments",
  "punch_in", "punch_in_zoom", "color_grade", "fade_edges", "source_subtitle_trim",
  "audio_normalize", "target_lufs", "watermark_text", "watermark_position",
  "remove_silences", "silence_threshold_db", "min_silence_duration", "edit_effects",
] as const;

export function splitStyleFields(patch: Record<string, unknown>) {
  const styleFields: Record<string, unknown> = {};
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if ((STYLE_KEYS as readonly string[]).includes(key)) styleFields[key] = value;
    else rest[key] = value;
  }
  return { styleFields, ...rest };
}

async function assertClipOwner(clipId: string, userId: string) {
  const { data, error } = await supabaseAdmin.from("ac_clips").select("*").eq("id", clipId).maybeSingle();
  if (error) throw serverError(error.message);
  if (!data) throw notFound("Clip not found");
  // Same reasoning as assertProjectOwner: do not confirm that another tenant's id exists.
  if (data.user_id !== userId) throw notFound("Clip not found");
  return data;
}

export async function listClips(projectId: string, userId: string) {
  const { data, error } = await supabaseAdmin
    .from("ac_clips").select("*").eq("project_id", projectId).eq("user_id", userId)
    .order("score", { ascending: false });
  if (error) throw serverError(error.message);
  return Promise.all(
    (data ?? []).map(async (c) => ({
      ...c,
      preview_url: c.status === "completed" && c.object_key ? await storage.createDownloadUrl(c.object_key) : null,
      thumbnail_url: c.thumbnail_key ? await storage.createDownloadUrl(c.thumbnail_key) : null,
    })),
  );
}

export async function listUserClips(
  userId: string,
  filters?: { projectId?: string; status?: string; limit?: number },
) {
  let query = supabaseAdmin
    .from("ac_clips")
    .select("*")
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(Math.max(1, Math.min(100, filters?.limit ?? 50)));
  if (filters?.projectId) query = query.eq("project_id", filters.projectId);
  if (filters?.status) query = query.eq("status", filters.status);
  const { data, error } = await query;
  if (error) throw serverError(error.message);
  return Promise.all(
    (data ?? []).map(async (c) => ({
      ...c,
      preview_url: c.status === "completed" && c.object_key ? await storage.createDownloadUrl(c.object_key) : null,
      thumbnail_url: c.thumbnail_key ? await storage.createDownloadUrl(c.thumbnail_key) : null,
    })),
  );
}

export async function getClip(clipId: string, userId: string) {
  const clip = await assertClipOwner(clipId, userId);

  /**
   * Segments must be scoped to *this* clip's transcript.
   *
   * The previous version filtered only by time range, which meant every tenant's words
   * that happened to fall inside those seconds were returned — a cross-tenant transcript
   * leak via any clip id. Ownership of the clip proves nothing about the transcript, so we
   * resolve the clip's own transcript first and fail closed if it is unknown.
   */
  const { data: transcript } = await supabaseAdmin
    .from("ac_transcripts").select("id")
    .eq("project_id", clip.project_id).eq("user_id", userId)
    .order("created_at", { ascending: false }).limit(1).maybeSingle();

  const { data: sourceRow } = await supabaseAdmin
    .from("ac_media_sources").select("duration_seconds")
    .eq("project_id", clip.project_id).eq("user_id", userId)
    .order("created_at", { ascending: false }).limit(1).maybeSingle();

  // Include +/- 30s surrounding transcript context so users can expand clip trim points using real words.
  const padStart = Math.max(0, Number(clip.start_seconds ?? 0) - 30);
  const padEnd = Number(clip.end_seconds ?? 0) + 30;
  const segments = transcript
    ? (await supabaseAdmin
        .from("ac_transcript_segments").select("start_seconds, end_seconds, text, words, idx")
        .eq("transcript_id", transcript.id)
        .gte("end_seconds", padStart).lte("start_seconds", padEnd)
        .order("idx")
        .limit(400)).data
    : [];

  return {
    ...clip,
    source_duration_seconds: sourceRow?.duration_seconds ?? null,
    preview_url: clip.object_key ? await storage.createDownloadUrl(clip.object_key) : null,
    thumbnail_url: clip.thumbnail_key ? await storage.createDownloadUrl(clip.thumbnail_key) : null,
    segments: segments ?? [],
  };
}

export async function updateClip(clipId: string, userId: string, patch: Record<string, unknown>) {
  const clip = await assertClipOwner(clipId, userId);
  if (patch.start_seconds !== undefined && patch.end_seconds !== undefined) {
    if (Number(patch.end_seconds) <= Number(patch.start_seconds)) throw badRequest("end_seconds must be after start_seconds");
  }
  // Style-only overrides (font, size, colour, crop bias…) are render inputs, not columns:
  // persisting an unknown key would make PostgREST reject the whole update.
  const { styleFields, ...columns } = splitStyleFields(patch);
  const pending: Record<string, unknown> = { ...columns };
  if (Object.keys(styleFields).length) {
    const existingStyle =
      clip.pending_style && typeof clip.pending_style === "object"
        ? (clip.pending_style as Record<string, unknown>)
        : {};
    pending.pending_style = { ...existingStyle, ...styleFields };
  }
  if (!Object.keys(pending).length) return clip;
  const { data, error } = await supabaseAdmin
    .from("ac_clips").update({ ...pending, updated_at: new Date().toISOString() })
    .eq("id", clipId).eq("user_id", userId).select("*").single();
  if (error) throw serverError(error.message);
  return data ?? clip;
}

export async function getDownloadUrl(clipId: string, userId: string) {
  const clip = await assertClipOwner(clipId, userId);
  if (!clip.object_key || clip.status !== "completed") throw badRequest("Clip is not ready yet");
  const name = `${(clip.title ?? "clip").replace(/[^a-z0-9-_ ]/gi, "").slice(0, 60) || "clip"}.mp4`;
  return { url: await storage.createDownloadUrl(clip.object_key, name), filename: name, expires_in: 1800 };
}

export async function deleteClip(clipId: string, userId: string) {
  const clip = await assertClipOwner(clipId, userId);
  for (const key of [clip.object_key, clip.thumbnail_key, clip.srt_key].filter(Boolean)) {
    try { await storage.remove(key as string); } catch { /* object may already be gone */ }
  }
  const { error } = await supabaseAdmin.from("ac_clips").delete().eq("id", clipId).eq("user_id", userId);
  if (error) throw serverError(error.message);
}
