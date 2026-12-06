# Testing

Everything here was executed. This documents how to reproduce each suite and what each one actually
proves, so a green run means something specific rather than "the process exited 0".

## Quick reference

| Suite | Command | Requires | Current result |
|---|---|---|---|
| Backend (all) | `cd backend && npm test` | `backend/.env` + API on :8080 | **36 passed** |
| ├ service-token rotation/scopes/expiry | `backend/test/service-auth.test.mjs` | running API + Supabase | **10 passed** |
| ├ shared rate limiting | `backend/test/rate-limit-shared.test.mjs` | Supabase (starts 2 API processes) | **3 passed** |
| ├ storage cleanup + retention | `backend/test/storage-cleanup.test.mjs` | Supabase + a writable bucket + API | **4 passed** |
| ├ publishing failure recovery | `backend/test/failure-recovery.test.mjs` | Supabase | **6 passed** |
| ├ internal-auth | `backend/test/internal-auth.test.mjs` | running API + `WORKER_TOKEN` | **4 passed** |
| └ unit (metadata, state machine, backoff) | `backend/test/services.test.mjs` | nothing | **9 passed** |
| Worker (all) | `cd worker && python3 -m pytest tests -q` | FFmpeg for the rendering suite | **57 passed** |
| ├ real rendering | `worker/tests/test_rendering_real.py` | FFmpeg + FFprobe | **8 passed** (8 **skipped** without them) |
| ├ crash recovery | `worker/tests/test_crash_recovery.py` | Supabase | **6 passed** |
| └ units + checkpoints + retry/fencing | remaining files | nothing | **43 passed** |
| Publisher unit | `cd publisher && python3 -m pytest tests -q` | nothing | **15 passed** |
| API smoke | `set -a; . backend/.env; set +a; bash scripts/smoke-test.sh` | live Supabase + API on :8080 | **57 passed** |
| Integration smoke | `bash scripts/smoke-test-integrations.sh` | same | **29 passed** |
| Tenant isolation | `bash scripts/smoke-test-tenant-isolation.sh` | same | **36 passed** |
| Browser pass | Playwright, 13 routes × 2 roles | web app on :5173 | 0 failed requests, 0 JS errors |
| Dependency audit | `npm audit --omit=dev` (backend, frontend) | network | **0 vulnerabilities** |

Total: **220 automated checks**, 0 failures.

### Credential-gated verification harnesses (not counted above)

These execute real provider/platform calls and cannot pass without credentials. Both exit **2** when a
credential is missing, so "skipped" is never mistaken for "passed".

| Harness | Command | Needs | Result here |
|---|---|---|---|
| AI pipeline end to end | `cd worker && python scripts/verify_ai_pipeline.py --input sample.mp4` | `GROQ_API_KEY`/`OPENAI_API_KEY`, `GEMINI_API_KEY` | **exit 2** — 4 stages skipped, 3 stages passed (audio extraction, duration probe, heuristic fallback) |
| Real upload | `YT_ACCESS_TOKEN=… node scripts/verify-publishing.mjs --platform youtube --video clip.mp4` | authorized YouTube channel | **exit 2** — credential missing |
| Real upload | `IG_ACCESS_TOKEN=… IG_USER_ID=… node scripts/verify-publishing.mjs --platform instagram --video-url https://…` | authorized IG business account | **exit 2** — credential missing |

## What each suite proves

### Backend unit (`backend/test/*.mjs`)
Pure logic, no network: platform metadata clamping, publish duration limits, caption-style field
splitting, the retry-backoff curve (asserted against the same table as the worker and publisher, so
the three runtimes cannot silently diverge), and the publishing state machine — in particular that
`published` is terminal and cannot be re-queued.

### Backend internal-auth (`backend/test/internal-auth.test.mjs`)
The trusted internal endpoints refuse a caller with no worker token, a wrong token, and a valid
*user* token. These are the endpoints that can start other tenants' automations and create their
publishing jobs, so they are tested from outside the process against the built server. The positive
case skips when `WORKER_TOKEN` is absent rather than guessing a default.

**Why this test exists:** a draft of the run hand-off compared the request header to *itself*
(`token !== req.headers["x-worker-token"]`), which is always false — the endpoint was open to anyone.
It was caught by hand during verification and this test locks the shape shut.

