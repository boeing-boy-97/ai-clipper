/**
 * Top-level routing contract for the API-only service.
 *
 * The frontend is deployed separately (Vercel); this process serves JSON only.
 * Pinned here so a change cannot accidentally turn the API into a website
 * (SPA fallback) or hide legitimate API 404s:
 *   - /health            -> 200 JSON (Render health probe)
 *   - /robots.txt        -> 200 text/plain, crawlers disallowed
 *   - unknown paths      -> 404 JSON `not_found` (never HTML)
 */
import assert from "node:assert/strict";
import test from "node:test";

// env.ts requires these two at import time regardless of NODE_ENV.
process.env.SUPABASE_URL ||= "https://unit-test.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY ||= "unit-test-service-role-key";

const { buildApp } = await import("../dist/app.js");

async function withServer(fn) {
  const app = buildApp();
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("health endpoint returns ok JSON", async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, "ok");
    assert.equal(body.service, "ai-clipper-api");
  });
});

test("robots.txt disallows crawlers with plain text", async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/robots.txt`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/plain/);
    const body = await res.text();
    assert.match(body, /^User-agent: \*\nDisallow: \/\n?$/);
  });
});

test("unknown top-level path returns honest 404 JSON, not HTML", async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/definitely-not-a-route`);
    assert.equal(res.status, 404);
    assert.match(res.headers.get("content-type") ?? "", /application\/json/);
    const body = await res.json();
    assert.equal(body.success, false);
    assert.equal(body.error.code, "not_found");
  });
});

test("unknown API path returns 404 JSON, not an SPA fallback", async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/v1/definitely-not-a-route`);
    assert.equal(res.status, 404);
    const body = await res.json();
    assert.equal(body.error.code, "not_found");
  });
});
