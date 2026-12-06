import express from "express";
import cors from "cors";
import helmet from "helmet";
import pinoHttp from "pino-http";
import { env } from "./config/env.js";
import { logger } from "./utils/logger.js";
import { authenticate } from "./middleware/authenticate.js";
import { errorHandler, notFoundHandler } from "./middleware/errorHandler.js";
import { rateLimitStore } from "./middleware/rateLimit.js";
import { youtubeRoutes } from "./routes/youtube.routes.js";
import { projectRoutes } from "./routes/project.routes.js";
import { sourceRoutes } from "./routes/source.routes.js";
import { jobRoutes } from "./routes/job.routes.js";
import { clipRoutes } from "./routes/clip.routes.js";
import { usageRoutes } from "./routes/usage.routes.js";
import { integrationRoutes } from "./routes/integration.routes.js";
import { socialRoutes, socialCallbackRoutes } from "./routes/social.routes.js";
import { publishingInternalRoutes, publishingRoutes } from "./routes/publishing.routes.js";
import { notificationRoutes } from "./routes/notification.routes.js";
import { analyticsRoutes } from "./routes/analytics.routes.js";
import { settingsRoutes } from "./routes/settings.routes.js";
import { automationInternalRoutes, automationRoutes } from "./routes/automation.routes.js";
import { adminRoutes } from "./routes/admin.routes.js";

/** OAuth callbacks arrive as top-level browser redirects; they authenticate via state. */
const socialCors = cors({ origin: true, credentials: true });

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
    res.json({
      status: "ok",
      service: "ai-clipper-api",
      storage: env.storageDriver,
      youtube_download: env.youtubeDownloadEnabled,
      // Which store is enforcing rate limits. `postgres` means every replica shares one budget;
      // `process` means this instance is counting alone, which is a deployment warning, not an error.
      rate_limit: rateLimitStore(),
      time: new Date().toISOString(),
    }),
  );

  // This service is an API, not a website: the frontend is deployed separately (Vercel).
  // Serve the standard crawler directive so bots (search crawlers, AI scrapers) stay away
  // from the API domain instead of probing it. This is an infrastructure file, not an API
  // route — unknown API paths still return honest 404 JSON via notFoundHandler below.
  app.get("/robots.txt", (_req, res) => {
    res.type("text/plain").send("User-agent: *\nDisallow: /\n");
  });

  const api = express.Router();
  api.use("/youtube", youtubeRoutes); // public metadata endpoints
  api.use("/auth-check", authenticate, (req, res) => res.json({ success: true, user: req.user }));
  api.use("/projects", authenticate, projectRoutes);
  api.use("/sources", authenticate, sourceRoutes);
  api.use("/jobs", authenticate, jobRoutes);
  api.use("/clips", authenticate, clipRoutes);
  api.use("/usage", authenticate, usageRoutes);
  api.use("/social", authenticate, socialRoutes);
  api.use("/integrations", authenticate, integrationRoutes);
  // Internal publishing surface (service token, no user session) — registered before the
  // authenticated router so /tick wins and everything else falls through to it.
  api.use("/publishing", publishingInternalRoutes);
  api.use("/publishing", authenticate, publishingRoutes);
  api.use("/notifications", authenticate, notificationRoutes);
  api.use("/analytics", authenticate, analyticsRoutes);
  api.use("/settings", authenticate, settingsRoutes);
  api.use("/admin", authenticate, adminRoutes);
  // Internal automation surface (worker token, no user session) — registered first so its two
  // paths win, and everything else falls through to the authenticated router below.
  api.use("/automation", automationInternalRoutes);
  api.use("/automation", authenticate, automationRoutes);
  // OAuth callbacks authenticate via the one-time state row, so they sit outside `authenticate`
  app.use("/api/v1/social", socialCors, socialCallbackRoutes);

  app.use("/api/v1", api);
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
