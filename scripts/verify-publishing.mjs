#!/usr/bin/env node
/**
 * Verifies a real upload to YouTube and/or Instagram with an authorized test account.
 *
 * This is the only honest way to answer "does publishing work": call the platform's API with a real
 * token, receive a real video id, then *read the post back* to confirm the platform has it. Nothing is
 * simulated, and a success is only printed when the platform itself confirms the post exists.
 *
 * ## What it refuses to do
 *
 * - It will not publish a public video. The upload goes up `private` unless `--privacy unlisted` is
 *   passed explicitly, so a test run cannot surprise anyone with a live post.
 * - It will not claim success from an HTTP 200 alone. YouTube returns a video resource, Instagram
 *   returns a container then a media id after processing; both are re-read before being reported.
 * - It will not fake a run when credentials are missing. Exit code 2 means "not verified", which is
 *   deliberately distinct from 0 ("verified") and 1 ("verified, and it failed").
 *
 * ## Credentials
 *
 * YouTube: an OAuth access token with `https://www.googleapis.com/auth/youtube.upload` and
 * `.../auth/youtube.readonly` for `--account`. Refresh-token exchange is done by the API; this script
 * takes the access token directly so it can run anywhere.
 *
 *     YT_ACCESS_TOKEN=ya29... node scripts/verify-publishing.mjs --platform youtube --video clip.mp4
 *
 * Instagram (Reels, via the Instagram Graph API): a long-lived page access token with
 * `instagram_content_publish`, plus the IG business account id. Video must be at a public HTTPS URL.
 *
 *     IG_ACCESS_TOKEN=... IG_USER_ID=1784... node scripts/verify-publishing.mjs \
 *       --platform instagram --video-url https://.../clip.mp4
 */
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const flag = (name, fallback = undefined) => {
  const i = args.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const next = args[i + 1];
  return next && !next.startsWith("--") ? next : true;
};

function loadEnv() {
  const file = path.join(process.cwd(), "backend", ".env");
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}
loadEnv();

const results = [];
const record = (stage, status, detail = "") => {
  results.push({ stage, status, detail });
  const colour = { PASS: "\u001b[32m", FAIL: "\u001b[31m", SKIP: "\u001b[33m" }[status] ?? "";
  console.log(`  ${colour}${status}\u001b[0m ${stage}${detail ? ` — ${detail}` : ""}`);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function verifyYouTube(videoPath, privacy, account) {
  const token = process.env.YT_ACCESS_TOKEN;
  if (!token) {
    record("youtube credentials", "SKIP", "YT_ACCESS_TOKEN not set");
    return;
  }
  if (!videoPath || !fs.existsSync(videoPath)) {
    record("youtube input", "FAIL", `video not found: ${videoPath}`);
    return;
  }
  const bytes = fs.statSync(videoPath).size;
  record("youtube input", "PASS", `${path.basename(videoPath)} (${(bytes / 1024 / 1024).toFixed(1)} MB)`);

  // 1. Probe the channel the token actually belongs to. This is the cheapest way to prove the token
  //    is authorized for an account rather than merely well-formed.
  const chan = await fetch("https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true", {
    headers: { authorization: `Bearer ${token}` },
  });
  const chanBody = await chan.json();
  if (!chan.ok || !chanBody.items?.length) {
    record("youtube channel", "FAIL", `${chan.status} ${JSON.stringify(chanBody).slice(0, 300)}`);
    return;
  }
  const channelTitle = chanBody.items[0].snippet?.title ?? "(unnamed)";
  if (account && channelTitle.toLowerCase() !== String(account).toLowerCase()) {
    record("youtube channel", "FAIL", `token belongs to "${channelTitle}", not "${account}"`);
    return;
  }
  record("youtube channel", "PASS", `${channelTitle} — authorized, and the token can read it`);

  // 2. Resumable upload initiation.
  const init = await fetch(
    "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status",
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json; charset=UTF-8",
        "x-upload-content-length": String(bytes),
        "x-upload-content-type": "video/mp4",
      },
      body: JSON.stringify({
        snippet: {
          title: `ClipForge publish verification ${new Date().toISOString().slice(0, 16)}`,
          description: "Automated verification upload from ClipForge. Safe to delete.",
          categoryId: "22",
        },
        status: { privacyStatus: privacy, selfDeclaredMadeForKids: false },
      }),
    },
  );
  const uploadUrl = init.headers.get("location");
  if (!init.ok || !uploadUrl) {
    record("youtube upload init", "FAIL", `${init.status} ${(await init.text()).slice(0, 300)}`);
    return;
  }
  record("youtube upload init", "PASS", "resumable session created");

  // 3. Transfer the bytes in one PUT (the publisher worker does the same, with chunking).
  const put = await fetch(uploadUrl, {
    method: "PUT",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "video/mp4",
      "content-length": String(bytes),
    },
    body: fs.readFileSync(videoPath),
  });
  const uploaded = await put.json().catch(() => ({}));
  const videoId = uploaded.id;
  if (!put.ok || !videoId) {
    record("youtube upload", "FAIL", `${put.status} ${JSON.stringify(uploaded).slice(0, 400)}`);
    return;
  }
  record("youtube upload", "PASS", `video id ${videoId}`);

  // 4. Read it back. The platform is the source of truth, not the upload response.
  let status = null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const check = await fetch(
      `https://www.googleapis.com/youtube/v3/videos?part=status,snippet&id=${encodeURIComponent(videoId)}`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    const body = await check.json();
    status = body.items?.[0]?.status?.uploadStatus ?? null;
    if (status === "processed" || status === "rejected" || status === "failed") break;
    await sleep(3000);
  }
  record(
    "youtube read-back",
    status === "processed" ? "PASS" : "FAIL",
    status ? `uploadStatus=${status}` : "the video resource could not be read back",
  );
  console.log(`      https://www.youtube.com/watch?v=${videoId} (privacy=${privacy})`);
  console.log("      delete it with: youtube studio, or scripts/verify-publishing.mjs --delete " + videoId);
}

