# Running ClipForgeAI 100% Free of Cost ($0/month)

ClipForgeAI has **no required paid APIs, no Stripe lock-in, no ElevenLabs/fal.ai/Upload-Post dependency**, and can run completely free using either:

1. **Free Self-Hosted Local Mode (Docker + Ollama + `faster-whisper`)** — best for unlimited clipping with zero API quotas.
2. **Free Cloud Tier Mode** — Vercel Hobby + Render Free + Supabase Free + Groq Free Whisper + Google AI Studio Free Gemini.

---

## Option 1: 100% Free Self-Hosted (Unlimited Local Clipping)

### Prerequisites
- Docker Desktop (or Docker Engine + Compose)
- A free [Supabase](https://supabase.com) project (500 MB Postgres + 1 GB–5 GB storage) with `database/migrations/001`–`013` applied
- A free [Firebase Auth](https://console.firebase.google.com) project (email/password + Google sign-in)

### Start the stack
```bash
cp .env.example .env
# Add SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY,
# FIREBASE_PROJECT_ID, VITE_FIREBASE_*, CREDENTIAL_ENCRYPTION_KEY, WORKER_TOKEN

# Base zero-cost stack (YouTube existing captions -> local faster-whisper -> heuristic scorer)
docker compose up --build
```

### Add FREE local AI (Ollama — no Gemini/OpenAI key needed)
Set in `.env`:
```env
LLM_PROVIDER=ollama
LLM_BASE_URL=http://ollama:11434/v1
LLM_MODEL=llama3.1:8b
```
Then run:
```bash
docker compose --profile local-llm up --build -d
docker compose exec ollama ollama pull llama3.1:8b
```

Both the **worker moment detector** and the **backend YouTube Studio** (10 titles, chapters, SEO description, 20-language caption translator, short-form script builder) automatically use your local Ollama model for `$0.00`.

### Optional Free Hardware GPU Acceleration
If your local machine has an NVIDIA GPU (`nvenc`), Apple Silicon (`videotoolbox`), or Linux Intel/AMD (`vaapi`), set:
```env
FFMPEG_ENCODER=auto
```
It automatically probes the hardware encoder once and falls back seamlessly to CPU `libx264` if unavailable.

---

## Option 2: 100% Free Cloud Tiers

| Layer | Free Provider | Free Configuration |
|---|---|---|
| Frontend | **Vercel Hobby** | Serves `frontend/` React + Vite SPA + `/tools` public free tools |
| Backend API | **Render Free Web Service** | `backend/Dockerfile` with `IN_PROCESS_PUBLISHER=true` (no separate publisher needed) |
| Database & Storage | **Supabase Free** | Postgres + RLS + private `ac-media` storage bucket + built-in job queue (no Redis needed) |
| Auth | **Firebase Auth Spark** | Free email/password & Google Sign-In |
| Transcription | **YouTube Free Captions + Groq Free Tier** | Set `TRANSCRIBE_PROVIDER=free` (reads existing YouTube `json3`/VTT captions at `$0.00` first, then falls back to free `GROQ_API_KEY` Whisper or local `faster-whisper`) |
| Moment Detection & Studio | **Google AI Studio (Gemini Free Tier)** or **Offline Heuristic** | Free `GEMINI_API_KEY` (`gemini-2.5-flash`) with `ALLOW_HEURISTIC_FALLBACK=true` |
| Silent / Gaming / B-Roll Videos | **Built-in Scene Fallback** | `ALLOW_SILENT_VIDEO_CLIPS=true` picks scene-aligned highlights with zero transcription cost |
| Multi-Language Captions | **Built-in Studio Translator** | Translates `.SRT`/`.VTT` into 20+ languages via Gemini/Ollama (replaces paid ElevenLabs dubbing) |
| Thumbnails | **Built-in Browser Canvas Burner** | 1280×720 PNG text burner in `VideoEditor` & `/tools` (replaces paid fal.ai/Flux image APIs) |
| Social Publishing | **Official YouTube Data API v3 & Meta Graph API** | Free direct OAuth publishing (replaces paid Upload-Post proxy) |
| AI Agent Access | **Built-in MCP Server (`/mcp` & `cli/mcp_stdio.py`)** | 16 scoped JSON-RPC 2.0 tools usable from Claude, ChatGPT, Cursor & n8n |

> **Worker hosting tip:** Because the worker runs FFmpeg & yt-dlp, you can run `worker/` right on your own laptop/PC (connected to your cloud Supabase URL + service role key!) anytime you want to process queued cloud jobs for `$0.00`:
> ```bash
> cd worker && python -m venv .venv && .venv/bin/pip install -r requirements.txt
> TRANSCRIBE_PROVIDER=free YOUTUBE_DOWNLOAD_ENABLED=true .venv/bin/python -m app.main
> ```
> Every job queued from your Vercel dashboard will immediately be picked up, rendered locally with FFmpeg, and uploaded back to your Supabase bucket!
