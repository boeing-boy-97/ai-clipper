# API reference

Base: `https://api.yourdomain.com/api/v1` · all protected routes require
`Authorization: Bearer <supabase access token>`.

Errors are always shaped:
```json
{ "success": false, "error": { "code": "forbidden", "message": "…" } }
```

## Validate a YouTube URL (public)
```http
POST /youtube/validate
{ "url": "https://youtube.com/shorts/dQw4w9WgXcQ" }
```
```json
{ "success": true, "data": { "video_id": "dQw4w9WgXcQ", "title": "…", "channel": "…",
  "thumbnail": "…", "duration_seconds": 212, "embed_url": "…", "download_supported": true } }
```
Accepts watch / shorts / youtu.be / embed / live URLs and bare 11-char IDs. Non-YouTube hosts → `invalid_url`.

## Create a project
```http
POST /projects
{ "name": "Podcast ep 42", "youtube_url": "https://youtu.be/dQw4w9WgXcQ",
  "settings": { "clip_count": 5, "min_duration": 30, "max_duration": 60,
                "aspect_ratio": "9:16", "captions": true,
                "caption_style": "bold_keyword", "language": "auto",
                "content_type": "podcast", "keywords": [] } }
```

## One-shot automated import + processing
```http
POST /sources/youtube
{ "project_id": "uuid", "url": "https://youtu.be/dQw4w9WgXcQ",
  "rights_confirmed": true, "auto_start": true }
```
`422/400` if `rights_confirmed` is not literally `true`.
```json
{ "success": true,
  "data": { "source": { "id": "…", "provider": "youtube", "import_status": "importing" },
            "metadata": { "title": "…" }, "job_id": "uuid", "status": "queued" } }
```

## Manual upload (two steps)
```http
POST /sources/upload-url
{ "project_id": "uuid", "filename": "ep42.mp4", "content_type": "video/mp4", "size_bytes": 812345678 }
→ { "data": { "source_id": "…", "url": "https://…", "method": "PUT", "headers": {…} } }

PUT <url>            # browser uploads bytes straight to storage

POST /sources/complete-upload
{ "project_id": "uuid", "source_id": "…" }      # server verifies the object exists
```

## Start processing an uploaded source
```http
POST /projects/{id}/process
{ "source_id": "uuid", "settings": { … }, "idempotency_key": "ep42-v1" }
→ 202 { "success": true, "job_id": "…", "status": "queued", "deduplicated": false }
```
If a job for that project is already queued/running you get `200` with `deduplicated: true`
and the **existing** job id — safe for double clicks.

## Job status
```http
GET /jobs/{id}
→ { "status": "processing", "stage": "transcribing", "progress": 42,
    "message": "Transcribed chunk 2/4", "completed_clips": 0, "clips": [] }
```
Stages: `queued, validating, importing, probing, extracting_audio, transcribing, analyzing,
scoring, rendering, uploading, completed` (+ `failed`, `cancelled`).

`GET /jobs/{id}/events` streams the same object as Server-Sent Events and closes with
`event: done` on a terminal state.

## Clips
```http
GET    /projects/{id}/clips          → clips with preview_url / thumbnail_url (signed)
GET    /clips/{id}                   → clip + transcript segments overlapping its range
PATCH  /clips/{id}                   → { title, caption_text, start_seconds, end_seconds,
                                         aspect_ratio, caption_style }
POST   /clips/{id}/render            → 202 { "job_id": "…" }   (new job, never in-browser)
GET    /clips/{id}/download          → { "url": "…", "filename": "…", "expires_in": 1800 }
DELETE /clips/{id}                   → removes objects + row
```

## Usage
```http
GET /usage → { "plan_tier": "free", "clips_used": 7, "clips_quota": 20,
               "minutes_used": 64, "minutes_quota": 120 }
```
