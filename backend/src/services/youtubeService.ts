import { env } from "../config/env.js";
import { badRequest } from "../utils/errors.js";

const YT_ID = /^[A-Za-z0-9_-]{11}$/;

const NON_VIDEO_SEGMENTS: Record<string, string> = {
  results: "a search results page, not a single video",
  playlist: "a playlist, not a video — open one video inside it and paste that link",
  hashtag: "a hashtag page, not a video — open one video and paste that link",
  channel: "a channel page, not a single video",
  c: "a channel page, not a single video",
  user: "a channel page, not a single video",
  feed: "a YouTube feed page with no single video",
  gaming: "a YouTube category page, not a video",
  podcasts: "a YouTube podcasts hub page, not a video",
  playables: "a YouTube playables page, not a video",
};

/**
 * Returns a specific human-readable reason when a YouTube URL points to a non-video
 * page (channel, playlist, search results, @handle, hashtag, feed), or `null` otherwise.
 * Inspired by OpenShorts `yt_clients.youtube_non_video_reason`.
 */
export function youtubeNonVideoReason(input: string): string | null {
  const raw = (input ?? "").trim();
  if (!raw || YT_ID.test(raw)) return null;
  let u: URL;
  try {
    u = new URL(raw.startsWith("http") ? raw : `https://${raw}`);
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^www\.|^m\./, "").toLowerCase();
  if (host === "youtu.be") {
    return u.pathname.replace(/^\/+|\/+$/g, "") ? null : "a youtu.be link without a video ID";
  }
  if (!["youtube.com", "youtube-nocookie.com", "music.youtube.com"].includes(host)) {
    return null;
  }
  const segs = u.pathname.split("/").filter(Boolean);
  if (segs.length === 0) return "the YouTube homepage, not a video link";
  const first = segs[0].toLowerCase();
  if (first === "watch" || first === "watch_popup") {
    return u.searchParams.get("v") ? null : "a watch page missing a video ID (?v=...)";
  }
  if (["shorts", "embed", "live", "v", "e", "clip"].includes(first)) {
    return segs.length > 1 ? null : `a /${first} link without a video ID`;
  }
  if (first.startsWith("@")) return "a YouTube channel handle, not a single video";
  if (first in NON_VIDEO_SEGMENTS) return NON_VIDEO_SEGMENTS[first];
  return "a YouTube page that is not a single video — open a specific video and paste its link";
}

/** Accepts watch URLs, youtu.be, shorts, embed, live and naked IDs. Returns the 11-char ID or null. */
export function extractYoutubeId(input: string): string | null {
  const raw = input.trim();
  if (YT_ID.test(raw)) return raw;
  let u: URL;
  try {
    u = new URL(raw.startsWith("http") ? raw : `https://${raw}`);
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^www\.|^m\./, "").toLowerCase();
  const allowed = ["youtube.com", "youtu.be", "youtube-nocookie.com", "music.youtube.com"];
  if (!allowed.includes(host)) return null;

  if (host === "youtu.be") return YT_ID.test(u.pathname.slice(1)) ? u.pathname.slice(1) : null;
  const v = u.searchParams.get("v");
  if (v && YT_ID.test(v)) return v;
  const m = u.pathname.match(/^\/(shorts|embed|live|v)\/([A-Za-z0-9_-]{11})/);
  if (m) return m[2];
  return null;
}

export type YoutubeMeta = {
  video_id: string;
  url: string;
  title: string;
  channel: string;
  thumbnail: string;
  duration_seconds: number | null;
  embed_url: string;
  source: "api" | "oembed" | "fallback";
};

function parseIso8601Duration(d: string): number | null {
  const m = d.match(/^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/);
  if (!m) return null;
  const [, dd, hh, mm, ss] = m;
  return Number(dd ?? 0) * 86400 + Number(hh ?? 0) * 3600 + Number(mm ?? 0) * 60 + Number(ss ?? 0);
}

/** Metadata only. This never grants permission to download the underlying media. */
export async function fetchYoutubeMetadata(url: string): Promise<YoutubeMeta> {
  const id = extractYoutubeId(url);
  if (!id) throw badRequest("That does not look like a YouTube video URL");
  const canonical = `https://www.youtube.com/watch?v=${id}`;
  const base: YoutubeMeta = {
    video_id: id,
    url: canonical,
    title: `YouTube video ${id}`,
    channel: "",
    thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
    duration_seconds: null,
    embed_url: `https://www.youtube-nocookie.com/embed/${id}`,
    source: "fallback",
  };

  if (env.youtubeApiKey) {
    try {
      const r = await fetch(
        `https://www.googleapis.com/youtube/v3/videos?part=snippet,contentDetails&id=${id}&key=${env.youtubeApiKey}`,
      );
      const j = (await r.json()) as {
        items?: {
          snippet: { title: string; channelTitle: string; thumbnails?: Record<string, { url: string }> };
          contentDetails: { duration: string };
        }[];
      };
      const it = j.items?.[0];
      if (it) {
        return {
          ...base,
          title: it.snippet.title,
          channel: it.snippet.channelTitle,
          thumbnail: it.snippet.thumbnails?.maxres?.url ?? it.snippet.thumbnails?.high?.url ?? base.thumbnail,
          duration_seconds: parseIso8601Duration(it.contentDetails.duration),
          source: "api",
        };
      }
    } catch {
      /* fall through to oEmbed */
    }
  }

  try {
    const r = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(canonical)}&format=json`);
    if (r.ok) {
      const j = (await r.json()) as { title?: string; author_name?: string; thumbnail_url?: string };
      return {
        ...base,
        title: j.title ?? base.title,
        channel: j.author_name ?? "",
        thumbnail: j.thumbnail_url ?? base.thumbnail,
        source: "oembed",
      };
    }
  } catch {
    /* keep fallback */
  }
  return base;
}
