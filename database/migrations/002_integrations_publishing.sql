-- ============================================================
-- 002 — credential manager, social accounts, publishing, analytics
-- Additive only: no existing ac_* table is altered destructively.
-- ============================================================

-- ── roles on profiles ────────────────────────────────────────
alter table public.ac_profiles
  add column if not exists role text not null default 'user'
    check (role in ('user','owner','admin')),
  add column if not exists byok_allowed boolean not null default false;

-- ── provider credentials (encrypted, never returned raw) ─────
create table if not exists public.ac_provider_credentials (
  id                   uuid primary key default gen_random_uuid(),
  owner_user_id        uuid references auth.users(id) on delete cascade, -- null for platform_owner scope
  scope                text not null check (scope in ('platform_owner','user')),
  provider             text not null check (provider in ('openai','gemini','groq','anthropic')),
  label                text,
  encrypted_secret     text not null,
  encryption_key_version integer not null default 1,
  key_fingerprint      text not null,
  masked_hint          text not null,
  status               text not null default 'pending'
                       check (status in ('pending','valid','invalid','disabled')),
  enabled              boolean not null default true,
  last_verified_at     timestamptz,
  last_error_code      text,
  last_error_message   text,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  check ((scope = 'platform_owner' and owner_user_id is null)
      or (scope = 'user' and owner_user_id is not null))
);
create unique index if not exists ac_cred_platform_unique
  on public.ac_provider_credentials (provider) where scope = 'platform_owner';
create unique index if not exists ac_cred_user_unique
  on public.ac_provider_credentials (provider, owner_user_id) where scope = 'user';

-- ── owner-configured OAuth apps ──────────────────────────────
create table if not exists public.ac_oauth_app_configs (
  id                    uuid primary key default gen_random_uuid(),
  provider              text not null unique
                        check (provider in ('youtube','instagram','tiktok','facebook','google_drive')),
  client_id             text not null,
  encrypted_client_secret text not null,
  redirect_uri          text not null,
  scopes                text[] not null default '{}',
  enabled               boolean not null default true,
  status                text not null default 'unconfigured'
                        check (status in ('unconfigured','development','review_pending','approved','disabled')),
  last_verified_at      timestamptz,
  last_error            text,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now()
);

-- ── connected social accounts ────────────────────────────────
create table if not exists public.ac_social_accounts (
  id                 uuid primary key default gen_random_uuid(),
  user_id            uuid not null references auth.users(id) on delete cascade,
  platform           text not null check (platform in ('youtube','instagram','tiktok','facebook','linkedin')),
  external_account_id text not null,
  display_name       text,
  username           text,
  avatar_url         text,
  account_type       text,                       -- channel | business | creator | page
  status             text not null default 'connected'
                     check (status in ('connected','needs_reconnect','disconnected','error')),
  scopes             text[] not null default '{}',
  publishing_enabled boolean not null default true,
  credential_source  text not null default 'oauth',
  last_verified_at   timestamptz,
  last_error         text,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  unique (user_id, platform, external_account_id)
);

-- ── OAuth tokens (encrypted at rest) ─────────────────────────
create table if not exists public.ac_oauth_tokens (
  id                      uuid primary key default gen_random_uuid(),
  social_account_id       uuid not null unique references public.ac_social_accounts(id) on delete cascade,
  encrypted_access_token  text not null,
  encrypted_refresh_token text,
  access_token_expires_at timestamptz,
  scopes                  text[] not null default '{}',
  token_type              text default 'Bearer',
  encryption_key_version  integer not null default 1,
  updated_at              timestamptz not null default now()
);

-- ── publishing profiles (per-account defaults) ───────────────
create table if not exists public.ac_publishing_profiles (
  id                uuid primary key default gen_random_uuid(),
  user_id           uuid not null references auth.users(id) on delete cascade,
  social_account_id uuid not null references public.ac_social_accounts(id) on delete cascade,
  defaults          jsonb not null default '{}'::jsonb,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  unique (social_account_id)
);

-- ── publishing jobs ──────────────────────────────────────────
create table if not exists public.ac_publishing_jobs (
  id                  uuid primary key default gen_random_uuid(),
  user_id             uuid not null references auth.users(id) on delete cascade,
  clip_id             uuid not null references public.ac_clips(id) on delete cascade,
  social_account_id   uuid not null references public.ac_social_accounts(id) on delete cascade,
  platform            text not null,
  status              text not null default 'pending_approval'
                      check (status in ('draft','pending_approval','scheduled','queued','publishing',
                                        'published','failed','cancelled','needs_attention')),
  scheduled_at        timestamptz,
  title               text,
  description         text,
  caption             text,
  hashtags            jsonb not null default '[]'::jsonb,
  tags                jsonb not null default '[]'::jsonb,
  privacy             text default 'private' check (privacy in ('private','unlisted','public')),
  category_id         text default '22',
  settings_snapshot   jsonb not null default '{}'::jsonb,
  idempotency_key     text not null unique,
  external_post_id    text,
  external_post_url   text,
  external_container_id text,
  attempt_count       integer not null default 0,
  max_attempts        integer not null default 3,
  locked_by           text,
  lease_expires_at    timestamptz,
  last_error_code     text,
  last_error_message  text,
  approved_at         timestamptz,
  published_at        timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);
