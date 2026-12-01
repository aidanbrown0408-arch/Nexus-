-- Nexus — label every table, view, function and column
--
-- Run this once, in the Supabase SQL editor
-- (your project → SQL Editor → New query → paste → Run).
-- Safe to run any number of times: a comment is simply overwritten.
--
-- Adds a Postgres COMMENT to everything, which Supabase shows as the
-- description in the Table Editor (hover a column header, or the table's
-- "Description") and in the API docs. Anything that doesn't exist yet
-- (say, 006 hasn't been run) is skipped instead of failing, so this can
-- run at any point. Re-run it after a later migration adds a column.
--
-- Table labels start with a group tag so related tables read together:
--   [Accounts]  connected Google / Microsoft / Apple accounts
--   [Tasks]     reminders and meeting-prep checklists
--   [Actions]   what Nexus did to a user's account, and the undo
--   [Profile]   onboarding answers and inferred facts
--   [Brief]     the morning brief cache and email deliveries
--   [Ops]       rate limits and AI usage / cost
--   [Legacy]    leftover prototype tables no code uses (only if present)


-- ── Tables ────────────────────────────────────────────────────────────
do $$
declare r record;
begin
  for r in select * from (values
    ('google_tokens',     '[Accounts] Google OAuth tokens (Gmail + Google Calendar). One row per Clerk user. Tokens are ciphertext (lib/crypto.ts). Server-only: RLS on, no policies.'),
    ('microsoft_tokens',  '[Accounts] Microsoft OAuth tokens (Outlook Calendar, and Outlook mail when mail_enabled). One row per Clerk user. Tokens are ciphertext. Server-only.'),
    ('apple_credentials', '[Accounts] iCloud Calendar login: Apple ID + app-specific password (ciphertext). Apple has no OAuth. One row per Clerk user. Server-only.'),
    ('prep_items',        '[Tasks] Reminders list. Either a prep item tied to a calendar event (event_key set) or a standalone reminder (event_key null, due_at set). Sorted by coalesce(due_at, event_start).'),
    ('prep_generations',  '[Tasks] Marks events Claude already drafted a checklist for, so deleted suggestions are not regenerated on the next load.'),
    ('action_log',        '[Actions] Every change Nexus made to a user''s account, with what it takes to undo it. Rows are never deleted; undone_at marks a reversal.'),
    ('user_profile',      '[Profile] Answers from the onboarding interview, plus settings. One row per user. The row existing is what stops the redirect back into onboarding.'),
    ('user_facts',        '[Profile] Memory: short facts Nexus inferred from mail/calendar, fed back into briefs and chat. Every fact has a source; users can delete them (hard delete).'),
    ('brief_cache',       '[Brief] Today''s generated morning brief per user, so page loads don''t pay for a new model call. Only today''s row is kept.'),
    ('brief_deliveries',  '[Brief] One row per brief actually emailed by the scheduled job. The primary key stops duplicate sends from overlapping cron runs.'),
    ('rate_limits',       '[Ops] Per-user hit counters for paid routes (model calls, speech), one row per user/bucket/window. Written only by nexus_rate_limit_hit().'),
    ('ai_usage',          '[Ops] One row per AI model call (or speech request): tokens and cost, per user and feature. Feeds usage_monthly and `npm run usage`.'),
    ('users',             '[Legacy] Unused. Early-prototype user table (uuid ids); identity is Clerk now and no code reads it. Safe to drop once confirmed empty.'),
    ('emails',            '[Legacy] Unused. Early-prototype email cache referencing users; mail is read live from Gmail/Outlook now. Safe to drop once confirmed empty.')
  ) as t(tbl, label)
  loop
    if to_regclass('public.' || r.tbl) is not null then
      execute format('comment on table public.%I is %L', r.tbl, r.label);
    end if;
  end loop;
end $$;


-- ── Columns ───────────────────────────────────────────────────────────
do $$
declare r record;
begin
  for r in select * from (values
    -- google_tokens
    ('google_tokens', 'user_id',       'Clerk user id (text, e.g. user_2abc...).'),
    ('google_tokens', 'access_token',  'Google access token, sealed with TOKEN_ENCRYPTION_KEY.'),
    ('google_tokens', 'refresh_token', 'Google refresh token, sealed. Null if Google did not return one.'),
    ('google_tokens', 'token_expiry',  'When access_token expires; refreshed before this.'),
    ('google_tokens', 'scope',         'Space-separated scopes Google granted.'),
    ('google_tokens', 'created_at',    'When the account was first connected.'),
    ('google_tokens', 'updated_at',    'Last token write (connect or refresh).'),

    -- microsoft_tokens
    ('microsoft_tokens', 'user_id',       'Clerk user id.'),
    ('microsoft_tokens', 'access_token',  'Microsoft Graph access token, sealed with TOKEN_ENCRYPTION_KEY.'),
    ('microsoft_tokens', 'refresh_token', 'Refresh token, sealed. Microsoft rotates it on every refresh, so it is replaced each time.'),
    ('microsoft_tokens', 'token_expiry',  'When access_token expires.'),
    ('microsoft_tokens', 'scope',         'Space-separated scopes Microsoft granted.'),
    ('microsoft_tokens', 'account_email', 'Email shown next to "Microsoft connected".'),
    ('microsoft_tokens', 'ms_user_id',    'Graph /me id.'),
    ('microsoft_tokens', 'tenant_id',     'Azure tenant. 9188040d-6c67-4c5b-b112-36a304b66dad = personal Microsoft account.'),
    ('microsoft_tokens', 'mail_enabled',  'Outlook mail switched on by the user (opt-in, default off). Off stops all Outlook mail reads and writes.'),
    ('microsoft_tokens', 'created_at',    'When the account was first connected.'),
    ('microsoft_tokens', 'updated_at',    'Last token write.'),

    -- apple_credentials
    ('apple_credentials', 'user_id',      'Clerk user id.'),
    ('apple_credentials', 'apple_id',     'The user''s Apple ID (email) for iCloud CalDAV.'),
    ('apple_credentials', 'app_password', 'App-specific password, sealed with TOKEN_ENCRYPTION_KEY. Never stored in plain text.'),
    ('apple_credentials', 'created_at',   'When iCloud was first connected.'),
    ('apple_credentials', 'updated_at',   'Last credential change.'),

    -- prep_items
    ('prep_items', 'id',            'Row id.'),
    ('prep_items', 'user_id',       'Clerk user id.'),
    ('prep_items', 'event_key',     'Stable per-occurrence event key "uid|start-instant" (lib/events.ts), not a calendar id. Null for a standalone reminder.'),
    ('prep_items', 'event_summary', 'Snapshot of the event title when the item was created.'),
    ('prep_items', 'event_start',   'Snapshot of the event start; the due date fallback when due_at is null.'),
    ('prep_items', 'title',         'The to-do text.'),
    ('prep_items', 'done',          'Checked off.'),
    ('prep_items', 'origin',        'Who wrote it: claude (suggested) or user.'),
    ('prep_items', 'due_at',        'The item''s own due date. Read first; event_start is the fallback.'),
    ('prep_items', 'source',        'Where it came from: event, manual, chat or email. Used for "from email: Dana" labels and to know which rows Nexus created.'),
    ('prep_items', 'source_ref',    'Free-form pointer back to the source, e.g. Gmail message and thread ids.'),
    ('prep_items', 'position',      'Sort order within a checklist.'),
    ('prep_items', 'created_at',    'Row created.'),
    ('prep_items', 'updated_at',    'Row last changed.'),

    -- prep_generations
    ('prep_generations', 'user_id',      'Clerk user id.'),
    ('prep_generations', 'event_key',    'Event (same key format as prep_items.event_key) that already got a drafted checklist.'),
    ('prep_generations', 'generated_at', 'When Claude drafted it.'),

    -- action_log
    ('action_log', 'id',         'Row id; the undo endpoint is /api/actions/{id}/undo.'),
    ('action_log', 'user_id',    'Clerk user id.'),
    ('action_log', 'kind',       'What Nexus did: draft_reply, archive, label, filter, trash, event_create, event_delete, event_update, task_create.'),
    ('action_log', 'summary',    'Human-readable line shown in the activity list.'),
    ('action_log', 'target',     'Whatever the undo needs (draft id, message ids, event snapshot...). Shape varies by kind.'),
    ('action_log', 'undo',       'How to reverse it: delete_draft, unarchive, remove_label, remove_filter, untrash, delete_event, restore_event, delete_task, or none.'),
    ('action_log', 'undone_at',  'When the user undid it. Null = still in effect.'),
    ('action_log', 'created_at', 'When Nexus did it.'),

    -- user_profile
    ('user_profile', 'user_id',             'Clerk user id.'),
    ('user_profile', 'role_description',    'Interview: what the user does.'),
    ('user_profile', 'sector',              'Interview: industry. Allowed values live in lib/onboarding-questions.ts.'),
    ('user_profile', 'sector_other',        'Interview: free-text sector when sector = other.'),
    ('user_profile', 'vips',                'Interview: people whose mail always matters.'),
    ('user_profile', 'current_focus',       'Interview: what the user is focused on now.'),
    ('user_profile', 'noise_filters',       'Interview: kinds of mail to de-prioritise.'),
    ('user_profile', 'morning_time',        'Interview: when the brief should arrive, wall-clock text (pairs with timezone).'),
    ('user_profile', 'timezone',            'IANA timezone; also decides the brief_cache day.'),
    ('user_profile', 'news_preferences',    'Interview: news topics for the brief.'),
    ('user_profile', 'brief_wishlist',      'Interview: anything else wanted in the brief.'),
    ('user_profile', 'draft_tone',          'Optional: preferred tone for drafted replies.'),
    ('user_profile', 'urgency_style',       'Optional: how urgency should be flagged.'),
    ('user_profile', 'company_description', 'Optional: what the company does.'),
    ('user_profile', 'company_stage',       'Optional: company stage.'),
    ('user_profile', 'team_size_range',     'Optional: team size bucket.'),
    ('user_profile', 'quiet_hours',         'Optional: hours not to be contacted.'),
    ('user_profile', 'weekend_contact',     'Optional: weekend contact preference.'),
    ('user_profile', 'voice_replies',       'Setting: read chat replies aloud. Null = off.'),
    ('user_profile', 'completed_at',        'When the interview was finished. Null with a row present = skipped.'),
    ('user_profile', 'created_at',          'Row created (interview started or skipped).'),
    ('user_profile', 'updated_at',          'Row last changed.'),

    -- user_facts
    ('user_facts', 'id',           'Row id.'),
    ('user_facts', 'user_id',      'Clerk user id.'),
    ('user_facts', 'category',     'person, deadline, project or preference.'),
    ('user_facts', 'fact',         'The fact itself, one short sentence.'),
    ('user_facts', 'source_id',    'Message id or event key it was read from. Required: a fact without a source can''t be checked.'),
    ('user_facts', 'source_label', 'Human label for the source (subject line, event title).'),
    ('user_facts', 'source_kind',  'Kind of source (email, event...).'),
    ('user_facts', 'expires_at',   'When the fact stops being true. Null = no expected expiry. Deadlines always get one.'),
    ('user_facts', 'created_at',   'When it was inferred.'),

    -- brief_cache
    ('brief_cache', 'user_id',    'Clerk user id.'),
    ('brief_cache', 'day',        'The user''s calendar day, YYYY-MM-DD, in their own timezone (not UTC).'),
    ('brief_cache', 'brief',      'The generated brief JSON. Degraded briefs are never stored.'),
    ('brief_cache', 'created_at', 'When it was generated ("Written 7:04 AM").'),

    -- brief_deliveries
    ('brief_deliveries', 'user_id', 'Clerk user id.'),
    ('brief_deliveries', 'day',     'User''s day the brief was for, YYYY-MM-DD.'),
    ('brief_deliveries', 'sent_at', 'When the claim was made / email sent. Row is removed if sending fails so the next run retries.'),

    -- rate_limits
    ('rate_limits', 'user_id',      'Clerk user id.'),
    ('rate_limits', 'bucket',       'Which limit (route or feature) this counter is for.'),
    ('rate_limits', 'window_start', 'Start of the fixed time window.'),
    ('rate_limits', 'hits',         'Calls counted in this window.'),

    -- ai_usage
    ('ai_usage', 'id',                 'Row id.'),
    ('ai_usage', 'user_id',            'Clerk user id. Null for calls not tied to a user.'),
    ('ai_usage', 'feature',            'brief, chat, draft, prep, filter, triage or speech.'),
    ('ai_usage', 'request_id',         'Groups the several model calls one chat message makes.'),
    ('ai_usage', 'model',              'Model name used.'),
    ('ai_usage', 'input_tokens',       'Input tokens billed.'),
    ('ai_usage', 'output_tokens',      'Output tokens billed.'),
    ('ai_usage', 'cache_write_tokens', 'Prompt-cache write tokens.'),
    ('ai_usage', 'cache_read_tokens',  'Prompt-cache read tokens.'),
    ('ai_usage', 'characters',         'Speech only: characters converted to audio.'),
    ('ai_usage', 'cost_usd',           'Cost in USD. Null when the model''s price isn''t known.'),
    ('ai_usage', 'created_at',         'When the call was made.'),

    -- users / emails (legacy, unused; only labelled if present)
    ('users',  'id',           'Legacy row id (uuid).'),
    ('users',  'clerk_id',     'Legacy: Clerk user id.'),
    ('users',  'email',        'Legacy: user email.'),
    ('users',  'created_at',   'Legacy: row created.'),
    ('emails', 'id',           'Legacy row id (uuid).'),
    ('emails', 'user_id',      'Legacy: references users.id.'),
    ('emails', 'gmail_id',     'Legacy: Gmail message id.'),
    ('emails', 'from_address', 'Legacy: sender address.'),
    ('emails', 'from_name',    'Legacy: sender name.'),
    ('emails', 'subject',      'Legacy: subject line.'),
    ('emails', 'body_snippet', 'Legacy: message preview text.'),
    ('emails', 'received_at',  'Legacy: when the message arrived.'),
    ('emails', 'is_unread',    'Legacy: unread flag.'),
    ('emails', 'created_at',   'Legacy: row created.')
  ) as c(tbl, col, label)
  loop
    if exists (
      select 1 from information_schema.columns
      where table_schema = 'public' and table_name = r.tbl and column_name = r.col
    ) then
      execute format('comment on column public.%I.%I is %L', r.tbl, r.col, r.label);
    end if;
  end loop;
end $$;


-- ── View and function ─────────────────────────────────────────────────
do $$
begin
  if to_regclass('public.usage_monthly') is not null then
    comment on view public.usage_monthly is
      '[Ops] Per user, per month: briefs, chat messages, free-plan actions (not undone), drafts, preps, filter/triage, speech characters and AI cost. Read by `npm run usage`.';
  end if;

  if to_regprocedure('public.nexus_rate_limit_hit(text, text, integer, integer)') is not null then
    comment on function public.nexus_rate_limit_hit(text, text, integer, integer) is
      '[Ops] Counts one hit for (user, bucket) in the current window and returns true if still within the limit. Atomic; service_role only. Called from lib/rate-limit.ts.';
  end if;
end $$;
