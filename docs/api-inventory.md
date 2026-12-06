# AI Clipper API — Route Inventory

Production backend: `https://ai-clipper-nye3.onrender.com`
All application routes are mounted under `/api/v1`.

## Authentication model

| Layer | Mechanism | Applies to |
| --- | --- | --- |
| Public | none | `youtube.routes`, `/api/v1/auth-check` (verify-only), OAuth callback routes |
| User session | Firebase/Supabase Bearer token via `authenticate` | all `/api/v1/*` business routers |
| Internal service token | `x-worker-token` header (or `Authorization: Bearer`), SHA-256-hashed DB lookup + env fast-path, per-token scopes | `/api/v1/publishing` internal surface, `/api/v1/automation` internal surface |

Internal surfaces are registered **before** the authenticated router so their token-gated
paths win, and everything else falls through to the user-session check. OAuth callbacks
authenticate via a one-time state row and sit outside `authenticate`.

## Top-level (non-API) routes

| Endpoint | Method | Purpose | Auth | Status |
| --- | --- | --- | --- | --- |
| `/` | GET | Service descriptor (name/status/environment/message) | none | ✅ tested |
| `/api/health` | GET | Process-level liveness (no dependency probes) | none | ✅ tested |
| `/api/ready` | GET | Readiness: probes Supabase, 200 when all deps up, 503 otherwise | none | ✅ tested |
| `/health` | GET | Render health-check target (lightweight) | none | ✅ tested |
| `/robots.txt` | GET | Crawler directive (Disallow all) | none | ✅ tested |

## YouTube (public metadata)

| Endpoint | Method | Purpose | Auth | Status |
| --- | --- | --- | --- | --- |
| `/api/v1/youtube/validate` | POST | Validate a YouTube URL, return video metadata | none | ✅ route registered |
| `/api/v1/youtube/:id/metadata` | GET | Fetch metadata for a video ID | none | ✅ route registered |

Metadata degrades honestly: Data API → oEmbed → thumbnail fallback. Downloads are opt-in
(`YOUTUBE_DOWNLOAD_ENABLED`) and handled by the Python worker, not this API.

## Projects

| Endpoint | Method | Purpose | Auth | Status |
| --- | --- | --- | --- | --- |
| `/api/v1/projects` | GET | List projects | user | ✅ route registered |
| `/api/v1/projects` | POST | Create project | user | ✅ route registered |
| `/api/v1/projects/:id` | GET | Get project + sources + jobs + clips | user | ✅ route registered |
| `/api/v1/projects/:id` | PATCH | Update project | user | ✅ route registered |
| `/api/v1/projects/:id` | DELETE | Delete project | user | ✅ route registered |
| `/api/v1/projects/:id/clips` | GET | List clips for a project | user | ✅ route registered |
| `/api/v1/projects/:id/transcript` | GET | Get transcript for a project | user | ✅ route registered |
| `/api/v1/projects/:id/process` | POST | Start processing (idempotency-keyed) | user | ✅ route registered |

## Sources

| Endpoint | Method | Purpose | Auth | Status |
| --- | --- | --- | --- | --- |
| `/api/v1/sources/:id` | GET | Get a source | user | ✅ route registered |
| `/api/v1/sources/youtube` | POST | Import a YouTube URL (rights-attested) | user | ✅ route registered |
| `/api/v1/sources/upload-url` | POST | Get a signed upload URL | user | ✅ route registered |
| `/api/v1/sources/complete-upload` | POST | Finalize an upload | user | ✅ route registered |

## Jobs

| Endpoint | Method | Purpose | Auth | Status |
| --- | --- | --- | --- | --- |
| `/api/v1/jobs/:id` | GET | Job status/detail | user | ✅ route registered |
| `/api/v1/jobs/:id/events` | GET | Job event stream | user | ✅ route registered |
| `/api/v1/jobs/:id/cancel` | POST | Cancel a job | user | ✅ route registered |

## Clips

| Endpoint | Method | Purpose | Auth | Status |
| --- | --- | --- | --- | --- |
| `/api/v1/clips/:id` | GET | Get a clip | user | ✅ route registered |
| `/api/v1/clips/:id` | PATCH | Update clip settings | user | ✅ route registered |
| `/api/v1/clips/:id` | DELETE | Delete a clip | user | ✅ route registered |
| `/api/v1/clips/:id/render` | POST | Render a clip | user | ✅ route registered |
| `/api/v1/clips/:id/download` | GET | Get a download URL | user | ✅ route registered |

