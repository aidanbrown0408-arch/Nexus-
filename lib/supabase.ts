import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { ActionKind, UndoKind } from "./actions";

// Server-only Supabase client. Uses the service role key so we can write
// user token rows without needing per-user Supabase auth — Clerk is the
// authority on who the user is, and every route that touches this client
// first calls auth() to get the Clerk user id.
//
// Never import this from a client component.

let cached: SupabaseClient | null = null;

export function getSupabaseAdmin(): SupabaseClient {
  if (cached) return cached;

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    throw new Error(
      "Supabase is not configured. Set NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in .env.local."
    );
  }

  cached = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return cached;
}

export type GoogleTokenRow = {
  user_id: string;
  access_token: string;
  refresh_token: string | null;
  token_expiry: string | null;
  scope: string | null;
  updated_at?: string;
};

// Microsoft (Outlook) tokens. A table of its own rather than a provider
// column on google_tokens — see MICROSOFT_PLAN.md. Both token columns hold
// ciphertext from lib/crypto.ts. `refresh_token` is replaced on every
// refresh, because Microsoft rotates it.
export type MicrosoftTokenRow = {
  user_id: string;
  access_token: string;
  refresh_token: string | null;
  token_expiry: string | null;
  scope: string | null;
  account_email: string | null;
  ms_user_id: string | null;
  tenant_id: string | null;
  // Outlook mail turned on (supabase/migrations/006-microsoft-mail.sql). Absent
  // until that migration runs, which reads as off.
  mail_enabled?: boolean;
  updated_at?: string;
};

// Apple has no OAuth for iCloud Calendar, so what we store is the user's
// Apple ID plus an app-specific password they generated themselves.
// `app_password` holds the ciphertext from lib/crypto.ts, never the raw
// password — it doesn't expire on its own, so it can't be treated as
// casually as a short-lived access token.
export type AppleCredentialRow = {
  user_id: string;
  apple_id: string;
  app_password: string;
  updated_at?: string;
};

// One thing to do. Usually it hangs off a calendar event, in which case
// `event_key` is the stable per-occurrence key from lib/events.ts, not a
// calendar's own id — see eventKey() there for why. The event title and
// start are snapshots taken when the item was created, so a checklist
// still reads sensibly (and can be swept up) after the event drops out of
// the fetch window.
//
// `event_key` is null for a reminder that belongs to no meeting. Those
// carry their own `due_at`; an event-linked item leaves it null and is
// due when its event is. Every read sorts on `due_at ?? event_start`.
export type PrepItemRow = {
  id: string;
  user_id: string;
  event_key: string | null;
  event_summary: string | null;
  event_start: string | null;
  title: string;
  done: boolean;
  origin: "claude" | "user";
  due_at: string | null;
  source: PrepSource;
  source_ref: Record<string, string> | null;
  position: number;
  created_at?: string;
  updated_at?: string;
};

// Where an item came from. Not cosmetic: it's what lets a row whose title
// is only a subject line say who it came from, and what tells an undo
// which rows Nexus created rather than the user.
export type PrepSource = "event" | "manual" | "chat" | "email";

// Records that we've already asked Claude to draft a checklist for an
// event. Without it, an event whose suggestions the user deleted would
// get them regenerated on the next load — and an empty checklist would
// be indistinguishable from one never drafted.
export type PrepStateRow = {
  user_id: string;
  event_key: string;
  generated_at: string;
};

// One thing Nexus did to a user's account. `target` holds whatever the
// undo needs — a draft id, a list of message ids — as plain string values
// so the shape can vary by action without a migration per action type.
// `undone_at` being null is what "still in effect" means; rows are never
// deleted, so the history stays honest.
// One stored brief per user per day. The brief is the most expensive
// thing this app does — a multi-second model call over the whole inbox —
// and nothing about it changes between a page refresh and the tab being
// reopened five minutes later.
export type BriefCacheRow = {
  user_id: string;
  // The user's calendar day, YYYY-MM-DD, in their own timezone. Not the
  // server's: a cache keyed on a UTC day would expire mid-evening for
  // half the world.
  day: string;
  brief: unknown;
  created_at?: string;
};

// One row per brief actually emailed. Exists so a cron that runs every
// hour, retries, or overlaps with itself can't send the same morning
// twice — the one failure mode that would get the whole feature muted.
export type BriefDeliveryRow = {
  user_id: string;
  day: string;
  sent_at?: string;
};

// One short fact Nexus inferred about the user while reading their mail
// and calendar. `source_id` is the message id or event key it was read
// out of and is never null — a fact with no source can't be checked, and
// an unfalsifiable claim in a prompt is the thing this table exists to
// avoid. `expires_at` null means "no reason to think this stops being
// true" (who someone's co-founder is); a date means it's a deadline or
// something else that rots.
export type UserFactRow = {
  id: string;
  user_id: string;
  category: string;
  fact: string;
  source_id: string;
  source_label: string | null;
  source_kind: string | null;
  expires_at: string | null;
  created_at?: string;
};

// The kind/undo unions live in lib/actions.ts, which is where every
// writer and every undo handler already reads them from. They were
// duplicated here and had drifted — this copy was missing task_create,
// event_update and delete_task, so a `switch` over row.kind could
// typecheck while silently not handling three real kinds.
export type ActionLogRow = {
  id: string;
  user_id: string;
  kind: ActionKind;
  summary: string;
  target: Record<string, string> | null;
  undo: UndoKind;
  undone_at: string | null;
  created_at?: string;
};

// Supabase rejects with a PostgrestError — a plain object, not an Error
// — so String(err) on it yields "[object Object]". Pull out whatever
// human-readable text is actually there.
export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === "object") {
    const e = err as { message?: string; hint?: string; code?: string };
    const parts = [e.message, e.hint].filter(Boolean);
    if (parts.length) {
      return e.code ? `${parts.join(" ")} (code ${e.code})` : parts.join(" ");
    }
    try {
      return JSON.stringify(err);
    } catch {
      return "Unknown error";
    }
  }
  return String(err);
}
