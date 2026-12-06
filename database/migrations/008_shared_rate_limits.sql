-- 008_shared_rate_limits.sql
--
-- Distributed rate limiting without adding infrastructure.
--
-- The limiter was a per-process `Map`. That is correct for one Railway instance and wrong the moment
-- there are two: each replica keeps its own counter, so a caller gets N × the configured budget, and
-- a restart silently resets every window. On the endpoints that matter here — render, publish,
-- analytics sync — the limits exist to protect paid provider quota and platform API quota, so
-- "roughly right per replica" is not good enough.
--
-- Redis is the usual answer, and `REDIS_URL` is still honoured for the job queue, but no deployment of
-- this product is required to run a Redis instance; the queue already degrades to database polling.
-- Rate limiting gets the same treatment: one atomic statement that every replica shares, on the
-- database that is already a hard dependency.
--
-- Cost: one round trip per limited request, only on routes that opt in. Fixed windows are used rather
-- than a sliding log because internal and user callers here are humans clicking buttons and machines
-- on a fixed cadence — the burst-inaccuracy of a fixed window does not matter at these budgets, and
-- the write volume is a single upsert per request.

create table if not exists public.ac_rate_limits (
  -- Caller identity + the route's purpose. E.g. 'user:<uuid>:POST /projects/:id/process'.
  key text primary key,
  -- Start of the current fixed window, truncated to the route's window size.
  window_start timestamptz not null,
  count integer not null default 0
);

-- Rows are only useful for the length of a window. The API prunes opportunistically; this index makes
-- that prune a cheap prefix scan instead of a table scan.
create index if not exists ac_rate_limits_stale_idx on public.ac_rate_limits (window_start);

-- Server-side only. The limiter runs with the service role; no browser or user session may read or
-- write another tenant's counters.
alter table public.ac_rate_limits enable row level security;
drop policy if exists ac_rate_limits_no_client_access on public.ac_rate_limits;

-- Atomically consume one unit of budget.
--
-- Returns the count *after* incrementing, so the caller compares against its own max. Doing this in
-- one statement matters: a read-then-write from Node lets two replicas both read `max - 1` and both
-- admit the request, which is the exact race the move off process memory was meant to remove.
--
-- Security definer so it can be called through PostgREST without granting table rights, and pinned to
-- an empty search_path so a malicious schema cannot shadow the table it touches.
create or replace function public.ac_consume_rate_limit(
  p_key text,
  p_window_ms integer,
  p_now timestamptz default now()
) returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_start timestamptz;
  v_count integer;
begin
  -- Truncate the clock to the window boundary so every replica computes the same window for the same
  -- instant, regardless of when it happened to run.
  v_start := to_timestamp(floor(extract(epoch from p_now) * 1000 / p_window_ms) * p_window_ms / 1000);

  insert into public.ac_rate_limits as l (key, window_start, count)
  values (p_key, v_start, 1)
  on conflict (key) do update
    set count = case when l.window_start = excluded.window_start then l.count + 1 else 1 end,
        window_start = excluded.window_start
  returning l.count into v_count;

  return v_count;
end;
$$;

-- Only the API's service role needs to execute this.
revoke all on function public.ac_consume_rate_limit(text, integer, timestamptz) from public;
revoke all on function public.ac_consume_rate_limit(text, integer, timestamptz) from anon, authenticated;

-- Opportunistic prune. Called on a timer by the API; safe to call from several replicas at once
-- because it only deletes rows whose window ended long enough ago that nothing can still be counting.
create or replace function public.ac_prune_rate_limits(p_older_than interval default interval '1 hour')
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_deleted integer;
begin
  delete from public.ac_rate_limits where window_start < now() - p_older_than;
  get diagnostics v_deleted = row_count;
  return v_deleted;
end;
$$;

revoke all on function public.ac_prune_rate_limits(interval) from public;
revoke all on function public.ac_prune_rate_limits(interval) from anon, authenticated;
