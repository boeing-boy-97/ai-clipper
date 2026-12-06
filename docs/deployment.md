# Deployment

Order matters: database → API → worker → frontend.

## 0. Prerequisites
Accounts: Supabase, Railway, Vercel, Cloudflare (R2), Upstash (optional), Groq **or** OpenAI,
Google AI Studio (Gemini).

## 0.1 Required secret rules (the API refuses to boot without these in production)

| Variable | Rule | Why |
|---|---|---|
| `JWT_SECRET` | ≥ 16 chars | A random per-process fallback would invalidate every session on each restart and let instances disagree. |
| `CREDENTIAL_ENCRYPTION_KEY` | base64 of **exactly** 32 bytes (`openssl rand -base64 32`) | Provider keys and OAuth tokens are encrypted with it. An empty default would silently store them unprotected. |
| `WORKER_TOKEN` | random string | Shared secret for the trusted internal endpoints: `POST /publishing/tick`, `POST /automation/tick` and `POST /automation/runs/:id/handoff`. Rotating it immediately stops any caller holding the old value. |
| `API_INTERNAL_URL` | worker/publisher only | Base URL of the API. Required for the automation hand-off: without it a finished run does not create publishing jobs and every workflow behaves manually. |

In development these fall back to clearly-named `dev-only-*` values. In production the process
throws at startup listing **every** missing or invalid variable at once (with how to fix each),
so a misconfigured deploy fails fast in a single, actionable log instead of crashing on one
variable per restart — and never runs degraded.

## 1. Database (already provisioned for you)
The schema lives in the **`autoclipper`** Supabase project. It was applied as the migrations
`ai_clipper_init` and `ai_clipper_rls_policies`. To rebuild elsewhere:

```bash
# Apply in order — later migrations depend on earlier tables.
for m in database/migrations/*.sql; do psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f "$m"; done
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/policies/001_rls.sql
```

Every file is idempotent (`if not exists` / `drop policy if exists`), so re-running the loop on an
existing database is safe.

Migrations applied after the initial build (kept in sync with the live project):

| Migration | Adds |
|---|---|
| `003_notifications_kinds.sql` | `ac_notifications.kind/dedupe_key/job_id`, dedupe unique index, `kind` check constraint |
| `004_user_settings.sql` | `ac_user_settings` + RLS + backfill + create-on-signup trigger |
| `005_render_style_and_metrics.sql` | metrics unique key, `ac_clips.pending_style`, `ac_clips.metadata` |
| `006_automation_checkpoints.sql` | `schedule_settings`, `ac_jobs.checkpoint` + `workflow_run_id`, due-publish index |
| `007_concurrency_guards.sql` | one active process job per project (partial unique index), `next_attempt_at` backoff columns, `next_run_at` for automation scheduling |
| `003_platform_metrics_unique` | unique `(user_id, platform, external_post_id)` so metric upserts are idempotent |
| `clip_pending_style` | `ac_clips.pending_style` jsonb for caption/framing overrides |
| profile suspension | `ac_profiles.suspended_at/suspended_reason` + partial index |

`database/policies/001_rls.sql` **is executable SQL** as of the hardening pass and covers every
`ac_*` table plus the storage bucket. It previously held only prose, which meant a fresh
environment could not be provisioned from the repo and hid the fact that six tables had RLS enabled
with no policies. See `docs/REPOSITORY_AUDIT.md` §8.1.

Grab from Project Settings → API: `SUPABASE_URL`, anon key, **service_role** key.
The bucket `ac-media` (private) is created by the migration.

## 2. Object storage — pick one

### Option A: Supabase Storage (already working, zero setup)
```
STORAGE_DRIVER=supabase
SUPABASE_STORAGE_BUCKET=ac-media
```
Free tier is fine for the first users; egress is the limit to watch.

### Option B: Cloudflare R2 (recommended at scale — no egress fees)
1. R2 → create bucket, e.g. `ai-clipper-media` (keep it **private**).
2. Manage R2 API Tokens → create token with Object Read & Write on that bucket.
3. Set on **both** API and worker:
```
STORAGE_DRIVER=r2
R2_ACCOUNT_ID=...
R2_ACCESS_KEY_ID=...
R2_SECRET_ACCESS_KEY=...
R2_BUCKET_NAME=ai-clipper-media
R2_ENDPOINT=https://<account_id>.r2.cloudflarestorage.com
```

## 3. Redis (optional)
Create an Upstash Redis database in the same region as Railway, copy the `rediss://` URL into
`REDIS_URL` on the API and worker. Without it the worker polls Postgres every 5 s — fully functional,
just slightly slower to start a job.

