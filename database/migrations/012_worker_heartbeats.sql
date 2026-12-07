-- 012_worker_heartbeats.sql
--
-- Purpose: lightweight, server-only liveness & dependency-verified heartbeat table
-- updated by running background worker instances (`ai-clipper-worker`) every
-- WORKER_HEARTBEAT_SECONDS (default 30s).
--
-- A worker must verify real dependencies (DB queue reachability, ffmpeg/ffprobe,
-- storage access) rather than reporting healthy merely because the process booted.
-- Allows `/api/ready`, `/api/v1/integrations/status`, and the Owner Panel
-- (`/api/v1/admin/health`) to display live Online / Degraded / Offline telemetry.
--
-- Security: RLS is enabled with NO client-facing policies (deny-by-default).
-- Only backend & worker service-role clients read or write this table.
--
-- Safe to run multiple times: strictly additive and idempotent.

begin;

create table if not exists public.ac_worker_heartbeats (
  worker_id          text primary key,
  status             text not null default 'online',
  processing_status  text not null default 'idle',
  current_job_id     uuid references public.ac_jobs(id) on delete set null,
  queue_channel      text not null default 'ac:jobs:new',
  queue_connected    boolean not null default true,
  ffmpeg_available   boolean not null default false,
  storage_ready      boolean not null default false,
  concurrency        integer not null default 1,
  active_jobs        integer not null default 0,
  jobs_completed     integer not null default 0,
  jobs_failed        integer not null default 0,
  youtube_enabled    boolean not null default false,
  drive_enabled      boolean not null default false,
  redis_connected    boolean not null default false,
  last_error         text,
  started_at         timestamptz not null default now(),
  last_heartbeat_at  timestamptz not null default now()
);

-- Additive upgrade clauses if an earlier revision of 012 already created the table.
alter table public.ac_worker_heartbeats
  add column if not exists processing_status text not null default 'idle',
  add column if not exists current_job_id    uuid references public.ac_jobs(id) on delete set null,
  add column if not exists queue_connected   boolean not null default true,
  add column if not exists ffmpeg_available  boolean not null default false,
  add column if not exists storage_ready     boolean not null default false,
  add column if not exists jobs_completed    integer not null default 0,
  add column if not exists jobs_failed       integer not null default 0,
  add column if not exists last_error        text;

create index if not exists ac_worker_heartbeats_last_idx
  on public.ac_worker_heartbeats (last_heartbeat_at desc);

alter table public.ac_worker_heartbeats enable row level security;

comment on table public.ac_worker_heartbeats is
  'Server-only background media worker dependency-verified liveness heartbeats.';

commit;
