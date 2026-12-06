-- ============================================================
-- AI Video Clipper — initial schema (namespaced with ac_*)
-- Non-destructive: existing public.clips / source_assets /
-- automation_jobs from the earlier "autoclipper" attempt are
-- left completely untouched (they are empty).
-- ============================================================
create extension if not exists pgcrypto;

create or replace function public.ac_touch_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end $$;

-- ---------- profiles ----------
create table if not exists public.ac_profiles (
  id            uuid primary key references auth.users(id) on delete cascade,
  display_name  text,
  avatar_url    text,
  plan_tier     text not null default 'free' check (plan_tier in ('free','creator','studio')),
  clips_quota   integer not null default 20,
  minutes_quota integer not null default 120,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

create or replace function public.ac_handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.ac_profiles (id, display_name, avatar_url)
  values (new.id, coalesce(new.raw_user_meta_data->>'full_name', split_part(new.email,'@',1)), new.raw_user_meta_data->>'avatar_url')
  on conflict (id) do nothing;
  return new;
end $$;

drop trigger if exists ac_on_auth_user_created on auth.users;
create trigger ac_on_auth_user_created
  after insert on auth.users
  for each row execute function public.ac_handle_new_user();

-- ---------- projects ----------
create table if not exists public.ac_projects (
  id                uuid primary key default gen_random_uuid(),
  user_id           uuid not null references auth.users(id) on delete cascade,
  name              text not null,
  status            text not null default 'draft'
                    check (status in ('draft','ready','processing','completed','failed','cancelled')),
  youtube_url       text,
  youtube_video_id  text,
  youtube_title     text,
  youtube_channel   text,
  youtube_thumbnail text,
  youtube_duration  numeric,
  settings          jsonb not null default '{}'::jsonb,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

-- ---------- media_sources ----------
create table if not exists public.ac_media_sources (
  id                   uuid primary key default gen_random_uuid(),
  project_id           uuid not null references public.ac_projects(id) on delete cascade,
  user_id              uuid not null references auth.users(id) on delete cascade,
  provider             text not null check (provider in ('upload','youtube','drive','licensed')),
  external_file_id     text,
  object_key           text,
  original_filename    text,
  mime_type            text,
  size_bytes           bigint,
  duration_seconds     numeric,
  width                integer,
  height               integer,
  frame_rate           numeric,
  video_codec          text,
  audio_codec          text,
  has_audio            boolean,
  authorization_status text not null default 'pending'
                       check (authorization_status in ('pending','verified','rejected')),
  import_status        text not null default 'pending'
                       check (import_status in ('pending','importing','ready','failed')),
  error_message        text,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);

-- ---------- jobs ----------
create table if not exists public.ac_jobs (
  id               uuid primary key default gen_random_uuid(),
  project_id       uuid not null references public.ac_projects(id) on delete cascade,
  user_id          uuid not null references auth.users(id) on delete cascade,
  source_id        uuid references public.ac_media_sources(id) on delete set null,
  kind             text not null default 'process' check (kind in ('process','render','reanalyze')),
  status           text not null default 'queued'
                   check (status in ('queued','processing','retrying','completed','failed','cancelled')),
  stage            text not null default 'queued',
  progress         integer not null default 0 check (progress between 0 and 100),
  message          text,
  attempts         integer not null default 0,
  max_attempts     integer not null default 3,
  priority         integer not null default 100,
  idempotency_key  text,
  payload          jsonb not null default '{}'::jsonb,
  result           jsonb not null default '{}'::jsonb,
  error_code       text,
  error_message    text,
  locked_by        text,
  started_at       timestamptz,
  heartbeat_at     timestamptz,
  finished_at      timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create unique index if not exists ac_jobs_idempotency_idx
  on public.ac_jobs (user_id, idempotency_key) where idempotency_key is not null;
create index if not exists ac_jobs_queue_idx on public.ac_jobs (status, priority, created_at);
create index if not exists ac_jobs_project_idx on public.ac_jobs (project_id);

-- ---------- transcripts ----------
create table if not exists public.ac_transcripts (
  id          uuid primary key default gen_random_uuid(),
  project_id  uuid not null references public.ac_projects(id) on delete cascade,
  source_id   uuid references public.ac_media_sources(id) on delete set null,
  user_id     uuid not null references auth.users(id) on delete cascade,
  job_id      uuid references public.ac_jobs(id) on delete set null,
  language    text,
  model       text,
  full_text   text,
  word_count  integer,
  status      text not null default 'ready' check (status in ('pending','ready','failed')),
  object_key  text,
  created_at  timestamptz not null default now()
);

create table if not exists public.ac_transcript_segments (
  id            uuid primary key default gen_random_uuid(),
  transcript_id uuid not null references public.ac_transcripts(id) on delete cascade,
  idx           integer not null,
  start_seconds numeric not null,
  end_seconds   numeric not null,
  text          text not null,
  speaker_label text,
  words         jsonb,
  check (end_seconds >= start_seconds)
);
create index if not exists ac_segments_transcript_idx on public.ac_transcript_segments (transcript_id, idx);

-- ---------- clip candidates ----------
create table if not exists public.ac_clip_candidates (
  id            uuid primary key default gen_random_uuid(),
  project_id    uuid not null references public.ac_projects(id) on delete cascade,
  job_id        uuid references public.ac_jobs(id) on delete cascade,
  user_id       uuid not null references auth.users(id) on delete cascade,
  start_seconds numeric not null,
  end_seconds   numeric not null,
  hook          text,
  title         text,
  reason        text,
  category      text,
  transcript_excerpt text,
  scores        jsonb not null default '{}'::jsonb,
  score         numeric not null default 0,
  selected      boolean not null default false,
  rejected_reason text,
  created_at    timestamptz not null default now()
);
create index if not exists ac_candidates_project_idx on public.ac_clip_candidates (project_id, score desc);

-- ---------- clips ----------
create table if not exists public.ac_clips (
  id               uuid primary key default gen_random_uuid(),
  project_id       uuid not null references public.ac_projects(id) on delete cascade,
  candidate_id     uuid references public.ac_clip_candidates(id) on delete set null,
  job_id           uuid references public.ac_jobs(id) on delete set null,
  user_id          uuid not null references auth.users(id) on delete cascade,
  title            text,
  caption_text     text,
  start_seconds    numeric not null,
  end_seconds      numeric not null,
  duration_seconds numeric,
  width            integer,
  height           integer,
  aspect_ratio     text default '9:16',
  caption_style    text default 'bold_keyword',
  object_key       text,
  thumbnail_key    text,
  srt_key          text,
  size_bytes       bigint,
  score            numeric,
  status           text not null default 'queued'
                   check (status in ('queued','rendering','completed','failed')),
  error_message    text,
  version          integer not null default 1,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create unique index if not exists ac_clips_unique_per_candidate
  on public.ac_clips (project_id, candidate_id) where candidate_id is not null;
create index if not exists ac_clips_project_idx on public.ac_clips (project_id, created_at);

-- ---------- render jobs ----------
create table if not exists public.ac_render_jobs (
  id         uuid primary key default gen_random_uuid(),
  clip_id    uuid not null references public.ac_clips(id) on delete cascade,
  job_id     uuid references public.ac_jobs(id) on delete cascade,
  user_id    uuid not null references auth.users(id) on delete cascade,
  overrides  jsonb not null default '{}'::jsonb,
  status     text not null default 'queued'
             check (status in ('queued','processing','completed','failed')),
  created_at timestamptz not null default now()
);

-- ---------- usage ----------
create table if not exists public.ac_usage_records (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references auth.users(id) on delete cascade,
  job_id          uuid references public.ac_jobs(id) on delete set null,
  project_id      uuid references public.ac_projects(id) on delete set null,
  minutes_processed numeric not null default 0,
  clips_generated integer not null default 0,
  transcription_seconds numeric not null default 0,
  ai_input_tokens integer not null default 0,
  ai_output_tokens integer not null default 0,
  render_seconds  numeric not null default 0,
  estimated_cost_usd numeric not null default 0,
  created_at      timestamptz not null default now()
);
create index if not exists ac_usage_user_idx on public.ac_usage_records (user_id, created_at desc);

-- ---------- updated_at triggers ----------
do $$
declare t text;
begin
  foreach t in array array['ac_profiles','ac_projects','ac_media_sources','ac_jobs','ac_clips']
  loop
    execute format('drop trigger if exists %I_touch on public.%I', t, t);
    execute format('create trigger %I_touch before update on public.%I for each row execute function public.ac_touch_updated_at()', t, t);
  end loop;
end $$;

-- ---------- storage bucket (private; used when STORAGE_DRIVER=supabase) ----------
insert into storage.buckets (id, name, public, file_size_limit)
values ('ac-media', 'ac-media', false, 5368709120)
on conflict (id) do nothing;
