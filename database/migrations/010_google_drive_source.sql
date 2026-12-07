-- 010_google_drive_source.sql
--
-- Google Drive import (RCR-005) requires a real `drive.readonly` OAuth grant,
-- distinct from the YouTube publish grant. A Drive connection is stored in
-- ac_social_accounts (platform='google_drive') with its access/refresh token in
-- ac_oauth_tokens, exactly like the YouTube/Instagram connections. The existing
-- ac_social_accounts.platform CHECK does not include 'google_drive', so widen it
-- here. ac_oauth_app_configs already permits 'google_drive' (see 002).
--
-- Safe and idempotent to re-run on an existing database.

begin;

-- Widen the platform enum to include google_drive. The original constraint is a
-- table-level CHECK; drop it and re-add the expanded set so existing rows are
-- untouched.
alter table public.ac_social_accounts
  drop constraint if exists ac_social_accounts_platform_check;

alter table public.ac_social_accounts
  add constraint ac_social_accounts_platform_check
    check (platform in ('youtube','instagram','tiktok','facebook','linkedin','google_drive'));

-- Drive import stores the imported file's provenance on the project, mirroring the
-- youtube_url / youtube_video_id columns already present on ac_projects.
alter table public.ac_projects
  add column if not exists drive_url text,
  add column if not exists drive_file_id text,
  add column if not exists drive_title text;

commit;
