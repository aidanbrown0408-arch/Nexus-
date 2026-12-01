-- Nexus — AI usage measurement (billing plan, step 1)
--
-- Run this once, in the Supabase SQL editor
-- (your project → SQL Editor → New query → paste → Run).
-- Safe to run twice: every statement is idempotent.
--
-- Records the tokens and cost of every AI call, per user and feature,
-- so the free plan's limits (30 messages, 3 actions a month) can be
-- checked against real numbers before anyone is charged.
-- See `npm run usage` for the report.

-- 1. One row per model call (or per piece of speech).
create table if not exists public.ai_usage (
  id                 bigint generated always as identity primary key,
  user_id            text,
  feature            text not null,  -- brief, chat, draft, prep, filter, triage, speech
  request_id         uuid,           -- groups the calls one chat message makes
  model              text not null,
  input_tokens       integer not null default 0,
  output_tokens      integer not null default 0,
  cache_write_tokens integer not null default 0,
  cache_read_tokens  integer not null default 0,
  characters         integer,        -- speech only
  cost_usd           numeric(12, 6), -- null when the model's price isn't known
  created_at         timestamptz not null default now()
);

create index if not exists ai_usage_user_time on public.ai_usage (user_id, created_at);
create index if not exists ai_usage_time on public.ai_usage (created_at);

-- Server-only, like every other table here: RLS on, no policies.
alter table public.ai_usage enable row level security;

-- 2. Per user, per month: what they used and what it cost.
--
-- `messages` counts chat messages, not model calls (one message can make
-- several). `free_actions` counts what the free plan would limit to 3:
-- drafting a reply, archiving or labelling mail, and adding, editing or
-- deleting an event. Undone actions don't count. Reminders, filters and
-- triage are left out — reminders are free, the other two are Pro-only.
create or replace view public.usage_monthly
with (security_invoker = true) as
with ai as (
  select
    user_id,
    date_trunc('month', created_at) as month,
    count(*) filter (where feature = 'brief')                        as briefs,
    count(distinct request_id) filter (where feature = 'chat')       as messages,
    count(*) filter (where feature = 'draft')                        as drafts,
    count(*) filter (where feature = 'prep')                         as preps,
    count(*) filter (where feature in ('filter', 'triage'))          as filter_triage,
    coalesce(sum(characters) filter (where feature = 'speech'), 0)   as speech_chars,
    coalesce(sum(cost_usd), 0)                                       as ai_cost_usd,
    count(*) filter (where cost_usd is null and feature <> 'speech') as unpriced_calls
  from public.ai_usage
  group by 1, 2
),
acts as (
  select
    user_id,
    date_trunc('month', created_at) as month,
    count(*) as free_actions
  from public.action_log
  where undone_at is null
    and kind in ('draft_reply', 'archive', 'label',
                 'event_create', 'event_update', 'event_delete')
  group by 1, 2
)
select
  coalesce(ai.user_id, acts.user_id) as user_id,
  coalesce(ai.month, acts.month)     as month,
  coalesce(ai.briefs, 0)             as briefs,
  coalesce(ai.messages, 0)           as messages,
  coalesce(acts.free_actions, 0)     as free_actions,
  coalesce(ai.drafts, 0)             as drafts,
  coalesce(ai.preps, 0)              as preps,
  coalesce(ai.filter_triage, 0)      as filter_triage,
  coalesce(ai.speech_chars, 0)       as speech_chars,
  round(coalesce(ai.ai_cost_usd, 0), 4) as ai_cost_usd,
  coalesce(ai.unpriced_calls, 0)     as unpriced_calls
from ai
full outer join acts
  on acts.user_id = ai.user_id and acts.month = ai.month;
