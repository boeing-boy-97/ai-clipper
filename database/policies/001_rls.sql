-- Row Level Security for the `ac_*` schema.
--
-- Apply with:
--   psql "$DATABASE_URL" -f database/migrations/001_init.sql -f database/policies/001_rls.sql
--
-- This file previously contained only a description of the policies, with a note pointing at a
-- Supabase migration for "the executable statements". That meant a fresh environment could not be
-- provisioned from the repository alone, and it hid the fact that four secret tables and
-- `ac_workflow_runs` had RLS enabled with no policies at all. The statements below are the real
-- ones; they mirror the Supabase migrations `ai_clipper_rls_policies` and
-- `rls_completion_and_client_lockdown`.
--
-- Design:
--   * Every table holds either user data or secrets, so RLS is ON everywhere.
--   * Owner-scoped tables: users read/write rows where user_id = auth.uid()
--     (ac_profiles keys on id = auth.uid()).
--   * Secret tables (tokens, provider keys, OAuth app configs, OAuth state) are RLS-enabled with
--     NO policies. Deny-by-default is the policy. The API reaches them with the service role,
--     which bypasses RLS by design; no browser client can read or write them.
--   * ac_jobs is written only by the API and workers. Clients may SELECT their own rows, never
--     mutate them — otherwise a client could mark its own job finished.
--   * ac_transcript_segments inherits access from its parent transcript.
--   * Storage bucket 'ac-media' is restricted to the caller's own users/<uid>/... prefix.

-- ── helper: owner-scoped CRUD ────────────────────────────────────────────────
-- Applied per table so a missing policy on a newly added table is obvious in review rather than
-- silently inherited.
create or replace function ac_apply_owner_policies(target_table text, owner_column text)
returns void language plpgsql as $$
begin
  execute format('drop policy if exists %I_select on public.%I', target_table, target_table);
  execute format('drop policy if exists %I_insert on public.%I', target_table, target_table);
  execute format('drop policy if exists %I_update on public.%I', target_table, target_table);
  execute format('drop policy if exists %I_delete on public.%I', target_table, target_table);

  execute format(
    'create policy %I_select on public.%I for select using (auth.uid() = %I)',
    target_table, target_table, owner_column);
  execute format(
    'create policy %I_insert on public.%I for insert with check (auth.uid() = %I)',
    target_table, target_table, owner_column);
  execute format(
    'create policy %I_update on public.%I for update using (auth.uid() = %I) with check (auth.uid() = %I)',
    target_table, target_table, owner_column, owner_column);
  execute format(
    'create policy %I_delete on public.%I for delete using (auth.uid() = %I)',
    target_table, target_table, owner_column);
end;
$$;

alter table public.ac_profiles            enable row level security;
alter table public.ac_projects            enable row level security;
alter table public.ac_media_sources       enable row level security;
alter table public.ac_jobs                enable row level security;
alter table public.ac_clips               enable row level security;
alter table public.ac_clip_candidates     enable row level security;
alter table public.ac_transcripts         enable row level security;
alter table public.ac_transcript_segments enable row level security;
alter table public.ac_render_jobs         enable row level security;
alter table public.ac_usage_records       enable row level security;
alter table public.ac_notifications       enable row level security;
alter table public.ac_social_accounts     enable row level security;
alter table public.ac_publishing_jobs     enable row level security;
alter table public.ac_publishing_attempts enable row level security;
alter table public.ac_publishing_profiles enable row level security;
alter table public.ac_platform_metrics    enable row level security;
alter table public.ac_user_settings       enable row level security;
alter table public.ac_automation_workflows enable row level security;
alter table public.ac_workflow_runs       enable row level security;
alter table public.ac_audit_logs          enable row level security;
-- secrets & internal identity mappings: enabled, deliberately no policies
alter table public.ac_oauth_tokens        enable row level security;
alter table public.ac_oauth_states        enable row level security;
alter table public.ac_oauth_app_configs   enable row level security;
alter table public.ac_provider_credentials enable row level security;
alter table if exists public.ac_firebase_identities enable row level security;
alter table if exists public.ac_worker_heartbeats   enable row level security;

