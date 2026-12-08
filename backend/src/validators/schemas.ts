import { z } from "zod";
import { limits } from "../config/env.js";

export const CAPTION_STYLES = [
  "clean",
  "bold_keyword",
  "minimal",
  "large_social",
  "word_pop",
  "hormozi",
  "pill",
  "one_word",
  "lime",
  "cinema_serif",
  "cine",
] as const;

export const LAYOUT_MODES = ["crop", "blur_bg", "split", "screencast", "panel", "fit", "auto"] as const;
export const SPEAKER_CORNERS = ["auto", "bottom_right", "bottom_left", "top_right", "top_left", "center"] as const;
export const COLOR_GRADES = ["none", "vibrant", "cinema", "warm", "crisp", "bw"] as const;
export const WATERMARK_POSITIONS = ["top_left", "top_right", "bottom_left", "bottom_right"] as const;
export const EDIT_EFFECT_TYPES = [
  "zoom_in",
  "zoom_pulse",
  "punch_in",
  "color_pop",
  "bw_moment",
  "flash",
  "vignette",
] as const;

const editEffectSchema = z
  .object({
    type: z.enum(EDIT_EFFECT_TYPES),
    start: z.number().min(0),
    end: z.number().min(0.25),
    strength: z.number().min(0.01).max(1.0).optional(),
  })
  .refine((e) => e.end > e.start, { message: "effect end must be after start" });

const editSegmentSchema = z
  .object({
    start: z.number().min(0),
    end: z.number().min(0.5),
  })
  .refine((seg) => seg.end > seg.start, { message: "segment end must be after start" });

const settingsObject = z.object({
  clip_count: z.number().int().min(1).max(limits.clipsPerJob).default(5),
  min_duration: z.number().min(limits.minClipSeconds).max(limits.maxClipSeconds).default(30),
  max_duration: z.number().min(limits.minClipSeconds).max(limits.maxClipSeconds).default(60),
  aspect_ratio: z.enum(["9:16", "1:1", "16:9"]).default("9:16"),
  captions: z.boolean().default(true),
  caption_style: z.enum(CAPTION_STYLES).default("bold_keyword"),
  layout_mode: z.enum(LAYOUT_MODES).default("crop"),
  speaker_corner: z.enum(SPEAKER_CORNERS).default("bottom_right"),
  auto_reframe: z.boolean().default(false),
  hook_overlay: z.boolean().default(false),
  punch_in: z.boolean().default(false),
  punch_in_zoom: z.number().min(1.03).max(1.22).default(1.12),
  color_grade: z.enum(COLOR_GRADES).default("none"),
  fade_edges: z.boolean().default(false),
  source_subtitle_trim: z.number().min(0).max(0.25).default(0),
  audio_normalize: z.boolean().default(true),
  target_lufs: z.number().min(-24).max(-10).default(-16),
  watermark_text: z.string().max(48).optional(),
  watermark_position: z.enum(WATERMARK_POSITIONS).default("top_right"),
  remove_silences: z.boolean().default(false),
  silence_threshold_db: z.number().min(-60).max(-15).default(-35),
  min_silence_duration: z.number().min(0.25).max(3.0).default(0.65),
  source_start: z.number().min(0).nullable().optional(),
  source_end: z.number().min(1).nullable().optional(),
  language: z.string().min(1).default("auto"),
  content_type: z
    .enum(["podcast", "interview", "tutorial", "education", "commentary"])
    .default("podcast"),
  keywords: z.array(z.string().min(1).max(60)).max(20).default([]),
});

export const settingsSchema = settingsObject.refine((s) => s.max_duration > s.min_duration, {
  message: "max_duration must be greater than min_duration",
  path: ["max_duration"],
});

/** Partial settings for PATCH-style updates. */
export const settingsPatchSchema = settingsObject.partial();

export const createProjectSchema = z.object({
  name: z.string().trim().min(1).max(120),
  youtube_url: z.string().url().optional().nullable(),
  settings: settingsPatchSchema.optional(),
});

export const validateYoutubeSchema = z.object({ url: z.string().min(5).max(2048) });

export const uploadUrlSchema = z.object({
  project_id: z.string().uuid(),
  filename: z.string().min(1).max(255),
  content_type: z.string().min(3).max(100),
  size_bytes: z.number().int().positive(),
});

export const completeUploadSchema = z.object({
  project_id: z.string().uuid(),
  source_id: z.string().uuid(),
});

export const youtubeSourceSchema = z.object({
  project_id: z.string().uuid(),
  url: z.string().min(5).max(2048),
});

export const driveSourceSchema = z.object({
  project_id: z.string().uuid(),
  url: z.string().min(5).max(2048),
});

export const processSchema = z.object({
  source_id: z.string().uuid(),
  settings: settingsPatchSchema.optional(),
  idempotency_key: z.string().min(1).max(120).optional(),
});

const renderStyleFields = {
  aspect_ratio: z.enum(["9:16", "1:1", "16:9"]).optional(),
  caption_style: z.enum(CAPTION_STYLES).optional(),
  /** Caption & layout styling applied by the FFmpeg worker (see render_options). */
  caption_font: z
    .enum(["Inter", "DejaVu Sans", "DejaVu Serif", "Noto Serif", "Roboto", "Montserrat", "Anton", "System"])
    .optional(),
  caption_size: z.number().int().min(28).max(120).optional(),
  caption_color: z.string().regex(/^#[0-9a-fA-F]{6}$/, "Use #RRGGBB").optional(),
  caption_background: z.boolean().optional(),
  keyword_highlight_color: z.string().regex(/^#[0-9a-fA-F]{6}$/, "Use #RRGGBB").optional(),
  caption_position: z.enum(["bottom", "middle", "top", "seam"]).optional(),
  crop_bias: z.number().min(0).max(1).optional(),
  layout_mode: z.enum(LAYOUT_MODES).optional(),
  speaker_corner: z.enum(SPEAKER_CORNERS).optional(),
  auto_reframe: z.boolean().optional(),
  hook_text: z.string().max(120).optional(),
  hook_duration: z.number().min(1).max(10).optional(),
  edit_segments: z.array(editSegmentSchema).max(12).optional(),
  punch_in: z.boolean().optional(),
  punch_in_zoom: z.number().min(1.03).max(1.22).optional(),
  color_grade: z.enum(COLOR_GRADES).optional(),
  fade_edges: z.boolean().optional(),
  source_subtitle_trim: z.number().min(0).max(0.25).optional(),
  audio_normalize: z.boolean().optional(),
  target_lufs: z.number().min(-24).max(-10).optional(),
  watermark_text: z.string().max(48).optional(),
  watermark_position: z.enum(WATERMARK_POSITIONS).optional(),
  remove_silences: z.boolean().optional(),
  silence_threshold_db: z.number().min(-60).max(-15).optional(),
  min_silence_duration: z.number().min(0.25).max(3.0).optional(),
  edit_effects: z.array(editEffectSchema).max(8).optional(),
};

export const clipPatchSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  caption_text: z.string().max(5000).optional(),
  start_seconds: z.number().min(0).optional(),
  end_seconds: z.number().min(0).optional(),
  ...renderStyleFields,
});

export const renderSchema = z.object({
  start_seconds: z.number().min(0).optional(),
  end_seconds: z.number().min(0).optional(),
  caption_text: z.string().max(5000).optional(),
  ...renderStyleFields,
}).refine((r) => r.start_seconds === undefined || r.end_seconds === undefined || r.end_seconds > r.start_seconds, {
  message: "end_seconds must be greater than start_seconds",
  path: ["end_seconds"],
});
