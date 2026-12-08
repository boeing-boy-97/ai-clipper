import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { youtubeNonVideoReason } from "../dist/services/youtubeService.js";
import { computeAutoTrimEdl } from "../dist/services/silenceTrimService.js";
import { friendlyLogMessage, friendlyStageLabel, stripInternalPaths } from "../dist/utils/friendlyLogs.js";
import {
  SUPPORTED_TRANSLATION_LANGUAGES,
  generateShortScript,
  generateStudioDescription,
  translateCaptionCues,
} from "../dist/services/studioService.js";
import { MCP_TOOLS } from "../dist/routes/mcp.routes.js";
import { buildApp } from "../dist/app.js";

test("youtubeNonVideoReason blocks non-video links and allows single videos", () => {
  assert.ok(youtubeNonVideoReason("https://www.youtube.com/playlist?list=PL1234"));
  assert.ok(youtubeNonVideoReason("https://www.youtube.com/@openai"));
  assert.ok(youtubeNonVideoReason("https://www.youtube.com/channel/UC123456"));
  assert.ok(youtubeNonVideoReason("https://www.youtube.com/results?search_query=podcast"));
  assert.ok(youtubeNonVideoReason("https://www.youtube.com/feed/subscriptions"));
  assert.equal(youtubeNonVideoReason("https://www.youtube.com/watch?v=dQw4w9WgXcQ"), null);
  assert.equal(youtubeNonVideoReason("https://youtu.be/dQw4w9WgXcQ"), null);
  assert.equal(youtubeNonVideoReason("https://www.youtube.com/shorts/dQw4w9WgXcQ"), null);
});

test("computeAutoTrimEdl detects long silent pauses and respects safety cap", () => {
  const res = computeAutoTrimEdl({
    clipStart: 0,
    clipEnd: 20,
    minGapSeconds: 0.7,
    padSeconds: 0.1,
    segments: [
      {
        start_seconds: 0.2,
        end_seconds: 7.5,
        text: "First part of the hook",
        words: [
          { word: "First", start: 0.2, end: 3.5 },
          { word: "hook", start: 3.7, end: 7.5 },
        ],
      },
      {
        start_seconds: 11.0,
        end_seconds: 19.5,
        text: "Second exciting payoff",
        words: [
          { word: "Second", start: 11.0, end: 15.2 },
          { word: "payoff", start: 15.4, end: 19.5 },
        ],
      },
    ],
  });
  assert.equal(res.pauses_removed, 1);
  assert.ok(res.seconds_saved > 2.5);
  assert.ok(res.trimmed_duration < res.original_duration);
  assert.equal(res.edit_segments.length, 2);

  // Excessive >55% silence triggers safety cap and preserves full clip unchanged
  const capped = computeAutoTrimEdl({
    clipStart: 0,
    clipEnd: 20,
    minGapSeconds: 0.7,
    padSeconds: 0.1,
    segments: [
      {
        start_seconds: 0.2,
        end_seconds: 2.0,
        text: "Hi",
        words: [
          { word: "Hi", start: 0.2, end: 1.0 },
          { word: "there", start: 1.1, end: 2.0 },
        ],
      },
      {
        start_seconds: 17.5,
        end_seconds: 19.5,
        text: "Bye",
        words: [
          { word: "Good", start: 17.5, end: 18.4 },
          { word: "bye", start: 18.5, end: 19.5 },
        ],
      },
    ],
  });
  assert.equal(capped.pauses_removed, 0);
  assert.equal(capped.trimmed_duration, 20);
});

test("friendlyLogs strips internal paths and formats stage labels", () => {
  const clean = stripInternalPaths("ffmpeg failed at /tmp/worker-123/clip.mp4 and C:\\Users\\dev\\a.mp4");
  assert.ok(!clean.includes("/tmp/worker-123"));
  assert.ok(!clean.includes("C:\\Users"));
  assert.ok(friendlyStageLabel("transcribing").length > 0);
  assert.ok(friendlyLogMessage("yt-dlp HTTP Error 429 at /var/app/job.py", "importing").length > 0);
});

