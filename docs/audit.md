# Security & quality audit — AI Clipper

Audited: 2026-12-06 · commit baseline `0cc876d` + this remediation pass
Scope: `backend/`, `worker/`, `publisher/`, `frontend/`, `database/`

Every finding below was found by reading the code, not by scanning a template. Status is
reported honestly: **fixed in this pass**, **open**, or **accepted risk** with the reason.

---

## 1. Fixed in this pass

### 1.1 Cross-tenant OAuth metadata leak — `GET /social/accounts/:id/token-debug` (High)

`backend/src/routes/social.routes.ts` queried `ac_oauth_tokens` with the service role using
the `:id` from the URL and **no `user_id` filter**. Any authenticated user who learned or
guessed another tenant's social-account UUID could read that account's token scope list and
expiry. It never returned the token itself, but it confirmed account existence and leaked
OAuth scopes across tenants.

**Fix:** the route now calls `getOwnedAccount(id, req.user.id)` first and scopes the query to
`account.id`. Non-owners get `not_found` (not `forbidden`) so the endpoint cannot be used to
enumerate accounts.

### 1.2 Refresh without an ownership assert — `POST /social/accounts/:id/refresh` (High)

`getAccessToken(accountId)` resolves tokens with the service role. The route passed the
path parameter straight in, so any authenticated user could force a token refresh on another
tenant's account — and receive confirmation that the account holds a valid token.

**Fix:** ownership is asserted before any token work, and the action is written to the audit
log (`social.token_refreshed`).

### 1.3 Per-process random JWT secret (High)

`env.jwtSecret` fell back to `crypto.randomBytes(16)` when `JWT_SECRET` was unset. In a
multi-instance deployment every instance signs with a different secret, so tokens are
accepted nondeterministically; on restart every session is silently invalidated.

**Fix:** `backend/src/config/env.ts` now throws at boot in production if `JWT_SECRET` is
missing or shorter than 16 characters, and uses a clearly-named fixed development value
otherwise.

### 1.4 Empty credential-encryption key (High)

`credentialEncryptionKey` defaulted to `""`. Depending on the code path that either fails
opaquely at first use or, worse, stores provider credentials without real encryption.

**Fix:** the key is validated at boot — it must decode to exactly 32 bytes — and is required
in production. `WORKER_TOKEN` follows the same rule.

### 1.5 Client-side "save" that saved nothing (Medium)

The Account settings page's **Save changes** button only set React state; the display name
was never persisted. This is the "button without a working action" failure mode.

**Fix:** real `GET/PATCH /settings/profile` endpoints (owner-checks the caller's own row,
invalidates the auth profile cache, writes an audit row) and the page now calls them.

### 1.6 Render options that were never rendered (Medium)

The editor offered caption style and aspect ratio, but font, size, colour, background,
highlight colour, position and crop bias had no representation anywhere: the ASS writer had
a hardcoded preset table and `crop_bias` was never passed to the renderer.

**Fix:** `render_options()` validates and clamps every visual option once;
`worker/app/rendering/subtitles.py` maps them to real ASS fields (BGR colour conversion,
`BorderStyle=3` for the background toggle, alignment 2/5/8 for bottom/middle/top);
`render_clip()` threads `crop_bias` into the crop filter. `renderSchema` validates the same
fields at the API edge so a bad value is a 400, not a broken MP4.

### 1.7 ASS caption injection (Medium)

Transcript text was written into an ASS file verbatim. A transcript containing `{\an8}` or
`{\pos(...)}` controls caption placement, and a stray brace can corrupt the file.

**Fix:** `_escape_ass_text()` strips backslashes and neutralises braces; covered by a test
(`test_braces_in_transcript_cannot_inject_ass_overrides`).

### 1.8 Analytics could never show real numbers (Medium)

`ac_platform_metrics` was read by three endpoints and **written by nothing** — the analytics
page was structurally guaranteed to be empty. The table also lacked a natural key, so even a
manual write risked duplicates.

