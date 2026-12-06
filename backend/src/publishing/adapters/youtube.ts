import type { PublishContext, PublishResult, PublishingAdapter } from "./base.js";

/**
 * YouTube Shorts via the official resumable `videos.insert`.
 *
 * Runs in the publisher worker (it needs the rendered file). The adapter is exposed
 * here so the API can share constraint metadata and so the worker can import the
 * same contract. `publish` deliberately takes a local file path + resumable session
 * so a mid-upload network failure can resume instead of re-uploading.
 */
export const youtubeAdapter: PublishingAdapter = {
  platform: "youtube",
  constraints: {
    maxDurationSeconds: 180,          // Shorts
    minDurationSeconds: 1,
    aspectRatios: ["9:16"],
    requiresPublicUrl: false,         // uploads bytes directly
    requiresProfessionalAccount: false,
  },

  async publish(ctx: PublishContext): Promise<PublishResult> {
    if (!ctx.videoPath) {
      return { ok: false, retryable: false, errorCode: "no_media", errorMessage: "Publisher needs a local clip file" };
    }
    const description = [ctx.description, ctx.hashtags.join(" ")].filter(Boolean).join("\n\n").slice(0, 4900);

    // 1. start a resumable session
    const initRes = await fetch(
      "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ctx.accessToken}`,
          "Content-Type": "application/json; charset=UTF-8",
          "X-Upload-Content-Type": "video/mp4",
        },
        body: JSON.stringify({
          snippet: {
            title: ctx.title.slice(0, 100),
            description,
            tags: ctx.tags.slice(0, 500),
            categoryId: ctx.categoryId ?? "22",
          },
          status: {
            privacyStatus: ctx.privacy,
            selfDeclaredMadeForKids: false,
          },
        }),
      },
    );
    if (!initRes.ok) {
      const body = await initRes.text();
      return {
        ok: false,
        retryable: initRes.status >= 500 || initRes.status === 429,
        errorCode: initRes.status === 401 ? "token_invalid" : "youtube_init_failed",
        errorMessage: body.slice(0, 400),
      };
    }
    const uploadUrl = initRes.headers.get("location");
    if (!uploadUrl) {
      return { ok: false, retryable: true, errorCode: "no_upload_url", errorMessage: "YouTube returned no upload URL" };
    }

    // 2. upload the bytes (the worker performs the transfer; see publisher worker)
    return {
      ok: true,
      pending: true,
      stage: "upload_pending",
      containerId: uploadUrl,
      errorMessage: undefined,
    };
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
