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

## P0-1 · Publishing can fire twice

**Root cause.** `claimDueJobs` (`publisherService.ts`) and `claim` (`worker.py`) both select
candidate rows and then issue a separate conditional UPDATE. The guard is a read-then-write with a
status predicate, not an atomic claim, and `processJob`/`publish_one` transition to `published`
unconditionally. Two claimers (publisher poll + `POST /publishing/tick` cron) can interleave, and a
slow upload that outlives its lease can be re-claimed while the first attempt is still streaming.

**Files.** `backend/src/services/publisherService.ts`, `backend/src/services/publishingService.ts`,
`publisher/app/queue/worker.py`, `publisher/app/db.py`.

**Fix.**
1. Claim becomes a single atomic statement executed in Postgres: `update ... where id = (select id …
   where status='queued' … for update skip locked) returning *`. One row, one winner, no window.
2. Every write that finishes a job is fenced on the lease owner: `… where id = $1 and locked_by = $2
   and lease_expires_at > now()`. A worker that lost its lease cannot write `published`.
3. `releaseDueJobs` becomes one atomic `scheduled → queued` update (not select-then-update), so two
   schedulers cannot double-release.
4. A lease that expires *while a publish is in flight* is treated as ambiguous, not retryable:
   the row moves to `needs_attention` with `last_error_code = 'lease_expired'` instead of going
   back to `queued`, because a retry could duplicate a post that actually landed.

**Risk.** A mistake here stops publishing. Mitigated by keeping the existing duplicate guard
(`external_post_id`) as a second line of defence and by exercising both the happy path and the
double-claim path in tests.

**Verification.** New unit tests for the SQL predicates; smoke tests asserting (a) a second claim on
a claimed job is refused, (b) a non-owner cannot mark a job published, (c) `releaseDueJobs` run twice
releases nothing the second time. Full publishing smoke re-run.

---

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
