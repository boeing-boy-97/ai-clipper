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
throws at startup with the variable name, so a misconfigured deploy fails fast instead of
running degraded.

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

## 5. Worker on Railway
1. Add a second service from the **same repo** → **Root Directory: `worker`**.
2. The Dockerfile installs `ffmpeg`, `ffprobe` and DejaVu fonts (needed for burned-in captions).
3. Variables: `SUPABASE_*`, `STORAGE_DRIVER` (+`R2_*`), `REDIS_URL`, `GROQ_API_KEY`,
   `GEMINI_API_KEY`, `YOUTUBE_DOWNLOAD_ENABLED`, `TEMP_STORAGE_PATH=/tmp/ai-clipper`.
4. Deploy and confirm the log line `worker worker-... online`.
5. It is a **long-running service**, not a cron job.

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

## Local worker without Docker
Needs `ffmpeg` + `ffprobe` on PATH and DejaVu fonts for captions:
```bash
# macOS
brew install ffmpeg
# Ubuntu/Debian
sudo apt-get install -y ffmpeg fonts-dejavu-core
```

## Retention / cleanup (add before public launch)
Add a scheduled job that deletes `ac_jobs` older than N days plus their storage prefixes
(`users/<uid>/projects/<pid>/…`), and originals after the customer's retention window.
Keep transcripts/clip rows if you want usage analytics.
