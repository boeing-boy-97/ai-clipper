# Deployment

Order matters: database → API → worker → frontend.

## 0. Prerequisites
Accounts: Supabase, Railway, Vercel, Cloudflare (R2), Upstash (optional), Groq **or** OpenAI,
Google AI Studio (Gemini).

## 1. Database (already provisioned for you)
The schema lives in the **`autoclipper`** Supabase project. It was applied as the migrations
`ai_clipper_init` and `ai_clipper_rls_policies`. To rebuild elsewhere:

```bash
psql "$DATABASE_URL" -f database/migrations/001_init.sql
# then apply the RLS statements from the ai_clipper_rls_policies migration
```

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
