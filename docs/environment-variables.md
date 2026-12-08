# Environment Variables Reference

Complete inventory audited directly against `frontend/src`, `backend/src`, `worker/app`, and `publisher/app`.
Never commit real secret values to Git, logs, screenshots, or client-side bundles (`VITE_*` variables are publicly embedded in browser JS).

---

## 1. Frontend — Vercel (`https://ai-clipper-lime.vercel.app/`, Root Directory: `frontend`)

> **Scope note:** Assign all `VITE_*` variables to **both `Production` and `Preview`** targets on Vercel so pull-request preview deployments do not hit the `MISSING_CONFIG` screen. Remove unused server-side database variables (`POSTGRES_*`, `SUPABASE_SERVICE_ROLE_KEY`, etc.) from the static frontend project for defense in depth (Vite ignores non-`VITE_` vars at build time, so they are not bundled into `dist/`).

| Variable | Required | Secret | Default | Description / Source |
|---|---:|---:|---|---|
| `VITE_API_BASE_URL` | Yes | No | — | Public backend origin, e.g. `https://ai-clipper-nye3.onrender.com` |
| `VITE_FIREBASE_API_KEY` | Yes | No* | — | Firebase Web App API key (*public client identifier; restrict HTTP referrers in Google Cloud Console) |
| `VITE_FIREBASE_AUTH_DOMAIN` | Yes | No | — | e.g. `gen-lang-client-0791330230.firebaseapp.com` |
| `VITE_FIREBASE_PROJECT_ID` | Yes | No | — | Must match backend `FIREBASE_PROJECT_ID` (`gen-lang-client-0791330230`) |
| `VITE_FIREBASE_STORAGE_BUCKET` | Yes | No | — | Firebase web app storage bucket |
| `VITE_FIREBASE_MESSAGING_SENDER_ID` | Yes | No | — | Firebase messaging sender ID |
| `VITE_FIREBASE_APP_ID` | Yes | No | — | Firebase web app ID |
| `VITE_FIREBASE_MEASUREMENT_ID` | No | No | — | Optional Google Analytics measurement ID |

---

## 2. Backend API — Render (`https://ai-clipper-nye3.onrender.com/`, Root Directory: `backend`)

