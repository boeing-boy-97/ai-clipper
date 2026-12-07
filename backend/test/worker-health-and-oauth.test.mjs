import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const BACKEND_ROOT = path.resolve(import.meta.dirname, "..");
const REPO_ROOT = path.resolve(BACKEND_ROOT, "..");

test("classifyWorkerHeartbeat enforces real dependency checks and 120s TTL", async () => {
  const { classifyWorkerHeartbeat } = await import("../dist/services/workerHealthService.js");
  const now = Date.now();
  const freshIso = new Date(now - 10_000).toISOString();
  const staleIso = new Date(now - 180_000).toISOString();

  const healthy = classifyWorkerHeartbeat({
    worker_id: "w-1",
    status: "online",
    processing_status: "idle",
    current_job_id: null,
    queue_channel: "ac:jobs:new",
    queue_connected: true,
    ffmpeg_available: true,
    storage_ready: true,
    jobs_completed: 4,
    jobs_failed: 1,
    last_heartbeat_at: freshIso,
  }, now);
  assert.equal(healthy.status, "online");
  assert.equal(healthy.jobs_completed, 4);
  assert.equal(healthy.jobs_failed, 1);

  // Must NEVER claim healthy when FFmpeg is missing even if status='online' and fresh.
  const noFfmpeg = classifyWorkerHeartbeat({
    worker_id: "w-2",
    status: "online",
    queue_connected: true,
    ffmpeg_available: false,
    storage_ready: true,
    last_heartbeat_at: freshIso,
  }, now);
  assert.equal(noFfmpeg.status, "degraded");

  const noQueue = classifyWorkerHeartbeat({
    worker_id: "w-3",
    status: "online",
    queue_connected: false,
    ffmpeg_available: true,
    storage_ready: true,
    last_heartbeat_at: freshIso,
  }, now);
  assert.equal(noQueue.status, "degraded");

  const noStorage = classifyWorkerHeartbeat({
    worker_id: "w-4",
    status: "online",
    queue_connected: true,
    ffmpeg_available: true,
    storage_ready: false,
    last_heartbeat_at: freshIso,
  }, now);
  assert.equal(noStorage.status, "degraded");

  const stale = classifyWorkerHeartbeat({
    worker_id: "w-5",
    status: "online",
    queue_connected: true,
    ffmpeg_available: true,
    storage_ready: true,
    last_heartbeat_at: staleIso,
  }, now);
  assert.equal(stale.status, "offline");
  assert.ok(stale.stale_seconds >= 180);

  const stopped = classifyWorkerHeartbeat({
    worker_id: "w-6",
    status: "offline",
    queue_connected: true,
    ffmpeg_available: true,
    storage_ready: true,
    last_heartbeat_at: freshIso,
  }, now);
  assert.equal(stopped.status, "offline");
});

test("env.youtubeOauth supports YOUTUBE_CLIENT_* primary and GOOGLE_CLIENT_* fallback aliases", () => {
  const run = (extraEnv) => {
    const res = spawnSync(
      process.execPath,
      ["-e", 'import("./dist/config/env.js").then(({ env }) => console.log(JSON.stringify(env.youtubeOauth)))'],
      { cwd: BACKEND_ROOT, env: { PATH: process.env.PATH, NODE_ENV: "development", ...extraEnv }, encoding: "utf8" },
    );
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout.trim().split("\n").pop());
  };

  const fromGoogle = run({
    GOOGLE_CLIENT_ID: "  google-id.apps.googleusercontent.com  ",
    GOOGLE_CLIENT_SECRET: '"google-secret-val"',
    YOUTUBE_REDIRECT_URI: "https://ai-clipper-nye3.onrender.com/api/v1/social/youtube/callback",
  });
  assert.equal(fromGoogle.clientId, "google-id.apps.googleusercontent.com");
  assert.equal(fromGoogle.clientSecret, "google-secret-val");
  assert.equal(fromGoogle.redirectUri, "https://ai-clipper-nye3.onrender.com/api/v1/social/youtube/callback");

  const precedence = run({
    YOUTUBE_CLIENT_ID: "yt-primary-id",
    YOUTUBE_CLIENT_SECRET: "yt-primary-secret",
    GOOGLE_CLIENT_ID: "google-fallback-id",
    GOOGLE_CLIENT_SECRET: "google-fallback-secret",
  });
  assert.equal(precedence.clientId, "yt-primary-id");
  assert.equal(precedence.clientSecret, "yt-primary-secret");
});

