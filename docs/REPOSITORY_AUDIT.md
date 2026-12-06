# Repository Audit — ClipForge

**Date:** 2026-12-06
**Commit at audit:** `4c69d25` (branch `master`, clean tree)
**Safety checkpoint:** branch `pre-audit-checkpoint`, tag `audit-baseline-4c69d25`
**Method:** full read of backend/worker/publisher/frontend source, live database introspection via
`information_schema` and `pg_policies`, plus execution of every existing test suite.

This document records the repository **as found**. It is the basis for
[`IMPROVEMENT_PLAN.md`](IMPROVEMENT_PLAN.md). Nothing in this file describes code that was
written after the audit unless it says so explicitly.

---

## 1. Current architecture

Monorepo, three runtimes, one database:

| Piece | Stack | Location | Entry point |
|---|---|---|---|
| Frontend | Vite + React + TypeScript (SPA) | `frontend/` | `src/main.tsx` |
| API | Express + TypeScript (ESM) | `backend/` | `src/server.ts` → `dist/server.js` |
| Processing worker | Python 3.13 + FFmpeg | `worker/` | `python -m app.main` |
| Publishing worker | Python 3.13 | `publisher/` | `python -m app.main` |
| Database / storage / auth | Supabase (Postgres, Storage, GoTrue) | `database/` | — |

**Data flow.** The browser authenticates directly against Supabase Auth and sends the access token
as a bearer token. The API verifies it, then acts on Postgres with the service-role client (RLS is
bypassed server-side, so **every ownership check is application code**). Long-running work is never
done in the API: a row is inserted into `ac_jobs` and the worker claims it. Postgres is the
authoritative queue; Redis is only a wake-up signal and its absence is a graceful degradation
(`backend/src/queue/producer.ts`, `worker/app/queue/consumer.py`).

```
browser ──(Supabase JWT)──> API :8080 ──> Postgres (ac_jobs)
                                            │ claim (optimistic PATCH)
                                            ▼
                             worker ──> storage (Supabase/R2) ──> ac_clips
                                            │
                             publisher ──(YouTube / Instagram APIs)──> ac_publishing_jobs
```

**Credential handling.** Provider API keys and OAuth tokens are encrypted with AES-256-GCM
(`backend/src/security/crypto.ts`, `publisher/app/token_manager/crypto.py`), versioned so a key
rotation does not need a data migration. The master key lives only in the environment and the API
refuses to boot in production without it (`backend/src/config/env.ts`).

---

## 2. Existing features

| Area | State |
|---|---|
| Email/password auth, signup, session, password reset | Present (Supabase GoTrue) |
| Protected routes + role gate (`user`/`owner`/`admin`) | Present |
| Account suspension enforcement | Present, checked in `authenticate` middleware |
| Projects CRUD, per-tenant scoped | Present |
| Source upload (signed PUT, complete-upload verification) | Present |
| YouTube import behind `YOUTUBE_DOWNLOAD_ENABLED` + rights attestation | Present, disabled by default |
| Media probe, audio extraction, chunked transcription, transcript merging | Present |
| AI moment detection, heuristic scoring fallback, candidate validation | Present |
| Vertical/1:1/16:9 render with burned captions (ASS), thumbnails, SRT | Present |
| Output validation (dimensions, duration, size) | Present |
| Clip editing (trim, caption text, style, crop bias) + re-render as a job | Present |
| AI metadata suggestion (platform-clamped) | Present |
| YouTube + Instagram OAuth connect, token refresh, disconnect | Present |
| Publishing state machine with explicit transitions, approval, scheduling, retry, attempts log | Present |
| Publisher lease claiming (duplicate guard) | Present |
| Analytics (aggregates + platform metrics sync) | Present |
| Notifications with dedupe keys, in-app + bell | Present |
| Automations (workflow + runs, 3 consent modes, pause/resume/cancel) | Present |
| Usage tracking (minutes, clips, estimated cost) | Present |
| Owner panel (users, quotas, BYOK, OAuth app config, audit log) | Present |
| BYOK provider credentials (verify, mask, rotate) | Present |
| Per-page CSS design system, 15 pages, responsive | Present |

---

## 3. Existing APIs

15 routers mounted under `/api/v1` (14 authenticated, 1 public OAuth callback path):

`youtube` (public), `auth-check`, `projects`, `sources`, `jobs`, `clips`, `usage`, `social`,
`integrations`, `publishing`, `notifications`, `analytics`, `settings`, `admin`, `automation`, plus
`/social/*/callback` outside the auth middleware.

---

## 4. Database structure

24 `ac_%` tables in `public`, all with RLS **enabled**:

