# ClipForge AI — Cloud AI Video Clipper SaaS

Paste a YouTube link → the pipeline imports the video, transcribes it, finds the best
moments, cuts them to vertical clips with burned-in captions, and serves them (privately)
in a dashboard.

This repo is a working, deployable monorepo — not a mock. Verified as of 2026-12-06:
**193 automated checks pass** against a live Supabase project — backend 13, worker 43,
publisher 15, API smoke 57, integration smoke 29, and a 36-check cross-tenant isolation suite —
plus **no failing network calls or JS errors across all 13 authenticated routes** in a real browser.
Both dependency audits report **0 vulnerabilities**.

The numbers in this section were re-measured after the hardening pass in
[`docs/REPOSITORY_AUDIT.md`](docs/REPOSITORY_AUDIT.md); earlier revisions quoted smaller suites.

What is *not* verified is anything that needs credentials or approval we do not have:
live YouTube/Instagram publishing, real transcription/AI output, and OAuth consent screens.
See `docs/audit.md` for open security findings and `docs/DELIVERY-REPORT.md` for the
per-feature status table.

---

## What is actually built

| Layer | Tech | Location |
|---|---|---|
| Frontend dashboard | React + Vite + TypeScript | `frontend/` |
| API (auth, projects, sources, jobs, clips) | Node + Express + TypeScript | `backend/` |
| Processing worker (AI + FFmpeg) | Python 3.11 | `worker/` |
| Database (10 tables + RLS) | Supabase Postgres | `database/` |
| Object storage | Supabase Storage **or** Cloudflare R2 (one env flag) | both services |
| Queue | Postgres job table (authoritative) + optional Redis wake-up | `backend/src/config/redis.ts` |
| Transcription | Groq `whisper-large-v3-turbo` **or** OpenAI `gpt-transcribe` | `worker/app/transcription/` |
| Moment detection | Gemini 2.5 Flash (JSON mode) with heuristic fallback | `worker/app/ai/` |
| Rendering | FFmpeg + libass subtitles | `worker/app/rendering/` |
| Publishing worker | Python, YouTube + Instagram adapters | `publisher/` |
| Credential manager | AES-256-GCM envelope encryption, live verification | `backend/src/security/` |

### Publishing layer (new)
Owner-configured AI keys (encrypted, live-verified, masked) · per-user BYOK · official
YouTube + Instagram OAuth with encrypted refresh tokens · approval-gated publishing queue ·
scheduler in Postgres · per-platform metadata limits · duplicate prevention via idempotency
keys + lease claims · notifications and analytics.

### The automated flow (one call from the browser)
`POST /api/v1/sources/youtube` with `{project_id, url, rights_confirmed:true, auto_start:true}`
does: validate URL → fetch metadata → create source → queue a job. The worker then runs
**9 stages**: validate → import → probe → extract audio → chunk+transcribe → AI moments →
validate/score/select → render+caption → upload. Progress is written to Postgres at each
stage and streamed to the UI (`GET /jobs/:id` polling or `GET /jobs/:id/events` SSE).

---

## Quick start (5 minutes, demo mode — no keys needed)

```bash
cd frontend && npm install && npm run dev
```
Open http://localhost:5173. With no Supabase keys the app runs a **simulated pipeline**:
sign up with any email, paste any YouTube URL, watch the stages advance and clips appear.

## Quick start (real pipeline)

```bash
cp .env.example backend/.env      # fill SUPABASE_* + STORAGE_DRIVER
cp .env.example worker/.env       # add GROQ_API_KEY / GEMINI_API_KEY
cp frontend/.env.example frontend/.env   # fill VITE_* and VITE_API_BASE_URL

# terminal 1 — API
cd backend && npm install && npm run dev
# terminal 2 — worker (needs ffmpeg on PATH)
cd worker && pip install -r requirements.txt && python -m app.main
# terminal 3 — UI
cd frontend && npm install && npm run dev
```

Verify the deployment with the smoke test:

```bash
API=http://localhost:8080 \
SUPABASE_URL=https://YOUR.supabase.co \
SUPABASE_ANON_KEY=... SUPABASE_SERVICE_ROLE_KEY=... \
bash scripts/smoke-test.sh
```

---

## Database

Applied to the existing **`autoclipper`** Supabase project (`uqycjatjlalhwtxzomme`, ap-south-1)
as two migrations: `ai_clipper_init` and `ai_clipper_rls_policies`.

All new tables are prefixed `ac_` so they sit alongside — and do not disturb — the
earlier attempt's `clips` / `source_assets` / `automation_jobs` tables (which are empty).

```
ac_profiles            plan/quota, auto-created by an auth.users trigger
ac_projects            one row per video, holds youtube metadata + clip settings JSONB
ac_media_sources       upload | youtube | drive | licensed, import + authorization status
ac_jobs                queue + state machine (queued/processing/retrying/completed/failed/cancelled)
ac_transcripts         language, model, full text
ac_transcript_segments timed segments (source of truth for captions)
ac_clip_candidates     AI suggestions + scores + rejected_reason
ac_clips               rendered outputs, versioned, one per candidate (unique index)
ac_render_jobs         re-render audit trail
ac_usage_records       minutes/clips/billed cost per job
```

