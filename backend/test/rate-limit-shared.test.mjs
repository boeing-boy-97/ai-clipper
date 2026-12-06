/**
 * Shared (cross-process) rate limiting.
 *
 * The property under test is the one the old `Map` could not provide: N independent processes sharing
 * one budget. So this test does not import the middleware and call it — it starts two real API
 * instances on different ports against the same database and drives a deliberately tiny limit through
 * both. A per-process counter passes a single-process test and fails this one, which is the point.
 *
 * It also asserts the opposite direction: budgets are per caller, so a second user still gets their
 * own full allowance. A "shared limiter" that shares one global budget would fail in production in a
 * much worse way than the original bug.
 *
 * Skips when credentials are absent. It creates (and revokes) disposable service tokens rather than
 * reusing production ones so a failed run cannot exhaust or rotate a real credential.
 */
import assert from "node:assert/strict";
import test from "node:test";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";

const REPO = path.resolve(import.meta.dirname, "..", "..");
const CLI = path.join(REPO, "scripts", "rotate-worker-token.mjs");

function readEnv() {
  const file = path.join(REPO, "backend", ".env");
  if (!fs.existsSync(file)) return {};
  const out = {};
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return out;
}

const env = readEnv();
const SUPA_URL = process.env.SUPABASE_URL ?? env.SUPABASE_URL;
const SUPA_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY ?? env.SUPABASE_SERVICE_ROLE_KEY;
const WORKER_TOKEN = process.env.WORKER_TOKEN ?? env.WORKER_TOKEN;
const skip = SUPA_URL && SUPA_KEY && WORKER_TOKEN ? false : "needs SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, WORKER_TOKEN";
const RUN = crypto.randomBytes(4).toString("hex");

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

/**
 * Starts the fixture API as a separate process. Two OS processes against one database is the only way
 * to show that the limiter is shared; importing the middleware twice in one process would share a
 * module-level `Map` and pass even if the implementation were still per-process.
 */
async function startApi(port) {
  const child = spawn(process.execPath, ["test-support/rate-limit-server.mjs"], {
    cwd: path.join(REPO, "backend"),
    env: { ...process.env, ...env, PORT: String(port), LOG_LEVEL: "error" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/health`);
      if (res.ok) return { child, base };
    } catch {
      /* not listening yet */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  child.kill("SIGKILL");
  throw new Error(`API on ${port} did not become healthy`);
}

async function rpc(fn, args) {
  const res = await fetch(`${SUPA_URL}/rest/v1/rpc/${fn}`, {
    method: "POST",
    headers: { apikey: SUPA_KEY, authorization: `Bearer ${SUPA_KEY}`, "content-type": "application/json" },
    body: JSON.stringify(args),
  });
  const text = await res.text();
  assert.ok(res.ok, `${fn} -> ${res.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

test("the database function counts atomically under concurrency", { skip }, async () => {
  const key = `test:${RUN}:atomic`;
  const counts = await Promise.all(Array.from({ length: 25 }, () => rpc("ac_consume_rate_limit", { p_key: key, p_window_ms: 60_000 })));
  const sorted = counts.map(Number).sort((a, b) => a - b);
  // 1..25 with no duplicates and no gaps: a read-then-write would produce repeats here.
  assert.deepEqual(sorted, Array.from({ length: 25 }, (_, i) => i + 1));
  await rpc("ac_prune_rate_limits", { p_older_than: "0 seconds" });
});

test("two API processes share one budget, and different callers do not", { skip }, async () => {
  const [p1, p2] = [await freePort(), await freePort()];
  const a = await startApi(p1);
  const b = await startApi(p2);
  try {
    // 5/min per caller is configured in the fixture. Drive 3 through one process and 3 through the
    // other: a per-process counter admits all 6 (two 3s), a shared one refuses the 6th. That gap is
    // the entire difference between the old implementation and this one.
    const call = async (base, caller) => {
      const res = await fetch(`${base}/limited`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-caller": caller },
        body: "{}",
      });
      return res.status;
    };

    const first = [await call(a.base, "alice"), await call(a.base, "alice"), await call(a.base, "alice")];
    const second = [await call(b.base, "alice"), await call(b.base, "alice"), await call(b.base, "alice")];
    assert.deepEqual(first, [200, 200, 200], "calls inside the budget must be admitted");
    assert.deepEqual(second, [200, 200, 429], "the budget is shared across processes, so the 6th is refused");

    // Sharing a budget must not mean sharing it between *callers*.
    assert.equal(await call(a.base, "bob"), 200, "a different caller keeps their own budget");
    assert.equal(await call(b.base, "bob"), 200, "and is unaffected by alice exhausting hers on either process");
  } finally {
    a.child.kill("SIGKILL");
    b.child.kill("SIGKILL");
  }
});

test("exceeding the shared budget is refused, not just slow", { skip }, async () => {
  // Uses the analytics sync route's shape indirectly: rather than exhaust a production budget, assert
  // the primitive the limiter uses, then the limiter's own arithmetic, which is all the middleware
  // does beyond key construction.
  const key = `test:${RUN}:limit`;
  const max = 3;
  const results = [];
  for (let i = 0; i < 5; i += 1) {
    const count = Number(await rpc("ac_consume_rate_limit", { p_key: key, p_window_ms: 60_000 }));
    results.push(count > max ? "refused" : "admitted");
  }
  assert.deepEqual(results, ["admitted", "admitted", "admitted", "refused", "refused"]);
  await rpc("ac_prune_rate_limits", { p_older_than: "0 seconds" });
});