```
ac_audit_logs           ac_clip_candidates      ac_clips                ac_jobs
ac_media_sources        ac_notifications        ac_oauth_app_configs    ac_oauth_states
ac_oauth_tokens         ac_platform_metrics     ac_profiles             ac_projects
ac_provider_credentials ac_publishing_attempts  ac_publishing_jobs      ac_publishing_profiles
ac_render_jobs          ac_social_accounts      ac_transcript_segments  ac_transcripts
ac_usage_records        ac_user_settings        ac_automation_workflows ac_workflow_runs
```

Migrations `001`–`006` exist in `database/migrations/` and match the live schema as of `006`.

---

## 5. Working functionality (verified before any change)

Baseline executed on `4c69d25` against the live Supabase project and a local API instance:

| Suite | Command | Result |
|---|---|---|
| Backend unit | `cd backend && npm test` | **6 passed** |
| Worker unit | `cd worker && python3 -m pytest tests -q` | **36 passed** |
| Publisher unit | `cd publisher && python3 -m pytest tests -q` | **11 passed** |
| API smoke (live DB) | `bash scripts/smoke-test.sh` | **57 passed** |
| Integration smoke (live DB) | `bash scripts/smoke-test-integrations.sh` | **29 passed** |
| Backend typecheck + build | `npx tsc --noEmit`, `npm run build` | clean |
| Frontend typecheck + build | `npx tsc --noEmit`, `npm run build` | clean |
| Browser pass, 14 routes × 2 roles | Playwright | 0 failed requests, 0 console errors |

**Total baseline: 139 automated checks, 0 failures.** Any change that reduces this number is a
regression.

---

## 6. Broken / incorrect functionality

### 6.1 A publish can be sent twice when a lease lapses (Critical)

**Corrected after measurement.** I initially read `claimDueJobs` as a non-atomic read-then-write.
A live concurrency test (3 simultaneous claims against the real database) disproved that: the claim
update is a single SQL `UPDATE … WHERE status = 'queued'` and elected **exactly one** winner — the
claim path is sound.

The actual defect is downstream, and the same test exposed it:

```
concurrent claim wins: [1, 0, 0]        ← claim is atomic, good
unfenced 'published' writes that succeeded: [1, 1]   ← both lease-holders wrote 'published'
```

`processJob` (API) and `publish_one` (publisher) perform the **terminal write with no fencing on
lease ownership**: `update ac_publishing_jobs set status='published' … where id = $1`. Any two
writers that both believe they hold the job can both commit, the second overwriting
`external_post_id` with a different platform id. By the time that write happens the adapter call has
already reached the platform, so the duplicate exists at the provider no matter what the row says.

Two ways two writers coexist today:

- A publish that outlives its 5-minute lease: the row stays `publishing`, and nothing recovers it
  (see 6.1b), while the job row is still considered claimable by a later release/retry path.
- `POST /publishing/tick` (cron) running in the API process while the publisher container is
  mid-publish on the same row.

**Impact:** a user's clip can be uploaded to their channel twice, and the database will show a
single row — so the evidence of the duplication is destroyed by the second write. This is the worst
class of bug in the product: it spends the user's trust and cannot be undone.

### 6.1b A lease that expires mid-publish is never recovered (High)

The symmetric defect. `claimDueJobs` only ever looks at `status = 'queued'`; nothing sweeps rows left
in `publishing` whose `lease_expires_at` has passed. A worker crash mid-upload therefore leaves the
post `publishing` forever — no notification, no retry, no operator visibility. The user sees a post
that never appears on their channel and a row that claims it is still in progress.

The fix for 6.1 and 6.1b is one change: fence every terminal write on the lease, and route an
expired lease to `needs_attention` (never back to `queued`) because a retry of an ambiguous upload is
exactly how duplicates are made.

### 6.2 `ac_clips` has no processing lock (Critical by design assumption)

`createProcessJob` (`backend/src/services/jobService.ts:44`) protects against double-submission by
looking for an existing job in `(queued, processing, retrying)` for the project. This is a
read-then-write with no unique constraint behind it: two simultaneous requests both see "no active
job" and both insert. The `idempotency_key` unique index only helps when the caller supplies a key,
and `POST /projects/:id/process` does not require one. Two parallel jobs on the same source means
duplicated AI spend and duplicate clips.

### 6.3 Retry backoff is defined but never used (High)

`publisher/app/retry.py` exports `backoff_seconds()` — and nothing calls it. A retryable publish
failure sets `status = 'queued'` immediately, so the next tick (poll interval, typically seconds)
re-claims it. With `max_attempts = 3` the whole retry budget is burned in a few seconds against a
provider that is rate-limiting or restarting. The same is true of the processing worker:
`repository.fail_job` sets `retrying`, which `claim_job` treats as claimable immediately.

