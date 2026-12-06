# Improvement Plan — ClipForge

Companion to [`REPOSITORY_AUDIT.md`](REPOSITORY_AUDIT.md). Each item states priority, root cause,
files, fix, risk and how it will be verified. Priorities: **P0** = data corruption or duplicate
user-visible action, **P1** = correctness/security gap users can hit, **P2** = hardening, **P3** =
cleanup.

Baseline to preserve (measured at `4c69d25`, before any change):

```
backend npm test ............... 6 passed
worker pytest .................. 36 passed
publisher pytest ............... 11 passed
scripts/smoke-test.sh .......... 57 passed
scripts/smoke-test-integrations.sh  29 passed
frontend/backend tsc + build ... clean
playwright 14 routes ........... 0 failed requests, 0 JS errors
```

---

## P0-1 · Duplicate publish from an unfenced terminal write

**Root cause (measured, not assumed).** The *claim* is already atomic — three concurrent claims
against the live database elect exactly one winner. The defect is that the **terminal write is
unfenced**: `update … set status='published' … where id = $1` succeeds for any writer, so two
writers that both believe they hold the job both commit and the second silently overwrites
`external_post_id`. The adapter call has already reached the platform by then, so the duplicate is
real and the database hides it.

**Files.** `backend/src/services/publisherService.ts`, `publisher/app/queue/worker.py`,
`backend/src/services/publishingService.ts`.

**Fix.**
1. Every terminal transition (`published`, `failed`, `needs_attention`) is fenced:
   `… where id = $1 and locked_by = $2 and status = 'publishing' and lease_expires_at > now()`.
   Zero rows updated ⇒ this worker no longer owns the job ⇒ it stops and logs, it does not retry.
2. A fence failure is ambiguous by definition, so the row is driven to `needs_attention` with
   `last_error_code = 'lease_expired'` — never back to `queued`, because retrying an upload that may
   have landed is how you make the duplicate.
3. `recoverExpiredLeases()` sweeps `publishing` rows past their lease into `needs_attention` with a
   notification, so a crashed worker is visible instead of silent.
4. `releaseDueJobs` becomes one atomic `scheduled → queued` update.

**Risk.** If the fence is wrong, publishing stops. Mitigated: the fence only *narrows* who may
complete a job — the happy path (single worker, valid lease) is unchanged, and the smoke suite
exercises it.

**Verification.** Prove the fence with the same harness that exposed the bug: two writers racing the
terminal update must produce exactly one success. Plus a recovery test for an expired lease.

## P0-2 · Two processing jobs can run on one project

**Root cause.** `createProcessJob` checks for an active job with a SELECT and then INSERTs. No
database constraint backs the invariant, so concurrent requests both pass.

**Files.** `backend/src/services/jobService.ts`, `database/migrations/007_*`.

**Fix.** Add a partial unique index — `unique (project_id) where kind='process' and status in
('queued','processing','retrying')` — and map the resulting `23505` to the existing
"return the already-running job" behaviour. The check stays (it gives a clean message and avoids the
exception in the common case); the index makes the race impossible.

**Risk.** Concurrent create now throws instead of inserting; handled by the same 23505 branch that
already exists for idempotency keys.

**Verification.** Smoke test firing two `POST /process` calls in parallel asserts exactly one job row
exists and both responses reference the same job id.

---

## P1-3 · Retry backoff defined but unused

**Root cause.** `publisher/app/retry.py::backoff_seconds` is dead code; `_fail` requeues
immediately. `repository.fail_job` does the same for processing jobs.

**Files.** `publisher/app/queue/worker.py`, `worker/app/database/repository.py`,
`worker/app/database/repository.py::claim_job`, `backend/src/services/publisherService.ts`.

**Fix.** Persist `next_attempt_at` and have the claim query filter on it; compute it with the
existing `backoff_seconds` (publisher) and an equivalent helper (worker). API and UI surface
"retrying at HH:MM" instead of an immediate hot loop.

**Risk.** Slower recovery from a transient blip; capped at 30 minutes and only for codes classified
retryable.

**Verification.** Unit tests for monotonic backoff and the claim filter; a publisher failure test
asserting the row is not immediately re-claimable.

---

## P1-4 · Automation schedule stored but not enforced; auto-publish never fires

**Root cause.** No component turns a due workflow into a run, and `startRun` never creates
`ac_publishing_jobs`, so consent mode `auto`/`bulk` has no effect after rendering.

**Files.** `backend/src/services/automationService.ts`, `backend/src/routes/automation.routes.ts`,
`frontend/src/pages/Automations/Automations.tsx`.

**Fix.**
1. `claimDueWorkflows()` — atomic claim of enabled workflows whose `schedule_settings.next_run_at`
   has passed, honouring `maxPerDay` and `minIntervalMinutes`, written the same way as P0-1
   (compare-and-set on `next_run_at`), then calls `startRun` with the same guards as the manual path.
