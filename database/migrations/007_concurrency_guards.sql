-- 007: concurrency + retry guards.
--
-- Applied live as the Supabase migration `concurrency_and_retry_guards`.
--
-- These turn three invariants that were previously enforced only by application code into
-- database guarantees. All statements are additive and safe to re-run.

-- 1. One active processing job per project.
--    `jobService.createProcessJob` used to SELECT for an active job and then INSERT. Two
--    concurrent requests could both see "no active job" and both insert, doubling AI spend and
--    producing duplicate clip sets. The partial unique index makes the race impossible; the
--    application still does the check first so the common case returns a clean 200 rather than
--    a constraint error.
create unique index if not exists ac_jobs_one_active_process_idx
  on public.ac_jobs (project_id)
  where kind = 'process' and status in ('queued', 'processing', 'retrying');

-- 2. Retry backoff.
--    A retryable failure used to go straight back to a claimable state, so the entire attempt
--    budget was consumed within seconds against a provider that was rate-limiting or restarting.
--    `next_attempt_at` holds the earliest time the row may be claimed again; NULL means "now".
alter table public.ac_jobs add column if not exists next_attempt_at timestamptz;
alter table public.ac_publishing_jobs add column if not exists next_attempt_at timestamptz;

create index if not exists ac_jobs_claimable_idx
  on public.ac_jobs (priority, created_at)
  where status in ('queued', 'retrying');

-- 3. Automation scheduling.
--    `next_run_at` is when the workflow is next due. NULL means "not scheduled" and is the safe
--    default: a workflow whose schedule was never configured is never auto-started.
alter table public.ac_automation_workflows add column if not exists next_run_at timestamptz;

create index if not exists ac_automation_due_idx
  on public.ac_automation_workflows (next_run_at)
  where enabled and next_run_at is not null;

-- 4. Publish claim path.
create index if not exists ac_publishing_claim_idx
  on public.ac_publishing_jobs (created_at)
  where status = 'queued';
