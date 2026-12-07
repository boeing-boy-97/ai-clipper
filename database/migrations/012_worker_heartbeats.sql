-- 012_worker_heartbeats.sql
--
-- Purpose: lightweight, server-only liveness table updated by running background
-- worker instances (`ai-clipper-worker`) every WORKER_HEARTBEAT_SECONDS (default 30s).
-- Allows `/api/ready` and operators to verify immediately whether at least one media
-- worker is online and consuming `public.ac_jobs`.
--
-- Security: RLS is enabled with NO client-facing policies (deny-by-default).
-- Only backend & worker service-role clients read or write this table.
--
-- Safe to run multiple times: strictly additive and idempotent.

begin;

create table if not exists public.ac_worker_heartbeats (
  worker_id         text primary key,
  status            text not null default 'online',
  queue_channel     text not null default 'ac:jobs:new',
  concurrency       integer not null default 1,
  active_jobs       integer not null default 0,
  youtube_enabled   boolean not null default false,
  drive_enabled     boolean not null default false,
  redis_connected   boolean not null default false,
  started_at        timestamptz not null default now(),
  last_heartbeat_at timestamptz not null default now()
);

create index if not exists ac_worker_heartbeats_last_idx
  on public.ac_worker_heartbeats (last_heartbeat_at desc);

alter table public.ac_worker_heartbeats enable row level security;

comment on table public.ac_worker_heartbeats is
  'Server-only background media worker liveness heartbeats.';

commit;
