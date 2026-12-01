-- Nexus — Outlook mail on/off
--
-- Run this once, in the Supabase SQL editor
-- (your project → SQL Editor → New query → paste → Run).
-- Safe to run twice.
--
-- Outlook mail is opt-in per user. Someone who connected Microsoft for
-- the calendar never sees a mail consent screen until they turn mail on,
-- and can turn it off again without disconnecting the calendar.
--
-- Turning mail off stops every Outlook mail read and write at once. The
-- permission itself can only be removed on Microsoft's side (the UI
-- links there), the same as disconnecting.
--
-- Until this runs, Nexus treats Outlook mail as off and everything else
-- (Gmail, Outlook Calendar, iCloud) works as before.

alter table if exists public.microsoft_tokens
  add column if not exists mail_enabled boolean not null default false;
