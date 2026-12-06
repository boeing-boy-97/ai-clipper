/**
 * Backend unit tests — run with `npm test` (node:test, no new dependencies).
 *
 * These cover the pure logic where a regression would be silent and expensive: platform
 * metadata clamping, publish-time duration limits, and the caption-style split that keeps
 * render-only keys out of the clip table.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { fallbackMetadata, metadataLimits, suggestMetadata } from "../dist/services/metadataService.js";
import { splitStyleFields } from "../dist/services/clipService.js";

test("fallback metadata never invents copy", () => {
  const clip = { title: "Why most intros fail", caption_text: "Because they start with a greeting." };
  const out = fallbackMetadata(clip, ["youtube", "instagram", "tiktok"]);
  assert.equal(out.source, "fallback");
  assert.equal(out.youtube?.title, "Why most intros fail");
  assert.match(out.youtube?.description ?? "", /Because they start/);
  assert.deepEqual(out.youtube?.hashtags, []);
  assert.match(out.instagram?.caption ?? "", /Why most intros fail/);
});

test("fallback clamps to each platform's real limits", () => {
  const long = "word ".repeat(900).trim();
  const out = fallbackMetadata({ title: long, caption_text: long }, ["youtube", "instagram", "tiktok"]);
  assert.ok((out.youtube?.title.length ?? 0) <= metadataLimits.youtube.title);
  assert.ok((out.youtube?.description.length ?? 0) <= metadataLimits.youtube.description);
  assert.ok((out.instagram?.caption.length ?? 0) <= metadataLimits.instagram.caption);
  assert.ok((out.tiktok?.caption.length ?? 0) <= metadataLimits.tiktok.caption);
  // Truncation should not leave a dangling partial word boundary marker
  assert.ok(!out.youtube?.title.endsWith(","));
});

test("fallback handles a clip with no transcript", () => {
  const out = fallbackMetadata({ title: null, caption_text: null }, ["youtube"]);
  assert.equal(out.source, "fallback");
  assert.equal(out.youtube?.title, "Clip");
});

test("suggestMetadata degrades to fallback without an AI key", async () => {
  const previous = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    const out = await suggestMetadata({
      clip: { title: "A title", caption_text: "Some transcript" },
      platforms: ["youtube"],
    });
    assert.equal(out.source, "fallback");
    assert.equal(out.youtube?.title, "A title");
  } finally {
    if (previous !== undefined) process.env.GEMINI_API_KEY = previous;
  }
});

test("render-only style keys never reach the clip table", () => {
  const { styleFields, ...columns } = splitStyleFields({
    title: "New title",
    start_seconds: 4,
    caption_font: "Inter",
    caption_size: 72,
    caption_color: "#FFFFFF",
    caption_background: true,
    keyword_highlight_color: "#FACC15",
    caption_position: "top",
    crop_bias: 0.25,
  });
  assert.deepEqual(Object.keys(columns).sort(), ["start_seconds", "title"]);
  assert.deepEqual(Object.keys(styleFields).sort(), [
    "caption_background", "caption_color", "caption_font",
    "caption_position", "caption_size", "crop_bias", "keyword_highlight_color",
  ]);
});

test("a style-only patch produces no column update", () => {
  const { styleFields, ...columns } = splitStyleFields({ crop_bias: 0.8 });
  assert.deepEqual(columns, {});
  assert.deepEqual(styleFields, { crop_bias: 0.8 });
});

// ── duplicate-publication guards ─────────────────────────────────────────────
test("retry backoff matches the worker and the publisher", async () => {
  const { backoffMs } = await import("../dist/services/publisherService.js");
  // Same table asserted in worker/tests/test_retry_and_fencing.py and
  // publisher/tests/test_publisher_units.py. Divergence means one process claims a retry early.
  const expected = [[1, 15], [2, 60], [3, 240], [4, 960], [5, 1800], [9, 1800]];
  for (const [attempt, seconds] of expected) {
    assert.equal(backoffMs(attempt), seconds * 1000, `attempt ${attempt}`);
  }
});

test("publishing state machine refuses to resurrect a published post", async () => {
  const { assertTransition } = await import("../dist/services/publishingService.js");
  // published is terminal: retrying it is the duplicate-prevention rule.
  assert.throws(() => assertTransition("published", "queued"), /Illegal publishing transition/);
  assert.throws(() => assertTransition("published", "publishing"), /Illegal publishing transition/);
  assert.throws(() => assertTransition("cancelled", "queued"), /Illegal publishing transition/);
  // The legitimate path must still work.
  assertTransition("pending_approval", "queued");
  assertTransition("queued", "publishing");
  assertTransition("publishing", "published");
});

test("a failed publish may be retried but never from published", async () => {
  const { assertTransition } = await import("../dist/services/publishingService.js");
  assertTransition("failed", "queued");
  assertTransition("needs_attention", "queued");
  assert.throws(() => assertTransition("published", "failed"), /Illegal publishing transition/);
});