RLS is on for every table; users can only touch rows where `user_id = auth.uid()`.
`ac_clips` has a **partial unique index on (project_id, candidate_id)** so a retried job
updates the existing clip instead of creating a duplicate or charging twice.

---

## API surface

| Method | Endpoint | Notes |
|---|---|---|
| POST | `/api/v1/youtube/validate` | public; parses watch / shorts / youtu.be / embed |
| POST | `/api/v1/projects` | creates project (+ metadata if URL supplied) |
| GET | `/api/v1/projects` | list with clip counts |
| GET | `/api/v1/projects/:id` | project + sources + jobs + clips |
| POST | `/api/v1/projects/:id/process` | start processing an uploaded source |
| GET | `/api/v1/projects/:id/transcript` | full transcript + segments |
| POST | `/api/v1/sources/upload-url` | signed PUT (direct browser → storage) |
| POST | `/api/v1/sources/complete-upload` | verifies the object really exists |
| POST | `/api/v1/sources/youtube` | **one-shot automated import + job** |
| GET | `/api/v1/jobs/:id` | status/stage/progress |
| GET | `/api/v1/jobs/:id/events` | SSE progress stream |
| GET | `/api/v1/clips/:id/download` | short-lived signed URL |
| POST | `/api/v1/clips/:id/render` | re-render after an edit (new job, never in-browser) |
| GET | `/api/v1/usage` | plan + quota counters |

---

## Where the money goes (cost control built in)

* Transcription: **Groq whisper-large-v3-turbo** is ~10–20× cheaper than large Whisper and
  fast enough for 1-hour videos; switch with `TRANSCRIBE_PROVIDER=openai`.
* Analysis: transcript is chunked into ~7-minute windows — you never re-send a whole hour.
* Rendering: `veryfast` x264 preset, capped clip length (195 s hard limit), one job at a time.
* Every job writes an `ac_usage_records` row (minutes, clips, render seconds, estimated USD)
  → `cost per clip = total job cost / clips rendered`.
* Idempotency keys + the unique clip index mean retries cannot double-charge.

---

## Security notes (implemented, not aspirational)

* Supabase access tokens verified server-side on every protected route (`backend/src/middleware/authenticate.ts`).
* Ownership checked before every project/source/job/clip operation; cross-tenant access returns 403
  (covered by the smoke test).
* Service-role key only in backend/worker env; `.env` is gitignored; the frontend only receives
  `VITE_*` public values.
* FFmpeg is called with **argument arrays, never a shell string**, and every number is validated
  and clamped first — AI output never reaches a command line.
* Object keys are server-generated (`users/<uid>/projects/<pid>/source/<uuid>.mp4`); uploads are
  signed, short-lived, size- and MIME-limited; storage bucket is private.
* Rate limits on job creation, upload URLs and re-renders.

## Copyright / YouTube policy

YouTube import is **opt-in per job**: the API rejects any request without
`rights_confirmed: true`, and each source row records the attestation. Use it for your own
uploads or licensed content. For client work prefer the upload path. To disable entirely:
`YOUTUBE_DOWNLOAD_ENABLED=false` (backend + worker).

---

## Verification (run the suites yourself)

```bash
bash scripts/smoke-test.sh              # 28 API checks   (upload pipeline, auth, ownership)
bash scripts/smoke-test-integrations.sh # 29 API checks   (roles, keys, OAuth, publishing)
python -m pytest worker/tests -q        # 11 unit tests
python -m pytest publisher/tests -q     # 11 unit tests (incl. crypto interop)
```

## Interface

The dashboard is deliberately built like production software, not like an AI demo: light surfaces,
charcoal type, one restrained blue accent, dense tables, and a dark workspace only inside the video
editor. Tokens, component library, per-feature CSS layout and the page inventory are documented in
[`docs/frontend-design.md`](docs/frontend-design.md).

```
/                 Landing            /clips            AI clips (filters, grid/table)
/login /signup    Auth               /editor/:id       Video editor (dark workspace)
/overview         Workspace health   /publishing       Approval queue + scheduling
/dashboard        Projects           /calendar         Month grid
/new              Create automation  /social-accounts  Connection panels
/projects/:id     Project detail     /analytics        Reach, watch time, best posts
/automations      Automations        /integrations     Provider keys + BYOK
                                     /usage            Usage &amp; billing
                                     /owner            OAuth apps + policy
                                     /settings         Account settings
```

## Docs

* `docs/architecture.md` — data flow, stage contracts, failure modes
* `docs/deployment.md` — Railway + Vercel + R2 + Upstash, step by step
* `docs/api.md` — request/response examples
* `docs/security.md` — threat model and checklist
* `docs/REPOSITORY_AUDIT.md` — the hardening audit: what was broken, with evidence
* `docs/IMPROVEMENT_PLAN.md` — each fix with root cause, risk and verification
* `docs/TESTING.md` — every suite, how to run it, and what it actually proves
* `docs/KNOWN_LIMITATIONS.md` — what is not done, and what that costs
* `docs/publishing.md` — credential manager, OAuth flows, adapters, duplicate prevention
* `docs/roadmap.md` — what to build after this milestone
