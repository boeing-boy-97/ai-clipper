import assert from "node:assert/strict";
import test from "node:test";

import { buildYoutubeDescription, youtubeAdapter } from "../dist/publishing/adapters/youtube.js";
import { computeNextRun } from "../dist/services/automationService.js";

test("buildYoutubeDescription deduplicates hashtags case-insensitively and preserves existing body tags", () => {
  const result = buildYoutubeDescription("Check out this highlight #shorts", ["#Shorts", "#shorts", "AI_Clipper", "#ai_clipper"]);
  assert.equal(result, "Check out this highlight #shorts\n\n#AI_Clipper");
});

test("buildYoutubeDescription returns clamped body when all hashtags are already present", () => {
  const longBody = "a".repeat(5200);
  const result = buildYoutubeDescription(longBody, []);
  assert.equal(result.length, 4900);
});

test("youtubeAdapter.publish rejects when both videoPath and videoUrl are missing", async () => {
  const res = await youtubeAdapter.publish({
    accessToken: "tok",
    accountId: "UC123",
    title: "Test Short",
    description: "Desc",
    captionOrDescription: "Desc",
    hashtags: ["#Shorts"],
    tags: [],
    privacy: "private",
  });
  assert.equal(res.ok, false);
  assert.equal(res.retryable, false);
  assert.equal(res.errorCode, "no_media");
});

test("youtubeAdapter.publish performs resumable upload from signed videoUrl and enforces tag budget", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  const sampleBytes = Uint8Array.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);

  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url) === "https://storage.example/clip.mp4") {
      return new Response(sampleBytes, { status: 200 });
    }
    if (String(url).startsWith("https://www.googleapis.com/upload/youtube/v3/videos")) {
      return new Response(null, {
        status: 200,
        headers: { location: "https://www.googleapis.com/upload/youtube/v3/session/abc" },
      });
    }
    if (String(url) === "https://www.googleapis.com/upload/youtube/v3/session/abc") {
      return new Response(JSON.stringify({ id: "dQw4w9WgXcQ" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error(`unexpected fetch: ${url}`);
  };

  try {
    const oversizedTags = Array.from({ length: 40 }, (_, i) => `keyword_phrase_${i}_padding_text`);
    const res = await youtubeAdapter.publish({
      accessToken: "ya29.test",
      accountId: "UC123",
      videoUrl: "https://storage.example/clip.mp4",
      title: "My Vertical Clip",
      description: "Clip summary",
      captionOrDescription: "Clip summary",
      hashtags: ["#Shorts", "#shorts", "#Demo"],
      tags: oversizedTags,
      privacy: "unlisted",
    });

    assert.equal(res.ok, true);
    assert.equal(res.externalPostId, "dQw4w9WgXcQ");
    assert.equal(res.externalPostUrl, "https://www.youtube.com/shorts/dQw4w9WgXcQ");
    assert.equal(calls.length, 3);

    const initCall = calls[1];
    assert.equal(initCall.init.headers["X-Upload-Content-Length"], String(sampleBytes.byteLength));
    const initBody = JSON.parse(initCall.init.body);
    assert.equal(initBody.status.privacyStatus, "unlisted");
    assert.equal(initBody.snippet.description, "Clip summary\n\n#Shorts #Demo");
    const totalTagChars = initBody.snippet.tags.join(",").length;
    assert.ok(totalTagChars <= 500, `expected tag chars <= 500, got ${totalTagChars}`);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("youtubeAdapter.publish classifies 401, 403 quota, 403 forbidden, and 429 accurately", async () => {
  const originalFetch = globalThis.fetch;
  const cases = [
    { status: 401, body: "Invalid Credentials", code: "token_invalid", retryable: false },
    { status: 403, body: '{"error":{"errors":[{"reason":"quotaExceeded"}]}}', code: "rate_limited", retryable: true },
    { status: 403, body: '{"error":{"errors":[{"reason":"forbidden"}]}}', code: "youtube_forbidden", retryable: false },
    { status: 429, body: "Too Many Requests", code: "rate_limited", retryable: true },
    { status: 503, body: "Backend unavailable", code: "youtube_init_failed", retryable: true },
  ];

  try {
    for (const c of cases) {
      globalThis.fetch = async (url) => {
        if (String(url).includes("storage.example")) {
          return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
        }
        return new Response(c.body, { status: c.status });
      };
      const res = await youtubeAdapter.publish({
        accessToken: "tok",
        accountId: "UC1",
        videoUrl: "https://storage.example/c.mp4",
        title: "Test",
        description: "Body",
        captionOrDescription: "Body",
        hashtags: [],
        tags: [],
        privacy: "private",
      });
      assert.equal(res.ok, false, `status ${c.status}`);
      assert.equal(res.errorCode, c.code, `status ${c.status}`);
      assert.equal(res.retryable, c.retryable, `status ${c.status}`);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("computeNextRun respects full daily interval instead of clamping down to minIntervalMinutes", () => {
  const base = new Date("2026-12-07T00:00:00.000Z");
  const daily = computeNextRun({ intervalMinutes: 1440, minIntervalMinutes: 60 }, base);
  assert.equal(daily, "2026-12-08T00:00:00.000Z");

  const floored = computeNextRun({ intervalMinutes: 5, minIntervalMinutes: 60 }, base);
  assert.equal(floored, "2026-12-07T01:00:00.000Z");

  const systemFloor = computeNextRun({ intervalMinutes: 5 }, base);
  assert.equal(systemFloor, "2026-12-07T00:15:00.000Z");

  assert.equal(computeNextRun({}, base), null);
});
