import express from "express";
import cors from "cors";
import helmet from "helmet";
import pinoHttp from "pino-http";
import { env } from "./config/env.js";
import { logger } from "./utils/logger.js";
import { authenticate } from "./middleware/authenticate.js";
import { errorHandler, notFoundHandler } from "./middleware/errorHandler.js";
import { youtubeRoutes } from "./routes/youtube.routes.js";
import { projectRoutes } from "./routes/project.routes.js";
import { sourceRoutes } from "./routes/source.routes.js";
import { jobRoutes } from "./routes/job.routes.js";
import { clipRoutes } from "./routes/clip.routes.js";
import { usageRoutes } from "./routes/usage.routes.js";

export function buildApp() {
  const app = express();

  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
  app.use(
    cors({
      origin(origin, cb) {
        if (!origin) return cb(null, true);
        const allowed = [...env.frontendUrls, /\.vercel\.app$/, /^http:\/\/localhost:\d+$/];
        const ok = allowed.some((a) => (typeof a === "string" ? a === origin : a.test(origin)));
        cb(ok ? null : new Error("Origin not allowed by CORS"), ok);
      },
      credentials: true,
    }),
  );
  app.use(express.json({ limit: "1mb" }));
  app.use(pinoHttp({ logger, autoLogging: { ignore: (r) => r.url === "/health" } }));

  app.get("/health", (_req, res) =>
    res.json({ status: "ok", service: "ai-clipper-api", storage: env.storageDriver, youtube_download: env.youtubeDownloadEnabled, time: new Date().toISOString() }),
  );

  const api = express.Router();
  api.use("/youtube", youtubeRoutes); // public metadata endpoints
  api.use("/auth-check", authenticate, (req, res) => res.json({ success: true, user: req.user }));
  api.use("/projects", authenticate, projectRoutes);
  api.use("/sources", authenticate, sourceRoutes);
  api.use("/jobs", authenticate, jobRoutes);
  api.use("/clips", authenticate, clipRoutes);
  api.use("/usage", authenticate, usageRoutes);

  app.use("/api/v1", api);
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