## Usage

| Endpoint | Method | Purpose | Auth | Status |
| --- | --- | --- | --- | --- |
| `/api/v1/usage` | GET | Quota usage | user | ✅ route registered |
| `/api/v1/usage/health` | GET | Usage sub-health | user | ✅ route registered |
| `/api/v1/usage/records` | GET | Usage records | user | ✅ route registered |

## Integrations & credentials

| Endpoint | Method | Purpose | Auth | Status |
| --- | --- | --- | --- | --- |
| `/api/v1/integrations/providers` | GET | List OAuth providers | user | ✅ route registered |
| `/api/v1/integrations/oauth-apps` | GET | List OAuth app configs | user | ✅ route registered |
| `/api/v1/integrations/oauth-apps/:provider` | PUT | Upsert OAuth app config | user | ✅ route registered |
| `/api/v1/integrations/credentials` | GET/POST | List/create personal credentials | user | ✅ route registered |
| `/api/v1/integrations/credentials/personal` | POST | Store a personal credential | user | ✅ route registered |
| `/api/v1/integrations/credentials/:id` | DELETE | Delete a credential | user | ✅ route registered |
| `/api/v1/integrations/credentials/:id/verify` | POST | Verify a credential | user | ✅ route registered |
| `/api/v1/integrations/credentials/:id/disable` | POST | Disable a credential | user | ✅ route registered |

## Social accounts & OAuth

| Endpoint | Method | Purpose | Auth | Status |
| --- | --- | --- | --- | --- |
| `/api/v1/social/accounts` | GET | List connected accounts | user | ✅ route registered |
| `/api/v1/social/accounts/:id` | DELETE | Disconnect account | user | ✅ route registered |
| `/api/v1/social/accounts/:id/refresh` | POST | Refresh account token | user | ✅ route registered |
| `/api/v1/social/accounts/:id/verify` | POST | Verify account | user | ✅ route registered |
| `/api/v1/social/accounts/:id/token-debug` | GET | Token diagnostics | user | ✅ route registered |
| `/api/v1/social/youtube/connect` | GET | Start YouTube OAuth | none | ✅ route registered |
| `/api/v1/social/youtube/callback` | GET | YouTube OAuth callback | state row | ✅ route registered |
| `/api/v1/social/instagram/connect` | GET | Start Instagram OAuth | none | ✅ route registered |
| `/api/v1/social/instagram/callback` | GET | Instagram OAuth callback | state row | ✅ route registered |

## Publishing

| Endpoint | Method | Purpose | Auth | Status |
| --- | --- | --- | --- | --- |
| `/api/v1/publishing/jobs` | GET/POST | List/create publishing jobs | user | ✅ route registered |
| `/api/v1/publishing/jobs/:id` | GET | Get a publishing job | user | ✅ route registered |
| `/api/v1/publishing/jobs/:id/approve` | POST | Approve a job | user | ✅ route registered |
| `/api/v1/publishing/jobs/:id/cancel` | POST | Cancel a job | user | ✅ route registered |
| `/api/v1/publishing/jobs/:id/retry` | POST | Retry a job | user | ✅ route registered |
| `/api/v1/publishing/jobs/:id/schedule` | PATCH | Schedule a job | user | ✅ route registered |
| `/api/v1/publishing/jobs/bulk-approve` | POST | Bulk-approve jobs | user | ✅ route registered |
| `/api/v1/publishing/suggest-metadata` | POST | Suggest metadata | user | ✅ route registered |
| `/api/v1/publishing/calendar` | GET | Calendar view of scheduled posts | user | ✅ route registered |

## Notifications

| Endpoint | Method | Purpose | Auth | Status |
| --- | --- | --- | --- | --- |
| `/api/v1/notifications` | GET | List notifications | user | ✅ route registered |
| `/api/v1/notifications/:id/read` | PATCH | Mark read | user | ✅ route registered |
| `/api/v1/notifications/:id/unread` | PATCH | Mark unread | user | ✅ route registered |
| `/api/v1/notifications/read-all` | POST | Mark all read | user | ✅ route registered |

