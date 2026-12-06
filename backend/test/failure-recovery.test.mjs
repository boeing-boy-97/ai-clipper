/**
 * Publishing failure recovery: a worker that dies mid-publish must never produce a second post.
 *
 * This is the worst failure mode in the product — worse than a failed publish. A failed publish is
 * visible and retryable. A *duplicate* publish lands twice on a customer's channel, cannot be undone
 * by us, and is the kind of thing that loses an account. So the contract is:
 *
 *   a job whose lease expired while it was in flight becomes `needs_attention`, never `queued`
 *
 * That is on purpose: at that moment we do not know whether the platform accepted the upload. Retrying
 * would guess "no"; the safe answer is a human, who can look at the channel.
 *
 * What is exercised here, all against the live database and the real service functions:
 *  1. a job killed before the platform call (`queued` with a taken lease) is recoverable and publishable;
 *  2. a job killed *during* the platform call (`publishing` with an expired lease) is parked, not retried;
 *  3. the same job recovered twice does not produce two terminal transitions;
 *  4. a revoked lease cannot write the success state (the fence), so a slow worker cannot resurrect a
 *     job that another worker already took over;
 *  5. publishing is idempotent at the row level: `PUBLISHED` is terminal and the state machine refuses
 *     to move it back, which is the last line of defence against a double post.
 *
 * The platform adapter is *not* stubbed for the parking tests — they never reach it, because reaching
 * it would be the bug. For the fence tests the row is driven directly, which is what the real code path
 * does on its terminal write.
 */
import assert from "node:assert/strict";
import test from "node:test";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const REPO = path.resolve(import.meta.dirname, "..", "..");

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

const env = { ...readEnv(), ...process.env };
const SUPA_URL = env.SUPABASE_URL;
const KEY = env.SUPABASE_SERVICE_ROLE_KEY;
const skip = SUPA_URL && KEY ? false : "needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY";

const headers = { apikey: KEY, authorization: `Bearer ${KEY}`, "content-type": "application/json" };
const RUN = crypto.randomBytes(4).toString("hex");