## 4. API on Railway
1. New Project → Deploy from GitHub → select the repo.
2. Service settings → **Root Directory: `backend`** (Dockerfile build is auto-detected).
3. Variables — copy `backend/.env` values; set `FRONTEND_URL` to your Vercel domain
   (comma-separate multiple origins, e.g. preview + prod).
4. Deploy, then check `https://<api>.up.railway.app/health` → `{"status":"ok"}`.

## 4b. API on Render (alternative to Railway)

The same `backend/Dockerfile` works on Render. Two ways to configure it:

- **Blueprint (recommended):** [`render.yaml`](../render.yaml) at the repo root declares the
  service and prompts for every required secret. Dashboard → New → Blueprint → select the repo.
- **Manual service:** New → Web Service → connect the repo, then set
  **Root Directory: `backend`**, **Runtime: Docker**, **Health Check Path: `/health`**,
  and add the environment variables below yourself.

Notes specific to Render:

- Render injects `PORT` (default `10000`) and `RENDER_EXTERNAL_URL`. The app reads `PORT`
  (`backend/src/config/env.ts`) and falls back to `RENDER_EXTERNAL_URL` for `API_PUBLIC_URL`,
  so neither needs to be set by hand. Do not hardcode `8080` anywhere.
- Required variables (the API refuses to boot in production without them — see §0.1):
  `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `JWT_SECRET` (≥16 chars),
  `WORKER_TOKEN` (≥16 chars, shared with worker/publisher), and
  `CREDENTIAL_ENCRYPTION_KEY` (`openssl rand -base64 32`). `FRONTEND_URL` should be your
  Vercel domain(s) for CORS. `render.yaml` marks secrets `sync: false` / `generateValue: true`
  so nothing secret lives in git.
- `backend/package-lock.json` is committed on purpose: the Docker build runs `npm ci`,
  which fails with `EUSAGE` when no lockfile exists in the build context. After changing
  backend dependencies regenerate it with
  `cd backend && npm install --package-lock-only --workspaces=false`
  (the flag matters — the repo root is an npm workspace and npm would otherwise rewrite the
  root lockfile). The image is `node:22-slim` because current `@supabase/supabase-js`
  releases require Node ≥ 22; do not downgrade it to `node:20-slim`.
- After merging a Dockerfile/lockfile fix, use **Manual Deploy → Clear build cache & deploy**
  once if a previous failed build left cached layers behind, then verify:
  `curl https://<api>.onrender.com/health` → `{"status":"ok", ...}`.

## 5. Worker on Railway
1. Add a second service from the **same repo** → **Root Directory: `worker`**.
2. The Dockerfile installs `ffmpeg`, `ffprobe` and DejaVu fonts (needed for burned-in captions).
3. Variables: `SUPABASE_*`, `STORAGE_DRIVER` (+`R2_*`), `REDIS_URL`, `GROQ_API_KEY`,
   `GEMINI_API_KEY`, `TEMP_STORAGE_PATH=/tmp/ai-clipper`.
4. **YouTube import is opt-in.** `YOUTUBE_DOWNLOAD_ENABLED` defaults to `false` on both the
   worker and the API: an unconfigured deployment never downloads YouTube media, and the API
   reports `"youtube_download": false` in `/health` — the flag always reflects reality. Set
   `YOUTUBE_DOWNLOAD_ENABLED=true` on **both** the worker and the API only when the worker is
   fully configured (yt-dlp + ffmpeg are in the image). Downloading is only appropriate for
   content you own or are licensed to process; the API requires a `rights_confirmed` attestation
   before a YouTube source row can be created.
5. Deploy and confirm the log line `worker worker-... online` and the
   `youtube_import=...` value in the startup log.
6. It is a **long-running service**, not a cron job.

**Optional — richer YouTube metadata:** the API's `/api/v1/youtube/*` endpoints work without a
key (title/thumbnail via oEmbed fallback). Set `YOUTUBE_API_KEY` on the API for real
title/channel/duration via the YouTube Data API. Metadata lookup never grants download rights;
downloads are controlled solely by `YOUTUBE_DOWNLOAD_ENABLED` on the worker.

## 6. Frontend on Vercel
1. Import the repo, **Root Directory: `frontend`**, framework auto-detects Vite.
2. Environment variables:
```
VITE_API_BASE_URL=https://<api>.up.railway.app/api/v1
VITE_SUPABASE_URL=https://uqycjatjlalhwtxzomme.supabase.co
VITE_SUPABASE_ANON_KEY=<anon/publishable key>
```
3. Deploy. Then add the Vercel domain to the API's `FRONTEND_URL` and redeploy the API.

