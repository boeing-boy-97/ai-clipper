-- 009_missing_tables_and_columns.sql
--
-- Consolidates tables and columns used by the backend that were missing from 001..008:
--   - public.ac_oauth_states
--   - public.ac_service_tokens
--   - public.ac_profiles.suspended_at, suspended_reason, expanded plan_tier check
--   - public.ac_clips.metadata, metadata_generated_at
--
-- Safe and idempotent to re-run on an existing database.

begin;

-- 1. OAuth CSRF state table
create table if not exists public.ac_oauth_states (
  state      text primary key,
  user_id    uuid not null references auth.users(id) on delete cascade,
  platform   text not null,
  created_at timestamptz not null default now()
);
create index if not exists ac_oauth_states_created_idx on public.ac_oauth_states (created_at);
alter table public.ac_oauth_states enable row level security;

-- 2. Service tokens for worker/publisher authentication & rotation
create table if not exists public.ac_service_tokens (
  id           uuid primary key default gen_random_uuid(),
  name         text not null unique,
  token_hash   text not null unique,
  scopes       text[] not null default '{}',
  expires_at   timestamptz,
  revoked_at   timestamptz,
  last_used_at timestamptz,
  created_at   timestamptz not null default now()
);
alter table public.ac_service_tokens enable row level security;

-- 3. Profile suspension columns & expanded plan tiers
alter table public.ac_profiles
  add column if not exists suspended_at timestamptz,
  add column if not exists suspended_reason text;

alter table public.ac_profiles
  drop constraint if exists ac_profiles_plan_tier_check;

alter table public.ac_profiles
  add constraint ac_profiles_plan_tier_check
    check (plan_tier in ('free', 'creator', 'studio', 'starter', 'pro', 'team', 'enterprise'));

-- 4. Clip cached social metadata columns
alter table public.ac_clips
  add column if not exists metadata jsonb,
  add column if not exists metadata_generated_at timestamptz;

commit;
