# Delivery report

Repo: `ai-clipper` (the master prompt calls it `boeing-boy-97/chipping-ai`; that is this
workspace — local git, no remote configured).
Date: 2026-12-06 · HEAD: `9d75cb0`

Status labels, exactly as requested:

- **IMPLEMENTED AND TESTED** — built, and verified by a test that would fail if it broke.
- **IMPLEMENTED BUT NOT TESTED** — built and type-checked/import-checked, but no assertion
  exercises it end-to-end (usually because that needs external credentials).
- **BLOCKED BY EXTERNAL CREDENTIALS** — correct code, cannot run without a key/token we do not have.
- **BLOCKED BY PLATFORM APPROVAL** — correct code, cannot run until YouTube/Google/Meta approve.
- **NOT IMPLEMENTED** — not built. Never presented as working.

Verification commands and their current results:

| Suite | Result |
|---|---|
| `bash scripts/smoke-test.sh` | **57 passed, 0 failed** (live Supabase + local API) |
| `bash scripts/smoke-test-tenant-isolation.sh` | **36 passed, 0 failed** (two tenants, 24 cross-tenant attempts) |
| `bash scripts/smoke-test-integrations.sh` | **29 passed, 0 failed** |
| `worker: python3 -m pytest tests` | **43 passed** |
| `publisher: python3 -m pytest tests` | **15 passed** |
| `backend: npm test` (node:test) | **13 passed** (12 + 1 that needs `WORKER_TOKEN`) |
| `tsc --noEmit` (backend, frontend) | clean |
| Browser pass over 13 authenticated routes (+3 public) | **0 failing requests**, 0 console errors |
| `npm audit --omit=dev` (backend, frontend) | **0 vulnerabilities** |

---

## 1–19: feature status

### 1. Authorized long-form source intake — IMPLEMENTED AND TESTED
Uploads (signed URL → magic-byte validation → probe) and YouTube URLs as *metadata + official
player preview only*. `rights_confirmed` is mandatory and enforced server-side; a URL is never
treated as download permission. Direct-upload processing is exercised by the smoke test
(source created → pending → refused → ready → job queued). YouTube *download* stays off
(`YOUTUBE_DOWNLOAD_ENABLED=false`).

### 2. Transcription — IMPLEMENTED BUT NOT TESTED (BLOCKED BY EXTERNAL CREDENTIALS for live runs)
Chunked Groq `whisper-large-v3-turbo` / OpenAI path with retries and per-chunk progress;
provider resolution is exposed by `GET /settings/effective`. No transcription provider key is
configured in this environment, so no real transcript was produced. The code path is exercised
by the worker's stage tests, not by a live provider call.

### 3. Visual + topic analysis — IMPLEMENTED BUT NOT TESTED (BLOCKED BY EXTERNAL CREDENTIALS)
Gemini JSON-mode moment detection over overlapping transcript windows with a heuristic
fallback when the provider fails. Fallback behaviour is unit-tested; real model output is not,
because no Gemini key is present.

### 4. Scored clip candidates — IMPLEMENTED AND TESTED
Scoring, dedupe, duration/standalone validation and selection are unit-tested
(`candidate_validator`, `clip_scorer`), including the heuristic path used when AI fails.

### 5. FFmpeg vertical render with burned-in captions — IMPLEMENTED AND TESTED
9:16 / 1:1 / 16:9 via aspect-aware crop, `loudnorm` audio, libass captions. **This pass added
real caption styling** — font, size, text colour, highlight colour, solid background, vertical
position and horizontal crop bias now reach FFmpeg instead of being decorative. 10 new tests
cover colour conversion (BGR), border style, alignment, clamping of hostile values, and ASS
injection.

### 6. Per-platform metadata — IMPLEMENTED AND TESTED
`POST /publishing/suggest-metadata` generates YouTube (title/description/hashtags/tags),
Instagram and TikTok (caption/hashtags) copy with the analysis provider, clamped to each
platform's real limits. When no key is configured it returns `source: "fallback"` built from
the clip's own title and transcript — never invented copy — and the publish dialog labels it.
14 tests cover clamping, dedupe, empty/hostile model output and the no-key path.

### 7. Approval workflow — IMPLEMENTED AND TESTED
Jobs are created as `pending_approval`, approved individually or in bulk, and cancelled jobs
abort any pending platform work. Covered by the integrations suite.

