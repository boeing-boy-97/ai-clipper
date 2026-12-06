export type ClipSettings = {
  clip_count: number;
  min_duration: number;
  max_duration: number;
  aspect_ratio: "9:16" | "1:1" | "16:9";
  captions: boolean;
  caption_style: "clean" | "bold_keyword" | "minimal" | "large_social";
  language: string;
  content_type: "podcast" | "interview" | "tutorial" | "education" | "commentary";
  keywords?: string[];
};

export const DEFAULTS: ClipSettings = {
  clip_count: 5, min_duration: 30, max_duration: 60, aspect_ratio: "9:16",
  captions: true, caption_style: "bold_keyword", language: "auto",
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
};
