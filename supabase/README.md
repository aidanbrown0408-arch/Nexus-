# Supabase

Everything about Nexus's database lives in this folder. The server
client is `lib/supabase.ts`, and the row types are defined there too.

**How access works:** Clerk handles sign-in, not Supabase Auth. Every `user_id` is a
Clerk id (`text`, like `user_2abc…`). Only server routes use the
database, and they connect with `SUPABASE_SERVICE_ROLE_KEY`. Every table has RLS on with
**no policies**, which means the anon and authenticated keys can read nothing.

## Applying migrations

Open the Supabase SQL editor (your project → SQL Editor → New query), paste
each file and click Run, **in order**. Each file is idempotent, so running
it twice does no harm.

| File | What it does |
|---|---|
| `000-base-schema.sql` | The original 8 tables (previously only written out in SETUP.md §1a). It also renames a legacy `gmail_tokens` table if one exists. |
| `001-voice-and-memory.sql` | Adds `user_profile.voice_replies` and creates `user_facts` |
| `002-standalone-tasks.sql` | Adds reminders that have no meeting (`prep_items.due_at`, `source`, `source_ref`) and the `task_create` action |
| `003-launch-hardening.sql` | Turns on RLS for the brief tables and creates `rate_limits` and `nexus_rate_limit_hit()` |
| `004-ai-usage.sql` | Creates the `ai_usage` table and the `usage_monthly` view |
| `005-microsoft-tokens.sql` | Creates `microsoft_tokens` |
| `006-microsoft-mail.sql` | Adds the `microsoft_tokens.mail_enabled` switch |
| `007-event-update-kind.sql` | **Fix:** allows `event_update` in `action_log.kind`, so logging an event edit no longer fails |
| `008-labels.sql` | Adds a description to every table, column, view and function. Re-run it whenever a migration adds a column. |

New migrations take the next number. When a migration adds a column, also
add that column's label to `008-labels.sql` and the type to `lib/supabase.ts`.

## Tables

In the Supabase dashboard, each table's description starts with its group tag.

| Group | Table | What's in it |
|---|---|---|
| Accounts | `google_tokens` | Google OAuth tokens (encrypted), one row per user |
| Accounts | `microsoft_tokens` | Microsoft OAuth tokens (encrypted) and the Outlook mail switch |
| Accounts | `apple_credentials` | iCloud Apple ID and app-specific password (encrypted) |
| Tasks | `prep_items` | Reminders, both meeting prep and standalone |
| Tasks | `prep_generations` | Which events already have a drafted checklist |
| Actions | `action_log` | Everything Nexus did, plus how to undo it (rows are never deleted) |
| Profile | `user_profile` | Onboarding interview answers and settings |
| Profile | `user_facts` | Memory: facts Nexus inferred, each with a source |
| Brief | `brief_cache` | Today's brief for each user |
| Brief | `brief_deliveries` | Which briefs were emailed (prevents duplicate sends) |
| Ops | `rate_limits` | Per-user rate-limit counters |
| Ops | `ai_usage` | Tokens and cost for every AI call |
| Ops | `usage_monthly` *(view)* | Monthly usage and cost per user (`npm run usage`) |
| Ops | `nexus_rate_limit_hit()` *(function)* | Atomic rate-limit check, called by `lib/rate-limit.ts` |

SETUP.md §1a still explains the reasoning behind each table's design.