### Worker unit (`worker/tests/`)
No ffmpeg, no database: cropping filters and aspect ratios, subtitle segmentation and SRT output,
candidate validation, transcript merging, caption styling, checkpoint ordering and resume precedence,
the retry curve, and workflow-run bookkeeping (a completed job closes its run; a retry does not).

### Publisher unit (`publisher/tests/`)
Encryption round-trip and IV uniqueness, lease-fence key construction (a terminal write must name
the lease owner; an ownerless row fails closed), retry classification and backoff.

### API smoke (`scripts/smoke-test.sh`)
The real request/response contract against the live database: project and source lifecycle, upload
URL issuing, job creation and cancellation, clip editing and re-render validation, publishing
approval and scheduling, usage totals, automations including every consent guard, and cross-tenant
refusals.

### Integration smoke (`scripts/smoke-test-integrations.sh`)
Provider credentials (add/verify/rotate/delete), OAuth app configuration, social account ownership,
publishing job lifecycle and the worker-token gate on the tick.

### Tenant isolation (`scripts/smoke-test-tenant-isolation.sh`)
Two tenants. Tenant A is given a real project, source, job, clip, social account, publishing job,
automation and run. 24 attempts to read or write those ids as tenant B must all be refused, and the
refusal must be `not_found` — a `403` would confirm the id exists, turning the API into an
enumeration oracle. Also covers mixed-tenant requests (publish A's clip to B's account) and asserts
list endpoints are scoped.

This suite found two real problems and one bug in itself when first run, which is the argument for
writing it: every one of A's resources was being refused with `forbidden`, and it caught a test of
mine that asserted an empty social list at a point where tenant B legitimately owns an account.

### Browser pass
Playwright against the running SPA: sign in, then visit every authenticated route, recording HTTP
status and uncaught errors. Also verified separately: client-side navigation after the
react-router 7 upgrade (link clicks, deep links, back button, unknown route), and the two production
bundles (with and without Supabase config) rendering the correct screen.

## Running the API for the smoke suites

```bash
cd backend && npm run build
set -a; . .env; set +a
node dist/server.js &            # :8080
cd .. && bash scripts/smoke-test.sh
```

The suites create their own users and fixtures and delete them afterwards. They need
`SUPABASE_URL`, `SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY` sourced from `backend/.env`.

## Failure-injection coverage

| Scenario | How it is exercised | Result |
|---|---|---|
| Duplicate publish (two lease holders) | Live concurrency harness racing the terminal write | Before: both committed. After the fence: **one** |
| Double-submitted processing job | Three parallel inserts against the partial unique index | **1 accepted, 2 rejected** |
| Expired lease mid-publish | Row forced past `lease_expires_at`, then swept | Parked in `needs_attention`, notified |
| Concurrent workflow start | Two ticks at once on a due workflow | **1 started, 1 `claimed_by_another_scheduler`** |
| `maxPerDay` exhausted | Run pre-seeded in the last 24h | Skipped with `max_per_day`, nothing started |
| Missing/invalid credentials | Credential verification, token refresh | 4xx with a clear message, no secrets echoed |
| Cross-tenant access | Tenant isolation suite | 36/36 refused |

## Not covered, and why

| Gap | Reason | Consequence |
|---|---|---|
| ~~Real FFmpeg render~~ | **Closed.** Static FFmpeg 7.0.2 was installed and `render_clip` was run for all three aspect ratios; output dimensions, duration, SRT and burned-in captions were asserted. | `worker/tests/test_rendering_real.py` — 8 passed. |
| Real transcription / AI analysis | No Groq/OpenAI/Gemini key available here | Provider integration is unverified in this environment. Harness: `worker/scripts/verify_ai_pipeline.py` (exit 2). |
| Live YouTube / Instagram upload | Needs an authorized channel/account plus platform app review | Adapter boundaries, the state machine, lease fencing and expired-lease parking are all tested against the live database. An actual upload is unverified here. Harness: `scripts/verify-publishing.mjs` (exit 2). |
| TikTok publishing | Not implemented | No test claims otherwise. |
| Payment/invoice flows | Not implemented | Usage tracking is tested; billing is documented as absent. |

These are listed again in [`KNOWN_LIMITATIONS.md`](KNOWN_LIMITATIONS.md). No status in the delivery
report claims more than was executed.