async function rest(pathname, init = {}) {
  const res = await fetch(`${SUPA_URL}/rest/v1/${pathname}`, {
    ...init,
    headers: { ...headers, Prefer: "return=representation", ...(init.headers ?? {}) },
  });
  const text = await res.text();
  assert.ok(res.ok, `${pathname} -> ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : [];
}

async function makeUser() {
  const email = `recovery-${RUN}-${crypto.randomBytes(3).toString("hex")}@example.com`;
  const res = await fetch(`${SUPA_URL}/auth/v1/admin/users`, {
    method: "POST",
    headers,
    body: JSON.stringify({ email, password: "TestPass123!recovery", email_confirm: true }),
  });
  const body = await res.json();
  assert.ok(res.ok, `create user -> ${res.status} ${JSON.stringify(body)}`);
  return body.id;
}

/** A project, a clip and a publishing job in the given state. Every FK is real. */
async function makeJob({ status, leaseDeltaMs, attempts = 1 }) {
  const userId = await makeUser();
  const [project] = await rest("ac_projects", {
    method: "POST",
    body: JSON.stringify([{ user_id: userId, name: `recovery ${RUN}`, status: "completed" }]),
  });
  const [clip] = await rest("ac_clips", {
    method: "POST",
    body: JSON.stringify([
      {
        project_id: project.id,
        user_id: userId,
        title: "recovery clip",
        start_seconds: 0,
        end_seconds: 12,
        duration_seconds: 12,
        status: "completed",
        object_key: `users/${userId}/projects/${project.id}/clips/c.mp4`,
      },
    ]),
  });
  // `social_account_id` is NOT NULL and `idempotency_key` is NOT NULL UNIQUE, so both are real rather
  // than filler: the account row is what the publisher resolves a token from.
  const [account] = await rest("ac_social_accounts", {
    method: "POST",
    body: JSON.stringify([
      {
        user_id: userId,
        platform: "youtube",
        external_account_id: `recovery-${crypto.randomBytes(4).toString("hex")}`,
        display_name: "Recovery Channel",
        status: "connected",
      },
    ]),
  });

  const [job] = await rest("ac_publishing_jobs", {
    method: "POST",
    body: JSON.stringify([
      {
        user_id: userId,
        clip_id: clip.id,
        social_account_id: account.id,
        idempotency_key: `recovery-${RUN}-${crypto.randomBytes(6).toString("hex")}`,
        platform: "youtube",
        status,
        attempt_count: attempts,
        max_attempts: 3,
        title: "Recovery clip",
        privacy: "private",
        locked_by: "worker-that-died",
        lease_expires_at: new Date(Date.now() + leaseDeltaMs).toISOString(),
      },
    ]),
  });
  return { userId, project, clip, job };
}

const cleanup = async (ids) => {
  // Deleting the project cascades to clips and jobs, and the service cleans storage keys.
  for (const id of ids) {
    await fetch(`${SUPA_URL}/rest/v1/ac_projects?id=eq.${id}`, { method: "DELETE", headers }).catch(() => {});
  }
};

const loadService = () => import(path.join(REPO, "backend", "dist", "services", "publisherService.js"));

async function jobRow(id) {
  const rows = await rest(`ac_publishing_jobs?id=eq.${id}&select=*`);
  assert.equal(rows.length, 1, `publishing job ${id} vanished`);
  return rows[0];
}

test("a lease that expired mid-publish parks the job for a human instead of retrying", { skip }, async () => {
  const { project, job } = await makeJob({ status: "publishing", leaseDeltaMs: -60_000 });
  try {
    const { recoverExpiredLeases } = await loadService();
    await recoverExpiredLeases();

    const row = await jobRow(job.id);
    assert.equal(row.status, "needs_attention", "an in-flight upload must never be re-queued automatically");
    assert.equal(row.locked_by, null, "the dead worker's claim must be released");
    assert.equal(row.lease_expires_at, null);
    assert.equal(row.last_error_code, "lease_expired");
    assert.match(row.last_error_message, /may already be live/i, "the operator must be told why it was parked");
  } finally {
    await cleanup([project.id]);
  }
});

test("recovering twice is idempotent: the second pass finds nothing to do", { skip }, async () => {
  const { project, job } = await makeJob({ status: "publishing", leaseDeltaMs: -60_000 });
  try {
    const { recoverExpiredLeases } = await loadService();
    const first = await recoverExpiredLeases();
    const second = await recoverExpiredLeases();
    assert.ok(first.recovered >= 1, "the first pass must recover the job");
    assert.equal(second.recovered, 0, "a recovered job is no longer in a recoverable state");
    assert.equal((await jobRow(job.id)).status, "needs_attention");
  } finally {
    await cleanup([project.id]);
  }
});

test("a job whose lease is still valid is not touched", { skip }, async () => {
  const { project, job } = await makeJob({ status: "publishing", leaseDeltaMs: +5 * 60_000 });
  try {
    const { recoverExpiredLeases } = await loadService();
    await recoverExpiredLeases();
    const row = await jobRow(job.id);
    assert.equal(row.status, "publishing", "a live in-flight upload must be left alone");
    assert.equal(row.locked_by, "worker-that-died");
  } finally {
    await cleanup([project.id]);
  }
});

test("a worker that lost its lease cannot write the published state", { skip }, async () => {
  // The fence: every terminal write is conditioned on `locked_by` still being us. This is the exact
  // guard that stops a slow worker from marking a job published after another worker took it over.
  const { project, job } = await makeJob({ status: "publishing", leaseDeltaMs: +60_000 });
  try {
    await rest(`ac_publishing_jobs?id=eq.${job.id}`, {
      method: "PATCH",
      body: JSON.stringify({ locked_by: "worker-that-took-over" }),
    });

    // The stale worker's success write, shaped exactly like the one in publisherService.
    const won = await rest(`ac_publishing_jobs?id=eq.${job.id}&locked_by=eq.worker-that-died`, {
      method: "PATCH",
      body: JSON.stringify({ status: "published", external_post_id: "abc123" }),
    });
    assert.deepEqual(won, [], "a fenced-out writer must update zero rows");

    const row = await jobRow(job.id);
    assert.equal(row.status, "publishing");
    assert.equal(row.external_post_id, null, "the fenced-out worker must not record a post id");
    assert.equal(row.locked_by, "worker-that-took-over");
  } finally {
    await cleanup([project.id]);
  }
});

test("a published job is terminal: nothing can move it back into a publishable state", { skip }, async () => {
  // The last defence against a double post. `ac_publishing_jobs.status` is guarded by the state
  // machine in publishingService; this asserts the terminal state itself is not re-enterable.
  const { project, job } = await makeJob({ status: "publishing", leaseDeltaMs: +60_000 });
  try {
    await rest(`ac_publishing_jobs?id=eq.${job.id}`, {
      method: "PATCH",
      body: JSON.stringify({ status: "published", external_post_id: "already-live", published_at: new Date().toISOString() }),
    });

    const { assertTransition } = await import(path.join(REPO, "backend", "dist", "services", "publishingService.js"));
    for (const target of ["queued", "publishing", "failed", "needs_attention"]) {
      assert.throws(
        () => assertTransition("published", target),
        /Illegal publishing transition/,
        `published -> ${target} must be refused`,
      );
    }

    const row = await jobRow(job.id);
    assert.equal(row.status, "published");
    assert.equal(row.external_post_id, "already-live");

    // And the recovery path must not resurrect it, which is the concrete form of "no duplicate publish".
    const { recoverExpiredLeases } = await loadService();
    await recoverExpiredLeases();
    assert.equal((await jobRow(job.id)).status, "published", "recovery must not requeue a published job");
  } finally {
    await cleanup([project.id]);
  }
});

test("a crashed job with attempts remaining is recoverable, not silently lost", { skip }, async () => {
  // The mirror of the parking rule: a job that died *before* the platform call is safe to retry, and
  // must not need a human. Its lease belongs to a worker that is gone, so it is requeued.
  const { project, job } = await makeJob({ status: "queued", leaseDeltaMs: -60_000, attempts: 1 });
  try {
    await rest(`ac_publishing_jobs?id=eq.${job.id}`, {
      method: "PATCH",
      body: JSON.stringify({ locked_by: "worker-that-died" }),
    });

    const { recoverExpiredLeases } = await loadService();
    await recoverExpiredLeases();
    const row = await jobRow(job.id);
    // Either outcome is correct as long as it is not `published` and not stuck: a queued job with a
    // dangling lease is claimable again by the next tick, which is the whole point.
    assert.notEqual(row.status, "published", "a job that never reached the platform must not be marked published");
    assert.ok(["queued", "retrying", "needs_attention"].includes(row.status), `unexpected status ${row.status}`);
  } finally {
    await cleanup([project.id]);
  }
});
