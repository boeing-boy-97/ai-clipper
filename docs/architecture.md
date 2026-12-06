# Architecture

## Services

```
Browser (React/Vite, Vercel)
   │  Supabase JWT
   ▼
API (Express, Railway) ──────────────► Supabase Postgres (ac_* tables, RLS)
   │  insert ac_jobs (authoritative)         ▲
   │  optional Redis publish (wake-up only)  │ progress writes
   ▼                                         │
Worker (Python, Railway, ffmpeg) ────────────┘
   │  read/write objects
   ▼
Supabase Storage  or  Cloudflare R2 (private bucket, signed URLs)
```

Two deliberate decisions:

1. **The queue is Postgres, not Redis.** `ac_jobs` is the source of truth; a worker claims a row
   with an optimistic `PATCH ... WHERE status='queued'`. Redis is only a latency optimisation:
   if it is down, the worker polls and nothing is lost. This is why a Redis outage cannot
   "lose" a customer's video.
2. **The API never touches media.** It issues signed URLs and rows. All ffmpeg runs in the worker,
   so a 40-minute video never occupies an HTTP request.

## Job state machine

```
queued ─► processing ─► completed
              │  ├─► retrying ─► processing   (transient: network, provider 5xx, storage, ffmpeg)
              │  └─► failed                    (fatal: bad media, no speech, no valid moments)
              └─► cancelled                   (checked between every stage)
```

`attempts` / `max_attempts` live on the row. A worker heartbeat (`heartbeat_at`) is written at each
stage; on boot the worker requeues anything stuck in `processing` with a heartbeat older than 20 min.

## Pipeline stages and their contracts

| Stage | Writes | Failure mode |
|---|---|---|
| validating | `stage`, source ownership | 403/404 → fatal |
| importing | `ac_media_sources.duration/width/height/codecs` | private/unavailable video → fatal |
| probing | — | unsupported codec/no video stream → fatal |
| extracting_audio | — | no audio track → fatal (`media_error`) |
| transcribing | `ac_transcripts`, `ac_transcript_segments` | provider 5xx/429 → retry with backoff |
| analyzing | — (candidates in memory) | Gemini failure → **falls back to heuristic scorer**, job still succeeds |
| scoring | `ac_clip_candidates` (replaced atomically per project) | none valid → fatal with a useful message |
| rendering | `ac_clips` (upsert per candidate) | per-clip failure marks only that clip failed |
| uploading | clip `object_key`, `thumbnail_key`, `srt_key`, status | storage error → retry |

Each stage is safe to re-run: transcripts are replaced, candidates are replaced, clips are
upserted on `(project_id, candidate_id)`.

## Timestamps

Transcription is chunked (default 600 s). Each chunk's segments are shifted by the chunk's offset
before merging, so all times refer to the **original** video timeline. Captions are then
re-based onto the clip timeline at render time. This is the single place a coder can introduce
off-by-one-chunk drift, so it is unit-tested (`test_transcript_merge_restores_offsets`).

## Rendering

`scale=W:H:force_original_aspect_ratio=increase` + centre `crop` + `setsar=1`, then `ass=`
subtitles, `loudnorm` audio, `+faststart` for streaming. Commands are built as argument lists
from validated numbers/enums. `crop_bias` is exposed so face tracking can later move the crop
window without touching the renderer.

Every output is re-probed before upload (`output_validator.py`): dimensions within 2 px, duration
within 1.5 s, non-trivial size. A clip that fails validation is marked failed — never shipped.

## Scaling notes

* Start with `MAX_CONCURRENT_JOBS=1` on one worker; rendering is CPU-bound.
* Add workers horizontally — claiming is atomic, so N workers are safe.
* Move heavy renders to a bigger instance before adding concurrency.
* Swap `scripts/smoke-test.sh` into CI for a deployment gate.


## Failure handling and concurrency (hardening pass)

```
                      ┌───────────────────────────────────────────────┐
  POST /automation/tick │ claim due workflow: update … where next_run_at = <read value>
                      │   loser updates 0 rows → skips, never double-starts
                      └───────────────────────────────────────────────┘
                                        │ startRun (one run per workflow)
                                        ▼
  ac_jobs  ──► worker claims (status CAS) ──► stages ──► complete_job
                                        │                 └─ closes ac_workflow_runs
                                        ▼
                      POST /automation/runs/:id/handoff (worker token)
                                        │ consent mode
                                        ▼
  ac_publishing_jobs ──► claim (CAS) ──► adapter ──► fenced terminal write (locked_by)
                                        │
                                        └─ expired lease ⇒ needs_attention (+ notify)
```

**Why three fences.** Each guards a different window, and each was added because a specific
failure was observed or reproduced:

| Fence | Window it closes |
|---|---|
| Partial unique index on `ac_jobs` | Two concurrent process requests both inserting |
| `status` CAS on claim | Two workers claiming the same publish |
| `locked_by` on terminal write | A worker whose lease lapsed completing a job it no longer owns |
| `next_run_at` CAS on automation claim | Two schedulers starting the same workflow |

**Retry scheduling.** `next_attempt_at` is set on every retryable failure and filtered in every claim
query. Without it, a rate-limited provider had its entire attempt budget spent within seconds.

**Bookkeeping.** A job's workflow run is closed when the job finishes, fails terminally or is
cancelled; a *retry* deliberately leaves it open. A run that is never closed blocks its workflow
forever, because `startRun` refuses while another run is running.
