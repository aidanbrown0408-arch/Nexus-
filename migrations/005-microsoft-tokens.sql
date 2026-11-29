-- Nexus — Microsoft (Outlook) connection
--
-- Run this once, in the Supabase SQL editor
-- (your project → SQL Editor → New query → paste → Run).
-- Safe to run twice: every statement is idempotent.
--
-- A table of its own rather than a `provider` column on google_tokens.
-- google_tokens is keyed on user_id alone and every Google read, refresh,
-- revoke and account deletion depends on that; widening its key to
-- (user_id, provider) would put all of that at risk for a feature that
-- can live entirely next to it. Prompt 2 (Outlook mail) adds scopes to
-- this same row, so no further migration is expected for it.

create table if not exists public.microsoft_tokens (
  user_id       text primary key,          -- Clerk user id
  access_token  text not null,             -- sealed with TOKEN_ENCRYPTION_KEY (lib/crypto.ts)
  refresh_token text,                      -- sealed; Microsoft rotates it on every refresh
  token_expiry  timestamptz,
  scope         text,                      -- space-separated, as Microsoft granted it
  account_email text,                      -- shown next to "Microsoft connected"
  ms_user_id    text,                      -- Graph /me id
  tenant_id     text,                      -- 9188040d-6c67-4c5b-b112-36a304b66dad = personal account
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

-- Same as google_tokens and apple_credentials: RLS on, no policies. Only
-- the server touches this table, with the service role key, which
-- bypasses RLS on purpose; anon and authenticated roles can't read a
-- token even by mistake.
alter table public.microsoft_tokens enable row level security;