**Fix:** `backend/src/services/metricsService.ts` pulls from the official YouTube Data API
and Instagram Graph API, stores the raw payload plus a normalised subset, upserts on
`(user_id, platform, external_id)`, and never fabricates a metric a platform does not
return. Exposed as `POST /analytics/sync` and run from the publisher tick.

### 1.9 Cross-tenant transcript leak in clip detail (High)

`getClip` fetched `ac_transcript_segments` filtered **only by time range**:
`.gte("end_seconds", clip.start_seconds).lte("start_seconds", clip.end_seconds)`. Owning a
clip says nothing about the transcript, so any tenant's words falling inside that window were
returned alongside the clip — one clip id plus a wide time range was enough to read other
customers' content.

**Fix:** the clip's own transcript is resolved first (`project_id` + `user_id`), segments are
scoped to that `transcript_id`, and an unknown transcript yields no segments rather than a
table-wide range scan.

### 1.10 Dead and half-built endpoints

- `POST /sources/drive/connect` returned a hard `501` from a route no UI called. **Removed**,
  with a comment explaining that Drive import needs a `drive.readonly` grant that no current
  OAuth app requests — it is not a placeholder to be re-added casually.
- Unused `callbackBase()` and an `void serverError` hack in `social.routes.ts`. **Removed.**

---

## 2. Open findings

### 2.1 Business logic inline in route handlers (Medium)

`project.routes.ts`, `publishing.routes.ts` and `analytics.routes.ts` still contain queries
and branching that belong in services. Rules are duplicated between route and service for
ownership checks in a few places. **Recommendation:** extract `projectService` ownership and
analytics aggregation next; the risk today is drift, not a live exploit.

### 2.2 Silent error swallowing in project creation (Medium, partly mitigated)

`project.routes.ts` fetches YouTube metadata inside `catch {}` when a project is created from
a URL. A failed lookup silently yields a nameless project. The surrounding flow is correct
(the URL is not treated as download permission), but the failure should be surfaced as a
project-level warning. **Recommendation:** record `metadata_error` on the project row and show
it in the UI.

### 2.3 RLS is not the real boundary (Accepted risk, documented)

Every `ac_*` table has RLS enabled with 50 policies, and the prose policies live in
`database/policies/001_rls.sql`. That file is **not executable** and the API connects with the
service role, so RLS protects direct PostgREST access, not application queries. Application
authorisation is enforced per-endpoint (`authenticate` → ownership assert). Treating the
service role as the boundary is deliberate — the frontend never talks to PostgREST directly —
but it means **every new route must assert ownership itself**. This is the single most
important convention in the codebase; a reviewer should check it on every PR.

### 2.4 `/publishing/tick` is guarded by one static token (Medium)

`env.workerToken` is a shared secret with no rotation, no per-caller identity and no replay
protection. Acceptable while the endpoint is only reachable from the private network; before
exposing the API publicly, move to signed short-lived requests or an internal-only listener.

### 2.5 Docker artifacts contradict the no-Docker constraint (Low)

`Dockerfile`/`compose` leftovers exist but are not part of the deployment story (Vercel +
Railway native runtimes). They should be deleted to avoid implying a supported path.

---

## 3. Verified controls (no action needed)

- **Uploads** are validated three times: content type allow-list, size ceiling against
  `MAX_UPLOAD_MB`, and a magic-byte check after the file lands.
- **Rights attestation**: `rights_confirmed=false` is rejected with `conflict` on every
  processing path; a YouTube URL is metadata + official-player preview only.
- **Cross-tenant reads** return `forbidden`/`not_found` consistently — covered by smoke tests
  (`other user cannot read project`, `cannot refresh another tenant's account`).
- **Secrets** never reach the browser: provider keys are masked (`masked_hint`), OAuth tokens
  are encrypted at rest, and no endpoint returns a plaintext key or token.
- **Suspension** is enforced in `authenticate` with a 5s cache and explicit cache
  invalidation on role/suspension change.
