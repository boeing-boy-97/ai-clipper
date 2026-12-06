-- 004_user_settings.sql
--
-- Purpose: give the AI-settings and publishing-defaults surfaces a real, per-user home.
--
-- Previously the frontend collected "default provider / model / clip detection / caption
-- defaults" but there was nowhere durable to store them, so any settings UI would have been
-- decorative. This adds one row per user with explicit, validated columns and RLS so a user
-- can only ever read and write their own row.
--
-- Safe to run on an existing database: idempotent.

begin;

create table if not exists public.ac_user_settings (
  user_id uuid primary key references auth.users (id) on delete cascade,
  -- AI
  ai_provider text not null default 'platform'
    check (ai_provider in ('platform', 'openai', 'gemini', 'groq', 'anthropic')),
  transcription_provider text not null default 'platform'
    check (transcription_provider in ('platform', 'groq', 'openai')),
  analysis_provider text not null default 'platform'
    check (analysis_provider in ('platform', 'gemini', 'openai')),
  transcription_model text,
  analysis_model text,
  min_quality_score numeric(4, 2) not null default 6.00
    check (min_quality_score >= 0 and min_quality_score <= 10),
  -- clip detection
  default_clip_count integer not null default 5 check (default_clip_count between 1 and 10),
  default_min_duration integer not null default 30 check (default_min_duration between 10 and 120),
  default_max_duration integer not null default 60 check (default_max_duration between 20 and 180),
  default_aspect_ratio text not null default '9:16' check (default_aspect_ratio in ('9:16', '1:1', '16:9')),
  default_language text not null default 'auto',
  default_content_type text not null default 'podcast',
  -- captions / metadata
  caption_style text not null default 'bold_keyword'
    check (caption_style in ('clean', 'bold_keyword', 'minimal', 'large_social')),
  caption_font text not null default 'inter',
  caption_size integer not null default 42 check (caption_size between 18 and 96),
  caption_color text not null default '#FFFFFF',
  caption_background text not null default 'rgba(0,0,0,0.55)',
  keyword_highlight_color text not null default '#FACC15',
  generate_metadata boolean not null default true,
  metadata_language text not null default 'en',
  -- publishing defaults
  default_publishing_mode text not null default 'manual_approval'
    check (default_publishing_mode in ('manual_approval', 'schedule_approved', 'auto_publish')),
  default_privacy text not null default 'private'
    check (default_privacy in ('private', 'unlisted', 'public')),
  -- notifications
  notify_on_complete boolean not null default true,
  notify_on_failure boolean not null default true,
  notify_on_approval_required boolean not null default true,
  -- prompt customisation (bounded so a bad prompt cannot blow up a request)
  clip_detection_prompt text check (clip_detection_prompt is null or length(clip_detection_prompt) <= 4000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.ac_user_settings enable row level security;

drop policy if exists ac_user_settings_select on public.ac_user_settings;
create policy ac_user_settings_select on public.ac_user_settings
  for select using (auth.uid() = user_id);

drop policy if exists ac_user_settings_insert on public.ac_user_settings;
create policy ac_user_settings_insert on public.ac_user_settings
  for insert with check (auth.uid() = user_id);

drop policy if exists ac_user_settings_update on public.ac_user_settings;
create policy ac_user_settings_update on public.ac_user_settings
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);

create or replace function public.ac_touch_user_settings()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end $$;

drop trigger if exists ac_user_settings_touch on public.ac_user_settings;
create trigger ac_user_settings_touch
  before update on public.ac_user_settings
  for each row execute function public.ac_touch_user_settings();

-- Every new profile gets a settings row, so the API can read without a first-write race.
insert into public.ac_user_settings (user_id)
select p.id from public.ac_profiles p
on conflict (user_id) do nothing;

-- Keep it going for future users: extend the existing profile trigger if present,
-- otherwise add a self-contained one.
create or replace function public.ac_create_user_settings()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.ac_user_settings (user_id) values (new.id) on conflict (user_id) do nothing;
  return new;
end $$;

drop trigger if exists ac_profiles_create_settings on public.ac_profiles;
create trigger ac_profiles_create_settings
  after insert on public.ac_profiles
  for each row execute function public.ac_create_user_settings();

commit;
