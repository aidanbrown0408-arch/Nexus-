# Microsoft (Outlook Calendar) — plan

Status: **implemented** (approved 29 Nov 2026 with decisions A(1) and B as
recommended). `npm test`: 219 pass (174 before + 45 new). Differences from
the plan as written:

- Graph v1.0 has no `uid` property (beta only), so recurring occurrences
  get their series UID from the master's `iCalUId`, looked up in `$batch`
  calls of 20. If that lookup fails, the occurrence's own `iCalUId` is used.
- Restoring a meeting the user was only a *guest* on brings it back as a
  private copy with no guest list. Re-creating it with the guests would
  make the user organizer of a new meeting and invite everyone.
- A Teams meeting's description isn't overwritten on edit, because the
  body holds the join link. It also isn't kept in the delete snapshot.
- Find-a-time now counts Outlook events as busy.
- A missing `microsoft_tokens` table (migration not run yet) reads as
  "not connected", not as an error.

## What I found first

- `npm test` passes today with **174** tests (the brief said 147). 174 is the bar.
- The working tree has **68 uncommitted changes** (49 modified, ~10 untracked lib/app
  files, including `lib/ttl-cache.ts` and `lib/google-apis.ts`). I'll build on top of
  them and won't commit unless you ask.
- Source branching lives in the routes, not in `lib/calendar-write.ts`. Several routes
  pick the service with a two-way test (`source === "apple" ? "apple" : "google"`),
  so an unrecognised source falls through to **Google**. Each of those becomes an
  explicit three-way switch, so a Microsoft request can never land on a Google calendar.

## Files

**New**
- `lib/microsoft.ts`: `MICROSOFT_SCOPES`, `hasScope`, PKCE helpers, auth URL, code
  exchange, refresh (with refresh-token rotation persisted), `getMicrosoftClientForUser`
  (cached like the Google client), `MicrosoftAuthError`, `isMicrosoftAuthFailure`,
  `microsoftFailureResponse`, `forgetMicrosoftClient`.
- `lib/graph.ts`: a small `fetch` wrapper for Graph (bearer token, JSON, paging via
  `@odata.nextLink`, typed `GraphError` with status and code). No SDK: it adds no
  dependencies and is easy to mock in `node:test`.
- `lib/outlook.ts`: `fetchOutlookEvents` (calendarView per calendar), the exported pure
  mapper `graphEventToRawEvent` (tested), `listWritableOutlookCalendars`,
  `createOutlookEvent`, `updateOutlookEvent`, `snapshotOutlookEvent`,
  `deleteOutlookEvent`, `restoreOutlookEvent`, `toGraphRecurrence`.
- `app/api/microsoft/{connect,callback,disconnect,status}/route.ts`: these mirror the
  Google routes (same `leave()` cookie clearing, same `?check=1` health probe, same
  `partial` banner when consent is incomplete).
- `migrations/005-microsoft-tokens.sql`
- `tests/outlook-mapping.test.cjs`, `tests/microsoft-scopes.test.cjs`,
  `tests/calendar-sources-isolation.test.cjs`, plus new cases in `merge-events.test.cjs`.

**Changed**
- `lib/events.ts`: `EventSource` gains `"microsoft"`, and `mergeEvents` gets the
  cross-source dedupe described below.
- `lib/calendar-sources.ts`: `gatherMicrosoft` gets its own cache key, its own timeout
  and `MICROSOFT_MAX_EVENTS`. `GatheredEvents` gains `microsoft` and
  `microsoftCanWrite`. `noCalendarConnected` covers all three.
- `lib/calendar-write.ts`: `WritableCalendar.source` widens to the 3-way type.
- `lib/ttl-cache.ts`: `cacheKeys.microsoftClient`.
- `lib/supabase.ts`: `MicrosoftTokenRow`. `lib/account.ts`: the table goes in
  `USER_TABLES` and "delete account" clears it.
- `lib/chat-tools.ts`: `pickCalendar` can match Outlook calendars by name.
- Routes: `calendar/events`, `calendar/events/create`, `calendar/events/[id]`,
  `calendar/targets`, `actions/[id]/undo`. Each gets an explicit Microsoft branch.
