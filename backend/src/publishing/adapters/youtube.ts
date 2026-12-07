import fs from "node:fs/promises";
import type { PublishContext, PublishResult, PublishingAdapter } from "./base.js";

const YOUTUBE_UPLOAD_INIT =
  "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status";

/** Append hashtags only when not already included in the description text. */
export function buildYoutubeDescription(description: string, hashtags: string[]): string {
  const body = (description ?? "").trim();
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const t of hashtags ?? []) {
    const clean = String(t ?? "").trim().replace(/^#+/, "").replace(/[^\p{L}\p{N}_]/gu, "");
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(`#${clean}`);
  }
  const lowerBody = body.toLowerCase();
  const missing = normalized.filter((tag) => !lowerBody.includes(tag.toLowerCase()));
  if (!missing.length) return body.slice(0, 4900);
  const tagLine = missing.join(" ");
  const budget = Math.max(0, 4900 - tagLine.length - (body ? 2 : 0));
  return [body.slice(0, budget).trim(), tagLine].filter(Boolean).join("\n\n").slice(0, 4900);
}

/** Classify Google Data API v3 error status into accurate retry/reconnect semantics. */
function classifyYoutubeError(status: number, body: string, stage: "init" | "upload"): PublishResult {
  const lower = body.toLowerCase();
  const isQuota =
    status === 429 ||
    (status === 403 && (lower.includes("quotaexceeded") || lower.includes("usagelimit") || lower.includes("ratelimit")));
  const isAuth = status === 401 || (status === 403 && lower.includes("invalidcredentials"));
  return {
    ok: false,
    retryable: status >= 500 || isQuota,
    errorCode: isAuth
      ? "token_invalid"
      : isQuota
        ? "rate_limited"
        : status === 403
          ? "youtube_forbidden"
          : stage === "init"
            ? "youtube_init_failed"
            : "youtube_upload_failed",
    errorMessage: body.slice(0, 400) || `YouTube responded HTTP ${status}`,
  };
}

/**
 * YouTube Shorts via the official YouTube Data API v3 resumable `videos.insert`.
 *
 * Accepts either a local `videoPath` or a signed storage `videoUrl` (Supabase Storage / R2)
 * so uploads work both from the standalone Python publisher container and directly from the
 * API's lease-fenced publishing tick.
 */
export const youtubeAdapter: PublishingAdapter = {
  platform: "youtube",
  constraints: {
    maxDurationSeconds: 180,          // YouTube Shorts max (vertical/square up to 3 min)
    minDurationSeconds: 1,
    aspectRatios: ["9:16", "1:1", "16:9"],
    requiresPublicUrl: false,         // uploads bytes directly via resumable upload
    requiresProfessionalAccount: false,
  },

  async publish(ctx: PublishContext): Promise<PublishResult> {
    if (!ctx.videoPath && !ctx.videoUrl) {
      return {
        ok: false,
        retryable: false,
        errorCode: "no_media",
        errorMessage: "Publisher needs either a local clip file or a signed media download URL",
      };
    }

    // Load clip bytes (local disk first, otherwise stream-download from signed storage URL).
    let bytes: Buffer;
    try {
      if (ctx.videoPath) {
        bytes = await fs.readFile(ctx.videoPath);
      } else {
        const mediaRes = await fetch(ctx.videoUrl!);
        if (!mediaRes.ok) {
          return {
            ok: false,
            retryable: mediaRes.status >= 500 || mediaRes.status === 429,
            errorCode: "storage_error",
            errorMessage: `Could not fetch rendered clip from storage (HTTP ${mediaRes.status})`,
          };
        }
        bytes = Buffer.from(await mediaRes.arrayBuffer());
      }
    } catch (e) {
      return {
        ok: false,
        retryable: true,
        errorCode: "storage_error",
        errorMessage: e instanceof Error ? e.message.slice(0, 400) : "Failed to read clip bytes",
      };
    }

    if (bytes.byteLength === 0) {
      return {
        ok: false,
        retryable: false,
        errorCode: "no_media",
        errorMessage: "Rendered clip file is empty (0 bytes)",
      };
    }

    const description = buildYoutubeDescription(
      ctx.description || ctx.captionOrDescription || ctx.title,
      ctx.hashtags ?? [],
    );

    // Enforce YouTube's 500-char combined tag budget.
    const cleanTags: string[] = [];
    let tagChars = 0;
    for (const raw of ctx.tags ?? []) {
      const t = String(raw ?? "").trim().replace(/[<>]/g, "");
      if (!t || tagChars + t.length > 480) continue;
      cleanTags.push(t);
      tagChars += t.length + 1;
    }

    // 1. Start a resumable upload session.
    const initRes = await fetch(YOUTUBE_UPLOAD_INIT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ctx.accessToken}`,
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Type": "video/mp4",
        "X-Upload-Content-Length": String(bytes.byteLength),
      },
      body: JSON.stringify({
        snippet: {
          title: (ctx.title || "Short clip").trim().slice(0, 100),
          description,
          tags: cleanTags,
          categoryId: ctx.categoryId ?? "22",
        },
        status: {
          privacyStatus: ctx.privacy || "private",
          selfDeclaredMadeForKids: false,
        },
      }),
    });
    if (!initRes.ok) {
      const body = await initRes.text().catch(() => "");
      return classifyYoutubeError(initRes.status, body, "init");
    }
    const uploadUrl = initRes.headers.get("location");
    if (!uploadUrl) {
      return {
        ok: false,
        retryable: true,
        errorCode: "no_upload_url",
        errorMessage: "YouTube returned no resumable upload URL",
      };
    }

    // 2. PUT the MP4 bytes to the resumable session URL.
    const uploadRes = await fetch(uploadUrl, {
      method: "PUT",
      headers: {
        "Content-Type": "video/mp4",
        "Content-Length": String(bytes.byteLength),
        "Content-Range": `bytes 0-${bytes.byteLength - 1}/${bytes.byteLength}`,
      },
      body: new Uint8Array(bytes),
    });

    if (uploadRes.status === 200 || uploadRes.status === 201) {
      const payload = (await uploadRes.json().catch(() => ({}))) as { id?: string };
      const vid = payload.id;
      if (!vid) {
        return {
          ok: false,
          retryable: false,
          errorCode: "youtube_upload_failed",
          errorMessage: "YouTube accepted the upload but returned no video ID",
        };
      }
      return {
        ok: true,
        externalPostId: vid,
        externalPostUrl: `https://www.youtube.com/shorts/${vid}`,
        containerId: uploadUrl,
        stage: "published",
      };
    }

    if (uploadRes.status === 308) {
      return {
        ok: true,
        pending: true,
        stage: "upload_incomplete",
        containerId: uploadUrl,
      };
    }

    const errBody = await uploadRes.text().catch(() => "");
    return classifyYoutubeError(uploadRes.status, errBody, "upload");
  },

  async fetchMetrics(ctx) {
    const res = await fetch(
      `https://www.googleapis.com/youtube/v3/videos?part=statistics&id=${encodeURIComponent(ctx.externalPostId)}`,
      { headers: { Authorization: `Bearer ${ctx.accessToken}` } },
    );
    if (!res.ok) return {};
    const json = (await res.json()) as { items?: { statistics?: Record<string, string> }[] };
    const s = json.items?.[0]?.statistics ?? {};
    return {
      views: Number(s.viewCount ?? 0),
      likes: Number(s.likeCount ?? 0),
      comments: Number(s.commentCount ?? 0),
      raw: s,
    };
  },
};
