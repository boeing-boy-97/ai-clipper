-- Migration 013: Developer API keys & outbound HMAC-signed webhooks (Phase 7).
-- Idempotent; preserves all existing tables and rows.
-- Plaintext API keys are NEVER stored — only their SHA-256 hex digest (`key_hash`).

create table if not exists public.ac_api_keys (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  key_prefix text not null,
  key_hash text not null unique,
  scopes text[] not null default array['read', 'write']::text[],
  last_used_at timestamptz,
  expires_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists ac_api_keys_user_idx
  on public.ac_api_keys (user_id, created_at desc);

create index if not exists ac_api_keys_active_hash_idx
  on public.ac_api_keys (key_hash)
  where revoked_at is null;

create table if not exists public.ac_webhooks (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  url text not null,
  events text[] not null default array['job.completed', 'job.failed', 'clip.rendered', 'publish.completed']::text[],
  encrypted_secret text not null,
  secret_prefix text not null,
  enabled boolean not null default true,
  last_status_code integer,
  last_delivered_at timestamptz,
  last_error text,
  failure_count integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists ac_webhooks_user_idx
  on public.ac_webhooks (user_id, created_at desc);

create table if not exists public.ac_webhook_deliveries (
  id uuid primary key default gen_random_uuid(),
  webhook_id uuid not null references public.ac_webhooks(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  event text not null,
  payload jsonb not null default '{}'::jsonb,
  status_code integer,
  ok boolean not null default false,
  attempt integer not null default 1,
  duration_ms integer,
  error text,
  created_at timestamptz not null default now()
);

create index if not exists ac_webhook_deliveries_webhook_idx
  on public.ac_webhook_deliveries (webhook_id, created_at desc);

create index if not exists ac_webhook_deliveries_user_idx
  on public.ac_webhook_deliveries (user_id, created_at desc);

alter table public.ac_api_keys enable row level security;
alter table public.ac_webhooks enable row level security;
alter table public.ac_webhook_deliveries enable row level security;

-- Owner-scoped policies; backend service_role enforces column projections so
-- key_hash and encrypted_secret are never returned to browsers.
do $$
begin
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'ac_api_keys' and policyname = 'ac_api_keys_owner_all') then
    create policy ac_api_keys_owner_all on public.ac_api_keys
      for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
  end if;
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'ac_webhooks' and policyname = 'ac_webhooks_owner_all') then
    create policy ac_webhooks_owner_all on public.ac_webhooks
      for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
  end if;
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'ac_webhook_deliveries' and policyname = 'ac_webhook_deliveries_owner_select') then
    create policy ac_webhook_deliveries_owner_select on public.ac_webhook_deliveries
      for select using (auth.uid() = user_id);
  end if;
end $$;

-- Keep column-level projection safe for direct PostgREST authenticated callers too:
revoke select (key_hash) on public.ac_api_keys from anon, authenticated;
revoke select (encrypted_secret) on public.ac_webhooks from anon, authenticated;