test("YouTube OAuth callback redirects cleanly to /social-accounts on access_denied or missing params", async () => {
  const { buildApp } = await import("../dist/app.js");
  const app = buildApp();
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  try {
    const { port } = server.address();
    const r1 = await fetch(`http://127.0.0.1:${port}/api/v1/social/youtube/callback?error=access_denied`, {
      redirect: "manual",
    });
    assert.equal(r1.status, 302);
    const loc1 = new URL(r1.headers.get("location"));
    assert.equal(loc1.pathname, "/social-accounts");
    assert.equal(loc1.searchParams.get("platform"), "youtube");
    assert.equal(loc1.searchParams.get("oauth_error"), "access_denied");

    const r2 = await fetch(`http://127.0.0.1:${port}/api/v1/social/youtube/callback`, {
      redirect: "manual",
    });
    assert.equal(r2.status, 302);
    const loc2 = new URL(r2.headers.get("location"));
    assert.equal(loc2.searchParams.get("oauth_error"), "missing_params");
  } finally {
    server.close();
  }
});

test("youtubeAdapter classifies expired OAuth token (401), quota (403/429), and succeeds on resumable upload", async () => {
  const { youtubeAdapter } = await import("../dist/publishing/adapters/youtube.js");
  const origFetch = globalThis.fetch;
  try {
    // 1. Happy-path resumable upload via signed videoUrl
    const seen = [];
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      seen.push({ url: u, method: init?.method ?? "GET" });
      if (u === "https://storage.example/clip.mp4") {
        return new Response(new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]), { status: 200 });
      }
      if (u.includes("upload/youtube/v3/videos")) {
        return new Response(null, {
          status: 200,
          headers: { location: "https://upload.example/resumable-session-1" },
        });
      }
      if (u === "https://upload.example/resumable-session-1") {
        return new Response(JSON.stringify({ id: "dQw4w9WgXcQ" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected fetch: ${u}`);
    };

    const ok = await youtubeAdapter.publish({
      videoUrl: "https://storage.example/clip.mp4",
      accessToken: "mock-token",
      title: "Reliable AI video worker",
      description: "Automated Shorts clip",
      hashtags: ["ai", "shorts"],
      tags: ["clipforge"],
      privacy: "unlisted",
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.externalPostId, "dQw4w9WgXcQ");
    assert.ok(seen.some((s) => s.url.includes("uploadType=resumable")));

    // 2. Expired OAuth token -> token_invalid, non-retryable
    globalThis.fetch = async (url) => {
      if (String(url) === "https://storage.example/clip.mp4") {
        return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
      }
      return new Response(JSON.stringify({ error: { message: "Invalid Credentials" } }), { status: 401 });
    };
    const expired = await youtubeAdapter.publish({
      videoUrl: "https://storage.example/clip.mp4",
      accessToken: "expired-token",
      title: "Test",
      description: "Test",
      hashtags: [],
      privacy: "private",
    });
    assert.equal(expired.ok, false);
    assert.equal(expired.errorCode, "token_invalid");
    assert.equal(expired.retryable, false);

    // 3. Quota exceeded -> rate_limited, retryable
    globalThis.fetch = async (url) => {
      if (String(url) === "https://storage.example/clip.mp4") {
        return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
      }
      return new Response("quotaExceeded: daily limit reached", { status: 403 });
    };
    const quota = await youtubeAdapter.publish({
      videoUrl: "https://storage.example/clip.mp4",
      accessToken: "valid-token",
      title: "Test",
      description: "Test",
      hashtags: [],
      privacy: "private",
    });
    assert.equal(quota.ok, false);
    assert.equal(quota.errorCode, "rate_limited");
    assert.equal(quota.retryable, true);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("migration 012 defines dependency-verified heartbeat columns with RLS enabled and no public policies", () => {
  const sql = fs.readFileSync(path.join(REPO_ROOT, "database/migrations/012_worker_heartbeats.sql"), "utf8");
  for (const col of [
    "worker_id",
    "status",
    "processing_status",
    "current_job_id",
    "queue_connected",
    "ffmpeg_available",
    "storage_ready",
    "jobs_completed",
    "jobs_failed",
    "last_error",
    "last_heartbeat_at",
  ]) {
    assert.ok(sql.includes(col), `missing column ${col} in 012_worker_heartbeats.sql`);
  }
  assert.match(sql, /enable row level security/i);
  assert.doesNotMatch(sql, /create policy/i, "ac_worker_heartbeats must stay deny-by-default for client roles");
});

test("YouTube OAuth requests only minimal scopes (youtube.upload and youtube.readonly)", () => {
  const oauthSrc = fs.readFileSync(path.join(BACKEND_ROOT, "src/services/oauthService.ts"), "utf8");
  assert.ok(oauthSrc.includes("https://www.googleapis.com/auth/youtube.upload"));
  assert.ok(oauthSrc.includes("https://www.googleapis.com/auth/youtube.readonly"));
  assert.ok(!oauthSrc.includes("https://www.googleapis.com/auth/youtube.force-ssl"));
  assert.ok(!oauthSrc.includes("https://www.googleapis.com/auth/youtube\""));
});
