# Known limitations

Written to be read before a launch decision. Nothing here is a guess about intent: each item states
what does not work, what that costs the user, and how to close it.

## Blocked by external credentials or platform approval

| Limitation | Status | What it needs | What a user sees today |
|---|---|---|---|
| Real YouTube upload | `IMPLEMENTED, EXTERNAL TEST REQUIRED` | A Google Cloud project, the YouTube Data API enabled, an OAuth client, and a verified channel. YouTube also rate-limits `videos.insert` hard on new projects. | Connect flow, token storage/refresh, resumable upload, duplicate guards and attempt logs all exist. The upload itself has never been run against Google. |
| Real Instagram Reels publish | `IMPLEMENTED, EXTERNAL TEST REQUIRED` | Meta app with `instagram_content_publish`, a Business/Creator account linked to a Facebook Page, and app review for the permissions. | Same: the path is built and the container-then-publish semantics are handled, but no live post has been made. |
| TikTok publishing | `NOT IMPLEMENTED` | TikTok Content Posting API access, which is granted per app after review. | The UI does not offer it. `supportedPlatforms` excludes it, and the API rejects it with a clear error rather than failing silently. |
| AI transcription / moment detection with a real provider | `BLOCKED BY EXTERNAL CREDENTIALS` | `GROQ_API_KEY` / `OPENAI_API_KEY` / `GEMINI_API_KEY`, or BYOK keys added in the app. | Without a key, jobs fail at the transcription stage with a configuration error. They do **not** return fabricated transcripts. This is deliberate: see `docs/audit.md`. |
| End-to-end FFmpeg render | `IMPLEMENTED, EXTERNAL TEST REQUIRED` | A machine with ffmpeg + ffprobe (the worker image). This sandbox has neither and no root. | Cropping, caption burn-in, output validation and quality gates are unit-tested; an actual encoded file has not been produced here. |

## Implemented but deliberately limited

| Limitation | Detail |
|---|---|
| Automation scheduling needs a tick caller | `POST /automation/tick` (worker token) must be called on a schedule — the publisher container or a platform cron. Without a caller, schedules are stored and displayed but nothing fires. The endpoint is safe to over-call: claims are compare-and-set. |
| Automation hand-off needs `API_INTERNAL_URL` | If the worker is not given the API base URL it skips the publishing hand-off, and every workflow behaves manually. This is intentional (fail to "manual", not to "half-automatic"), but it must be configured or auto-publish never happens. |
| Rate limiting is in-process | `backend/src/middleware/rateLimit.ts` uses a per-process `Map`. Behind more than one API instance the effective limit multiplies by the instance count. Fine for a single Railway service; replace with Upstash/Redis before scaling out. |
| Publisher lease recovery is ambiguous by design | A job whose lease expired mid-publish moves to `needs_attention`, never back to `queued`. Someone has to check the platform and decide. This is the only safe answer: automatic retry is how duplicate posts happen. |
| `WORKER_TOKEN` is a single static secret | No rotation, no per-caller identity, no replay protection. It gates endpoints that act across tenants. Rotate by changing the env var in both services. |
| Source import from YouTube is opt-in | `YOUTUBE_DOWNLOAD_ENABLED=true` and a per-project rights attestation. Off by default, because a YouTube URL is not permission to download the media. |
| Google Drive import | Not implemented. It would need a Drive OAuth grant the current YouTube scope does not provide. The endpoint is absent rather than stubbed. |
| ~~Deleting a project does not delete storage objects~~ | **Fixed.** Deletion is two-phase: keys are collected before the cascade, objects are removed after, every delete is prefix-checked against the owner, and an orphan sweep plus a preview-first retention endpoint cover the rest. Verified in `backend/test/storage-cleanup.test.mjs`. |
| Demo mode | A production build with no Supabase config shows a configuration error. `VITE_ALLOW_DEMO=true` opts into a `localStorage` simulation, which is labelled in the UI. It is a demo, not a product. |

## Not implemented

| Item | Why |
|---|---|
| Payments, subscriptions, invoices | No payment provider is integrated. The Usage page tracks real consumption and estimated cost and says plainly that it is not a billing system. No invoice or payment-success data exists anywhere in the product. |
| Team accounts / shared workspaces | Every record is owned by a single `user_id`. There is no org concept in the schema. |
| Multi-instance worker coordination beyond claims | The worker assumes a lease model in `ac_jobs` (`locked_by`, `heartbeat_at`); running many workers is supported by the claim, but there is no global concurrency governor or queue-depth backpressure. |

## Operational notes

| Note | Detail |
|---|---|
| Storage driver must match across services | The API, worker and publisher each read `STORAGE_DRIVER`. Point them at different buckets and a job will render but never publish. |
| The worker needs ffmpeg on `PATH` | Or set `FFMPEG_BIN` / `FFPROBE_BIN`. |
| 1080p60 sources exceed this sandbox's memory | Video work belongs on the worker image, not next to the API. |
| Migrations are idempotent | `database/migrations/*.sql` can be re-applied safely; `database/policies/001_rls.sql` is executable and re-runnable. |

## Verification that remains outstanding before calling this production-ready

1. One real clip rendered end to end by the deployed worker from an uploaded source.
2. One real YouTube Short published to a test channel, including the duplicate guard being observed
   under a forced retry.
3. One real Instagram Reel published, including the container-polling path.
4. A scheduler tick running on Railway for 24h, confirming `maxPerDay` and one-run-at-a-time hold.
5. A worker restart mid-job, confirming the checkpoint resume skips transcription rather than
   re-paying for it.

Until those five have been run against real infrastructure, the honest summary is: **the local and
database-verified surface is complete and tested; live provider execution is not.**

## Updated 2026-12-06

| Item | Status |
|---|---|
| Worker token rotation | **Done.** Named hashed tokens with scopes, expiry and instant revocation; `WORKER_TOKEN`/`WORKER_TOKEN_NEXT` overlap window; CLI in `scripts/rotate-worker-token.mjs`. 10 tests. |
| Distributed rate limiting | **Done.** Postgres-backed shared limiter (`ac_consume_rate_limit`), proven with two OS processes sharing one budget. Falls back to per-instance counting and logs it. |
| Real FFmpeg rendering | **Done.** All three aspect ratios rendered, captions visually confirmed, SRT and thumbnails produced. 8 tests. |
| Real AI transcription/analysis | **Implemented, unverified here** — no provider key. Run `worker/scripts/verify_ai_pipeline.py`; it exits 2 without credentials. |
| Real YouTube/Instagram upload | **Implemented, unverified here** — no authorized account. Run `scripts/verify-publishing.mjs`; it exits 2 without credentials. |
| Storage cleanup | **Done and verified** against the live bucket, including cross-tenant prefix refusal and preview-vs-apply for retention. |
| Failure recovery | **Done and verified.** Real `SIGKILL`ed worker requeued without consuming an attempt; expired publish lease parks in `needs_attention` instead of risking a duplicate post; lease fencing and terminal states asserted. |

### Still open (and honestly small)

| Limitation | Consequence |
|---|---|
| `listPrefix()` is not implemented for R2 | Orphan sweeps and the prefix part of project deletion are Supabase-only. Key-based deletion still works on R2. It throws rather than returning `[]` so this cannot fail silently. |
| Heartbeats are written between stages, not during them | A single render longer than 20 minutes can be requeued while it is still running. Idempotent clip writes stop that from duplicating output, but a mid-render heartbeat is the real fix. |
| No email delivery | Notifications are in-app only. |
| Metrics lag and rate limits | Analytics reflects the last successful platform pull; a metrics failure never fails a publish. |
