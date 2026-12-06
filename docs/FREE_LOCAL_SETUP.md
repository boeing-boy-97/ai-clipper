# Free local processing

ClipForge can process clips without an AI API bill. This mode uses FFmpeg, local
Whisper transcription, and the repository's deterministic moment scorer. It is
best for a personal computer or a small home server; it trades processing speed
and model-download disk space for zero per-minute AI charges.

This does **not** bypass the terms or API requirements of YouTube or Instagram.
Publishing still needs your own approved platform account. Import only videos
you own or are authorised to process.

## What is free

- `faster-whisper` runs speech-to-text locally. No OpenAI or Groq key is used.
- `ANALYZE_PROVIDER=heuristic` uses the built-in clip scorer. No Gemini key is
  used.
- Redis is optional; the worker polls Postgres when it is absent.
- The frontend, API, worker, FFmpeg and PostgreSQL/Supabase can all run locally.

You still need a machine with enough storage for originals and model files. The
`small` Whisper model is a sensible CPU starting point. Use `base` on lower-end
hardware or a GPU-specific configuration if you have one.

## Configure the worker

Copy the example file into `worker/.env`, set the normal Supabase/storage values,
then add:

```dotenv
TRANSCRIBE_PROVIDER=local
LOCAL_WHISPER_MODEL=small
LOCAL_WHISPER_DEVICE=cpu
LOCAL_WHISPER_COMPUTE_TYPE=int8
ANALYZE_PROVIDER=heuristic
GROQ_API_KEY=
OPENAI_API_KEY=
GEMINI_API_KEY=
REDIS_URL=
```

On Windows, use a writable local temp directory, for example:

```dotenv
TEMP_STORAGE_PATH=C:/ai-clipper-tmp
```

Install the worker dependencies in a virtual environment, ensure `ffmpeg` and
`ffprobe` are on `PATH`, then start it:

```powershell
cd worker
py -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
python -m app.main
```

The first processing job downloads the selected Whisper model once. Subsequent
jobs use the locally cached model.

## Run the web app locally

From the repository root:

```powershell
npm install
npm run dev
```

The API runs on `http://localhost:8080` and the frontend on
`http://localhost:5173`. Set `VITE_API_BASE_URL=http://localhost:8080/api/v1`
in `frontend/.env` if you are not using the Vite proxy.

For a completely self-hosted stack, run a local Supabase instance (Postgres,
Auth and Storage) with the Supabase CLI, apply every SQL file in
`database/migrations/` followed by `database/policies/001_rls.sql`, and put its
local URL and keys in the backend, worker and frontend environment files. The
application does not require Redis, R2, Railway, Vercel, Groq, OpenAI or Gemini
in this configuration.

## Limits to expect

- CPU transcription is slower than cloud transcription; start with shorter
  videos and one concurrent job.
- The heuristic scorer is predictable and private, but less semantically aware
  than a generative model.
- The local Whisper model download and original/finished videos consume disk
  space; configure retention before using the service regularly.
