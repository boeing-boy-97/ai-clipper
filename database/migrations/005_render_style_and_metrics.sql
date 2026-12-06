-- Applied live as three separate migrations; consolidated here for rebuilds.

-- 1. Metrics upserts need a natural key, otherwise every sync duplicates rows.
create unique index if not exists ac_platform_metrics_post_uidx
  on public.ac_platform_metrics (user_id, platform, external_post_id);

-- 2. Caption/framing overrides chosen in the editor are render inputs, not clip columns.
alter table public.ac_clips add column if not exists pending_style jsonb;
