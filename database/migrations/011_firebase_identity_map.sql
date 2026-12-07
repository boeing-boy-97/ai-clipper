-- 011_firebase_identity_map.sql
--
-- Purpose: persist the 1:1 mapping between Firebase Auth UIDs and Supabase
-- `auth.users(id)` UUIDs so backend authentication is O(1), idempotent, safe
-- under concurrent multi-instance requests, and preserves legacy Supabase user
-- IDs across server restarts without scanning `auth.admin.listUsers()`.
--
-- Security: RLS is enabled with NO client-facing policies (deny-by-default).
-- Only the backend service-role client reads and writes this table.
--
-- Safe to run multiple times on existing databases: strictly additive and idempotent.

begin;

create table if not exists public.ac_firebase_identities (
  firebase_uid   text primary key,
  user_id        uuid not null unique references auth.users(id) on delete cascade,
  email          text,
  email_verified boolean not null default false,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);

create index if not exists ac_firebase_identities_email_idx
  on public.ac_firebase_identities (lower(email))
  where email is not null;

drop trigger if exists ac_firebase_identities_touch on public.ac_firebase_identities;
create trigger ac_firebase_identities_touch
  before update on public.ac_firebase_identities
  for each row execute function public.ac_touch_updated_at();

alter table public.ac_firebase_identities enable row level security;

-- Backfill any existing Supabase Auth users already tagged with a firebase_uid.
insert into public.ac_firebase_identities (firebase_uid, user_id, email, email_verified)
select
  u.raw_user_meta_data->>'firebase_uid' as firebase_uid,
  u.id as user_id,
  u.email,
  (u.email_confirmed_at is not null) as email_verified
from auth.users u
where coalesce(u.raw_user_meta_data->>'firebase_uid', '') <> ''
on conflict do nothing;

comment on table public.ac_firebase_identities is
  'Server-only persistent mapping from Firebase Auth UID to Supabase auth.users.id.';

commit;