select ac_apply_owner_policies('ac_projects', 'user_id');
select ac_apply_owner_policies('ac_media_sources', 'user_id');
select ac_apply_owner_policies('ac_clips', 'user_id');
select ac_apply_owner_policies('ac_clip_candidates', 'user_id');
select ac_apply_owner_policies('ac_transcripts', 'user_id');
select ac_apply_owner_policies('ac_render_jobs', 'user_id');
select ac_apply_owner_policies('ac_usage_records', 'user_id');
select ac_apply_owner_policies('ac_notifications', 'user_id');
select ac_apply_owner_policies('ac_social_accounts', 'user_id');
select ac_apply_owner_policies('ac_publishing_jobs', 'user_id');
-- ac_publishing_attempts is a server-side audit log: the API/workers write it via the
-- service role (which bypasses RLS) and read it back the same way, filtered by
-- publishing_job_id. It has no user_id column, so it gets RLS enabled with NO client
-- policies (deny-by-default) — same treatment as the secret tables. Adding an owner
-- policy here would reference a non-existent column and abort the whole script.
select ac_apply_owner_policies('ac_publishing_profiles', 'user_id');
select ac_apply_owner_policies('ac_user_settings', 'user_id');
select ac_apply_owner_policies('ac_automation_workflows', 'user_id');

-- profiles key on the auth user id itself
drop policy if exists ac_profiles_select on public.ac_profiles;
create policy ac_profiles_select on public.ac_profiles for select using (auth.uid() = id);
drop policy if exists ac_profiles_update on public.ac_profiles;
create policy ac_profiles_update on public.ac_profiles for update using (auth.uid() = id) with check (auth.uid() = id);

-- transcript segments inherit from their transcript
drop policy if exists ac_transcript_segments_select on public.ac_transcript_segments;
create policy ac_transcript_segments_select on public.ac_transcript_segments
  for select using (exists (
    select 1 from public.ac_transcripts t
    where t.id = ac_transcript_segments.transcript_id and t.user_id = auth.uid()
  ));

-- platform metrics inherit from their publishing job
drop policy if exists ac_platform_metrics_select on public.ac_platform_metrics;
create policy ac_platform_metrics_select on public.ac_platform_metrics
  for select using (exists (
    select 1 from public.ac_publishing_jobs j
    where j.id = ac_platform_metrics.publishing_job_id and j.user_id = auth.uid()
  ));

-- workflow runs inherit from their workflow
drop policy if exists ac_workflow_runs_select on public.ac_workflow_runs;
create policy ac_workflow_runs_select on public.ac_workflow_runs
  for select using (exists (
    select 1 from public.ac_automation_workflows w
    where w.id = ac_workflow_runs.workflow_id and w.user_id = auth.uid()
  ));

-- audit log: a user may read their own actions
drop policy if exists ac_audit_logs_select on public.ac_audit_logs;
create policy ac_audit_logs_select on public.ac_audit_logs
  for select using (actor_user_id = auth.uid());

-- jobs: read own, never mutate (queue state is owned by the API and workers)
drop policy if exists ac_jobs_select on public.ac_jobs;
create policy ac_jobs_select on public.ac_jobs for select using (auth.uid() = user_id);
drop policy if exists ac_jobs_insert on public.ac_jobs;
drop policy if exists ac_jobs_update on public.ac_jobs;
drop policy if exists ac_jobs_delete on public.ac_jobs;
create policy ac_jobs_delete on public.ac_jobs for delete using (auth.uid() = user_id);

-- ── developer api keys & webhooks (mirrors migration 013) ──────────────────
alter table if exists public.ac_api_keys enable row level security;
alter table if exists public.ac_webhooks enable row level security;
alter table if exists public.ac_webhook_deliveries enable row level security;
drop policy if exists ac_api_keys_own on public.ac_api_keys;
create policy ac_api_keys_own on public.ac_api_keys
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
drop policy if exists ac_webhooks_own on public.ac_webhooks;
create policy ac_webhooks_own on public.ac_webhooks
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
drop policy if exists ac_webhook_deliveries_own on public.ac_webhook_deliveries;
create policy ac_webhook_deliveries_own on public.ac_webhook_deliveries
  for select using (auth.uid() = user_id);

-- ── storage ────────────────────────────────────────────────────────────────
-- Objects live under users/<uid>/... and only that user may touch them.
drop policy if exists ac_media_rw on storage.objects;
create policy ac_media_rw on storage.objects
  for all using (
    bucket_id = 'ac-media' and (storage.foldername(name))[1] = auth.uid()::text
  ) with check (
    bucket_id = 'ac-media' and (storage.foldername(name))[1] = auth.uid()::text
  );
