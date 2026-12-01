-- Nexus — allow `event_update` in the action log
--
-- Run this once, in the Supabase SQL editor
-- (your project → SQL Editor → New query → paste → Run).
-- Safe to run twice.
--
-- lib/actions.ts and app/api/calendar/events/[id]/route.ts log calendar
-- edits with kind 'event_update', and usage_monthly (004) counts them, but
-- the check constraint from 002 never listed that value. On a database
-- built from these files, every event edit's log insert is rejected, so
-- edits leave no history and don't count toward usage.

alter table public.action_log
  drop constraint if exists action_log_kind_check;
alter table public.action_log
  add constraint action_log_kind_check
  check (kind in ('draft_reply', 'archive', 'label', 'filter', 'trash',
                  'event_create', 'event_delete', 'event_update',
                  'task_create'));