| Variable | Required | Secret | Default | Description / Validation |
|---|---:|---:|---|---|
| `NODE_ENV` | Yes | No | `development` | Must be `production` on Render (enables strict boot checks) |
| `PORT` | No | No | `8080` | Injected automatically by Render |
| `FRONTEND_URL` | Yes | No | `http://localhost:3000` | Comma-separated allowed browser origins (e.g. `https://ai-clipper-lime.vercel.app`) |
| `API_PUBLIC_URL` | Recommended | No | `RENDER_EXTERNAL_URL` | Public HTTPS API URL used for OAuth callbacks (trailing slash stripped) |
| `SUPABASE_URL` | Yes | No | — | `https://<project-ref>.supabase.co` — must match Worker & Publisher (`vvglctljptwqbmktwyai`) |
| `SUPABASE_SERVICE_ROLE_KEY` | Yes | **Yes** | — | Server-side legacy `service_role` JWT (recommended over `sb_secret_`). Never expose to browser |
| `SUPABASE_ANON_KEY` | No | No | — | Optional; used to catch accidental reuse of anon key as service role |
| `SUPABASE_STORAGE_BUCKET` | No | No | `ac-media` | Private Supabase Storage bucket for media uploads and rendered clips |
| `FIREBASE_PROJECT_ID` | Yes | No | `gen-lang-client-0791330230` | Verified against Firebase ID token `iss` and `aud` |
| `JWT_SECRET` | Yes | **Yes** | — | Min 16 chars (`openssl rand -hex 32`) |
| `WORKER_TOKEN` | Yes | **Yes** | — | Min 16 chars (`openssl rand -hex 24`); must match Worker & Publisher |
| `WORKER_TOKEN_NEXT` | No | **Yes** | — | Secondary token accepted during zero-downtime `WORKER_TOKEN` rotation |
| `CREDENTIAL_ENCRYPTION_KEY` | Yes | **Yes** | — | Base64-encoded **32 bytes** (`openssl rand -base64 32`); AES-256-GCM key for OAuth tokens, provider keys & webhook secrets. **Must match Worker & Publisher** |
| `CREDENTIAL_ENCRYPTION_KEY_VERSION` | No | No | `1` | Active key version label |
| `STORAGE_DRIVER` | No | No | `supabase` | `supabase` or `r2` |
| `R2_ACCOUNT_ID` / `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` / `R2_BUCKET_NAME` / `R2_ENDPOINT` | If `r2` | **Yes** | — | Cloudflare R2 credentials (only needed when `STORAGE_DRIVER=r2`) |
| `REDIS_URL` | No | **Yes** | — | Optional push wakeup channel; Supabase DB polling works without Redis |
| `QUEUE_CHANNEL` | No | No | `ac:jobs:new` | Redis pub/sub channel name when `REDIS_URL` is configured |
| `RATE_LIMIT_STORE` | No | No | `postgres` | `postgres` (durable across restarts via `ac_rate_limits`) or `memory` |
| `YOUTUBE_DOWNLOAD_ENABLED` | No | No | `false` | Set `true` on **both** API and Worker to allow authorized YouTube URL imports |
| `YOUTUBE_API_KEY` | No | **Yes** | — | Optional YouTube Data API v3 key for richer metadata previews |
| `DRIVE_DOWNLOAD_ENABLED` | No | No | `false` | Set `true` on **both** API and Worker to allow Google Drive imports |
| `YOUTUBE_CLIENT_ID` (alias `GOOGLE_CLIENT_ID`) | For YT OAuth | No | — | Google Cloud OAuth 2.0 Client ID for YouTube Data API v3 |
| `YOUTUBE_CLIENT_SECRET` (alias `GOOGLE_CLIENT_SECRET`) | For YT OAuth | **Yes** | — | Google Cloud OAuth 2.0 Client Secret |
| `YOUTUBE_REDIRECT_URI` | No | No | `${API_PUBLIC_URL}/api/v1/social/youtube/callback` | Must exactly match Authorized Redirect URI in Google Cloud Console |
| `GOOGLE_DRIVE_CLIENT_ID` / `GOOGLE_DRIVE_CLIENT_SECRET` / `GOOGLE_DRIVE_REDIRECT_URI` | For Drive | **Yes** | — | OAuth 2.0 credentials for read-only Drive imports (`drive.readonly`) |
| `META_APP_ID` / `META_APP_SECRET` / `META_REDIRECT_URI` | For IG | **Yes** | — | Meta App credentials for Instagram Graph publishing |
| `OPENAI_API_KEY` / `GROQ_API_KEY` / `GEMINI_API_KEY` / `GEMINI_MODEL` | Optional* | **Yes** | — | Optional server-wide defaults reflected in `/api/v1/integrations/status` (*users may also supply BYOK keys via `/integrations`) |
| `IN_PROCESS_PUBLISHER` | No | No | `true` | Enables lease-fenced in-process publish ticks alongside standalone Publisher |
| `INTERNAL_SCHEDULER_ENABLED` | No | No | `true` (prod) | Periodic scheduler releasing due `scheduled` publishing posts |
| `SCHEDULER_POLL_SECONDS` | No | No | `60` | Minimum `15` |
| `MAX_UPLOAD_MB` | No | No | `2048` | Max direct upload size (MB) |
| `MAX_VIDEO_DURATION_SECONDS` | No | No | `7200` | Max source video length (seconds) |
| `LOG_LEVEL` | No | No | `info` | Pino structured log level |

---

## 3. Video Processing Worker — Railway (`ai-clipper-worker`, Root Directory: `worker`, Dockerfile)

> **Important:** The worker polls Supabase `ac_jobs` directly via durable atomic leases — **Redis is NOT required**.
> Run `python -m app.main --check` to verify every dependency (`ffmpeg`, `ffprobe`, `yt-dlp`, `deno`, Supabase DB, Storage bucket) before serving live traffic.

