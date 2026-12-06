/**
 * Internal endpoints must be reachable only with the configured worker token.
 *
 * This exists because a draft of the automation hand-off compared the request header to *itself*
 * (`token !== req.headers["x-worker-token"]`), which is always false and left an endpoint that can
 * create publishing jobs for any tenant open to the public. The bug was caught by hand; this test
 * makes sure the shape of the check cannot regress silently, by asserting the real behaviour of the
 * built server rather than the source text.
 */
import assert from "node:assert/strict";
import test from "node:test";

const BASE = process.env.API_URL ?? "http://localhost:8080";
/**
 * Only the *negative* cases run unconditionally: they are the security-critical ones and need no
 * secret. The positive case skips when the token is not supplied rather than guessing a default,
 * because guessing is how a test passes in CI while the deployed check is wrong.
 */
const TOKEN = process.env.WORKER_TOKEN;

test("automation tick rejects a caller with no worker token", async () => {
  const res = await fetch(`${BASE}/api/v1/automation/tick`, { method: "POST" });
  // 401 rather than 403: "no valid credential" is kept distinct from "valid credential, wrong scope"
  // so an operator's report is actionable. See service-auth.test.mjs for the scope case.
  assert.equal(res.status, 401);
});

test("automation tick rejects a wrong worker token", async () => {
  const res = await fetch(`${BASE}/api/v1/automation/tick`, {
    method: "POST",
    headers: { "x-worker-token": "definitely-not-the-configured-token" },
  });
  assert.equal(res.status, 401);
});

test("automation tick accepts the configured worker token", { skip: TOKEN ? false : "WORKER_TOKEN not set" }, async () => {
  const res = await fetch(`${BASE}/api/v1/automation/tick`, {
    method: "POST",
    headers: { "x-worker-token": TOKEN, "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(Array.isArray(body.data.started), "tick must report what it started");
});

test("run hand-off is not reachable without the worker token", async () => {
  // A user session must not be able to make another tenant's run publish.
  const res = await fetch(
    `${BASE}/api/v1/automation/runs/00000000-0000-0000-0000-000000000000/handoff`,
    { method: "POST" },
  );
  assert.equal(res.status, 401, "hand-off must fail closed without the worker token");
});

test("a wrong worker token is rejected with a bounded 401, never a hang or a 500", async () => {
  // Regression: an unknown token skips the fast env comparison and queries the database.
  // With an unreachable or slow Supabase the lookup must be time-boxed and fail closed
  // as 401 — it must neither hang the request indefinitely nor leak dependency health
  // back to the unauthenticated caller as a 500.
  const start = Date.now();
  const res = await fetch(`${BASE}/api/v1/automation/tick`, {
    method: "POST",
    headers: { "x-worker-token": "definitely-not-the-configured-token" },
    signal: AbortSignal.timeout(20_000),
  });
  const elapsed = Date.now() - start;
  assert.equal(res.status, 401, "an unknown token must be refused as 401, not 500");
  assert.ok(elapsed < 20_000, `the refusal must be bounded, took ${elapsed}ms`);
});
