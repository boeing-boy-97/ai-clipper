import express from "express";
import cors from "cors";
import helmet from "helmet";
import pinoHttp from "pino-http";
import { env } from "./config/env.js";
import { logger } from "./utils/logger.js";
import { authenticate } from "./middleware/authenticate.js";
import { errorHandler, notFoundHandler } from "./middleware/errorHandler.js";
import { rateLimitStore } from "./middleware/rateLimit.js";
import { evaluateReadiness } from "./services/readiness.js";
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
import { diagnoseRoutes } from "./routes/diagnose.routes.js";
import { developerInternalRoutes, developerRoutes } from "./routes/developer.routes.js";
import { studioRoutes } from "./routes/studio.routes.js";
import { mcpRoutes } from "./routes/mcp.routes.js";
import { toolsRoutes } from "./routes/tools.routes.js";

/** OAuth callbacks arrive as top-level browser redirects; they authenticate via state. */
const socialCors = cors({ origin: true, credentials: true });

const OWN_VERCEL_PREVIEW_RE = /^https:\/\/ai-clipper(?:-[a-z0-9-]+)?\.vercel\.app$/i;
const LOCALHOST_ORIGIN_RE = /^http:\/\/localhost:\d+$/;

/** Strict CORS origin validator — allows only configured frontends, our own Vercel previews, and localhost. */
export function isAllowedCorsOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  if (env.frontendUrls.includes(origin)) return true;
  if (OWN_VERCEL_PREVIEW_RE.test(origin)) return true;
  if (!env.isProd && LOCALHOST_ORIGIN_RE.test(origin)) return true;
  // Also allow localhost in dev tools hitting staging if explicitly listed in FRONTEND_URL
  return LOCALHOST_ORIGIN_RE.test(origin) && env.frontendUrls.some((u) => u.startsWith("http://localhost"));
}

export function buildApp() {
  const app = express();

  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
  app.use(
    cors({
      origin(origin, cb) {
        const ok = isAllowedCorsOrigin(origin);
        cb(ok ? null : new Error("Origin not allowed by CORS"), ok);
      },
      credentials: true,
    }),
  );
  app.use(express.json({ limit: "1mb" }));
  app.use(pinoHttp({ logger, autoLogging: { ignore: (r) => r.url === "/health" } }));

  // This service is an API, not a website: the frontend is deployed separately (Vercel).
  // The root path answers with a service descriptor instead of the generic 404, so the
  // documented landing point of the API is explicit. It exposes no secrets or internal
  // infrastructure details; real diagnostics live under /health and /api/ready.
  app.get("/", (_req, res) =>
    res.json({
      success: true,
      name: "AI Clipper API",
      status: "running",
      environment: env.isProd ? "production" : "development",
      message: "Backend is operational. Frontend is deployed separately.",
    }),
  );

  // Process-level liveness: confirms this instance is running and accepting requests.
  // It does NOT probe dependencies — use /api/ready for that, so a slow dependency
  // never turns a running process into an unhealthy one for the load balancer.
  app.get("/api/health", (_req, res) =>
    res.json({
      status: "ok",
      service: "ai-clipper-api",
      storage: env.storageDriver,
      youtube_download: env.youtubeDownloadEnabled,
      drive_download: env.driveDownloadEnabled,
      time: new Date().toISOString(),
    }),
  );

  // Readiness: probes required production dependencies (Supabase). Reports 503 when
  // any required dependency is unavailable, so traffic is not routed to a degraded
  // instance. The response contains only booleans and generic error text — no secrets.
  app.get("/api/ready", async (_req, res) => {
    const { ready, checks, worker } = await evaluateReadiness();
    res.status(ready ? 200 : 503).json({
      success: ready,
      status: ready ? "ready" : "not_ready",
      checks,
      worker,
      time: new Date().toISOString(),
    });
  });

  // Render's health check points at /health: lightweight, no dependency probes, so a
  // transient database blip does not flap the service. /api/ready is the deep check.
  app.get("/health", (_req, res) =>
    res.json({
      status: "ok",
      service: "ai-clipper-api",
      storage: env.storageDriver,
      youtube_download: env.youtubeDownloadEnabled,
      drive_download: env.driveDownloadEnabled,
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
  api.use("/tools", toolsRoutes); // public zero-cost creator tools (rate-limited, no login)
  api.use("/mcp", mcpRoutes); // alias so /api/v1/mcp and /mcp both resolve cleanly
  // Public Firebase Auth diagnostics — lets the frontend show the real cause of
  // auth/internal-error (the client SDK hides the underlying Identity Toolkit reason).
  api.use("/diagnose", diagnoseRoutes);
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
  // Developer API keys, webhooks & OpenAPI descriptor (internal worker relay mounted first).
  api.use("/developer", developerInternalRoutes);
  api.use("/developer", authenticate, developerRoutes);
  // YouTube Studio intelligence (AI 10-title brainstormer + chapter generator).
  api.use("/studio", authenticate, studioRoutes);
  // Internal automation surface (worker token, no user session) — registered first so its two
  // paths win, and everything else falls through to the authenticated router below.
  api.use("/automation", automationInternalRoutes);
  api.use("/automation", authenticate, automationRoutes);
  // OAuth callbacks authenticate via the one-time state row, so they sit outside `authenticate`
  app.use("/api/v1/social", socialCors, socialCallbackRoutes);

  // Streamable-HTTP MCP server for AI agents (Claude, ChatGPT, Cursor, n8n).
  app.use("/mcp", mcpRoutes);

  app.use("/api/v1", api);
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