## Analytics

| Endpoint | Method | Purpose | Auth | Status |
| --- | --- | --- | --- | --- |
| `/api/v1/analytics/overview` | GET | Overview metrics | user | ✅ route registered |
| `/api/v1/analytics/posts` | GET | Post metrics | user | ✅ route registered |
| `/api/v1/analytics/top-performing` | GET | Top performers | user | ✅ route registered |
| `/api/v1/analytics/platform-comparison` | GET | Cross-platform comparison | user | ✅ route registered |
| `/api/v1/analytics/sync` | POST | Sync platform metrics | user | ✅ route registered |

## Settings

| Endpoint | Method | Purpose | Auth | Status |
| --- | --- | --- | --- | --- |
| `/api/v1/settings` | GET/PATCH | Get/update settings | user | ✅ route registered |
| `/api/v1/settings/effective` | GET | Effective settings | user | ✅ route registered |
| `/api/v1/settings/profile` | GET/PATCH | Get/update profile | user | ✅ route registered |

## Automation (user-facing workflows)

| Endpoint | Method | Purpose | Auth | Status |
| --- | --- | --- | --- | --- |
| `/api/v1/automation` | GET/POST | List/create workflows | user | ✅ route registered |
| `/api/v1/automation/:id` | GET/PATCH/DELETE | Get/update/delete workflow | user | ✅ route registered |
| `/api/v1/automation/:id/run` | POST | Run a workflow | user | ✅ route registered |
| `/api/v1/automation/:id/pause` | POST | Pause a workflow | user | ✅ route registered |
| `/api/v1/automation/:id/resume` | POST | Resume a workflow | user | ✅ route registered |
| `/api/v1/automation/:id/cancel` | POST | Cancel a workflow | user | ✅ route registered |
| `/api/v1/automation/runs/:runId` | GET | Get a run detail | user | ✅ route registered |

## Admin

| Endpoint | Method | Purpose | Auth | Status |
| --- | --- | --- | --- | --- |
| `/api/v1/admin/health` | GET | Admin health | user (admin) | ✅ route registered |
| `/api/v1/admin/users` | GET | List users | user (admin) | ✅ route registered |
| `/api/v1/admin/users/:id` | PATCH | Update user | user (admin) | ✅ route registered |
| `/api/v1/admin/users/:id/suspend` | POST | Suspend user | user (admin) | ✅ route registered |
| `/api/v1/admin/jobs` | GET | List/monitor jobs | user (admin) | ✅ route registered |
| `/api/v1/admin/jobs/:id/requeue` | POST | Requeue a job | user (admin) | ✅ route registered |
| `/api/v1/admin/audit-logs` | GET | Audit log | user (admin) | ✅ route registered |
| `/api/v1/admin/publishing` | GET | Publishing overview | user (admin) | ✅ route registered |
| `/api/v1/admin/storage/orphans` | GET | Orphaned storage objects | user (admin) | ✅ route registered |
| `/api/v1/admin/storage/retention` | POST | Set retention | user (admin) | ✅ route registered |

## Internal service-token endpoints

| Endpoint | Method | Purpose | Auth | Status |
| --- | --- | --- | --- | --- |
| `/api/v1/automation/tick` | POST | Start due workflows (worker) | service token: `automation:tick` | ✅ tested (negative paths) |
| `/api/v1/automation/runs/:runId/handoff` | POST | Hand a run to publishing (worker) | service token: `automation:handoff` | ✅ tested (negative paths) |
| `/api/v1/publishing/tick` | POST | Release/claim/publish due posts (publisher) | service token: `publishing:tick` | ✅ tested (negative paths) |

## Verification summary

- **Route registration**: every endpoint above was extracted from the source route files and
  cross-checked against the frontend's API client — all frontend calls resolve to a registered
  route (no missing/broken routes, no duplicates).
- **Status codes / validation**: negative auth paths verified against a live boot (401 for
  missing/wrong credentials, bounded — see the service-token timeout regression test).
- **Positive DB-dependent paths**: verified structurally (schemas, service calls) but require a
  live Supabase connection; untestable from the build sandbox (egress blocked) and reported as such.