- **FFmpeg** commands are built only from validated numbers and enums, passed as an argv list
  (no shell), so AI or transcript text cannot reach a command line.


---

## 2.5 Findings from the production-hardening pass (2026-12-06)

Each of these was found by reading the code and then **proved** with a harness against the live
database or the running API. The full reasoning lives in [`REPOSITORY_AUDIT.md`](REPOSITORY_AUDIT.md)
and [`IMPROVEMENT_PLAN.md`](IMPROVEMENT_PLAN.md).

### 2.5.1 Terminal publish write was unfenced (Critical — fixed)

`processJob` and `publish_one` completed a job with `update … set status='published' where id = $1`.
The *claim* was already atomic (measured: 3 concurrent claims elect exactly 1), but the completion
was not, so two writers that both held the job could both commit and the second overwrote
`external_post_id` — after both uploads had reached the platform. The database showed one row and
the duplicate was invisible.

Harness result before the fix: `unfenced 'published' writes that succeeded: [1, 1]`.
After fencing on `locked_by`: `[1, 0]`, with the winner's post id intact.

### 2.5.2 Expired publish leases were never recovered (High — fixed)

Nothing looked at `status='publishing'` with a past `lease_expires_at`, so a worker crash mid-upload
left the post "in progress" forever with no notification. Now swept into `needs_attention` — never
requeued, because retrying an ambiguous upload is how duplicates are created.

### 2.5.3 Retry backoff was dead code (High — fixed)

`publisher/app/retry.py::backoff_seconds` existed and was never called; both retry paths requeued
immediately, spending the entire attempt budget within seconds against a rate-limited provider. Now
persisted as `next_attempt_at` and filtered in every claim query, with the same curve asserted in
all three runtimes so they cannot drift apart.

### 2.5.4 Automation schedules were stored but never enforced (High — fixed)

`schedule_settings` and its API contract promised a scheduler that did not exist, and
`auto_approve`/`auto_publish` were written and never acted on. `runDueWorkflows` (compare-and-set on
`next_run_at`, `maxPerDay` enforced) and `handOffRunToPublishing` (reusing the manual publish path)
now implement them. Omitting `intervalMinutes` means the workflow never auto-starts.

### 2.5.5 Workflow runs were never closed (High — fixed)

A completed job left its run `running` forever, and `startRun` refuses while a run is running — so
one successful run bricked the automation permanently. `complete_job`/`fail_job` close the run; a
retry deliberately does not.

### 2.5.6 Ownership mismatches answered 403, not 404 (Medium — fixed)

Most services threw `forbidden()` where the automation service threw `not_found()`, so callers could
distinguish "exists but not yours" from "does not exist" — an enumeration oracle over UUIDs. All
ownership checks are now uniformly `not_found`. The tenant-isolation suite asserts this for 24
resource/verb combinations.

### 2.5.7 Six tables had RLS enabled with no policies (High — fixed)

`ac_audit_logs`, `ac_oauth_app_configs`, `ac_oauth_states`, `ac_oauth_tokens`,
`ac_provider_credentials`, `ac_workflow_runs`. Failing closed is why nothing leaked, but the gap
was real and `database/policies/001_rls.sql` was comment-only prose, so a fresh environment could
not be provisioned from the repo. Owner policies were added where a user legitimately owns the rows;
the four secret tables are documented as intentionally deny-all; clients lost `UPDATE` on `ac_jobs`.

### 2.5.8 Two processing jobs could start for one project (High — fixed)

`createProcessJob` was a SELECT-then-INSERT with no constraint behind it. A partial unique index
(`ac_jobs_one_active_process_idx`) makes it a database guarantee: three parallel inserts now yield
1 accepted, 2 rejected.

### 2.5.9 Demo mode was reachable in a misconfigured production build (Medium — fixed)

`DEMO` was implied by missing config, so a production deploy without `VITE_SUPABASE_URL` silently
simulated clips and reported fake completions. A production build now shows a named configuration
error; `VITE_ALLOW_DEMO=true` is the explicit opt-in for a public demo.