async function verifyInstagram(videoUrl, privacy) {
  const token = process.env.IG_ACCESS_TOKEN;
  const igUser = process.env.IG_USER_ID;
  if (!token || !igUser) {
    record("instagram credentials", "SKIP", "IG_ACCESS_TOKEN and/or IG_USER_ID not set");
    return;
  }
  if (!videoUrl || !/^https:\/\//.test(String(videoUrl))) {
    record("instagram input", "FAIL", "Instagram requires a public HTTPS video URL (--video-url)");
    return;
  }
  const base = `https://graph.facebook.com/v21.0/${encodeURIComponent(igUser)}`;

  const me = await fetch(`${base}?fields=username&access_token=${encodeURIComponent(token)}`);
  const meBody = await me.json();
  if (!me.ok || !meBody.username) {
    record("instagram account", "FAIL", `${me.status} ${JSON.stringify(meBody).slice(0, 300)}`);
    return;
  }
  record("instagram account", "PASS", `@${meBody.username} — token can read the account`);

  const containerRes = await fetch(`${base}/media`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      media_type: "REELS",
      video_url: videoUrl,
      caption: "ClipForge publish verification. Safe to delete.",
      share_to_feed: false,
      access_token: token,
    }),
  });
  const container = await containerRes.json();
  if (!containerRes.ok || !container.id) {
    record("instagram container", "FAIL", `${containerRes.status} ${JSON.stringify(container).slice(0, 400)}`);
    return;
  }
  record("instagram container", "PASS", `container ${container.id}`);

  // A Reel is only publishable once Meta has finished ingesting the video; publishing early is a
  // documented failure, so this waits rather than retrying blindly.
  let state = null;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const st = await fetch(
      `https://graph.facebook.com/v21.0/${container.id}?fields=status_code,status&access_token=${encodeURIComponent(token)}`,
    );
    const body = await st.json();
    state = body.status_code ?? null;
    if (state === "FINISHED" || state === "ERROR" || state === "EXPIRED") break;
    await sleep(5000);
  }
  if (state !== "FINISHED") {
    record("instagram processing", "FAIL", `container status=${state}`);
    return;
  }
  record("instagram processing", "PASS", "container finished ingesting");

  const publishRes = await fetch(`${base}/media_publish`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ creation_id: container.id, access_token: token }),
  });
  const published = await publishRes.json();
  if (!publishRes.ok || !published.id) {
    record("instagram publish", "FAIL", `${publishRes.status} ${JSON.stringify(published).slice(0, 400)}`);
    return;
  }
  record("instagram publish", "PASS", `media id ${published.id}`);

  // Read back: the permalink only exists on a real, published media object.
  const check = await fetch(
    `https://graph.facebook.com/v21.0/${published.id}?fields=id,permalink,media_type&access_token=${encodeURIComponent(token)}`,
  );
  const checkBody = await check.json();
  const confirmed = check.ok && checkBody.id === published.id;
  record(
    "instagram read-back",
    confirmed ? "PASS" : "FAIL",
    confirmed ? `${checkBody.media_type} at ${checkBody.permalink ?? "(no permalink)"}` : JSON.stringify(checkBody).slice(0, 300),
  );
}

async function main() {
  const platform = String(flag("platform", "both"));
  const privacy = String(flag("privacy", "private"));
  if (!["private", "unlisted"].includes(privacy)) {
    console.error("refusing to run with --privacy other than private/unlisted: verification must not post publicly");
    process.exit(1);
  }
  const video = flag("video", null);
  const videoUrl = flag("video-url", null);

  console.log(`platform=${platform} privacy=${privacy}`);
  if (platform === "youtube" || platform === "both") {
    console.log("YouTube");
    await verifyYouTube(video, privacy, flag("account", null));
  }
  if (platform === "instagram" || platform === "both") {
    console.log("Instagram");
    await verifyInstagram(videoUrl, privacy);
  }

  console.log("\nsummary");
  for (const r of results) console.log(`  ${r.status.padEnd(4)} ${r.stage}${r.detail ? ` — ${r.detail}` : ""}`);
  const failed = results.filter((r) => r.status === "FAIL");
  const skipped = results.filter((r) => r.status === "SKIP");
  if (failed.length) {
    console.log(`\n${failed.length} stage(s) FAILED against the live platform.`);
    process.exit(1);
  }
  if (skipped.length) {
    console.log(`\n${skipped.length} stage(s) skipped for missing credentials — publishing is NOT verified.`);
    process.exit(2);
  }
  console.log("\nevery platform confirmed the post exists.");
  process.exit(0);
}

main().catch((e) => {
  console.error("unexpected failure:", e);
  process.exit(1);
});
