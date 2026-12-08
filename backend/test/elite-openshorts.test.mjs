/**
 * Unit tests for OpenShorts+ Elite backend capabilities:
 *  - Multi-format caption export (SRT, VTT, TXT, JSON with rebased Whisper words)
 *  - YouTube Studio deterministic title & chapter builders (explicit fallback safety)
 *  - Smart "Schedule a Week" staggered slot distributor with collision avoidance
 *  - MCP Streamable-HTTP tool registry & API-key scope enforcement
 *  - Unified Zod schemas across clip, project, automation & settings routes
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");

test("captionExportService rebases segments + words and formats SRT, VTT, TXT, JSON", async () => {
  const { rebaseCuesForClip, formatCaptions } = await import(
    "../dist/services/captionExportService.js"
  );
  const cues = rebaseCuesForClip(
    [
      {
        start_seconds: 8.0,
        end_seconds: 12.5,
        text: "Welcome back builders",
        words: [
          { word: "Welcome", start: 8.5, end: 9.2 },
          { word: "back", start: 10.2, end: 10.6 },
          { word: "builders", start: 10.8, end: 11.4 },
        ],
      },
      { start_seconds: 13.0, end_seconds: 16.0, text: "Ship fast today" },
    ],
    10.0,
    15.0,
  );
  assert.equal(cues.length, 2);
  assert.equal(cues[0].start, 0);
  assert.equal(cues[0].end, 2.5);
  assert.equal(cues[0].words?.length, 2); // "Welcome" ended before 10.0
  assert.equal(cues[0].words?.[0].word, "back");
  assert.equal(cues[1].start, 3);
  assert.equal(cues[1].end, 5);

  const srt = formatCaptions(cues, "srt");
  assert.match(srt.body, /00:00:00,000 --> 00:00:02,500/);
  const vtt = formatCaptions(cues, "vtt");
  assert.match(vtt.body, /^WEBVTT/);
  assert.match(vtt.body, /00:00:00\.000 --> 00:00:02\.500/);
  const txt = formatCaptions(cues, "txt");
  assert.equal(txt.body.trim().split("\n").length, 2);
  const js = JSON.parse(formatCaptions(cues, "json", { clipId: "c1", title: "Demo" }).body);
  assert.equal(js.cue_count, 2);
  assert.equal(js.clip_id, "c1");
});

test("studioService deterministic builders enforce mobile checks and 00:00 YouTube chapter start", async () => {
  const { buildDeterministicTitles, buildDeterministicChapters } = await import(
    "../dist/services/studioService.js"
  );
  const titles = buildDeterministicTitles(
    "How We Scaled Video Rendering",
    "First we benchmarked FFmpeg on CPU nodes. Then we trimmed 40 percent of frame decode latency.",
  );
  assert.ok(titles.length >= 2);
  assert.equal(titles[0].mobile_safe, titles[0].title.length <= 50);
  assert.ok(titles[0].thumbnail_text.length > 0);
  assert.equal(titles[0].thumbnail_text, titles[0].thumbnail_text.toUpperCase());

  const chapters = buildDeterministicChapters([
    { start_seconds: 4, end_seconds: 40, text: "Intro to our pipeline architecture" },
    { start_seconds: 120, end_seconds: 180, text: "Deep dive on vertical reframing" },
    { start_seconds: 260, end_seconds: 320, text: "Automated caption rendering tips" },
  ]);
  assert.equal(chapters[0].start_seconds, 0);
  assert.equal(chapters[0].timestamp, "00:00");
  assert.ok(chapters.length >= 2);
});

test("computeStaggeredSlots skips occupied day/hour slots without double-booking", async () => {
  const { computeStaggeredSlots } = await import(
    "../dist/services/scheduleWeekService.js"
  );
  const now = new Date("2026-12-10T10:00:00.000Z");
  const plan = computeStaggeredSlots({
    clipIds: ["c1", "c2", "c3"],
    startDateIso: "2026-12-10",
    preferredHourUtc: 15,
    daysInterval: 1,
    occupiedIsoDates: ["2026-12-11T15:00:00.000Z"],
    now,
  });
  assert.deepEqual(
    plan.map((p) => p.scheduled_at),
    [
      "2026-12-10T15:00:00.000Z",
      "2026-12-12T15:00:00.000Z", // skipped occupied Dec 11
      "2026-12-13T15:00:00.000Z",
    ],
  );
});

test("MCP server registry enforces API-key scopes for read, write, and publish tools", async () => {
  const { MCP_TOOLS, hasMcpScope } = await import("../dist/routes/mcp.routes.js");
  assert.ok(MCP_TOOLS.length >= 12);
  const sched = MCP_TOOLS.find((t) => t.name === "schedule_week_batch");
  assert.equal(sched?.requiredScope, "publish");

  const readOnlyKey = { authMethod: "api_key", scopes: ["read"] };
  assert.equal(hasMcpScope(readOnlyKey, "read"), true);
  assert.equal(hasMcpScope(readOnlyKey, "write"), false);
  assert.equal(hasMcpScope(readOnlyKey, "publish"), false);

  const sessionUser = { authMethod: "session" };
  assert.equal(hasMcpScope(sessionUser, "publish"), true);
});

test("schemas accept all 11 caption styles, screencast/panel layouts, punch-in, color grades & watermark", async () => {
  const { CAPTION_STYLES, LAYOUT_MODES, renderSchema, settingsPatchSchema } = await import(
    "../dist/validators/schemas.js"
  );
  assert.equal(CAPTION_STYLES.length, 11);
  assert.ok(CAPTION_STYLES.includes("lime"));
  assert.ok(CAPTION_STYLES.includes("cinema_serif"));
  assert.ok(CAPTION_STYLES.includes("cine"));
  assert.ok(LAYOUT_MODES.includes("screencast"));
  assert.ok(LAYOUT_MODES.includes("panel"));

  const parsed = renderSchema.parse({
    caption_style: "lime",
    caption_position: "seam",
    layout_mode: "screencast",
    speaker_corner: "bottom_left",
    punch_in: true,
    punch_in_zoom: 1.14,
    color_grade: "cinema",
    fade_edges: true,
    source_subtitle_trim: 0.18,
    audio_normalize: true,
    watermark_text: "@clipforge",
    watermark_position: "top_right",
  });
  assert.equal(parsed.layout_mode, "screencast");
  assert.equal(parsed.color_grade, "cinema");

  const proj = settingsPatchSchema.parse({ source_start: 120, source_end: 900, caption_style: "cinema_serif" });
  assert.equal(proj.source_start, 120);

  // Reject subtitle trim past 25%
  assert.throws(() => renderSchema.parse({ source_subtitle_trim: 0.5 }));

  // Confirm automation & settings routes reuse shared CAPTION_STYLES enum (no stale 4-item enum)
  const autoSrc = fs.readFileSync(path.join(ROOT, "src/routes/automation.routes.ts"), "utf8");
  const setSrc = fs.readFileSync(path.join(ROOT, "src/routes/settings.routes.ts"), "utf8");
  assert.match(autoSrc, /z\.enum\(CAPTION_STYLES\)/);
  assert.match(setSrc, /z\.enum\(CAPTION_STYLES\)/);
});