### 6.4 Automation scheduling is stored but never enforced (High)

`ac_automation_workflows.schedule_settings` and the `/automation` API accept
`{timezone, maxPerDay, minIntervalMinutes}`. **Nothing reads it.** There is no automation
scheduler: no component turns a due workflow into a run. Worse, the follow-on publishing path is
also inert — `startRun` in `automationService.ts` only creates the processing job and never creates
`ac_publishing_jobs` from `target_account_ids` / `auto_publish`, so an automation configured for
automatic publishing marks clips ready and stops. The UI does not yet expose schedule editing, which
limits the damage to "stored and ignored" rather than "silently wrong", but the columns and the API
contract promise a capability that does not exist.

---

## 7. Missing functionality

| Item | Note |
|---|---|
| Real automation scheduler (due → run) | See 6.4 |
| Auto-publish hand-off (run completes → publishing jobs) | See 6.4 |
| TikTok publishing | Not implemented. No adapter, no OAuth. Correctly absent rather than faked. |
| Payment / subscription / invoices | Not implemented. Usage page is honest about this. |
| Google Drive source import | Deliberately absent, documented in `source.routes.ts`. |

---

## 8. Security issues

Checked: auth bypasses, broken access control, cross-tenant reads, injection (SQL/command/SSRF),
upload validation, XSS, CORS, token handling, secret exposure, rate limits, OAuth state, log
leakage.

### 8.1 No policy on 6 RLS-enabled tables (High)

Verified against `pg_policies`: `ac_audit_logs`, `ac_oauth_app_configs`, `ac_oauth_states`,
`ac_oauth_tokens`, `ac_provider_credentials`, `ac_workflow_runs` have RLS **enabled with zero
policies**. Today this fails closed for the `anon`/`authenticated` roles, which is why nothing is
leaking — but the app's own RLS story rests on the frontend never querying tables directly (it
does not; all browser data goes through the API). The gap is real and cheap to close. It also means
a future feature that queries `ac_workflow_runs` from the browser would silently return nothing
rather than the owner's rows.

### 8.2 OAuth tokens readable by a stolen session (Medium)

`ac_oauth_tokens` stores `encrypted_access_token` — good. The *encryption* is the only barrier, and
the API holds the key, so any API regression that returns the row leaks a live token. The row is
returned in full by `listSocialAccounts`? No — that projects specific columns and `token-debug`
returns metadata only. This is currently correct; noted as a regression risk, not a live defect.

### 8.3 `POST /publishing/tick` guards with one static shared secret (Medium, already documented)

`env.workerToken` has no rotation and no per-caller identity. A leaked token lets a caller trigger
publishing ticks for **all tenants**. Bounded by the fact that the tick only publishes
already-approved jobs.

### 8.4 Demo mode is reachable in a misconfigured production deploy (Low-Medium)

`DEMO` (`frontend/src/services/api.ts:8`) is derived from missing `VITE_SUPABASE_URL` /
`VITE_SUPABASE_ANON_KEY`. If a production build ships without those, the app silently runs a
`localStorage` simulation with **fabricated clips and fabricated "completed" jobs** — exactly the
mocked-success path the product forbids, presented to a real user. In every other configuration
`DEMO` is false and the path is dead code.

### 8.5 `ac_jobs` UPDATE policy allows a user to mutate their own job row (Low)

The policy is `auth.uid() = user_id` for UPDATE, so a user holding the anon key could set their own
job's `status`/`stage`. It cannot touch another tenant's row, and the browser client never does
this, but the DB permits it and would let a user truncate progress display or force a job into a
state the worker then re-processes. Tightening to "no client UPDATE on ac_jobs" matches the stated
design intent in the policy header comment ("Clients cannot INSERT into ac_jobs — only the backend
may queue work").

### 8.6 Things that were checked and are correct

- Every ID-taking route/service resolves the row and compares `user_id` before acting. Verified
  individually: projects, sources, clips, jobs, publishing jobs, social accounts, automations, runs,
  credentials, usage.
- `getClip` transcript access is scoped to the clip's own transcript (fixed in `1.9` of
  `docs/audit.md`).
- Uploads: MIME allow-list, size ceiling, server-generated object key under `users/<uid>/`, signed
  PUT with a 30-minute TTL. The client cannot choose the destination path.
- SSRF: the only server-side fetches to user-influenced URLs are YouTube (host allow-list in
  `extractYoutubeId`) and provider APIs on fixed hosts. No user-supplied URL is fetched directly.