create index if not exists ac_pub_jobs_due_idx
  on public.ac_publishing_jobs (status, scheduled_at) where status in ('scheduled','queued');
create index if not exists ac_pub_jobs_user_idx on public.ac_publishing_jobs (user_id, created_at desc);

-- ── publishing attempts (audit of every external call) ──────
create table if not exists public.ac_publishing_attempts (
  id                uuid primary key default gen_random_uuid(),
  publishing_job_id uuid not null references public.ac_publishing_jobs(id) on delete cascade,
  attempt_number    integer not null,
  status            text not null default 'started'
                    check (status in ('started','succeeded','failed','retryable')),
  request_summary   jsonb not null default '{}'::jsonb,
  response_summary  jsonb not null default '{}'::jsonb,
  error_code        text,
  error_message     text,
  started_at        timestamptz not null default now(),
  finished_at       timestamptz
);

-- ── platform metrics (raw + normalised) ─────────────────────
create table if not exists public.ac_platform_metrics (
  id                uuid primary key default gen_random_uuid(),
  user_id           uuid not null references auth.users(id) on delete cascade,
  publishing_job_id uuid references public.ac_publishing_jobs(id) on delete cascade,
  social_account_id uuid references public.ac_social_accounts(id) on delete cascade,
  platform          text not null,
  external_post_id  text,
  fetched_at        timestamptz not null default now(),
  metrics           jsonb not null default '{}'::jsonb,   -- normalised subset
  raw               jsonb not null default '{}'::jsonb    -- exactly what the platform returned
);

-- ── notifications ───────────────────────────────────────────
create table if not exists public.ac_notifications (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid references auth.users(id) on delete cascade,
  audience   text not null default 'user' check (audience in ('user','owner')),
  type       text not null default 'info',
  severity   text not null default 'info' check (severity in ('info','success','warning','error')),
  title      text not null,
  body       text,
  link       text,
  read_at    timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists ac_notifications_user_idx on public.ac_notifications (user_id, created_at desc);

-- ── audit log ───────────────────────────────────────────────
create table if not exists public.ac_audit_logs (
  id            uuid primary key default gen_random_uuid(),
  actor_user_id uuid references auth.users(id) on delete set null,
  actor_role    text,
  action        text not null,
  target_type   text,
  target_id     text,
  metadata      jsonb not null default '{}'::jsonb,
  ip            text,
  created_at    timestamptz not null default now()
);
create index if not exists ac_audit_actor_idx on public.ac_audit_logs (actor_user_id, created_at desc);

-- ── automation workflows ────────────────────────────────────
create table if not exists public.ac_automation_workflows (
  id                  uuid primary key default gen_random_uuid(),
  user_id             uuid not null references auth.users(id) on delete cascade,
  project_id          uuid references public.ac_projects(id) on delete set null,
  name                text not null,
  enabled             boolean not null default true,
  auto_approve        boolean not null default false,
  auto_publish        boolean not null default false,
  target_account_ids  uuid[] not null default '{}',
  settings            jsonb not null default '{}'::jsonb,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

create table if not exists public.ac_workflow_runs (
  id          uuid primary key default gen_random_uuid(),
  workflow_id uuid not null references public.ac_automation_workflows(id) on delete cascade,
  project_id  uuid references public.ac_projects(id) on delete set null,
  job_id      uuid references public.ac_jobs(id) on delete set null,
  status      text not null default 'running'
              check (status in ('running','completed','failed','cancelled')),
  checkpoint  text,
  started_at  timestamptz not null default now(),
  finished_at timestamptz
);

-- ── updated_at triggers ─────────────────────────────────────
do $$
declare t text;
begin
  foreach t in array array['ac_provider_credentials','ac_oauth_app_configs','ac_social_accounts',
                           'ac_publishing_jobs','ac_publishing_profiles','ac_automation_workflows']
  loop
    execute format('drop trigger if exists %I_touch on public.%I', t, t);
    execute format('create trigger %I_touch before update on public.%I for each row execute function public.ac_touch_updated_at()', t, t);
  end loop;
end $$;
