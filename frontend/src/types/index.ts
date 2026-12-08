export type CaptionStyle =
  | "clean"
  | "bold_keyword"
  | "minimal"
  | "large_social"
  | "word_pop"
  | "hormozi"
  | "pill"
  | "one_word"
  | "lime"
  | "cinema_serif"
  | "cine";

export type LayoutMode = "crop" | "blur_bg" | "split" | "screencast" | "panel" | "fit" | "auto";
export type SpeakerCorner = "auto" | "bottom_right" | "bottom_left" | "top_right" | "top_left" | "center";
export type ColorGrade = "none" | "vibrant" | "cinema" | "warm" | "crisp" | "bw";
export type WatermarkPosition = "top_left" | "top_right" | "bottom_left" | "bottom_right";

export type EditSegment = {
  start: number;
  end: number;
};

export type TranscriptWord = {
  word: string;
  start: number;
  end: number;
};

export type TranscriptSegment = {
  idx: number;
  start_seconds: number;
  end_seconds: number;
  text: string;
  words?: TranscriptWord[] | null;
};

export type ClipPendingStyle = {
  caption_font?: string;
  caption_size?: number;
  caption_color?: string;
  caption_background?: boolean;
  keyword_highlight_color?: string;
  caption_position?: "bottom" | "middle" | "top" | "seam";
  crop_bias?: number;
  layout_mode?: LayoutMode;
  speaker_corner?: SpeakerCorner;
  auto_reframe?: boolean;
  hook_text?: string;
  hook_duration?: number;
  edit_segments?: EditSegment[];
  punch_in?: boolean;
  punch_in_zoom?: number;
  color_grade?: ColorGrade;
  fade_edges?: boolean;
  source_subtitle_trim?: number;
  audio_normalize?: boolean;
  target_lufs?: number;
  watermark_text?: string;
  watermark_position?: WatermarkPosition;
  remove_silences?: boolean;
  silence_threshold_db?: number;
  min_silence_duration?: number;
};

export type ClipSettings = {
  clip_count: number;
  min_duration: number;
  max_duration: number;
  aspect_ratio: "9:16" | "1:1" | "16:9";
  captions: boolean;
  caption_style: CaptionStyle;
  layout_mode?: LayoutMode;
  speaker_corner?: SpeakerCorner;
  auto_reframe?: boolean;
  hook_overlay?: boolean;
  punch_in?: boolean;
  punch_in_zoom?: number;
  color_grade?: ColorGrade;
  fade_edges?: boolean;
  source_subtitle_trim?: number;
  audio_normalize?: boolean;
  watermark_text?: string;
  watermark_position?: WatermarkPosition;
  remove_silences?: boolean;
  source_start?: number | null;
  source_end?: number | null;
  language: string;
  content_type: "podcast" | "interview" | "tutorial" | "education" | "commentary";
  keywords?: string[];
};

export const DEFAULTS: ClipSettings = {
  clip_count: 5, min_duration: 30, max_duration: 60, aspect_ratio: "9:16",
  captions: true, caption_style: "bold_keyword", layout_mode: "crop",
  speaker_corner: "bottom_right", auto_reframe: false, hook_overlay: false,
  punch_in: false, punch_in_zoom: 1.12, color_grade: "none", fade_edges: false,
  source_subtitle_trim: 0, audio_normalize: true, language: "auto",
  content_type: "podcast", keywords: [],
};

export type Project = {
  id: string; name: string; status: string;
  youtube_url?: string | null; youtube_video_id?: string | null;
  youtube_title?: string | null; youtube_channel?: string | null;
  youtube_thumbnail?: string | null; youtube_duration?: number | null;
  settings: ClipSettings; created_at: string;
};

export type Source = {
  id: string; project_id: string; provider: string; import_status: string;
  authorization_status: string; duration_seconds?: number | null; object_key?: string | null;
  original_filename?: string | null; error_message?: string | null;
};

export type Job = {
  id: string; project_id: string; status: string; stage: string; progress: number;
  message?: string | null; error_code?: string | null; error_message?: string | null;
  clips?: { id: string; title: string; status: string }[];
  completed_clips?: number;
  created_at?: string;
};

export type Clip = {
  id: string; project_id: string; title: string; caption_text?: string | null;
  start_seconds: number; end_seconds: number; duration_seconds: number;
  aspect_ratio: string; caption_style: string; status: string;
  score?: number | null; preview_url?: string | null; thumbnail_url?: string | null;
  srt_key?: string | null; version?: number;
  pending_style?: ClipPendingStyle | null;
  source_duration_seconds?: number | null;
  segments?: TranscriptSegment[];
};
