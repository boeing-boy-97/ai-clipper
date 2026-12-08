import { Router } from "express";
import { z } from "zod";
import { fetchYoutubeMetadata, extractYoutubeId, youtubeNonVideoReason } from "../services/youtubeService.js";
import { validateYoutubeSchema } from "../validators/schemas.js";
import { env } from "../config/env.js";
import { rateLimit } from "../middleware/rateLimit.js";

export const youtubeRoutes = Router();

const publicYoutubeLimit = rateLimit({ windowMs: 60_000, max: 30 });

youtubeRoutes.post("/validate", publicYoutubeLimit, async (req, res, next) => {
  try {
    const { url } = validateYoutubeSchema.parse(req.body);
    const nonVideo = youtubeNonVideoReason(url);
    if (nonVideo) {
      return res.status(400).json({
        success: false,
        error: { code: "not_a_single_video", message: `That link is ${nonVideo}.` },
      });
    }
    const id = extractYoutubeId(url);
    if (!id) return res.status(400).json({ success: false, error: { code: "invalid_url", message: "Not a supported YouTube URL" } });
    const meta = await fetchYoutubeMetadata(url);
    res.json({
      success: true,
      data: { ...meta, download_supported: env.youtubeDownloadEnabled },
    });
  } catch (e) { next(e); }
});

youtubeRoutes.get("/:id/metadata", publicYoutubeLimit, async (req, res, next) => {
  try {
    const id = z.string().regex(/^[A-Za-z0-9_-]{11}$/).parse(req.params.id);
    const meta = await fetchYoutubeMetadata(`https://www.youtube.com/watch?v=${id}`);
    res.json({ success: true, data: meta });
  } catch (e) { next(e); }
});
