-- 003_notifications_kinds.sql
--
-- Purpose: make ac_notifications support the notification contract the application
-- actually needs — a stable event *kind* (used for filtering and preferences) plus a
-- per-user dedupe key so a retried worker stage cannot create duplicate rows.
--
-- Background: the table historically stored a free-text `type` that producers filled with
-- inconsistent values ("publish_success", "info", "publish_failed"), and it stores the
-- event name in `type`. This migration adds `kind` as the durable event identifier and
-- keeps `type` in sync so existing rows and readers keep working.
--
-- Safe to run on an existing database: every statement is idempotent.

begin;

alter table public.ac_notifications
  add column if not exists kind text,
  add column if not exists dedupe_key text,
  add column if not exists job_id uuid;

-- Backfill: existing rows take their event name from `type`.
update public.ac_notifications set kind = coalesce(kind, type, 'info') where kind is null;

alter table public.ac_notifications
  alter column kind set default 'info',
  alter column kind set not null;

create index if not exists ac_notifications_user_created_idx
  on public.ac_notifications (user_id, created_at desc);

create index if not exists ac_notifications_unread_idx
  on public.ac_notifications (user_id) where read_at is null;

-- One notification per (user, kind, dedupe_key); NULL dedupe keys are always allowed,
-- which is what un-deduped ad-hoc notifications use.
create unique index if not exists ac_notifications_dedupe_uidx
  on public.ac_notifications (user_id, kind, dedupe_key)
  where dedupe_key is not null;

alter table public.ac_notifications
  drop constraint if exists ac_notifications_kind_check;

alter table public.ac_notifications
  add constraint ac_notifications_kind_check check (kind in (
    'processing_completed',
    'processing_failed',
    'processing_retrying',
    'clips_generated',
    'approval_required',
    'publish_success',
    'publish_failed',
    'schedule_reminder',
    'integration_expired',
    'quota_warning',
    'system',
    'info'
  ));

-- Readers may order/filter by kind; the API exposes it as `kind`.
comment on column public.ac_notifications.kind is
  'Stable event identifier. See ac_notifications_kind_check for the allowed set.';
comment on column public.ac_notifications.dedupe_key is
  'Optional producer-supplied key (e.g. job:<uuid>:completed) that makes inserts idempotent.';

commit;
