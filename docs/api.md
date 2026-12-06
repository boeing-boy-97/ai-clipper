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

## Settings

Per-user defaults for AI providers, clip detection, captions, publishing and notifications.
Every column is validated server-side; a bad payload is a `validation_error` with a
field-level message rather than a Postgres constraint failure.

```http
GET   /settings            # creates the row on first read
PATCH /settings            # partial update; inverted min/max duration -> bad_request
GET   /settings/effective  # what the next job will actually use
GET   /settings/profile
PATCH /settings/profile    # { display_name }
```

`GET /settings/effective` resolves provider priority as: **valid user key** →
**platform-owner key** → `source: "unavailable"`. `available: false` means a job started now
would fail at the transcription/analysis step, so the UI can warn before the user hits Start.

```json
{ "success": true, "data": {
  "settings": { "default_clip_count": 5, "...": "..." },
  "byok_allowed": false,
  "role": "user",
  "transcription": { "provider": "openai", "source": "unavailable", "available": false, "model": null },
  "analysis":      { "provider": "openai", "source": "platform_owner", "available": true, "model": "gpt-4o-mini" }
} }
```

## Caption styling on re-render

`POST /clips/:id/render` accepts styling that FFmpeg applies when burning captions in.
Style-only keys are stored on the clip as `pending_style` and passed to the render job;
they are not clip columns.

```http
POST /clips/:id/render
{ "start_seconds": 12.5, "end_seconds": 48, "aspect_ratio": "9:16",
  "caption_style": "bold_keyword",
  "caption_font": "Inter",          // Inter | DejaVu Sans | Roboto | Montserrat | System
  "caption_size": 66,               // 28–120
  "caption_color": "#FFFFFF",       // #RRGGBB
  "keyword_highlight_color": "#FACC15",
  "caption_background": false,      // true = solid box behind the text
  "caption_position": "bottom",     // bottom | middle | top
  "crop_bias": 0.5 }                // 0 = keep left edge, 1 = keep right edge
```
Returns `202` with a job id. `end_seconds <= start_seconds`, a non-hex colour or a crop bias
outside 0–1 is rejected before a job exists.

## Analytics

```http
POST /analytics/sync
```
Pulls fresh numbers from the platforms' official APIs for the caller's published posts and
upserts them into `ac_platform_metrics`. Rate-limited to 6/minute. Per-post failures are
returned in `errors[]` and never abort the batch; a metric the platform does not expose is
omitted rather than guessed.

```json
{ "success": true, "data": { "checked": 3, "updated": 2, "skipped": 0, "failed": 1,
  "errors": [{ "jobId": "…", "platform": "instagram", "message": "…" }] } }
```
The publisher tick (`POST /publishing/tick`) also refreshes metrics for posts published in
the last 14 days, so numbers stay current without a separate cron entry.

## Notifications

```http
GET   /notifications
PATCH /notifications/:id/read
PATCH /notifications/:id/unread
POST  /notifications/read-all
```

`kind` is one of `processing_completed`, `processing_failed`, `processing_retrying`,
`clips_generated`, `approval_required`, `publish_success`, `publish_failed`,
`schedule_reminder`, `integration_expired`, `quota_warning`, `system`, `info`.
Rows carry `job_id` and `link` so the bell can deep-link into the run that produced them.
Writes are deduplicated by `(user_id, kind, dedupe_key)`, so a retried job cannot produce two
"clips ready" entries.

## Admin (owner/admin role only)

Every route below requires `ac_profiles.role` of `owner` or `admin`; a normal user gets
`forbidden`, not an empty list.

```http
GET   /admin/users?q=&limit=&offset=   # profile + project count + failed job count
PATCH /admin/users/:id                 # role, plan_tier, byok_allowed, quotas
POST  /admin/users/:id/suspend         # { suspended: bool, reason? }
GET   /admin/jobs?status=&limit=       # includes attempts, lease owner, stale-lease count
POST  /admin/jobs/:id/requeue          # failed/cancelled/stalled -> queued
GET   /admin/publishing                # all customers' posts + counts by status
GET   /admin/health                    # measured, not estimated
GET   /admin/audit-logs?limit=&action=
```

Suspending a customer invalidates their profile cache immediately, so their very next request
is refused with `forbidden` and a reason rather than waiting for the 5s cache to expire.
