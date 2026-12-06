import type { PublishingAdapter } from "./base.js";
import { youtubeAdapter } from "./youtube.js";
import { instagramAdapter } from "./instagram.js";

/**
 * Adapter registry. Adding TikTok/Facebook later means adding one file and one
 * registry entry — the pipeline, scheduling and QC code never changes.
 */
export const adapters: Record<string, PublishingAdapter> = {
  youtube: youtubeAdapter,
  instagram: instagramAdapter,
};

export function getAdapter(platform: string): PublishingAdapter {
  const a = adapters[platform];
  if (!a) throw new Error(`No publishing adapter for platform "${platform}"`);
  return a;
}

export const supportedPlatforms = Object.keys(adapters);
