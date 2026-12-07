import { Router } from "express";
import { z } from "zod";
import { rateLimit } from "../middleware/rateLimit.js";
import { serviceAuth, serviceRateLimit } from "../middleware/serviceAuth.js";
import {
  VALID_API_SCOPES,
  createApiKey,
  listApiKeys,
  revokeApiKey,
} from "../services/apiKeyService.js";
import {
  WEBHOOK_EVENTS,
  createWebhook,
  deleteWebhook,
  dispatchWebhookEvent,
  listWebhookDeliveries,
  listWebhooks,
  sendTestWebhook,
  updateWebhook,
} from "../services/webhookService.js";

/** Internal worker-facing route (authenticated via service token, never user JWT). */
export const developerInternalRoutes = Router();

const internalEventSchema = z.object({
  event: z.enum(WEBHOOK_EVENTS),
  user_id: z.string().uuid(),
  data: z.record(z.string(), z.unknown()).default({}),
});

developerInternalRoutes.post(
  "/internal/webhook-event",
  serviceAuth,
  serviceRateLimit({ windowMs: 60_000, max: 240 }),
  async (req, res, next) => {
    try {
      const body = internalEventSchema.parse(req.body);
      const summary = await dispatchWebhookEvent(body.user_id, body.event, body.data);
      res.json({ success: true, data: summary });
    } catch (e) {
      next(e);
    }
  },
);

/** Authenticated user-facing developer API (keys, webhooks, OpenAPI spec). */
export const developerRoutes = Router();

const createKeySchema = z.object({
  name: z.string().trim().min(1).max(80),
  scopes: z.array(z.enum(VALID_API_SCOPES)).min(1).max(2).optional(),
  expires_in_days: z.number().int().min(1).max(365).nullable().optional(),
});

const createWebhookSchema = z.object({
  name: z.string().trim().min(1).max(80),
  url: z.string().url().max(2048),
  events: z.array(z.enum(WEBHOOK_EVENTS)).min(1).max(10).optional(),
});

const patchWebhookSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  url: z.string().url().max(2048).optional(),
  events: z.array(z.enum(WEBHOOK_EVENTS)).min(1).max(10).optional(),
  enabled: z.boolean().optional(),
});

developerRoutes.get("/api-keys", async (req, res, next) => {
  try {
    res.json({ success: true, data: await listApiKeys(req.user!.id) });
  } catch (e) {
    next(e);
  }
});

developerRoutes.post("/api-keys", rateLimit({ windowMs: 60_000, max: 15 }), async (req, res, next) => {
  try {
    const body = createKeySchema.parse(req.body);
    const created = await createApiKey({
      userId: req.user!.id,
      name: body.name,
      scopes: body.scopes,
      expiresInDays: body.expires_in_days ?? null,
    });
    res.status(201).json({ success: true, data: created });
  } catch (e) {
    next(e);
  }
});

developerRoutes.delete("/api-keys/:id", async (req, res, next) => {
  try {
    const id = z.string().uuid().parse(req.params.id);
    res.json({ success: true, data: await revokeApiKey(id, req.user!.id) });
  } catch (e) {
    next(e);
  }
});

developerRoutes.get("/webhooks", async (req, res, next) => {
  try {
    res.json({ success: true, data: await listWebhooks(req.user!.id) });
  } catch (e) {
    next(e);
  }
});

developerRoutes.post("/webhooks", rateLimit({ windowMs: 60_000, max: 15 }), async (req, res, next) => {
  try {
    const body = createWebhookSchema.parse(req.body);
    const created = await createWebhook({
      userId: req.user!.id,
      name: body.name,
      url: body.url,
      events: body.events,
    });
    res.status(201).json({ success: true, data: created });
  } catch (e) {
    next(e);
  }
});

developerRoutes.patch("/webhooks/:id", async (req, res, next) => {
  try {
    const id = z.string().uuid().parse(req.params.id);
    const body = patchWebhookSchema.parse(req.body);
    res.json({ success: true, data: await updateWebhook(id, req.user!.id, body) });
  } catch (e) {
    next(e);
  }
});

developerRoutes.delete("/webhooks/:id", async (req, res, next) => {
  try {
    const id = z.string().uuid().parse(req.params.id);
    await deleteWebhook(id, req.user!.id);
    res.json({ success: true });
  } catch (e) {
    next(e);
  }
});

