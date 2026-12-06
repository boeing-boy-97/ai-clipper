-- Automation engine + failure recovery. Applied live as `job_checkpoints` and
-- `automation_schedule_settings`; consolidated here for rebuilds.

-- 1. Workflow scheduling preferences (never existed in the live table, only in 002's comments).
alter table public.ac_automation_workflows
  add column if not exists schedule_settings jsonb not null default '{}'::jsonb;

-- 2. Durable pipeline checkpoints, so a resumed job does not repeat paid AI work.
alter table public.ac_jobs add column if not exists checkpoint text;
alter table public.ac_jobs
  add column if not exists workflow_run_id uuid references public.ac_workflow_runs(id) on delete set null;
create index if not exists ac_jobs_checkpoint_idx
  on public.ac_jobs (status, checkpoint) where checkpoint is not null;

-- 3. The publisher tick looks up due jobs across all tenants.
create index if not exists ac_publishing_due_idx
  on public.ac_publishing_jobs (status, scheduled_at) where scheduled_at is not null;