- UI: `CalendarSection.tsx` (footer: "Connect Microsoft" / "Microsoft connected ·
  you@outlook.com · Disconnect", plus the "Outlook unavailable"/reconnect notices),
  `EventRow.tsx` (the "Outlook" label, delete and edit confirms), `AddEventForm.tsx`
  (Outlook calendars in the picker), `calendarColors.ts`, `ConnectionBanner.tsx`, and
  the `settings/DeleteAccount.tsx` copy. All of these reuse the existing classes and
  add no new styles.
- `SETUP.md`: step 1a-undecies (the table), a new section for Entra app registration,
  and the env vars. `.env.local.example`.

## Data model: a separate `microsoft_tokens` table

```sql
create table if not exists public.microsoft_tokens (
  user_id       text primary key,          -- Clerk id
  access_token  text not null,             -- sealed (lib/crypto.ts)
  refresh_token text,                      -- sealed; rotated on every refresh
  token_expiry  timestamptz,
  scope         text,                      -- space-separated, as granted
  account_email text,                      -- shown in the UI
  ms_user_id    text,                      -- Graph /me id (oid), to detect a different account on reconnect
  tenant_id     text,                      -- "9188040d-…" = personal account
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
alter table public.microsoft_tokens enable row level security;  -- no policies: service role only, same as google_tokens
```

**Why a separate table and not a `provider` column on `google_tokens`:** a provider
column changes the primary key of a table every Google read, write, refresh, revoke and
account deletion depends on. Getting one `.eq("provider", …)` wrong would quietly break
Google for existing users. A new table can't touch Google at all. Prompt 2 adds mail
scopes to the same row, so no further migration is needed.

## Scopes (`MICROSOFT_SCOPES`, one commented list)

`openid profile email offline_access User.Read Calendars.ReadWrite`. Nothing for mail.
Prompt 2 adds mail scopes through incremental consent.

## OAuth

- Authorize and token endpoints come from `login.microsoftonline.com/common/oauth2/v2.0`,
  so both personal and work/school accounts work.
- Confidential client (client secret), plus PKCE S256. Microsoft recommends PKCE for
  web apps as well. The cookie `nexus_microsoft_oauth_state` holds
  `nonce:verifier:userId` (httpOnly, sameSite=lax, 10 minutes) and is cleared on every
  callback exit. The state is compared with `secretsMatch`.
- The redirect URI comes only from `MICROSOFT_REDIRECT_URI` and is sent byte-for-byte
  on both legs. Entra enforces an exact match.
- `prompt=select_account`, so someone with both a personal and a work account picks
  one deliberately.
- Refresh: Microsoft returns a **new refresh token on every refresh**. It is sealed and
  saved inside the same request, in the same way as `loadAuthorizedClient`. Tokens and
  codes are never logged.
- A failed auth is reported as `invalid_grant`, `interaction_required`,
  `consent_required`, AADSTS70008/700082/50173, or a Graph 401 `InvalidAuthenticationToken`.

## Outlook Calendar mapping

- `GET /me/calendars` gives the name, the id and `canEdit` (which becomes `canWrite`).
  Each calendar is read with `/me/calendars/{id}/calendarView` over `calendarWindow(days, tz)`,
  which expands recurring events into instances. Reads use `$select` and are paged
  until the cap.
- Timed events: Graph returns UTC by default. I'll normalise to ISO `…Z`, the same
  convention as Apple. Downstream code already parses Google's offset strings and `Z`
  strings identically.
- All-day events (`isAllDay`) become bare `YYYY-MM-DD` dates with an exclusive end, the
  same as Google.
- `isCancelled` events are dropped.
- `attendees` are capped at 20.
- The Teams link comes from `onlineMeeting.joinUrl`, then `onlineMeetingUrl`, and
  becomes `hangoutLink`.
- `seriesMasterId` becomes `recurringEventId`, so the "this one or all" delete works as
  it does on Google.
- `uid` is the series-wide RFC 5545 UID. I prefer it over `iCalUId`, which Graph
  documents as *different for every occurrence*. Matching on it would break dedupe
  for recurring meetings.
- `objectUrl` stays null. Events are addressed by `id` + `calendarId`, the same as Google.

## Trust rules, and three places Outlook can't behave like Google

1. **Outlook can't delete or edit a meeting quietly.** Graph documents that deleting a
   meeting from the organizer's calendar emails a cancellation to the attendees.
   PATCH sends updates too. There's no `sendUpdates: "none"`. So, for an Outlook event
   where the user **is the organizer and it has guests**, the delete and edit confirms
   say *"Outlook will email your N guests. This can't be turned off."* The "notify
   guests" toggle is replaced by that statement, and it's logged as "notified". Each
   one is confirmed on its own, as now, and never batched.
2. **Undo can't put an Outlook event back exactly as it was.** Graph has no undelete
   for events. Undo recreates the event, the same as Google's `restoreEvent`: title,
   time, zone, location, body and recurrence pattern all come back. What doesn't:
   - It's a new event, so it gets a new id and a new UID.
   - A Teams meeting gets a **new join link**.
   - Exceptions to a series (single occurrences that had been moved) are lost.
   - Graph **always emails invitations** when it creates an event with attendees.
   See decision A.
3. **Dedupe across Google and Outlook.** Matching on UID works when the UID survives.
   Microsoft's Q&A forum reports that Outlook doesn't always keep the UID from a
   Google-sent invite. When that happens, the existing UID-only rule shows the meeting
   twice. See decision B.

## Decisions I need from you

**A. Undo for a deleted Outlook meeting that had guests.**
- (1) Recommended: restore it with the guests. They get a fresh invitation, which is
  the honest counterpart to the cancellation they already received, and the undo
  confirm says so first.
- (2) Restore it without guests. It's quiet, but it isn't the meeting it was.
- (3) Don't offer undo for those events.

**B. Cross-source dedupe.**
- Recommended: keep UID matching. Then, **only between different sources**, also treat
  two events as the same meeting when they have the same title, start and end **and**
  share at least one attendee email.
- The attendee requirement keeps a generic "Lunch" on two personal calendars from
  collapsing into one. That's the bug the current `dedupeKeys` comment describes.
- Same-source behaviour doesn't change. The brief asked for plain title + start + end;
  I think that brings the old bug back.

**C. Deleting a meeting where the user is a guest, not the organizer.** Graph removes
it from their calendar. I'll leave the existing behaviour alone and label it "Removes
it from your calendar; doesn't decline." I'm not adding a decline flow now.

## Risks and things only a live account can confirm

- **Disconnect can't revoke at Microsoft.** The identity platform has no per-app
  token revocation endpoint. `revokeSignInSessions` signs the user out of *every* app
  on a work account, needs `User.RevokeSessions.All`, and doesn't support personal
  accounts. So disconnect deletes our tokens and clears the caches, leaves Google
  untouched, and links to account.live.com/consent/Manage (personal) or
  myapps.microsoft.com (work) so the user can remove the grant.
- **Work and school accounts:** many tenants block user consent for unverified
  multi-tenant apps. Plan for **publisher verification**, which is free and needs a
  Microsoft Partner (CPP) account and a verified domain, or for admin consent per
  tenant. Personal accounts aren't affected.
- To check with live accounts:
  - All-day dates under Graph's UTC default.
  - That `uid` is populated on v1.0 for personal and work accounts. If it isn't, I fall
    back to `iCalUId` with the start time in the key.
  - What attendee-side DELETE actually does.
  - How Teams links appear on personal (Skype/consumer) accounts.
  - Refresh-token rotation across two concurrent serverless instances. Microsoft keeps
    old refresh tokens valid, so the risk is low.

## Tests (all Graph calls mocked, no network)

- Mapping cases: timed, all-day, multi-day all-day, a recurring instance (series id),
  a non-UTC zone normalised to `Z`, cancelled events dropped, the Teams link, an
  untitled event, a read-only calendar, and the attendee cap.
- Merge: three-way merge and order; UID dedupe Google↔Outlook; the decision-B fallback
  (merges with a shared attendee, doesn't merge without one, never within one source);
  writable beats richer; keys stay stable.
- Isolation: Microsoft auth failure → `microsoft: "auth_expired"` while Google and
  Apple events still return; a Microsoft timeout → `"error"`, the same.
- Scopes and auth: `hasScope`, `missingScopes`, `isMicrosoftAuthFailure` markers, the
  PKCE challenge, and the state cookie round trip.