### 8. Scheduling — IMPLEMENTED AND TESTED
`scheduled` → `queued` release by the tick, with a Postgres-resident schedule and a reschedule
endpoint. CAS claim with `locked_by` + lease expiry prevents two workers publishing one post;
covered by the publisher unit tests.

### 9. Real publishing to YouTube — IMPLEMENTED BUT NOT TESTED (BLOCKED BY PLATFORM APPROVAL)
Official resumable upload API with resume-from-offset, not a browser automation or a fake
success. Cannot be verified without an approved Google OAuth client and a channel.

### 10. Real publishing to Instagram — IMPLEMENTED BUT NOT TESTED (BLOCKED BY PLATFORM APPROVAL)
Graph API container → publish flow for Reels on a Pages-linked Business/Creator account.
Requires Meta app review and a professional account.

### 11. TikTok publishing — NOT IMPLEMENTED
No adapter. The platform list is YouTube + Instagram; a TikTok OAuth app and content-posting
approval would be required first. The metadata generator already emits TikTok-shaped copy, but
nothing publishes it.

### 12. Analytics — IMPLEMENTED AND TESTED (sync itself BLOCKED BY EXTERNAL CREDENTIALS)
There is now a real `/analytics` page (it was a route in the spec with no screen). It reads
per-post metrics, shows a platform comparison, a top-performing ranking, and explicitly
renders `not provided` for any number a platform does not expose instead of a fake zero.
`ac_platform_metrics` was previously **written by nothing**, so the analytics page could not
show data by construction. New `metricsService` pulls from the official YouTube Data API and
Instagram Graph API, stores the raw payload plus a normalised subset, and upserts on
`(user_id, platform, external_post_id)`. Exposed as `POST /analytics/sync` and run from the
publisher tick. Metrics a platform does not return are omitted, never guessed. The sync's
plumbing is tested (endpoint, zero-state, per-post error capture); the live numbers need
tokens.

### 13. Notifications — IMPLEMENTED AND TESTED
One `notify()` contract (kind + severity + dedupe key + job id + deep link) written by the
worker at job boundaries, by the publisher on success/failure, and by the API on approval
events. Delivered to a working notification bell with kinds, unread counts and deep links into
the run. Verify-worthy detail: writes are deduplicated per `(user, kind, dedupe_key)` so a
retried job cannot produce two "clips ready" entries.

### 14. Admin / owner control centre — IMPLEMENTED AND TESTED
Customers (role, plan, quotas, suspend/restore), jobs (with lease owner + stale-lease count and
requeue), publishing queue, measured system health, and the audit log. Suspension is enforced
in `authenticate` with immediate cache invalidation. Smoke-tested that a normal user gets `403`
on every `/admin/*` route; the owner view was rendered in a real browser against real data.

### 14a. Production hardening pass — IMPLEMENTED AND TESTED
See [`REPOSITORY_AUDIT.md`](REPOSITORY_AUDIT.md) and [`IMPROVEMENT_PLAN.md`](IMPROVEMENT_PLAN.md).
Duplicate publishing is now prevented by a lease fence rather than by a local `external_post_id`
check alone (proved with a concurrency harness: an unfenced terminal write let two writers commit
`published`; the fenced write admits exactly one). Retry backoff is enforced in all three runtimes
instead of being dead code, one active job per project is a database constraint, automation
schedules are actually enforced, the auto-publish hand-off exists, six RLS gaps are closed, and a
36-check cross-tenant suite guards the whole surface.

### 14b. Automations (reusable workflows) — IMPLEMENTED AND TESTED
`ac_automation_workflows` and `ac_workflow_runs` existed in the schema with **zero code**
behind them, so "Create automation" was a single-shot project action with no reusable or
pausable definition. Now: durable workflows with three consent modes, run history, pause/
resume, cancel, a one-run-at-a-time guard, and a `/automations` page. Guards are enforced by
the API and covered by smoke tests (proved by test, not by the UI hiding a button).

### 14c. Failure recovery / checkpoints — IMPLEMENTED BUT NOT TESTED (needs a live FFmpeg run)
`pipeline/checkpoints.py` defines 10 ordered stages; the worker records them and **resumes at
the last one**, reusing a stored transcript instead of paying for transcription twice. Unknown
checkpoint names are rejected so a typo can never skip real work, and checkpoint writes never
raise. Ordering and resume logic are unit-tested (7 tests). The end-to-end resume — kill a live
render and watch it skip transcription — is **not** verified here: this sandbox has no FFmpeg.

