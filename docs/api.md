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

## Automations

A workflow is a reusable, pausable pipeline — not a one-off run. Each execution is a run with
a checkpoint trail, so a failure is inspectable and a resumed run does not repeat paid AI work.

```http
POST   /automation                    # { name, project_id?, source_id?, settings?, target_account_ids?, mode }
GET    /automation                    # list + last_run per workflow
GET    /automation/:id                # workflow + 20 most recent runs
PATCH  /automation/:id                # name, enabled, mode, settings, target_account_ids, source_id
DELETE /automation/:id
POST   /automation/:id/run            # 202 { run_id, job_id, status }
POST   /automation/:id/pause
POST   /automation/:id/resume
POST   /automation/:id/cancel         # { run_id }
GET    /automation/runs/:runId        # run + linked job + checkpoint
```

**Scheduling.** `schedule.intervalMinutes` (15–10080) makes a workflow due; omit it and the workflow
only ever runs when a human presses Run. `next_run_at` is computed on write and is the only thing
the scheduler trusts — a stored schedule with no `next_run_at` is never started.

**Internal endpoints** (mounted outside user auth, require `x-worker-token`):

```http
POST /automation/tick                 # start every due workflow; { started[], skipped[], due }
POST /automation/runs/:runId/handoff  # apply the workflow's consent mode to a finished run
```

Both may act on other tenants' workflows by design (they are the scheduler and the pipeline), so the
worker token is the only acceptable identity. They answer 403 to anything else: a browser session
cannot trigger another user's automation or publishing.

**Consent hand-off.** When a run's clips exist, the hand-off creates publishing jobs through the
same `createPublishingJobs` path a manual post uses, and approves them only if `auto_publish` is
set. With `auto_approve` off it queues nothing and says so (`reason: "workflow requires manual
approval"`).

**Consent modes** map to two stored flags so the rule is auditable in the database:

| `mode` | `auto_approve` | `auto_publish` | Behaviour |
|---|---|---|---|
| `manual` (default) | false | false | a human approves every post |
| `bulk` | true | false | approve the batch once, then publish |
| `auto` | true | true | publish without review, only to `target_account_ids` |

Enforced rules (each covered by a smoke test):

- `mode: auto` is refused unless at least one connected, publishing-enabled target account is selected.
- A paused workflow cannot start a run (`conflict`).
- Only one run per workflow at a time — two runs would double AI spend and render the same source twice.
- Starting a run requires an attached source whose `import_status` is `ready`.
- Any other tenant's workflow returns `not_found`, never `forbidden`, so ids cannot be enumerated.

### Publish duplicate prevention

Two properties, both enforced in the database and both covered by tests:

1. **Claim** — `update … where status='queued'` elects exactly one worker. Verified: three
   concurrent claims yield one winner.
2. **Completion** — every terminal write is fenced on `locked_by`, so a worker whose lease lapsed
   cannot record `published`. Verified with a harness that previously admitted *both* writers:
   unfenced `[1, 1]`, fenced `[1, 0]`, and the winner's `external_post_id` survives.

A lease that expires mid-publish is ambiguous (the upload may have landed), so it is parked in
`needs_attention` with `lease_expired` and a notification — never requeued. Retrying an ambiguous
upload is how duplicates are made.

Retryable failures set `next_attempt_at` with exponential backoff (15s → 30m). The curve is
identical in `backend/src/services/publisherService.ts`, `publisher/app/retry.py` and
`worker/app/database/repository.py`, and each of the three suites asserts the same table.

### Checkpoints

`ac_jobs.checkpoint` and `ac_workflow_runs.checkpoint` record the furthest durable stage:

```
SOURCE_READY → MEDIA_INSPECTED → AUDIO_EXTRACTED → TRANSCRIPTION_COMPLETED →
ANALYSIS_COMPLETED → CANDIDATES_SELECTED → CLIPS_RENDERED → CLIPS_VALIDATED →
CLIPS_UPLOADED → PUBLISHING_QUEUED
```

On retry the worker skips every stage at or before the checkpoint and reuses the stored
transcript, candidates and uploaded clips. Unknown checkpoint names are ignored rather than
treated as progress, so a typo can never skip real work.

## Usage

```http
GET /usage/records?limit=50
```

Returns the itemised rows the totals are summed from, plus this cycle's aggregate:

```json
{ "success": true, "data": {
  "cycle_start": "2026-12-01T00:00:00.000Z",
  "totals": { "clips_generated": 12, "minutes_processed": 84.5, "estimated_cost_usd": 0.0984 },
  "records": [ { "id": "…", "job_id": "…", "minutes_processed": 21.3,
                 "clips_generated": 5, "transcription_seconds": 1278,
                 "render_seconds": 412.6, "estimated_cost_usd": 0.0328,
                 "created_at": "…", "ac_projects": { "name": "Episode 42" } } ]
} }
```

`estimated_cost_usd` is an internal estimate from source duration and clip count. It is
labelled as an estimate everywhere it is shown; the provider invoice is authoritative.
