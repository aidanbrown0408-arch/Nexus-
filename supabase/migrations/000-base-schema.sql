-- Nexus — base schema (the tables that existed before numbered migrations)
--
-- Run this once, in the Supabase SQL editor
-- (your project → SQL Editor → New query → paste → Run), then run
-- 001, 002, ... in order. Safe to run twice: every statement is idempotent.
--
-- Until now these statements lived only inside SETUP.md (sections 1a to
-- 1a-octies). They're gathered here so the whole database can be rebuilt
-- from this folder alone. Each table is in its final shape, so on a fresh
-- project the later migrations' "add column if not exists" steps are no-ops.
--
-- Identity: Clerk, not Supabase Auth. Every `user_id` is a Clerk user id
-- (text like `user_2abc...`, not a uuid). Only server routes touch these
-- tables, with the service role key, which bypasses RLS on purpose. RLS is
-- on everywhere with no policies, so the anon and authenticated roles can
-- read nothing, even by mistake.


-- ── Connected accounts ────────────────────────────────────────────────

-- Legacy: projects set up before Google was generalized have `gmail_tokens`.
-- Rename it in place so connected users stay connected.
do $$
begin
  if to_regclass('public.gmail_tokens') is not null
     and to_regclass('public.google_tokens') is null then
    alter table public.gmail_tokens rename to google_tokens;
  end if;
end $$;

create table if not exists public.google_tokens (
  user_id       text primary key,
  access_token  text not null,
  refresh_token text,
  token_expiry  timestamptz,
  scope         text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
alter table public.google_tokens enable row level security;

-- Apple has no OAuth for iCloud Calendar: an Apple ID plus an app-specific
-- password the user generated. `app_password` is ciphertext (lib/crypto.ts).
create table if not exists public.apple_credentials (
  user_id      text primary key,
  apple_id     text not null,
  app_password text not null,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
alter table public.apple_credentials enable row level security;


-- ── Reminders and prep checklists ─────────────────────────────────────

create table if not exists public.prep_items (
  id            uuid primary key default gen_random_uuid(),
  user_id       text not null,
  event_key     text,
  event_summary text,
  event_start   timestamptz,
  title         text not null,
  done          boolean not null default false,
  origin        text not null default 'user' check (origin in ('claude', 'user')),
  due_at        timestamptz,
  source        text not null default 'event'
                  check (source in ('event', 'manual', 'chat', 'email')),
  source_ref    jsonb,
  position      int not null default 0,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index if not exists prep_items_user_event_idx
  on public.prep_items (user_id, event_key);
create index if not exists prep_items_user_due_idx
  on public.prep_items (user_id, due_at);
alter table public.prep_items enable row level security;

create table if not exists public.prep_generations (
  user_id      text not null,
  event_key    text not null,
  generated_at timestamptz not null default now(),
  primary key (user_id, event_key)
);
alter table public.prep_generations enable row level security;


-- ── Action log (everything Nexus did, and how to undo it) ─────────────

create table if not exists public.action_log (
  id         uuid primary key default gen_random_uuid(),
  user_id    text not null,
  kind       text not null
               check (kind in ('draft_reply', 'archive', 'label', 'filter',
                               'trash', 'event_create', 'event_delete',
                               'event_update', 'task_create')),
  summary    text not null,
  target     jsonb not null default '{}'::jsonb,
  undo       text not null default 'none'
               check (undo in ('delete_draft', 'unarchive', 'remove_label',
                               'remove_filter', 'untrash', 'delete_event',
                               'restore_event', 'delete_task', 'none')),
  undone_at  timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists action_log_user_created_idx
  on public.action_log (user_id, created_at desc);
alter table public.action_log enable row level security;


-- ── Onboarding profile ────────────────────────────────────────────────

create table if not exists public.user_profile (
  user_id             text primary key,
  role_description    text,
  sector              text,
  sector_other        text,
  vips                text[],
  current_focus       text,
  noise_filters       text[],
  morning_time        text,
  timezone            text,
  news_preferences    text[],
  brief_wishlist      text,
  draft_tone          text,
  urgency_style       text,
  company_description text,
  company_stage       text,
  team_size_range     text,
  quiet_hours         text,
  weekend_contact     text,
  voice_replies       boolean,
  completed_at        timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);
alter table public.user_profile enable row level security;


-- ── Morning brief ─────────────────────────────────────────────────────

create table if not exists public.brief_cache (
  user_id    text not null,
  day        text not null,
  brief      jsonb not null,
  created_at timestamptz not null default now(),
  primary key (user_id, day)
);
alter table public.brief_cache enable row level security;

create table if not exists public.brief_deliveries (
  user_id text not null,
  day     text not null,
  sent_at timestamptz not null default now(),
  primary key (user_id, day)
);
alter table public.brief_deliveries enable row level security;