test("Studio free deterministic fallbacks work without paid AI keys", async () => {
  assert.ok(SUPPORTED_TRANSLATION_LANGUAGES.length >= 20);

  const desc = await generateStudioDescription({
    userId: null,
    projectTitle: "How to Build a Zero Cost Video Clipper",
    segments: [
      { start_seconds: 0, end_seconds: 40, text: "Intro to zero cost clipping with FFmpeg" },
      { start_seconds: 40, end_seconds: 90, text: "Setting up faster whisper locally" },
    ],
  });
  assert.equal(desc.source, "deterministic_fallback");
  assert.ok(desc.description.includes("00:00"));
  assert.ok(desc.hashtags.length >= 3);

  const tr = await translateCaptionCues({
    userId: "00000000-0000-0000-0000-000000000000",
    targetLanguage: "hi",
    cues: [{ start: 0, end: 2.5, text: "Welcome to ClipForgeAI" }],
  });
  assert.equal(tr.target_language, "hi");
  assert.equal(tr.source, "deterministic_fallback");
  assert.equal(tr.cues.length, 1);
  assert.equal(tr.cues[0].index, 1);

  const script = await generateShortScript({
    userId: null,
    topic: "ClipForgeAI open source clipper",
    audience: "podcasters",
    tone: "energetic",
    durationSeconds: 30,
  });
  assert.equal(script.source, "deterministic_fallback");
  assert.ok(script.beats.length >= 4);
  assert.ok(script.full_voiceover.length > 20);
});

test("MCP_TOOLS exposes 16 scoped tools including new OpenShorts parity tools", () => {
  assert.equal(MCP_TOOLS.length, 16);
  const names = new Set(MCP_TOOLS.map((t) => t.name));
  for (const required of [
    "create_project",
    "generate_studio_description",
    "translate_clip_captions",
    "auto_trim_clip_silences",
  ]) {
    assert.ok(names.has(required), `missing MCP tool: ${required}`);
  }
});

test("MCP route uses authenticateMcp (so read-only cf_live_* keys pass POST /mcp)", async () => {
  const { readFileSync } = await import("node:fs");
  const authMod = await import("../dist/middleware/authenticate.js");
  assert.equal(typeof authMod.authenticateMcp, "function");
  const mcpSrc = readFileSync(new URL("../src/routes/mcp.routes.ts", import.meta.url), "utf8");
  assert.ok(mcpSrc.includes("mcpRoutes.post(\"/\", authenticateMcp"));
});

test("in-process Express serves /mcp, /api/v1/mcp alias, and public /api/v1/tools/*", async () => {
  const server = http.createServer(buildApp());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    const r1 = await fetch(`${base}/mcp`);
    assert.equal(r1.status, 200);
    const j1 = await r1.json();
    assert.equal(j1.tools.length, 16);
    assert.equal(j1.version, "1.1.0");

    const rAlias = await fetch(`${base}/api/v1/mcp`);
    assert.equal(rAlias.status, 200);

    const rPostNoAuth = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    assert.equal(rPostNoAuth.status, 401);

    const rStack = await fetch(`${base}/api/v1/tools/free-stack`);
    assert.equal(rStack.status, 200);
    const jStack = await rStack.json();
    assert.equal(jStack.data.mcp_tool_count, 16);
    assert.equal(jStack.data.caption_presets, 11);

    const rBadYt = await fetch(`${base}/api/v1/tools/youtube-check`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "https://www.youtube.com/playlist?list=PL999" }),
    });
    assert.equal(rBadYt.status, 400);

    const rMeta = await fetch(`${base}/api/v1/tools/youtube-metadata`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        topic: "Running AI video clipping completely free",
        brief: "Use existing YouTube captions for free first. Fall back to local faster whisper on CPU. Render crisp vertical clips with FFmpeg and Ollama.",
      }),
    });
    assert.equal(rMeta.status, 200);
    const jMeta = await rMeta.json();
    assert.ok(jMeta.data.options.length >= 3);
    assert.ok(jMeta.data.hashtags.includes("#shorts"));

    const rScript = await fetch(`${base}/api/v1/tools/short-script`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ product_or_topic: "Free auto subtitle tool", duration_seconds: 30 }),
    });
    assert.equal(rScript.status, 200);
    const jScript = await rScript.json();
    assert.ok(jScript.data.beats.length >= 4);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
