/**
 * Tests for the OpenShorts-inspired engineering upgrade:
 * - CORS origin tightening (rejects arbitrary third-party *.vercel.app sites)
 * - Public /youtube/* rate-limit wiring & /sources/complete-upload project ownership guard
 * - Scoped cf_live_* API key generation, hashing, middleware auth, scopes & suspension check
 * - Outbound webhook SSRF protection & HMAC-SHA256 signature verification
 * - Expanded Zod validation schemas (active-word presets, layouts, hook overlay, edit_segments)
 * - Migration 013 RLS & column-level secret protection
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

process.env.SUPABASE_URL ||= "https://unit-test.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY ||= "unit-test-service-role-key";

const { isAllowedCorsOrigin } = await import("../dist/app.js");
const { generateApiKey, hashApiKey, isApiKeyFormat } = await import("../dist/services/apiKeyService.js");
const {
  signWebhookPayload,
  validateWebhookUrl,
  verifyWebhookSignature,
} = await import("../dist/services/webhookService.js");
const { createAuthenticateMiddleware } = await import("../dist/middleware/authenticate.js");
const { splitStyleFields } = await import("../dist/services/clipService.js");
const { clipPatchSchema, renderSchema, settingsSchema } = await import("../dist/validators/schemas.js");

const ROOT = path.resolve(import.meta.dirname, "..");

// ── Phase 8: Security hardening ──────────────────────────────────────────────
test("CORS allows our own Vercel preview/prod domains and blocks unrelated third-party vercel apps", () => {
  assert.equal(isAllowedCorsOrigin(undefined), true);
  assert.equal(isAllowedCorsOrigin("https://ai-clipper-lime.vercel.app"), true);
  assert.equal(isAllowedCorsOrigin("https://ai-clipper-git-feature-abc.vercel.app"), true);
  assert.equal(isAllowedCorsOrigin("https://ai-clipper.vercel.app"), true);
  assert.equal(isAllowedCorsOrigin("https://evil-phishing-site.vercel.app"), false);
  assert.equal(isAllowedCorsOrigin("https://ai-clipper.evil.com"), false);
  assert.equal(isAllowedCorsOrigin("https://example.com"), false);
});

test("public /youtube routes enforce rate limiting and /sources/complete-upload verifies project ownership", () => {
  const ytSrc = fs.readFileSync(path.join(ROOT, "src/routes/youtube.routes.ts"), "utf8");
  assert.match(ytSrc, /rateLimit\(/);
  assert.match(ytSrc, /post\("\/validate",\s*publicYoutubeLimit/);
  assert.match(ytSrc, /get\("\/:id\/metadata",\s*publicYoutubeLimit/);

  const sourceSrc = fs.readFileSync(path.join(ROOT, "src/routes/source.routes.ts"), "utf8");
  const completeBlock = sourceSrc.slice(
    sourceSrc.indexOf('"/complete-upload"'),
    sourceSrc.indexOf('"/youtube"'),
  );
  assert.match(completeBlock, /assertProjectOwner\(body\.project_id,\s*req\.user!\.id\)/);
  assert.match(completeBlock, /source\.project_id !== body\.project_id/);
});

// ── Phase 7: Scoped API keys ─────────────────────────────────────────────────
test("API key generator uses cf_live_ prefix with 192-bit entropy and deterministic SHA-256 hash", () => {
  const k = generateApiKey();
  assert.ok(isApiKeyFormat(k.plaintext));
  assert.equal(k.keyPrefix, k.plaintext.slice(0, 16));
  assert.equal(k.keyHash, hashApiKey(k.plaintext));
  assert.equal(k.keyHash.length, 64);
  assert.notEqual(k.keyHash, k.plaintext);
  assert.equal(isApiKeyFormat("cf_live_tooshort"), false);
  assert.equal(isApiKeyFormat("sk_live_" + "a".repeat(48)), false);
});

test("authenticate middleware supports scoped x-api-key and Bearer cf_live_ keys and enforces suspension", async () => {
  const mw = createAuthenticateMiddleware({
    resolveToken: async () => null,
    resolveApiKey: async (raw) => {
      if (raw === "cf_live_readonly") return { id: "u-1", scopes: ["read"] };
      if (raw === "cf_live_readwrite") return { id: "u-2", scopes: ["read", "write"] };
      if (raw === "cf_live_banned") return { id: "u-banned", scopes: ["read", "write"] };
      return null;
    },
    checkSuspended: async (id) => id === "u-banned",
  });

  const run = (method, headers) =>
    new Promise((resolve) => {
      const req = { method, headers };
      mw(req, {}, (err) => resolve({ err, user: req.user }));
    });

  // Read-only key succeeds on GET, rejected on POST
  const r1 = await run("GET", { "x-api-key": "cf_live_readonly" });
  assert.equal(r1.err, undefined);
  assert.equal(r1.user.id, "u-1");
  assert.equal(r1.user.authMethod, "api_key");

  const r2 = await run("POST", { authorization: "Bearer cf_live_readonly" });
  assert.equal(r2.err?.status, 403);
  assert.match(r2.err?.message ?? "", /write/);

  // Read-write key succeeds on POST
  const r3 = await run("POST", { authorization: "Bearer cf_live_readwrite" });
  assert.equal(r3.err, undefined);
  assert.equal(r3.user.id, "u-2");

  // Suspended user rejected even with valid key
  const r4 = await run("GET", { "x-api-key": "cf_live_banned" });
  assert.equal(r4.err?.status, 403);

  // Unknown key rejected with 401
  const r5 = await run("GET", { "x-api-key": "cf_live_unknown" });
  assert.equal(r5.err?.status, 401);
});

// ── Phase 7: Webhook SSRF & HMAC-SHA256 verification ─────────────────────────
test("validateWebhookUrl rejects loopback, RFC1918 private, link-local metadata, credentials, and plain HTTP in prod", () => {
  assert.equal(
    validateWebhookUrl("https://hooks.example.com/clipforge", { allowHttp: false }),
    "https://hooks.example.com/clipforge",
  );
  const bad = [
    "http://hooks.example.com/clipforge",
    "https://localhost/hook",
    "https://127.0.0.1/hook",
    "https://10.0.0.5/hook",
    "https://172.16.4.2/hook",
    "https://192.168.1.10/hook",
    "https://169.254.169.254/latest/meta-data/",
    "https://[::1]/hook",
    "https://user:pass@hooks.example.com/hook",
    "ftp://hooks.example.com/hook",
    "not-a-url",
  ];
  for (const url of bad) {
    assert.throws(() => validateWebhookUrl(url, { allowHttp: false }), `expected rejection for ${url}`);
  }
});

test("HMAC-SHA256 webhook signature verifies exact payload and rejects tampering", () => {
  const secret = "whsec_test_secret_12345";
  const body = JSON.stringify({ event: "job.completed", data: { clips: 3 } });
  const header = signWebhookPayload(secret, body, 1765123456);
  assert.match(header, /^t=1765123456,v1=[a-f0-9]{64}$/);
  assert.equal(verifyWebhookSignature(secret, body, header), true);
  assert.equal(verifyWebhookSignature(secret, body + " ", header), false);
  assert.equal(verifyWebhookSignature("wrong_secret", body, header), false);
  assert.equal(verifyWebhookSignature(secret, body, "bad-header"), false);
});

// ── Phase 3 & 4: OpenShorts styles, layouts, hooks & multi-segment schemas ───
test("schemas accept OpenShorts caption styles, layouts, hooks, and multi-segment cuts", () => {
  const s = settingsSchema.parse({
    caption_style: "hormozi",
    layout_mode: "blur_bg",
    auto_reframe: true,
    hook_overlay: true,
  });
  assert.equal(s.caption_style, "hormozi");
  assert.equal(s.layout_mode, "blur_bg");

  const patch = clipPatchSchema.parse({
    title: "Hook moment",
    caption_style: "word_pop",
    layout_mode: "split",
    hook_text: "Wait until the end",
    hook_duration: 4.5,
    edit_segments: [
      { start: 1.5, end: 9.0 },
      { start: 14.0, end: 24.5 },
    ],
  });
  assert.equal(patch.edit_segments?.length, 2);

  // Inverted segment must fail validation
  assert.throws(() =>
    renderSchema.parse({ edit_segments: [{ start: 10, end: 5 }] }),
  );
  // Overly long hook text must fail validation
  assert.throws(() =>
    renderSchema.parse({ hook_text: "x".repeat(121) }),
  );
});

test("splitStyleFields isolates all new render keys into pending_style", () => {
  const { styleFields, ...columns } = splitStyleFields({
    title: "Updated clip",
    caption_text: "Edited caption text",
    layout_mode: "blur_bg",
    auto_reframe: true,
    hook_text: "Big lesson",
    hook_duration: 4,
    edit_segments: [{ start: 0, end: 10 }, { start: 15, end: 25 }],
  });
  assert.deepEqual(Object.keys(columns).sort(), ["caption_text", "title"]);
  assert.deepEqual(Object.keys(styleFields).sort(), [
    "auto_reframe",
    "edit_segments",
    "hook_duration",
    "hook_text",
    "layout_mode",
  ]);
});

// ── Migration 013 security invariants ────────────────────────────────────────
test("migration 013 enables RLS and revokes direct client reads on key_hash and encrypted_secret", () => {
  const sql = fs.readFileSync(
    path.resolve(ROOT, "../database/migrations/013_api_keys_and_webhooks.sql"),
    "utf8",
  );
  for (const tbl of ["ac_api_keys", "ac_webhooks", "ac_webhook_deliveries"]) {
    assert.match(sql, new RegExp(`alter table public\\.${tbl} enable row level security`, "i"));
  }
  assert.match(sql, /revoke select \(key_hash\) on public\.ac_api_keys/i);
  assert.match(sql, /revoke select \(encrypted_secret\) on public\.ac_webhooks/i);
});
