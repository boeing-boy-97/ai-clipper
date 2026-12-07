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
    | "one_word";
  layout_mode?: "crop" | "blur_bg" | "split" | "fit" | "auto";
  auto_reframe?: boolean;
  hook_overlay?: boolean;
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
