export type ClipSettings = {
  clip_count: number;
  min_duration: number;
  max_duration: number;
  aspect_ratio: "9:16" | "1:1" | "16:9";
  captions: boolean;
  caption_style:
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
  layout_mode?: "crop" | "blur_bg" | "split" | "screencast" | "panel" | "fit" | "auto";
  speaker_corner?: "auto" | "bottom_right" | "bottom_left" | "top_right" | "top_left" | "center";
  auto_reframe?: boolean;
  hook_overlay?: boolean;
  punch_in?: boolean;
  punch_in_zoom?: number;
  color_grade?: "none" | "vibrant" | "cinema" | "warm" | "crisp" | "bw";
  fade_edges?: boolean;
  source_subtitle_trim?: number;
  audio_normalize?: boolean;
  target_lufs?: number;
  watermark_text?: string;
  watermark_position?: "top_left" | "top_right" | "bottom_left" | "bottom_right";
  source_start?: number | null;
  source_end?: number | null;
  language: string;
  content_type: "podcast" | "interview" | "tutorial" | "education" | "commentary";
  keywords?: string[];
};

export const DEFAULT_SETTINGS: ClipSettings = {
  clip_count: 5,
  min_duration: 30,
  max_duration: 60,
  aspect_ratio: "9:16",
  captions: true,
  caption_style: "bold_keyword",
  language: "auto",
  content_type: "podcast",
  keywords: [],
};