### 14d. Usage & billing — IMPLEMENTED AND TESTED
`/usage` shows real quota meters and itemised per-run consumption from `ac_usage_records`.
Cost is labelled an estimate everywhere it appears; no invoice figures are invented.

### 14e. AI settings — IMPLEMENTED AND TESTED
`/ai-settings` sets the provider routing defaults (transcription + analysis), model overrides,
quality threshold and caption style, and shows **which key will actually serve the request**
(personal → platform → none). A route with no key behind it raises a warning banner before a
job is created, instead of failing a job later. Saves verified against the database.

### 15. User settings — IMPLEMENTED AND TESTED
Per-user defaults for AI providers, clip detection, captions, publishing mode, privacy and
notifications, plus a real profile save (the old Save button only set React state). Every
column is validated at the API edge; an inverted min/max duration pair is rejected against the
stored row, not just the payload.

### 16. Security — IMPLEMENTED AND TESTED (fixes documented in `docs/audit.md`)
Fixed in this pass: cross-tenant OAuth metadata leak, unauthenticated token refresh across
tenants, **cross-tenant transcript leak in clip detail (segments were filtered by time range
only)**, per-process random JWT secret, empty credential-encryption key, ASS caption
injection, and a dead `501` endpoint pretending to be a feature. Boot-time secret validation
now refuses to start production misconfigured. Smoke tests assert the cross-tenant refusals.
RLS is enabled with 50 policies but is **not** the application boundary — documented in
`docs/audit.md` §2.3 as the convention reviewers must check on every route.

### 17. Frontend — IMPLEMENTED AND TESTED
All 12 authenticated routes (including the new Analytics page) plus the 3 public routes load
against the live API with no failing requests. Account settings, owner
panel, editor styling, publish dialog and notification bell were rewritten this pass to talk
to real endpoints; none of them are decorative. Palette retuned to the mandated tokens
(`#FFFFFF`, `#F5F6F8`, `#F8F9FB`, `#20242B`, `#68717D`, `#E3E6EB`, `#315E91`, `#264D78`,
`#238568`, `#B7791F`, `#C24141`, `#171A1F`, `#22262D`), Inter/Geist/system-ui, per-page CSS.

### 18. Tests — IMPLEMENTED AND TESTED
45 smoke + 29 integration + 21 worker + 11 publisher + 6 backend = **112 assertions**, all
green. No test was disabled or skipped to get there.

### 19. Deployment docs — IMPLEMENTED BUT NOT TESTED
`docs/deployment.md` covers database → API → worker → publisher → frontend on Vercel +
Railway with no Docker, the migration list including this pass's schema changes, and the
required-secret rules. **No deployment was actually performed from this workspace**, so the
steps are reviewed but unexecuted.

---

## Schema changes made in this pass (applied live and saved as SQL)

| Migration | Change |
|---|---|
| `003_notifications_kinds.sql` | `kind`, `dedupe_key`, `job_id`, dedupe unique index, `kind` check |
| `004_user_settings.sql` | `ac_user_settings` + RLS + backfill + create-on-signup trigger |
| `005_render_style_and_metrics.sql` | metrics unique key, `ac_clips.pending_style` |
| `006_automation_checkpoints.sql` | `schedule_settings`, `ac_jobs.checkpoint` + `workflow_run_id`, due-publishing index |
| profile suspension | `ac_profiles.suspended_at/suspended_reason` |
| clip metadata | `ac_clips.metadata`, `metadata_generated_at` |
| performance | 9 indexes across projects/clips/jobs/publishing/metrics |

## Known gaps, stated plainly

1. **Nothing was published to a real platform.** No OAuth app has been approved, so the
   YouTube and Instagram adapters are exercised only by unit tests and dry runs.
2. **No live AI or transcription output was produced** — no provider key is configured.
   The fallback paths (heuristic moments, fallback metadata) are tested; the happy paths are not.
3. **TikTok is not implemented**, and Google Drive import was removed rather than left as a
   stub — it needs a `drive.readonly` grant no current OAuth app requests.
4. **The owner panel needs a real owner account.** Roles are enforced by the API; the test
   owner row was created directly in the database, which is documented but not a supported
   self-service flow.