| Variable | Required | Secret | Default | Description / Validation |
|---|---:|---:|---|---|
| `ENVIRONMENT` | Yes | No | `development` | Set `production` on Railway |
| `LOG_LEVEL` | No | No | `INFO` | Python logging level |
| `SUPABASE_URL` | Yes | No | — | **Must match Render API** (`https://vvglctljptwqbmktwyai.supabase.co`) |
| `SUPABASE_SERVICE_ROLE_KEY` | Yes | **Yes** | — | **Must match Render API** (legacy `service_role` JWT recommended) |
| `SUPABASE_ANON_KEY` | No | No | — | Optional sanity-check against accidental anon key misuse |
| `SUPABASE_STORAGE_BUCKET` (alias `SUPABASE_BUCKET`) | No | No | `ac-media` | Private storage bucket name |
| `STORAGE_DRIVER` | No | No | `supabase` | `supabase` or `r2` |
| `R2_*` | If `r2` | **Yes** | — | Same 5 vars as Backend when `STORAGE_DRIVER=r2` |
| `CREDENTIAL_ENCRYPTION_KEY` | Yes | **Yes** | — | **Exact same 32-byte base64 key as Render API** (required to decrypt user BYOK AI keys & Drive tokens) |
| `API_INTERNAL_URL` | Recommended | No | — | `https://ai-clipper-nye3.onrender.com` — enables automation publish hand-off & developer webhook relay |
| `WORKER_TOKEN` | Recommended | **Yes** | — | **Exact same secret as Render API** (authenticates internal relay calls) |
| `TRANSCRIBE_PROVIDER` (alias `TRANSCRIBER`) | Yes | No | `openai` | `openai`, `groq`, or `local` |
| `OPENAI_API_KEY` | Yes* | **Yes** | — | Required for `openai` Whisper transcription (*unless `GROQ_API_KEY` or user BYOK key is set) |
| `GROQ_API_KEY` | Optional* | **Yes** | — | Required for `groq` Whisper transcription (*alternative to OpenAI) |
| `ANALYZE_PROVIDER` | No | No | `gemini` | `gemini` or `heuristic` (dev/local only) |
| `GEMINI_API_KEY` | Yes* | **Yes** | — | Google Gemini API key for moment detection & platform metadata |
| `GEMINI_MODEL` | No | No | `gemini-2.5-flash` | Gemini model identifier |
| `ALLOW_HEURISTIC_FALLBACK` | No | No | `true` | Set `false` in strict production to fail jobs explicitly rather than falling back to the deterministic scorer when Gemini fails. Fallback clips are always labeled `selection_source: "heuristic_fallback"` |
| `LLM_PROVIDER` / `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL` | No | `LLM_API_KEY` | `""` / `llama3.1:8b` | Optional OpenAI-compatible text LLM endpoint (Ollama, LM Studio, vLLM, OpenRouter, OpenAI) for self-hosted moment detection without a Gemini key |
| `VISION_LAYOUT_PICKER` | No | No | `false` | Opt-in 12-frame `1024px` Gemini vision call choosing `crop` / `split` / `screencast` / `blur_bg` when `layout_mode=auto` (~3k tokens per source) |
| `SUBTITLE_BAND_CHECK` | No | No | `false` | Opt-in 12-frame Gemini check that trims pre-existing burned-in bottom subtitles (max 25%) when captions are enabled |
| `HOOK_GROUNDING` | No | No | `false` | Opt-in 3-frame Gemini call rewriting `screencast`/`blur_bg` clip hooks & titles to name what is visible on screen |
| `TRANSCRIBE_PROVIDER` | No | No | `openai` | `free` (YouTube existing captions → local `faster-whisper` → Groq free tier), `youtube_captions` ($0 YouTube subs only), `local`, `groq`, or `openai` |
| `FFMPEG_ENCODER` | No | No | `x264` | `x264` (CPU default), `auto` (probes `h264_nvenc` / `h264_videotoolbox` / `h264_vaapi`, falls back to `libx264`), `nvenc`, `videotoolbox`, or `vaapi` |
| `SOURCE_CACHE_DIR` / `SOURCE_CACHE_HOURS` / `SOURCE_CACHE_MAX_GB` | No | No | `""` / `48` / `20` | Optional host-local TTL + LRU hard-link cache for downloaded YouTube sources (speeds up re-renders and avoids repeat downloads) |
| `ALLOW_SILENT_VIDEO_CLIPS` | No | No | `true` | Allows scene-aligned visual clip picking for silent, gaming, music, or sparse-speech videos instead of failing with `No speech detected` |
| `YOUTUBE_DOWNLOAD_ENABLED` | No | No | `false` | Set `true` to process authorized YouTube URLs (must match Render API) |
| `YOUTUBE_MAX_HEIGHT` | No | No | `1080` | Max download height passed to `yt-dlp` |
| `YOUTUBE_COOKIES_B64` / `YOUTUBE_COOKIES_FILE` | No | **Yes** | — | Optional Netscape cookies (base64 or file path) if datacenter IPs hit YouTube bot challenges on authorized videos |
| `DRIVE_DOWNLOAD_ENABLED` | No | No | `false` | Set `true` to process Google Drive sources (must match Render API) |
| `GOOGLE_DRIVE_CLIENT_ID` / `GOOGLE_DRIVE_CLIENT_SECRET` / `GOOGLE_DRIVE_REDIRECT_URI` | If Drive | **Yes** | — | Needed to refresh Drive OAuth access tokens in worker |
| `REDIS_URL` / `QUEUE_CHANNEL` | No | **Yes** | `""` / `ac:jobs:new` | Optional push notification channel |
| `WORKER_ID` | No | No | `<hostname>-<pid>` | Unique identifier written to `ac_jobs.locked_by` and `ac_worker_heartbeats` |
| `WORKER_POLL_SECONDS` | No | No | `5` | Polling interval when queue is idle |
| `WORKER_HEARTBEAT_SECONDS` | No | No | `30` | Lease renewal & health heartbeat cadence |
| `STALE_JOB_MINUTES` | No | No | `20` | Minutes without heartbeat before a crashed job is reclaimed |
| `JOB_TIMEOUT_SECONDS` | No | No | `3600` | Maximum wall-clock runtime per job (min `60`s) before aborting with `job_timeout` |
| `MAX_CONCURRENT_JOBS` | No | No | `1` | Keep `1` on ≤4 GB RAM containers running FFmpeg |
| `MAX_VIDEO_SIZE_MB` / `MAX_VIDEO_DURATION_SECONDS` | No | No | `2048` / `7200` | Safety caps matching Backend |
| `TRANSCRIPTION_CHUNK_SECONDS` / `AI_SECTION_SECONDS` | No | No | `600` / `420` | Audio chunking & Gemini transcript window sizes |
| `FFMPEG_BIN` / `FFPROBE_BIN` | No | No | `ffmpeg` / `ffprobe` | Binary paths (pre-installed in `worker/Dockerfile`) |
| `TEMP_STORAGE_PATH` | No | No | `<tmpdir>/ai-clipper` | Ephemeral per-job workspace cleaned up on exit |
| `INSTALL_FACE_TRACKING` *(Docker build arg)* | No | No | `false` | Pass `--build-arg INSTALL_FACE_TRACKING=true` to install OpenCV Haar face tracking (`requirements-vision.txt`) |

---

## 4. Standalone Publisher Worker — Optional (`Root Directory: publisher`)

The backend API already runs lease-fenced in-process publish ticks (`IN_PROCESS_PUBLISHER=true`). Deploy the standalone Python publisher only if you want dedicated publish isolation. Required vars: `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_STORAGE_BUCKET`, `CREDENTIAL_ENCRYPTION_KEY`, `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET`, and (if using Instagram) `META_APP_ID`, `META_APP_SECRET`.