- Command injection: FFmpeg and yt-dlp are invoked with argument arrays built from validated,
  clamped values; no shell interpolation of user text (`renderer.py`, `subtitles.py`).
- OAuth state: single-use, bound to the user, 10-minute expiry, platform-scoped.
- No `.env` is tracked in git (`.gitignore` covers `.env`, `.env.local`, `.env.*.local`).
- Error responses never include stack traces; `errorHandler` maps `AppError`/`ZodError` and logs the
  rest.

---

## 9. Performance issues

1. **N × signed URL generation** in `listClips`, `listPublishingJobs` — one storage call per row,
   awaited in parallel via `Promise.all`. Bounded by query limits but adds latency proportional to
   page size.
2. **`listWorkflows` two queries, no pagination** — loads every workflow and every run for those
   workflows. Fine at current scale, unbounded in principle.
3. **Publisher tick does each job serially** with a 5-minute lease; a slow upload (large clip, slow
   platform) can outlive the lease and be re-claimed by another worker mid-upload. This is the same
   class of defect as 6.1 and is fixed together with it.
4. **`ac_publishing_jobs` claim query** orders by `created_at` with no index on
   `(status, created_at)` in the original schema — the audit's migration `006` added
   `ac_publishing_due_idx` on `(status, scheduled_at)`, which serves the release query.
5. Video processing never blocks API requests — correct by construction (separate processes).

---

## 10. Recommended improvements (ordered)

See [`IMPROVEMENT_PLAN.md`](IMPROVEMENT_PLAN.md) for root cause, files, risk and verification per
item. Summary:

| # | Priority | Item |
|---|---|---|
| 1 | P0 | Fence the terminal publish write on lease ownership + recover expired leases |
| 2 | P0 | Database-enforced single active job per project (`createProcessJob`) |
| 3 | P1 | Wire exponential backoff into both retry paths |
| 4 | P1 | Real automation scheduler (due → run) + auto-publish hand-off, or remove the promise |
| 5 | P1 | RLS policies on the 6 unprotected tables; remove client UPDATE on `ac_jobs` |
| 6 | P2 | Fail fast when a production frontend build has no Supabase config instead of simulating |
| 7 | P2 | Pagination/limits on the unbounded listings |
| 8 | P2 | Cross-tenant access tests for every resource type (a permanent regression net) |
| 9 | P3 | Consolidate the duplicated tick logic between the API and the publisher worker |

---

## 11. Files that need modification

| File | Why |
|---|---|
| `backend/src/services/publisherService.ts` | Atomic claim, lease ownership checks, backoff |
| `publisher/app/queue/worker.py` | Same, in the process that actually publishes |
| `backend/src/services/publishingService.ts` | `releaseDueJobs` atomicity |
| `backend/src/services/jobService.ts` | Single-active-job enforcement |
| `backend/src/services/automationService.ts` | Scheduler query, auto-publish hand-off |
| `backend/src/routes/automation.routes.ts` | Internal scheduler tick endpoint |
| `worker/app/database/repository.py`, `worker/app/queue/consumer.py` | Retry backoff for processing |
| `frontend/src/services/api.ts` | Production config guard |
| `database/policies/001_rls.sql` + a new migration | Missing policies |
| `docs/*` | Findings, contract changes, limitations |

## 12. Risks of the proposed modifications

| Change | Risk | Mitigation |
|---|---|---|
| Atomic publish claim | A bug here stops publishing entirely | Implemented as one compare-and-set; smoke test asserts a second claim is refused, and the happy path is re-run end to end |
| Single active job per project | Could block legitimate re-runs | Enforced with a partial unique index so it is a database guarantee, not a code convention; the existing "return the running job" behaviour is preserved |
| Backoff | Longer time-to-publish after a transient failure | Cap at 30 min, expose `retry_after` so the UI can show "retrying at HH:MM" |
| Automation scheduler | Could start unexpected paid runs | Off by default per workflow (`enabled` must be true **and** a schedule must exist), bounded per tick, and every run is one-at-a-time as already enforced |
| New RLS policies | Could break the API if the service role were ever subject to RLS | Service role bypasses RLS by design; policies are added for `authenticated` only and verified by re-running the smoke suites |
| Frontend fail-fast | A demo deploy needs an explicit opt-in flag | Gate behind `VITE_ALLOW_DEMO=true` so the documented demo path still works |

**Rollback for all of the above:** every change is additive or a refinement of an existing
function, committed separately; `git revert <sha>` restores the previous behaviour. Database changes
are additive columns/indexes/policies with `if not exists`, so no data migration is required to roll
back the code.