## 7. Post-deploy checks
```bash
API=https://<api>.up.railway.app SUPABASE_URL=... SUPABASE_ANON_KEY=... \
SUPABASE_SERVICE_ROLE_KEY=... bash scripts/smoke-test.sh
```
Then do one real video by hand and watch the worker logs through all 9 stages.

### Service endpoints

The backend is an API-only service (the frontend is deployed separately on Vercel), so `/`
returns a service descriptor, not a website:

```bash
curl https://<api>/                 # service descriptor (name/status/environment/message)
curl https://<api>/api/health      # process liveness — always 200 while the process runs
curl https://<api>/api/ready       # readiness — 200 when all deps (Supabase) are reachable, 503 otherwise
curl https://<api>/health          # Render health-check target (lightweight, no dependency probes)
curl https://<api>/robots.txt      # crawler directive (Disallow: /)
```

`/api/health` only confirms the process is alive; `/api/ready` is the deep check that fails
honestly (503) when a required production dependency is down. Point load balancers / monitors
at `/api/ready`; keep `/health` for the Render health check so a transient DB blip does not
flap the service.

## Local worker without Docker
Needs `ffmpeg` + `ffprobe` on PATH and DejaVu fonts for captions:
```bash
# macOS
brew install ffmpeg
# Ubuntu/Debian
sudo apt-get install -y ffmpeg fonts-dejavu-core
```

## Retention / cleanup

Both paths are implemented in `backend/src/services/storageCleanupService.ts` and exposed on the owner
API. They no longer need to be written.

**Deleting a project** is automatic and two-phase: storage keys are collected before the cascade
delete, rows are deleted, then objects are removed and prefix-checked against `users/<uid>/`. Nothing
to schedule.

**Orphans** — objects with no row, produced by a delete interrupted between the two phases:

```bash
# report only
curl -H "Authorization: Bearer $OWNER_JWT" \
  "$API/api/v1/admin/storage/orphans?user_id=$USER_ID"
# delete them
curl -X DELETE -H "Authorization: Bearer $OWNER_JWT" \
  "$API/api/v1/admin/storage/orphans?user_id=$USER_ID&purge=true"
```

**Retention** — always preview first, then apply:

```bash
# preview: returns the exact keys that would be removed, deletes nothing
curl -X POST -H "Authorization: Bearer $OWNER_JWT" -H 'content-type: application/json' \
  "$API/api/v1/admin/storage/retention" \
  -d '{"original_days":90,"transcript_days":365,"apply":false}'

# apply the same plan
curl -X POST -H "Authorization: Bearer $OWNER_JWT" -H 'content-type: application/json' \
  "$API/api/v1/admin/storage/retention" \
  -d '{"original_days":90,"transcript_days":365,"apply":true}'
```

Aged originals are deleted from storage and their `object_key` cleared; aged transcripts lose both the
file and the row, because a transcript row without its file fails to load forever. Schedule the preview
weekly and treat the apply as a deliberate, logged operation — it is irreversible and appears in the
audit log as `storage.retention_applied`.

Caveat: prefix listing (and therefore orphan detection) is Supabase-only. On the `r2` driver
`listPrefix()` throws rather than returning an empty list, so a sweep cannot silently report success
while finding nothing.

## Rotating the worker token

Run this on any credential change, and immediately if a token may have leaked. Full procedure and
rationale: [`README.md#rotating-the-worker-token`](../README.md#operations).

```bash
# per-caller identity, instant revocation
node scripts/rotate-worker-token.mjs issue --name publisher-prod --scopes publishing:tick --days 90
node scripts/rotate-worker-token.mjs list
node scripts/rotate-worker-token.mjs revoke --name publisher-prod-old
node scripts/rotate-worker-token.mjs prune-expired

# or, no database involved: overlap window via the env pair
#   1. set WORKER_TOKEN_NEXT on the API, restart the API   (old + new both valid)
#   2. roll the workers to send the new value
#   3. promote WORKER_TOKEN = new, clear WORKER_TOKEN_NEXT, restart
```

## Rate limiting in production

Limits are shared across replicas through `ac_consume_rate_limit()` in Postgres. Confirm it after a
deploy:

```bash
curl -s https://<api>/health | python3 -m json.tool
# "rate_limit": "postgres"   <- correct, one budget for all replicas
# "rate_limit": "process"    <- this instance is counting alone; check the RPC and DB grants
```

`RATE_LIMIT_STORE=process` exists only to force the per-instance fallback deliberately.
