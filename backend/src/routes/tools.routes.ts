import { Router } from "express";
import { z } from "zod";
import { env } from "../config/env.js";
import { rateLimit } from "../middleware/rateLimit.js";
import {
  extractYoutubeId,
  fetchYoutubeMetadata,
  youtubeNonVideoReason,
} from "../services/youtubeService.js";
import {
  generateShortScript,
  generateStudioTitles,
  SUPPORTED_TRANSLATION_LANGUAGES,
} from "../services/studioService.js";
import { MCP_TOOLS } from "./mcp.routes.js";

/**
 * Public Zero-Cost Free Creator Tools API (`/api/v1/tools/*`).
 *
 * Inspired by OpenShorts `free_tools.py`: anonymous, strictly rate-limited,
 * zero paid third-party billing. Never calls paid proxies or burns storage quota.
 */
export const toolsRoutes = Router();

const freeToolsLimit = rateLimit({ windowMs: 60_000, max: 20 });

/** Advertise active zero-cost capabilities on this deployment. */
toolsRoutes.get("/free-stack", freeToolsLimit, (_req, res) => {
  res.json({
    success: true,
    data: {
      free_mode_ready: true,
      storage: env.storageDriver,
      youtube_download: env.youtubeDownloadEnabled,
      local_llm_configured: Boolean((process.env.LLM_BASE_URL ?? "").trim()),
      gemini_platform_configured: Boolean((process.env.GEMINI_API_KEY ?? "").trim()),
      mcp_endpoint: `${env.apiPublicUrl}/mcp`,
      mcp_tool_count: MCP_TOOLS.length,
      supported_translation_languages: SUPPORTED_TRANSLATION_LANGUAGES.length,
      caption_presets: 11,
      layout_modes: ["crop", "blur_bg", "split", "screencast", "panel", "fit", "auto"],
    },
  });
});

/** Free YouTube URL checker, non-video explainer & HD thumbnail URL fetcher. */
toolsRoutes.post("/youtube-check", freeToolsLimit, async (req, res, next) => {
  try {
    const { url } = z.object({ url: z.string().trim().min(4).max(2048) }).parse(req.body ?? {});
    const nonVideo = youtubeNonVideoReason(url);
    if (nonVideo) {
      return res.status(400).json({
        success: false,
        error: { code: "not_a_single_video", message: `That link is ${nonVideo}.` },
      });
    }
    const id = extractYoutubeId(url);
    if (!id) {
      return res.status(400).json({
        success: false,
        error: { code: "invalid_url", message: "Paste a single YouTube video URL or 11-character video ID." },
      });
    }
    const meta = await fetchYoutubeMetadata(url);
    res.json({
      success: true,
      data: {
        ...meta,
        download_supported: env.youtubeDownloadEnabled,
        thumbnails: {
          maxres: `https://i.ytimg.com/vi/${id}/maxresdefault.jpg`,
          sd: `https://i.ytimg.com/vi/${id}/sddefault.jpg`,
          hq: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
          mq: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
        },
      },
    });
  } catch (e) {
    next(e);
  }
});

/** Free YouTube Title + Thumbnail Text + Hashtag generator from a short topic/transcript brief. */
toolsRoutes.post("/youtube-metadata", freeToolsLimit, async (req, res, next) => {
  try {
    const { topic, brief, language } = z
      .object({
        topic: z.string().trim().min(3).max(160),
        brief: z.string().trim().max(4000).optional(),
        language: z.string().trim().max(16).optional(),
      })
      .parse(req.body ?? {});

    const result = await generateStudioTitles({
      userId: null,
      projectTitle: topic,
      transcript: brief ?? topic,
      language: language ?? "auto",
    });

    const words = `${topic} ${brief ?? ""}`
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 4 && !["this", "that", "with", "from", "your", "about", "what", "when", "will", "have"].includes(w));
    const unique = Array.from(new Set(words)).slice(0, 6);
    const hashtags = ["#shorts", "#youtube", ...unique.map((w) => `#${w}`)];

    res.json({
      success: true,
      data: {
        ...result,
        hashtags,
      },
    });
  } catch (e) {
    next(e);
  }
});

/** Free short-form UGC / Reels / Shorts script builder (zero paid video-actor lock-in). */
toolsRoutes.post("/short-script", freeToolsLimit, async (req, res, next) => {
  try {
    const { product_or_topic, audience, tone, duration_seconds, cta } = z
      .object({
        product_or_topic: z.string().trim().min(3).max(200),
        audience: z.string().trim().max(120).optional(),
        tone: z.enum(["energetic", "educational", "story", "contrarian", "minimal"]).default("energetic"),
        duration_seconds: z.number().int().min(15).max(90).default(30),
        cta: z.string().trim().max(120).optional(),
      })
      .parse(req.body ?? {});

    const script = await generateShortScript({
      userId: null,
      topic: product_or_topic,
      audience: audience ?? "",
      tone,
      durationSeconds: duration_seconds,
      cta: cta ?? "",
    });
    res.json({ success: true, data: script });
  } catch (e) {
    next(e);
  }
});