2. Scheduler is driven by the same trusted tick that already publishes (`POST /publishing/tick`
   or a dedicated `POST /automation/tick` with the worker token), so it needs no new infrastructure.
3. On run completion, if `auto_approve`/`auto_publish` are set and target accounts exist, create
   publishing jobs via the existing `createPublishingJobs` — reusing the state machine and the
   duplicate guard rather than a second code path.
4. Expose schedule editing in the Automations page **only after** it is enforced.
5. If schedule fields are not sent, no schedule is created and nothing auto-starts — the safe default.

**Risk.** Could start paid runs without a human. Bounded by: `enabled` default true but
`next_run_at` null ⇒ never due; one run at a time per workflow; `maxPerDay` enforced in the claim.

**Verification.** Unit tests for due/not-due, maxPerDay exhaustion, and double-claim. API test that a
workflow with no schedule is never claimed. Documented as IMPLEMENTED with the scheduler tick
requiring a cron caller.

---

## P1-5 · RLS policies missing on 6 tables

**Root cause.** RLS enabled, zero policies on `ac_audit_logs`, `ac_oauth_app_configs`,
`ac_oauth_states`, `ac_oauth_tokens`, `ac_provider_credentials`, `ac_workflow_runs`. `ac_jobs`
additionally allows client UPDATE.

**Files.** `database/policies/001_rls.sql` (currently a comment-only mirror — a documentation
falsehood in itself), new migration `007`.

**Fix.** Owner-scoped SELECT policies where a user legitimately owns the rows
(`ac_workflow_runs` via its workflow, `ac_audit_logs` via `user_id`); explicit deny-by-default
(RLS on, no policy) for the three secret tables, documented as intentional; revoke client UPDATE on
`ac_jobs` while keeping SELECT. Replace the comment-only policy file with the real executable SQL so
a fresh environment provisions correctly from the repo.

**Risk.** Low — the API uses the service role and bypasses RLS. Verified by re-running all suites.

**Verification.** `pg_policies` introspection before/after; smoke suites re-run; a test asserting the
anon client cannot read `ac_oauth_tokens`.

---

## P2-6 · Demo mode silently active in a misconfigured production build

**Root cause.** `DEMO = !VITE_SUPABASE_URL || !VITE_SUPABASE_ANON_KEY` — absent config silently
turns on a fabricated-data simulation.

**Files.** `frontend/src/services/api.ts`, `frontend/src/pages/Landing/Landing.tsx`, docs.

**Fix.** In a production build (`import.meta.env.PROD`), require an explicit
`VITE_ALLOW_DEMO=true` to enter demo mode; otherwise render a configuration error page instead of
simulated success. Development behaviour is unchanged.

**Risk.** A deployed demo (e.g. a public preview site) must set the flag; documented in
`ENVIRONMENT_VARIABLES.md`.

**Verification.** Build with and without the flag, assert the correct screen.

---

## P2-7 · Unbounded list queries

**Files.** `backend/src/services/automationService.ts` (`listWorkflows`), `publisherService`,
`publishingService.listPublishingJobs`.

**Fix.** Add `limit`/`offset` with a hard ceiling and a `total` count where the UI paginates; keep
existing defaults so current behaviour and response shape are unchanged for existing callers.

---

## P2-8 · No permanent cross-tenant regression net

**Fix.** A single test module that, for each resource type, creates two tenants and asserts every
read/update/delete path refuses the foreign id with `not_found` (not `forbidden`, so ids cannot be
enumerated). Runs against the live DB in the smoke suite.

---

## P3-9 · Duplicate tick implementations

`backend/src/services/publisherService.ts` and `publisher/app/queue/worker.py` implement the same
logic in two languages. Both must agree on claim semantics. **Decision:** keep both (the publisher
container is the production path; the API tick exists for cron-only deployments) but make the
*claim SQL* a single documented contract, and add a test that asserts both refuse a second claim.
Rewriting one in terms of the other would be a bigger change than the defect warrants.

---

## Out of scope (not attempted, and why)

| Item | Why not |
|---|---|
| TikTok adapter | No API approval; would require fabricating a capability. Stays NOT IMPLEMENTED. |
| Payments/subscriptions/invoices | Requires a payment provider account and webhook surface; usage page already states this honestly. |
| Live YouTube/Instagram publish verification | Needs real channel credentials and platform app review. Tests cover the boundary; real publish remains EXTERNAL TEST REQUIRED. |
| FFmpeg end-to-end render | No FFmpeg in this sandbox (no root to install). Render code is unit-tested; live render stays EXTERNAL TEST REQUIRED. |
| Google Drive import | Needs a Google OAuth grant the existing scope does not provide; explicitly documented as absent. |
