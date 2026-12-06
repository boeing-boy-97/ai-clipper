# ClipForge

**Turn a long video into publish-ready vertical clips.**

Paste a link (or upload a file) → the pipeline imports it, transcribes it, finds the moments worth
posting, cuts them to 9:16 with burned-in captions → a human approves → it publishes to YouTube
Shorts or Instagram Reels → the numbers come back into the dashboard.

This is a working monorepo, not a prototype. It runs against a live Supabase project, it renders real
video with FFmpeg, and its publishing state machine refuses to post twice under any failure mode it can
detect. Where something is **not** verified, this document says so in the section that covers it rather
than in a footnote — see [Verification status](#verification-status).

---

## Contents

- [What it does](#what-it-does)
- [Verification status](#verification-status) — read this second
- [Architecture](#architecture)
- [Quick start](#quick-start)
- [Configuration](#configuration)
- [The pipeline, stage by stage](#the-pipeline-stage-by-stage)
- [Data model](#data-model)
- [API surface](#api-surface)
- [Publishing](#publishing)
- [Security model](#security-model)
- [Operations](#operations) — token rotation, rate limits, retention, recovery
- [Testing](#testing)
- [Deployment](#deployment)
- [The interface](#the-interface)
- [Known limitations](#known-limitations)
- [Documentation map](#documentation-map)

---

## What it does

| Capability | Where |
|---|---|
| YouTube import and direct upload, with per-source rights attestation | `backend/src/routes/source.routes.ts`, `worker/app/ingestion/` |
| Transcription: Groq `whisper-large-v3-turbo` or OpenAI `gpt-transcribe`, chunked for long video | `worker/app/transcription/` |
| Moment detection: Gemini in JSON mode, windowed, with a deterministic fallback scorer | `worker/app/ai/`, `worker/app/scoring/` |
| Rendering: FFmpeg + libass, 9:16 / 1:1 / 16:9, bold-keyword and clean caption styles | `worker/app/rendering/` |
| Approval-gated publishing to YouTube Shorts and Instagram Reels | `backend/src/services/publisherService.ts`, `publisher/` |
| Scheduling, calendar, duplicate prevention via idempotency keys and leases | `backend/src/routes/publishing.routes.ts` |
| Automations: scheduled project→clips→publish workflows, consent-gated | `backend/src/services/automationService.ts` |
| Analytics: platform metrics pulled back from the published post | `backend/src/services/metricsService.ts` |
| BYOK: per-user and owner-configured AI/publishing credentials, encrypted at rest | `backend/src/security/`, `backend/src/services/credentialService.ts` |
| Owner panel: users, quotas, jobs, publishing health, audit log, storage retention | `backend/src/routes/admin.routes.ts`, `frontend/src/pages/owner/` |
| Storage lifecycle: two-phase project deletion, orphan sweep, retention | `backend/src/services/storageCleanupService.ts` |

**Not supported, by design:** TikTok. It is absent from the adapters and must not be presented
anywhere in the product as available.

---

## Verification status

Everything below was executed in this repository's environment against live infrastructure
(Supabase Postgres + Storage, real FFmpeg 7.0.2). The distinction the rest of this section is careful
about is between *verified with real infrastructure* and *implemented but unverifiable without
credentials we do not have*.

| Area | Status | Evidence |
|---|---|---|
| API, auth, ownership, cross-tenant isolation | **Verified** | `backend/test/*.test.mjs` (36), `scripts/smoke-test.sh` (57), `scripts/smoke-test-integration*.sh` (29), `scripts/smoke-test-tenant-isolation.sh` (36) |
| Video rendering (real FFmpeg, all three aspect ratios) | **Verified** | `worker/tests/test_rendering_real.py` (8) — real clips, real burned-in captions, dimensions asserted |
| Worker crash recovery | **Verified** | `worker/tests/test_crash_recovery.py` (6) — a real `SIGKILL`ed process, then a real restart |
| Publishing failure recovery / duplicate prevention | **Verified** | `backend/test/failure-recovery.test.mjs` (6) — park-on-expired-lease, lease fence, terminal-state assertions |
| Service-token rotation, scopes, revocation, expiry | **Verified** | `backend/test/service-auth.test.mjs` (10) + `scripts/rotate-worker-token.mjs` |
| Distributed rate limiting | **Verified** | `backend/test/rate-limit-shared.test.mjs` (3) — two OS processes, one budget |
| Storage cleanup and retention | **Verified** | `backend/test/storage-cleanup.test.mjs` (4) — objects uploaded, deleted, and confirmed gone via the listing API |
| **Real transcription + AI analysis** | **Not verified — no provider key** | `worker/scripts/verify_ai_pipeline.py` runs the real path and exits 2 |
| **Real YouTube / Instagram upload** | **Not verified — no authorized account** | `scripts/verify-publishing.mjs` runs the real path and exits 2 |
| Browser rendering of all 13 authenticated routes | Verified for render errors only | Playwright pass, 0 console errors, 0 failed requests |

Two harnesses exist specifically so the last two rows can be closed the moment credentials exist:
`worker/scripts/verify_ai_pipeline.py` and `scripts/verify-publishing.mjs`. Both execute production
code paths, both refuse to report success without a real provider response, and both exit `2`
(not `0`) when a credential is missing so that "skipped" can never be mistaken for "passed".

**Total automated checks: 220** — backend 36, worker 57, publisher 15, API smoke 57, integrations 29,
isolation 36 — plus the two credential-gated harnesses described above.

---

## Architecture

```
                    ┌──────────────────────────┐
   browser ────────▶│  frontend/  (Vercel)     │  React + Vite + TS
                    │  dashboard, editor,      │  light "creator studio" UI,
                    │  publishing, analytics   │  dark only inside the editor
                    └───────────┬──────────────┘
                                │ HTTPS + Supabase JWT
                    ┌───────────▼──────────────┐
                    │  backend/  (Railway)     │  Express + TS
                    │  auth, projects, jobs,   │  
                    │  clips, publishing,      │  ┄┄ service token ┄┄┐
                    │  analytics, owner panel  │                     │
                    └───────┬──────────┬───────┘                     │
                            │          │                             │
              Postgres job  │          │ Supabase Storage / R2       │
              table (truth) │          │ (private bucket, signed)    │
                            │          │                             │
                    ┌───────▼──────────▼───────┐          ┌──────────▼─────────┐
                    │  worker/  (Railway)      │          │  publisher/        │
                    │  Python + FFmpeg         │          │  Python            │
                    │  import → transcribe →   │          │  claims due posts, │
                    │  analyse → score →       │          │  uploads, confirms │
                    │  render → upload         │          │  from the platform │
                    └──────────────────────────┘          └────────────────────┘
                            │                                       │
                            └──────────────▶ Supabase ◀─────────────┘
                                    (Postgres is the queue;
                                     Redis is an optional
                                     low-latency wake-up only)
```

**Design decisions worth knowing before you change something:**

- **Postgres is the queue.** Redis is used solely as a pub/sub wake-up so a worker does not wait for
  its poll interval. If Redis is missing everything still works, one poll interval later. This is why
  no deployment of this product requires Redis.
- **Claims are optimistic writes.** A worker claims a job with a conditional `UPDATE ... WHERE
  status = 'queued'`, so exactly one worker can win a row. Publishing adds a lease
  (`locked_by` + `lease_expires_at`) on top, because a publish has two writers in play.
- **The API never renders.** Every clip is produced by FFmpeg in the worker. Re-renders are queued
  jobs, not synchronous requests, so an HTTP timeout can never leave a half-written file.
- **Uploads bypass the API.** The browser gets a short-lived signed URL and writes straight to storage.
  The API verifies the object exists afterwards rather than trusting the client.
- **Two-phase deletion.** Storage keys are collected *before* rows are deleted, because cascade deletes
  the pointers that were the only way to find the objects.

---

## Quick start

### Free local processing (no AI API keys)

The worker can transcribe with local Whisper and select clips with its built-in
heuristic scorer, so processing has no per-minute AI cost. See
[Free local processing](docs/FREE_LOCAL_SETUP.md) for the environment values and
Windows-friendly run instructions.

### Demo mode (no keys, ~2 minutes)

```bash
cd frontend
npm install
npm run dev
```

Open <http://localhost:5173>. Without Supabase credentials the frontend runs a simulated pipeline so
the UI can be reviewed end to end. **This mode does not touch a database, an AI provider, or a video
file** — it exists to look at the interface, and is clearly labelled as such in the UI.

### Real pipeline

Requires: Node 20+, Python 3.11+, FFmpeg with `libass`, a Supabase project.

```bash
# 1. credentials
cp .env.example backend/.env          # SUPABASE_*, STORAGE_DRIVER, WORKER_TOKEN
cp .env.example worker/.env           # SUPABASE_*, GROQ_API_KEY or OPENAI_API_KEY, GEMINI_API_KEY
cp frontend/.env.example frontend/.env

# 2. database
#    apply database/migrations/*.sql in order, then database/seed.sql
#    (via the Supabase SQL editor or the Supabase MCP connector)

# 3. storage bucket
#    create a private bucket named by SUPABASE_STORAGE_BUCKET (default: ac-media)

# 4. services
cd backend  && npm install && npm run dev        # :8080
cd worker   && pip install -r requirements.txt && python -m app.main
cd frontend && npm install && npm run dev        # :5173
```

**FFmpeg is required and checked at boot.** The worker refuses to start without it rather than failing
on the first job:

```bash
ffmpeg -version   # must include --enable-libass
```

If your `ffmpeg` is not on `PATH`, set `FFMPEG_BIN` / `FFPROBE_BIN` to absolute paths. A missing binary
now produces `ffmpeg is not installed or not on PATH. Set FFMPEG_BIN/FFPROBE_BIN…` instead of a
generic media error.

### Verify the install

```bash
API=http://localhost:8080 \
SUPABASE_URL=https://YOUR.supabase.co \
SUPABASE_ANON_KEY=... SUPABASE_SERVICE_ROLE_KEY=... \
WORKER_TOKEN=... \
bash scripts/smoke-test.sh
```

---

## Configuration

Every value is read in `backend/src/config/env.ts` and `worker/app/config.py`. Required values are
validated at boot; the process exits with a readable list rather than failing on first use.

### Required

| Variable | Service | Purpose |
|---|---|---|
| `SUPABASE_URL` | all | Project URL |
| `SUPABASE_ANON_KEY` | backend, worker | Token verification, auth |
| `SUPABASE_SERVICE_ROLE_KEY` | backend, worker, publisher | Admin access. **Never** send to the browser |
| `SUPABASE_STORAGE_BUCKET` | backend, worker | Private media bucket (default `ac-media`) |
| `STORAGE_DRIVER` | backend, worker | `supabase` or `r2` |
| `WORKER_TOKEN` | backend, worker, publisher | Service credential for internal endpoints |

### Processing

| Variable | Default | Notes |
|---|---|---|
| `GROQ_API_KEY` | — | Preferred transcriber (~10–20× cheaper than large Whisper) |
| `OPENAI_API_KEY` | — | Fallback transcriber, or the only one if Groq is unset |
| `GEMINI_API_KEY` | — | Moment detection. Without it the deterministic scorer is used |
| `TRANSCRIBE_PROVIDER` | `groq` | `groq` \| `openai` |
| `MAX_UPLOAD_MB` | `2048` | Enforced on the signed upload and re-checked after |
| `YOUTUBE_DOWNLOAD_ENABLED` | `false` | Opt-in YouTube import; requires per-job rights attestation |

### Optional infrastructure

| Variable | Effect if unset |
|---|---|
| `REDIS_URL` | Workers poll instead of being woken. Everything still works |
| `R2_*` | `STORAGE_DRIVER=r2` fails loudly at boot; `supabase` needs none of it |
| `PUBLISHER_LEASE_SECONDS` | Default 900s lease on an in-flight publish |
| `RATE_LIMIT_STORE` | Default `postgres` (shared). `process` forces the per-instance fallback |

### Token rotation window

| Variable | Purpose |
|---|---|
| `WORKER_TOKEN` | The active service secret |
| `WORKER_TOKEN_NEXT` | Optional second secret accepted during a rotation (see [Operations](#operations)) |

---

## The pipeline, stage by stage

A job moves through nine stages, each writing `stage`, `progress` and a human-readable `message` to
`ac_jobs`, which is what the UI streams.

| # | Stage | What happens | Failure behaviour |
|---|---|---|---|
| 1 | `validating` | Source exists, is owned by the caller, has rights attestation | Job fails with a specific code; nothing is charged |
| 2 | `importing` | Download (YouTube) or resolve the uploaded object | Retryable; resume point recorded |
| 3 | `probing` | FFprobe: duration, dimensions, codecs, audio presence | Permanent failure with a readable reason |
| 4 | `extracting_audio` | 16 kHz mono track | Retryable |
| 5 | `transcribing` | Chunked provider calls; segments and word timings stored | Retryable with exponential backoff; a stored transcript is reused on retry |
| 6 | `analyzing` | Gemini per ~7-minute window, JSON output | Falls back to the heuristic scorer rather than failing the job |
| 7 | `scoring` | Validate candidates (snap to segment boundaries, clamp durations) and rank | A job with no viable candidates fails with advice, not silently |
| 8 | `rendering` | FFmpeg per clip, aspect ratio and caption burn-in, thumbnail and SRT | Per-clip failure is recorded; the job continues |
| 9 | `uploading` | Clips to storage under `users/<uid>/projects/<pid>/clips/` | Retryable; the unique clip index prevents duplicates on retry |

Checkpoints (`ac_automation_checkpoints`) let a retried job resume after the expensive stages instead
of paying for transcription twice.

---

## Data model

All application tables are prefixed `ac_` so they coexist with other schemas in the same database.

```
ac_profiles                plan/quota/role, created by an auth.users trigger
ac_projects                one row per source video + clip settings JSONB
ac_media_sources           upload | youtube | drive | licensed; rights + import status; object_key
ac_jobs                    queue + state machine + progress + lease
ac_transcripts             language, model, full text
ac_transcript_segments     timed segments — the source of truth for captions
ac_clip_candidates         AI suggestions, scores, rejection reasons
ac_clips                   rendered output + object_key / thumbnail_key / srt_key
ac_render_jobs             re-render audit trail
ac_usage_records           minutes, clips, estimated cost per job
ac_social_accounts         platform connection + encrypted tokens
ac_publishing_jobs         approval, schedule, lease, external ids, terminal state
ac_publishing_attempts     every attempt, including the ones that were interrupted
ac_notifications           in-app notifications with dedupe keys
ac_audit_logs              sensitive actions (credentials, OAuth, publishing, retention)
ac_integrations            owner-configured provider keys, encrypted
ac_user_integrations       per-user BYOK
ac_automation_workflows    schedules + consent mode + checkpoint
ac_automation_runs         one row per execution
ac_service_tokens          hashed service credentials with scopes/expiry/revocation
ac_rate_limits             shared fixed-window counters (one row per caller+route)
```

**Invariants that the code depends on:**

- `ac_clips` has a partial unique index on `(project_id, candidate_id)`. A retried job updates the
  existing clip instead of creating a second one or charging twice.
- `ac_publishing_jobs.idempotency_key` is `NOT NULL UNIQUE`. The same intended post cannot be queued
  twice.
- `ac_publishing_jobs.status` is guarded by an explicit transition table
  (`backend/src/services/publishingService.ts`). `published` is terminal; every attempt to move out of
  it throws.
- RLS is enabled on every table. Users only see rows where `user_id = auth.uid()`. Service-role access
  is server-side only.
- `ac_rate_limits` and `ac_service_tokens` have RLS enabled with **no** policies: reachable only with
  the service role.

---

## API surface

All routes are under `/api/v1` and require a Supabase bearer token unless marked otherwise.

### Auth and account

| Method | Endpoint | Notes |
|---|---|---|
| GET | `/auth-check` | Validates the token, returns the user |
| GET | `/usage` | Plan, quotas, counters |
| GET/PATCH | `/settings` | Account settings, notification preferences |

### Projects, sources, jobs

| Method | Endpoint | Notes |
|---|---|---|
| POST | `/projects` | Create (optionally with a YouTube URL) |
| GET | `/projects` | List with clip counts, filters, pagination |
| GET | `/projects/:id` | Project + sources + jobs + clips |
| DELETE | `/projects/:id` | Two-phase delete: collects storage keys, deletes rows, then objects |
| GET | `/projects/:id/transcript` | Transcript + segments |
| POST | `/projects/:id/process` | Queue a job for an uploaded source |
| POST | `/youtube/validate` | Public. Parses watch / shorts / youtu.be / embed |
| POST | `/sources/upload-url` | Signed PUT, size and MIME limited |
| POST | `/sources/complete-upload` | Verifies the object exists in storage |
| POST | `/sources/youtube` | One-shot import + job; requires `rights_confirmed: true` |
| GET | `/jobs/:id` | Status, stage, progress |
| GET | `/jobs/:id/events` | SSE progress stream |

### Clips and editing

| Method | Endpoint | Notes |
|---|---|---|
| GET | `/clips` | List with filters (status, aspect, project) |
| GET | `/clips/:id` | Detail |
| PATCH | `/clips/:id` | Title, caption, style. Render-only keys are split out and never persisted |
| POST | `/clips/:id/render` | Queues a re-render; never renders inline |
| GET | `/clips/:id/download` | Short-lived signed URL |
| DELETE | `/clips/:id` | Removes the row and its objects |

### Publishing

| Method | Endpoint | Notes |
|---|---|---|
| POST | `/publishing/jobs` | Create an approval request (consent is explicit) |
| GET | `/publishing/jobs` | List, filter by status |
| POST | `/publishing/jobs/:id/approve` | Approval → scheduled → queued |
| POST | `/publishing/jobs/bulk-approve` | Bulk approval, still one transition each |
| POST | `/publishing/jobs/:id/cancel` | Cancel before it is publishing |
| POST | `/publishing/jobs/:id/retry` | Retry a failed or needs-attention job |
| PATCH | `/publishing/jobs/:id/schedule` | Change the scheduled time |
| GET | `/publishing/calendar` | Month view |
| POST | `/publishing/suggest-metadata` | Platform-aware title/description suggestions |
| POST | `/publishing/tick` | **Internal**, service token, scope `publishing:tick` |

### Analytics, social, integrations

| Method | Endpoint | Notes |
|---|---|---|
| GET | `/analytics/overview` | Reach, watch time, top posts, scoped to the caller |
| POST | `/analytics/sync` | Pull platform metrics for published posts |
| GET | `/social/accounts` | Connected accounts, token status only |
| POST | `/social/:platform/connect` | Starts OAuth (state row, PKCE where applicable) |
| GET | `/social/callback/:platform` | Public callback, authenticates via the state row |
| DELETE | `/social/accounts/:id` | Disconnect and revoke |
| GET/POST/DELETE | `/integrations/*` | Owner AI keys and per-user BYOK |

### Owner

| Method | Endpoint | Notes |
|---|---|---|
| GET | `/admin/users` | Directory with counters |
| PATCH | `/admin/users/:id` | Plan, quotas, BYOK permission, role |
| POST | `/admin/users/:id/suspend` | Suspend or restore |
| GET | `/admin/jobs` | Queue state across tenants |
| POST | `/admin/jobs/:id/requeue` | Requeue a stuck job |
| GET | `/admin/publishing` | Publishing health |
| GET | `/admin/health` | Counters and database latency |
| GET | `/admin/audit-logs` | Filterable audit trail |
| GET | `/admin/storage/orphans` | Read-only orphan sweep; `?purge=true` deletes |
| POST | `/admin/storage/retention` | **Preview by default**; `{apply:true}` executes |

Full request/response examples: [`docs/api.md`](docs/api.md).

---

## Publishing

### The rule

Publishing happens on a user's behalf, so it is **consent-gated everywhere**. A publishing job starts
as `pending_approval`. Nothing publishes without either a human approval or an automation whose consent
mode was explicitly enabled when the automation was created. This is enforced in the state machine,
not in the UI.

```
draft ──▶ pending_approval ──▶ scheduled ──▶ queued ──▶ publishing ──▶ published  (terminal)
                    │                              │            │
                    └──────────▶ cancelled         │            └──▶ needs_attention
                                                   └──▶ failed ──┐
                                                                 └──▶ queued (retry, backoff)
```

### Duplicate prevention

A duplicate post is worse than a failed one: it lands twice on a customer's channel and cannot be
undone by us. Four independent guards:

1. **Idempotency key** on the job row, `NOT NULL UNIQUE` — the same intended post cannot be queued twice.
2. **Atomic claim with a lease** — a job is claimed by a conditional update, then held with
   `locked_by` and `lease_expires_at`.
3. **Fenced terminal writes** — every success write is conditioned on `locked_by` still being the
   claiming worker. A slow worker that lost its lease updates zero rows and cannot record a success.
4. **Expired lease ⇒ park, never retry.** If the lease expires while the job was `publishing`, we do not
   know whether the platform accepted the upload. Retrying would guess "no". The job is moved to
   `needs_attention` with an explanation for a human, who can look at the channel.

All four are covered by `backend/test/failure-recovery.test.mjs` against the live database.

### Platform support

| Platform | Status | Notes |
|---|---|---|
| YouTube (Shorts) | Implemented | Resumable upload via the official Data API; `videos.insert` then `videos.list` read-back |
| Instagram (Reels) | Implemented | Graph API container flow; requires a public HTTPS video URL; waits for `FINISHED` before publishing |
| TikTok | **Not supported** | No adapter. Must not be presented as available |

A post is only recorded as published when the platform returns an id **and** a read-back confirms it.

---

## Security model

- **Server-side authorisation only.** Every protected route verifies the Supabase token. Roles are read
  from `ac_profiles` server-side; hiding a button in the UI is never the control.
- **Ownership returns 404, not 403**, for resources belonging to another tenant. A 403 discloses that
  the id exists; with UUID keys that is a slow enumeration oracle.
- **Cross-tenant isolation is a test suite**, not an intention:
  `scripts/smoke-test-tenant-isolation.sh` (36 checks) plus dedicated cases in
  `backend/test/storage-cleanup.test.mjs`.
- **Service credentials are hashed.** Named service tokens are stored as SHA-256 digests with scopes,
  expiry and revocation. The plaintext is shown once, at issue time, and never persists.
- **Secrets never reach the browser.** Provider keys are AES-256-GCM envelope-encrypted at rest
  (`backend/src/security/`), returned masked, and never logged in full.
- **FFmpeg is called with argument arrays, never a shell string**, and every numeric value is validated
  and clamped before it reaches a command. AI output never becomes a command line.
- **Object keys are server-generated** (`users/<uid>/projects/<pid>/…`) and every delete is
  prefix-checked against the owner, so a bad key cannot delete another tenant's media.
- **Uploads are signed, short-lived, size- and MIME-limited**, and re-verified after the fact.
- **Rate limits are shared across replicas** (see [Operations](#operations)).
- **Audit trail** for credential changes, OAuth, publishing and retention operations.

Full threat model: [`docs/security.md`](docs/security.md).

---

## Operations

### Rotating the worker token

Two strategies. Use **named tokens** when you want per-caller identity and instant revocation; use the
**env pair** when you cannot run the CLI.

**Named tokens (recommended, no downtime):**

```bash
# 1. issue a new credential for one caller — the secret is printed once
node scripts/rotate-worker-token.mjs issue --name publisher-prod --scopes publishing:tick --days 90

# 2. put it in that caller's WORKER_TOKEN and restart only that caller
# 3. confirm the row is live and being used
node scripts/rotate-worker-token.mjs list

# revoking is immediate — the next request using it is refused, with no restart anywhere
node scripts/rotate-worker-token.mjs revoke --name publisher-prod-old
```

Re-issuing under an existing name **rotates in place**: the previous secret stops working on the next
request. `prune-expired` deletes expired rows.

**Env pair (no database involved):**

1. Generate a secret (`openssl rand -hex 32`), set it as `WORKER_TOKEN_NEXT` on the API, restart the API.
   Both old and new are valid — nothing is broken yet.
2. Roll the workers so they send the new value.
3. Promote: set `WORKER_TOKEN` to the new value, clear `WORKER_TOKEN_NEXT`, restart the API.
4. The old secret is dead. There is no window in which internal calls fail.

Verified end to end by `backend/test/service-auth.test.mjs`: overlap window, revocation without
restart, expiry, scope denial, rotation in place, and that only a digest is stored.

### Scopes

| Scope | Grants |
|---|---|
| `publishing:tick` | Release scheduled posts, claim and publish |
| `automation:tick` | Start due workflows |
| `automation:handoff` | Create publishing jobs for a finished run |
| `metrics:sync` | Refresh platform metrics |

A token without the required scope gets `401 This token does not carry the <scope> scope` — distinct
from `401 Worker token required`, so an operator's report of "it says 401" is actionable.

### Rate limiting

Limits are enforced in Postgres via `ac_consume_rate_limit()`, a single atomic statement, so every
replica shares one budget per caller and route. `GET /health` reports which store is in use
(`"rate_limit": "postgres"`); `process` means the instance is counting alone, which is a deployment
warning rather than an error.

If the database call fails, the limiter degrades to in-process counting and logs a warning. For a
protective limit, brief over-admission beats refusing all traffic.

Proven by `backend/test/rate-limit-shared.test.mjs`, which starts **two real API processes** and shows
that a 5-per-minute budget is exhausted after 5 calls split across both — a per-process counter would
allow 10.

### Storage retention and cleanup

**Deleting a project** is two-phase and ordered deliberately:

1. collect every storage key the project owns (`ac_media_sources`, `ac_transcripts`, `ac_clips` ×
   `object_key`, `thumbnail_key`, `srt_key`, plus a prefix listing for unreferenced objects);
2. delete the rows;
3. delete the objects, prefix-checked against `users/<uid>/`.

Objects go last so a crash in between leaks recoverable bytes rather than destroying media for rows
that still exist.

**Orphan sweep** (owner panel): finds objects no row references — the failure mode of an interrupted
delete, or a render whose row write failed. Read-only unless `?purge=true`.

**Retention**: `POST /admin/storage/retention` is a **preview by default** and returns exactly what it
would remove. `{apply: true}` executes it. Aged originals are deleted from storage and their
`object_key` cleared (the project still lists the video, it is simply no longer downloadable); aged
transcripts are deleted with their rows, because a transcript row without its file fails to load
forever.

### Failure recovery

**Worker crashes.** Jobs carry `heartbeat_at`. On boot, and periodically, a worker requeues any job
stuck in `processing` with a heartbeat older than 20 minutes. Requeueing does **not** consume an
attempt — the crashed attempt was already charged at claim time, and charging again would exhaust a
five-attempt budget after three crashes with no genuine failure. A job out of attempts ends `failed`
with `error_code = worker_restart` rather than looping.

Verified by `worker/tests/test_crash_recovery.py`, which `SIGKILL`s a real process holding a claim.

**Publisher crashes.** See [Duplicate prevention](#duplicate-prevention) — an expired lease parks the
job in `needs_attention` instead of retrying, because at that moment the platform may already have the
post.

**Stuck publishing jobs** are visible in the owner panel (`GET /admin/publishing`) and in
`ac_publishing_attempts`, which records every attempt including interrupted ones.

---

## Testing

```bash
# backend — unit + live integration (needs backend/.env and a running API)
cd backend && npm test

# worker — unit + real FFmpeg rendering + live crash recovery
cd worker && python -m pytest tests -q

# publisher
cd publisher && python -m pytest tests -q

# end-to-end API suites (need a running API and Supabase credentials)
bash scripts/smoke-test.sh                    # 57 checks
bash scripts/smoke-test-integrations.sh       # 29 checks
bash scripts/smoke-test-tenant-isolation.sh   # 36 checks
```

**Credential-gated verification harnesses.** These are the two things this repo cannot verify for you:

```bash
# real transcription + moment detection + candidate selection
cd worker && python scripts/verify_ai_pipeline.py --input /path/to/sample.mp4

# real upload, then read the post back from the platform
YT_ACCESS_TOKEN=... node scripts/verify-publishing.mjs --platform youtube --video clip.mp4
IG_ACCESS_TOKEN=... IG_USER_ID=... node scripts/verify-publishing.mjs \
  --platform instagram --video-url https://.../clip.mp4
```

Both print a per-stage verdict, and both exit **2** when a credential is missing — never `0`. A run
that skipped a stage cannot be mistaken for a run that passed one.

Testing philosophy and what each suite actually proves: [`docs/TESTING.md`](docs/TESTING.md).

---

## Deployment

No Docker required. The reference deployment is:

| Component | Host | Notes |
|---|---|---|
| Frontend | Vercel | `VITE_*` public values only |
| API | Railway | `backend/`, start `node dist/server.js` |
| Worker | Railway | `worker/`, needs FFmpeg with libass in the image |
| Publisher | Railway | `publisher/`, needs only the service token and Supabase |
| Database + Storage | Supabase | Private bucket |
| Redis | Railway/Upstash, optional | Only for queue wake-ups |

Step-by-step, including the FFmpeg layer for the worker image:
[`docs/deployment.md`](docs/deployment.md).

**Before going live:** rotate `WORKER_TOKEN` (see [Operations](#operations)), confirm the storage bucket
is private, set `YOUTUBE_DOWNLOAD_ENABLED` deliberately, and add the OAuth redirect URLs for the exact
deployed domains.

---

## The interface

Deliberately built like production software rather than an AI demo: light surfaces, charcoal type, one
restrained blue accent, dense tables, and a dark workspace **only** inside the video editor.

```
/                 Landing            /clips            AI clips (filters, grid/table)
/login /signup    Auth               /editor/:id       Video editor (dark workspace)
/overview         Workspace health   /publishing       Approval queue + scheduling
/dashboard        Projects           /calendar         Month grid
/new              Create automation  /social-accounts  Connection panels
/projects/:id     Project detail     /analytics        Reach, watch time, best posts
/automations      Automations        /integrations     Provider keys + BYOK
/usage            Usage & billing    /owner            Users, jobs, storage, audit
/settings         Account settings
```

Every page has working filters, real API calls, loading/empty/error states, validation, and
permission-based access. Design system: [`docs/frontend-design.md`](docs/frontend-design.md).

---

## Known limitations

Stated plainly, because a limitation you discover in production is worse than one you read here.

1. **Real AI output is unverified in this environment** — no Groq/OpenAI/Gemini key. The code path is
   implemented and the harness exists; run `worker/scripts/verify_ai_pipeline.py` with a key.
2. **Real publishing is unverified in this environment** — no authorized YouTube/Instagram account.
   Run `scripts/verify-publishing.mjs` with an authorized test account.
3. **OAuth consent screens are untested** — the flows are implemented (state row, PKCE, encrypted
   refresh tokens) but a reviewer must not assume a user-facing consent screen was exercised.
4. **R2 prefix listing is not implemented.** `listPrefix()` throws on the `r2` driver rather than
   returning an empty list, so orphan sweeps and project deletion's prefix scan are Supabase-only.
   Verifying by key still works on R2.
5. **Docker is not used anywhere.** The worker image must provide FFmpeg; `docs/deployment.md` covers it.
6. **The worker heartbeats between stages, not during them.** A single very long render can exceed the
   20-minute stale threshold, and its job may be requeued while still running. Mitigated by idempotent
   outputs (the unique clip index), but a mid-render heartbeat would be better.
7. **No email delivery.** Notifications are in-app only; `gmail` is not wired to the product.
8. **Analytics is best-effort.** Metrics come from platform APIs that rate-limit and lag; a metrics
   failure never fails a publish, and the dashboard shows the last successful pull.

---

## Documentation map

| Document | What it covers |
|---|---|
| [`docs/architecture.md`](docs/architecture.md) | Data flow, stage contracts, failure modes |
| [`docs/deployment.md`](docs/deployment.md) | Railway + Vercel + R2 + Upstash, step by step; token rotation runbook |
| [`docs/api.md`](docs/api.md) | Request/response examples |
| [`docs/security.md`](docs/security.md) | Threat model and checklist |
| [`docs/publishing.md`](docs/publishing.md) | Credential manager, OAuth, adapters, duplicate prevention |
| [`docs/TESTING.md`](docs/TESTING.md) | Every suite, how to run it, what it proves |
| [`docs/KNOWN_LIMITATIONS.md`](docs/KNOWN_LIMITATIONS.md) | Shorter, operational version of the list above |
| [`docs/REPOSITORY_AUDIT.md`](docs/REPOSITORY_AUDIT.md) | The hardening audit: what was broken, with evidence |
| [`docs/IMPROVEMENT_PLAN.md`](docs/IMPROVEMENT_PLAN.md) | Each fix with root cause, risk and verification |
| [`docs/frontend-design.md`](docs/frontend-design.md) | Design system and page inventory |
| [`docs/roadmap.md`](docs/roadmap.md) | What to build after this milestone |

---

## Licence and content policy

Use it for your own uploads or content you are licensed to process. YouTube import is **opt-in per
job**: the API rejects any request without `rights_confirmed: true`, and each source row records the
attestation. Set `YOUTUBE_DOWNLOAD_ENABLED=false` to remove the path entirely.