developerRoutes.post("/webhooks/:id/test", rateLimit({ windowMs: 60_000, max: 10 }), async (req, res, next) => {
  try {
    const id = z.string().uuid().parse(req.params.id);
    res.json({ success: true, data: await sendTestWebhook(id, req.user!.id) });
  } catch (e) {
    next(e);
  }
});

developerRoutes.get("/webhooks/:id/deliveries", async (req, res, next) => {
  try {
    const id = z.string().uuid().parse(req.params.id);
    const limit = Number(req.query.limit ?? 25);
    res.json({ success: true, data: await listWebhookDeliveries(id, req.user!.id, Number.isFinite(limit) ? limit : 25) });
  } catch (e) {
    next(e);
  }
});

/** Machine-readable OpenAPI 3.1 descriptor for ClipForge AI's public REST API. */
developerRoutes.get("/docs", (_req, res) => {
  res.json({
    openapi: "3.1.0",
    info: {
      title: "ClipForge AI REST API",
      version: "1.1.0",
      description:
        "Programmatic video clipping, transcription, re-rendering, webhooks, and approved social publishing.",
    },
    components: {
      securitySchemes: {
        bearerAuth: { type: "http", scheme: "bearer", description: "Firebase ID token or cf_live_* API key" },
        apiKeyHeader: { type: "apiKey", in: "header", name: "x-api-key", description: "Scoped cf_live_* API key" },
      },
    },
    security: [{ bearerAuth: [] }, { apiKeyHeader: [] }],
    paths: {
      "/api/v1/projects": { get: { summary: "List projects" }, post: { summary: "Create project" } },
      "/api/v1/projects/{id}": { get: { summary: "Get project details" }, delete: { summary: "Delete project" } },
      "/api/v1/projects/{id}/process": { post: { summary: "Start video processing job" } },
      "/api/v1/projects/{id}/clips": { get: { summary: "List clips in a project" } },
      "/api/v1/sources/upload-url": { post: { summary: "Create signed media upload URL" } },
      "/api/v1/sources/complete-upload": { post: { summary: "Confirm direct upload landed in storage" } },
      "/api/v1/sources/youtube": { post: { summary: "Import authorized YouTube video" } },
      "/api/v1/jobs": { get: { summary: "List processing & render jobs" } },
      "/api/v1/jobs/{id}": { get: { summary: "Get job status & progress" } },
      "/api/v1/jobs/{id}/events": { get: { summary: "Stream real-time SSE job progress" } },
      "/api/v1/jobs/{id}/cancel": { post: { summary: "Cancel active job" } },
      "/api/v1/jobs/{id}/retry": { post: { summary: "Retry failed job" } },
      "/api/v1/clips": { get: { summary: "List all user clips (filterable by project_id, status)" } },
      "/api/v1/clips/{id}": { get: { summary: "Get clip with signed preview URL & word-level transcript" }, patch: { summary: "Save trim, captions, hook, layout, or multi-segment edits" }, delete: { summary: "Delete clip" } },
      "/api/v1/clips/{id}/render": { post: { summary: "Enqueue clip re-render with updated styling/cuts" } },
      "/api/v1/clips/{id}/download": { get: { summary: "Generate signed MP4 download URL" } },
      "/api/v1/publishing": { get: { summary: "List scheduled & approved publish posts" }, post: { summary: "Queue a clip for approval/publishing" } },
      "/api/v1/developer/api-keys": { get: { summary: "List API keys" }, post: { summary: "Create scoped API key" } },
      "/api/v1/developer/api-keys/{id}": { delete: { summary: "Revoke API key" } },
      "/api/v1/developer/webhooks": { get: { summary: "List webhooks" }, post: { summary: "Create HMAC-SHA256 webhook" } },
      "/api/v1/developer/webhooks/{id}/test": { post: { summary: "Send signed test delivery" } },
    },
    webhooks: Object.fromEntries(
      WEBHOOK_EVENTS.map((ev) => [
        ev,
        {
          post: {
            summary: `Emitted on ${ev}`,
            headers: ["x-clipforge-event", "x-clipforge-delivery", "x-clipforge-signature (t=<unix>,v1=<hmac_sha256>)"],
          },
        },
      ]),
    ),
  });
});
