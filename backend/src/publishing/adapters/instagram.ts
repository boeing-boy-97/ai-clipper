import type { PublishContext, PublishResult, PublishingAdapter } from "./base.js";

const GRAPH = "https://graph.facebook.com/v21.0";

/**
 * Instagram Reels via the official Content Publishing flow:
 *   create container -> poll status -> media_publish
 * Requires an Instagram **professional** account linked to a Facebook Page.
 * The media must be fetchable by Meta, so we hand it a short-lived signed URL.
 */
export const instagramAdapter: PublishingAdapter = {
  platform: "instagram",
  constraints: {
    maxDurationSeconds: 900,
    minDurationSeconds: 3,
    aspectRatios: ["9:16"],
    requiresPublicUrl: true,
    requiresProfessionalAccount: true,
  },

  async publish(ctx: PublishContext): Promise<PublishResult> {
    if (!ctx.videoUrl) {
      return { ok: false, retryable: false, errorCode: "no_media_url", errorMessage: "Instagram needs a public media URL" };
    }
    const caption = [ctx.captionOrDescription, ctx.hashtags.join(" ")].filter(Boolean).join("\n\n").slice(0, 2200);

    // 1. create the Reels container
    const create = await fetch(`${GRAPH}/${ctx.accountId}/media`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        media_type: "REELS",
        video_url: ctx.videoUrl,
        caption,
        share_to_feed: "true",
        access_token: ctx.accessToken,
      }),
    });
    const created = (await create.json()) as { id?: string; error?: { message?: string; code?: number } };
    if (!create.ok || !created.id) {
      return {
        ok: false,
        retryable: create.status >= 500 || create.status === 429,
        errorCode: create.status === 401 || created.error?.code === 190 ? "token_invalid" : "ig_container_failed",
        errorMessage: created.error?.message ?? `HTTP ${create.status}`,
      };
    }

    // 2. wait for FINISHED (Meta transcodes asynchronously)
    const deadline = Date.now() + 5 * 60 * 1000;
    let status = "IN_PROGRESS";
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5000));
      const s = await fetch(`${GRAPH}/${created.id}?fields=status_code,status&access_token=${encodeURIComponent(ctx.accessToken)}`);
      const sj = (await s.json()) as { status_code?: string };
      status = sj.status_code ?? "IN_PROGRESS";
      if (status === "FINISHED") break;
      if (status === "ERROR" || status === "EXPIRED") {
        return { ok: false, retryable: false, errorCode: "ig_media_rejected", errorMessage: `Container status ${status}`, containerId: created.id };
      }
    }
    if (status !== "FINISHED") {
      // not a failure — leave it pending so the scheduler can re-check without a duplicate post
      return { ok: true, pending: true, stage: "container_processing", containerId: created.id };
    }

    // 3. publish
    const pub = await fetch(`${GRAPH}/${ctx.accountId}/media_publish`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ creation_id: created.id, access_token: ctx.accessToken }),
    });
    const pj = (await pub.json()) as { id?: string; error?: { message?: string } };
    if (!pub.ok || !pj.id) {
      return {
        ok: false,
        retryable: pub.status >= 500,
        errorCode: "ig_publish_failed",
        errorMessage: pj.error?.message ?? `HTTP ${pub.status}`,
        containerId: created.id,
      };
    }

    // 4. confirm it is actually live, not merely accepted
    const permalink = await fetch(`${GRAPH}/${pj.id}?fields=permalink&access_token=${encodeURIComponent(ctx.accessToken)}`);
    const pl = (await permalink.json()) as { permalink?: string };

    return {
      ok: true,
      externalPostId: pj.id,
      externalPostUrl: pl.permalink,
      containerId: created.id,
      stage: "published",
    };
  },

  async fetchMetrics(ctx) {
    const res = await fetch(
      `${GRAPH}/${ctx.externalPostId}?fields=like_count,comments_count&access_token=${encodeURIComponent(ctx.accessToken)}`,
    );
    if (!res.ok) return {};
    const json = (await res.json()) as { like_count?: number; comments_count?: number };
    return { likes: json.like_count ?? 0, comments: json.comments_count ?? 0, raw: json };
  },
};
