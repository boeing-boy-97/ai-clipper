# Deployment Checklist & Rollback Procedure

Architecture consists of **3 core services** (plus an optional standalone publisher):

| Service | Host | Root Directory | Live URL / Target |
|---|---|---|---|
| Frontend (Vite + React) | Vercel | `frontend` | `https://ai-clipper-lime.vercel.app/` |
| Backend API (Express + TS) | Render | `backend` | `https://ai-clipper-nye3.onrender.com/` |
| Processing Worker (Python + FFmpeg + yt-dlp) | Railway | `worker` (`Dockerfile`) | Background worker (no public HTTP port required) |
| Database, Auth & Private Storage | Supabase | `database/migrations` | Project ref `vvglctljptwqbmktwyai`, bucket `ac-media` |

---

## Pre-Deployment Checklist

1. **Git & CI**
   - Review diff and confirm zero secrets, API keys, service-role JWTs, or OAuth tokens are staged.
   - Verify automated test suites pass:
     - `backend`: `npm run build` (`tsc`) and `node --test`
     - `frontend`: `npm run build` (`tsc -b && vite build`) and `node --test test/*.test.mjs`
     - `worker`: `pytest -q`
     - `publisher`: `pytest -q`
2. **Database Migrations (Supabase `vvglctljptwqbmktwyai`)**
   - Apply numbered SQL migrations in order (`001_init.sql` through `013_api_keys_and_webhooks.sql`).
   - Confirm RLS is enabled on **all 31 `ac_*` tables** (`select tablename, rowsecurity from pg_tables where schemaname='public' and tablename like 'ac_%'`).
   - Confirm bucket `ac-media` is **private** (`public = false`).
3. **Frontend (Vercel)**
   - Ensure all `VITE_*` vars are set for both **Production** and **Preview** targets.
   - Remove any unused server-side Marketplace integration secrets (`POSTGRES_*`) from the static frontend project.
   - Verify `frontend/vercel.json` security headers & CSP after promotion.
4. **Backend API (Render)**
   - Verify all required vars in `docs/environment-variables.md` §2.
   - Smoke-test after deploy:
     - `GET /` → `200` JSON API status (`"status": "running"`, never HTML)
     - `GET /health` → `200` (`"status": "ok"`, `"storage": "supabase"`, `"rate_limit": "postgres"`)
     - `GET /api/ready` → `200` (`supabase`, `supabase_db`, `supabase_auth_admin` all `ok: true`)
5. **Processing Worker (Railway — `ai-clipper-worker`)**
   - Connect repo `boeing-boy-97/ai-clipper`, branch `master`, **Root Directory: `worker`**, Builder: **Dockerfile**.
   - **Recommended resources:** ≥ 2 vCPU, ≥ 2–4 GB RAM (FFmpeg 1080×1920 encoding + `MAX_CONCURRENT_JOBS=1`).
   - **No public networking port required** (pure background queue consumer; keep HTTP exposure disabled).
   - Set environment variables from `docs/environment-variables.md` §3 — critically verifying:
     - `SUPABASE_URL` & `SUPABASE_SERVICE_ROLE_KEY` point to **`vvglctljptwqbmktwyai`** (not any older Supabase project).
     - `CREDENTIAL_ENCRYPTION_KEY` & `WORKER_TOKEN` **exactly match** Render.
     - `TRANSCRIBE_PROVIDER=openai` (or `groq`) + matching API key.
     - `ANALYZE_PROVIDER=gemini` + valid `GEMINI_API_KEY` (set `ALLOW_HEURISTIC_FALLBACK=false` if strict AI-only enforcement is desired).
     - `YOUTUBE_DOWNLOAD_ENABLED=true` if authorized YouTube URL import is active on Render.
     - `API_INTERNAL_URL=https://ai-clipper-nye3.onrender.com`.
   - **Pre-flight one-shot verification:** run `python -m app.main --check` inside the Railway container and confirm exit code `0` (`ffmpeg`, `ffprobe`, `yt-dlp`, `deno`, Supabase DB & Storage checks all `PASS`).
   - **Confirm live heartbeat:** wait 30 seconds after start and call `GET https://ai-clipper-nye3.onrender.com/api/ready` — verify:
     - `worker.status === "online"`
     - `worker.active_workers >= 1`
     - `worker.last_heartbeat_at` is within the last 60 seconds
     - `worker.queued_jobs` begins draining.
6. **YouTube OAuth 2.0 (Optional — for Publishing)**
   - In Google Cloud Console → APIs & Services → Credentials:
     - Enable **YouTube Data API v3**.
     - Configure OAuth consent screen with minimal scopes: `youtube.upload` and `youtube.readonly`.
     - Add Authorized Redirect URI: `https://ai-clipper-nye3.onrender.com/api/v1/social/youtube/callback`.
     - Add test users while in Testing status (or submit Google verification for Public uploads).
   - Set `YOUTUBE_CLIENT_ID` and `YOUTUBE_CLIENT_SECRET` on Render.
   - Verify start with `privacy: "private"` or `"unlisted"` on a test account.

---

## Post-Deployment Verification (Real Media)

1. Sign in on `https://ai-clipper-lime.vercel.app/` (both email/password and Google Sign-In) — inspect DevTools Console for zero CSP violations.
2. Upload a short (1–2 min) authorized MP4 video in `/new` with vertical `9:16` + captions enabled.
3. Observe real stage progression (`validating → importing → inspecting → extracting_audio → transcribing → detecting_moments → scoring → rendering → uploading → completed`).
4. Confirm rendered clips appear with working signed playback URL, thumbnail, transcript tab, `selection_source` metadata, and working Video Editor re-render.
5. (Optional) Connect YouTube in `/social-accounts` and publish one **Private** clip; confirm `external_post_id` & `external_post_url` match YouTube Studio.

---

## Rollback Procedure

### 1. Frontend (Vercel)
- Open Vercel Dashboard → `ai-clipper` → **Deployments**.
- Find the last known-good `READY` deployment → `⋯` menu → **Instant Rollback** (takes <10 seconds, zero rebuild).

### 2. Backend API (Render)
- Open Render Dashboard → `ai-clipper-api` → **Events** / **Deploys**.
- Select the last healthy deploy commit → **Rollback to this deploy**.
- Or revert on Git (`git revert <merge-sha> && git push origin master`) and let auto-deploy rebuild.

### 3. Processing Worker (Railway)
- Open Railway Dashboard → `ai-clipper-worker` → **Deployments** → **Rollback** to the previous image digest.
- **Note on in-flight jobs:** Never `DELETE` rows in `ac_jobs`. Any job interrupted during worker restart automatically retains its `attempts` counter and is reclaimed once `heartbeat_at` ages past `STALE_JOB_MINUTES` (default 20 min).

### 4. Database Migrations (Supabase)
- **Never run destructive rollbacks (`DROP TABLE`) against live user data without a snapshot.**
- Before rolling back a schema migration, trigger a manual backup / verify PITR timestamp in Supabase Dashboard → Database → Backups.
- Additive migrations (`012_worker_heartbeats.sql`, `013_api_keys_and_webhooks.sql`) are **backwards-compatible** — older API/worker code simply ignores the new tables, so application code rollbacks do **not** require reverting the database schema.
- If a clean-slate down-migration of `013` is strictly required on an empty table:
  ```sql
  -- Only run after confirming 0 rows or exporting backup:
  drop table if exists public.ac_webhook_deliveries;
  drop table if exists public.ac_webhooks;
  drop table if exists public.ac_api_keys;
  ```
