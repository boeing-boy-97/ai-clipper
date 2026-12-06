import { supabaseAdmin } from "../config/supabase.js";
import { storage } from "./storageService.js";
import { notFound, forbidden, serverError, badRequest } from "../utils/errors.js";

/** Keys that only affect rendering; they live on the render job, not on ac_clips. */
const STYLE_KEYS = [
  "caption_font", "caption_size", "caption_color", "caption_background",
  "keyword_highlight_color", "caption_position", "crop_bias",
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
  if (data.user_id !== userId) throw forbidden();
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

export async function getClip(clipId: string, userId: string) {
  const clip = await assertClipOwner(clipId, userId);
  const { data: segments } = await supabaseAdmin
    .from("ac_transcript_segments").select("start_seconds, end_seconds, text, idx")
    .gte("end_seconds", clip.start_seconds).lte("start_seconds", clip.end_seconds);
  return {
    ...clip,
    preview_url: clip.object_key ? await storage.createDownloadUrl(clip.object_key) : null,
    thumbnail_url: clip.thumbnail_key ? await storage.createDownloadUrl(clip.thumbnail_key) : null,
    segments: (segments ?? []).sort((a, b) => a.idx - b.idx),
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
    pending.pending_style = styleFields;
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
