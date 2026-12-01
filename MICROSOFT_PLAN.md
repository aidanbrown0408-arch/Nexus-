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
- `supabase/migrations/005-microsoft-tokens.sql`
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

---

# Part 2: Outlook mail — plan

Status: **implemented** (approved 29 Nov 2026 with decisions A–E as
recommended). `npm test`: **219 pass** after the Gmail refactor (step 1,
before any Outlook code), **271 pass** at the end (52 new). Not yet tried
against a live Outlook account — see "Risks" below.

Differences from the plan as written:

- **Filters with two mailboxes:** the routes take `mailboxes: [...]` and
  return one preview per mailbox (`previews`), keeping the single
  `preview` field for one-mailbox callers. The card shows Gmail/Outlook
  checkboxes; each chosen mailbox gets its own rule, log row and undo.
- **How the Outlook preview finds candidates:** Outlook search for the
  rule's terms (older matches) *plus* the newest 250 messages (substring
  matches search misses), then the exact rule predicate decides. Body
  matching uses Outlook's preview text, so a word deep in a long body can
  be caught by the rule but missed by the preview.
- **Drafts are left out of Outlook threads** (Gmail threads include them).
  A half-written reply isn't part of the conversation the model drafts
  against.
- **Labels across mailboxes:** a label picked from the triage list belongs
  to one mailbox; the other mailbox gets a category (or label) of the same
  name.
- **The brief still needs a mailbox.** Gmail, Outlook or both; a user with
  only calendars gets "not connected", exactly as a Google-less user did.
  Chat works with any mailbox, or with a Google connection alone.
- **Fixed on the way:** the brief and chat said "calendar unavailable"
  whenever Google and iCloud failed, even if Outlook Calendar answered.
- Routes stay at `/api/gmail/*`, mailbox-neutral inside, as planned.

## What I found first

- **Nexus can't run without Google today.** The brief returns
  `not_connected` when there's no Google client (`lib/brief.ts:613`), and so
  does chat (`app/api/chat/route.ts:256`). Prep (`api/prep/generate`) only
  reads Gmail. A Microsoft-only user gets no brief and no assistant. "Gmail,
  Outlook, or both" means these three must work with any one mailbox, which
  is a bigger change than adding Outlook alongside.
- **Undo records don't say which mailbox.** `action_log.target` is a flat
  string map (`messageIds: "a,b,c"`, `draftId`, `labelId`, `filterId`), and
  every mail undo in `api/actions/[id]/undo` calls Gmail unconditionally.
- **Outlook message ids change when a message changes folder.** Archive is a
  folder move in Outlook, so an undo holding the pre-move id would 404.
  Every mail call must send `Prefer: IdType="ImmutableId"`. Without it,
  undo is broken by design.
- **Microsoft token code is calendar-only in two places.** `exchangeCode`
  and `refreshTokens` both send `MICROSOFT_SCOPES` (no mail). If left alone,
  enabling mail and then refreshing could silently narrow the token back
  to calendar. The connect state cookie (`nonce:verifier:userId`) also has
  no room to say "this time, ask for mail".
- **`graph.ts` retries a throttled call once, only if Retry-After ≤ 5 s.**
  Mail reads are heavier than calendar reads, so that needs real backoff.
- **Gmail bodies are plain text only.** `fetchThread` takes `text/plain`,
  falls back to tag-stripped HTML, and never exposes attachments or inline
  images. "Behave the same as Gmail" therefore means plain text, quoted
  reply stripped, no attachment list. See decision E.
- **No send call exists anywhere** (grep for `messages.send`, `drafts.send`,
  `sendMail`, `/send`). The brief email goes through Resend, not a mailbox.
  Gmail has never had a send scope. Outlook must keep it that way.
- `lib/drafts.ts` and `lib/triage.ts` already work only on `EmailThread` /
  `EmailSummary`, so they need almost no change. Memory facts cite email
  ids (`lib/memory.ts`), so ids must never collide across mailboxes.

## Architecture: `lib/mail/`

```
lib/mail/types.ts      MailProvider interface, MailRef, provider tags
lib/mail/gmail.ts      Gmail provider — wraps lib/gmail.ts + lib/filters.ts, no behavior change
lib/mail/outlook.ts    Outlook provider — Microsoft Graph
lib/mail/outlook-map.ts   pure: Graph message → EmailSummary / ThreadMessage (tested)
lib/mail/outlook-rules.ts pure: FilterCriteria → messageRule + KQL + match predicate (tested)
lib/mail/sources.ts    gatherMail(): merged inbox across connected mailboxes,
                       per-mailbox status, like lib/calendar-sources.ts does for events
lib/mail/registry.ts   getMailProvider(userId, provider) / connectedMailboxes(userId)
```

`MailProvider` (one per connected mailbox, built from that user's token):

| Method | Gmail (existing code) | Outlook (Graph) |
|---|---|---|
| `listRecent(limit)` / `listInbox(limit)` | `fetchRecentMessages` / `fetchInboxMessages` | `GET /me/mailFolders/inbox/messages?$select=…&$top=` (one call, no per-message gets) |
| `fetchThread(ref, {full})` | `fetchThread` | `GET /me/messages?$filter=conversationId eq '…'`, sorted in code |
| `createReplyDraft(thread, body)` | `createReplyDraft` | `POST /me/messages/{id}/createReply` with `comment` (draft only) |
| `deleteDraft(id)` | `deleteDraft` | `DELETE /me/messages/{draftId}` |
| `archive(refs)` / `unarchive(records)` | INBOX label off / on | move to `archive` / move back to the recorded folder |
| `tag(refs, name)` / `untag(refs, name)` | Gmail labels | Outlook categories |
| `trashMatching(criteria)` / `untrash(records)` | TRASH label | move to `deleteditems` / move back to the recorded folder |
| `previewFilter` / `createFilter` / `deleteFilter` / `listFilters` | Gmail filters | inbox `messageRules` |
| `ownAddress()` | `getProfile` | stored `account_email` (from `/me` at connect) |

**Ids.** Every `EmailSummary` gains `provider: "google" | "microsoft"`.
Gmail ids stay exactly as they are. Outlook ids are prefixed `ol:` +
immutable id, so the two can never collide and every id says where it
lives. Cached briefs, the action log, memory facts and the UI keep working
for Gmail-only users with no migration. See decision A.

**Accounts.** One Google and one Microsoft connection per user, which is
what the token tables allow today. The provider tag *is* the account, and
the action log also stores the account email for display. Several mailboxes
per provider is out of scope.

## Build order

1. **Pure refactor.** Add `lib/mail/types.ts` + `lib/mail/gmail.ts`, and
   switch every caller (`api/gmail/*`, `api/actions/[id]/undo`,
   `api/chat`, `api/prep/generate`, `lib/brief.ts`, `lib/chat-tools.ts`) to
   the interface. `lib/gmail.ts` and `lib/filters.ts` keep their exports.
   No Outlook code yet. **Run `npm test` and show 219 passing** before
   going further.
2. **Graph + connection.** Immutable ids, backoff, `$batch` helper,
   mail scopes and incremental consent, migration 006.
3. **Outlook provider** and its pure mappers.
4. **Merged views.** `gatherMail`, then the brief, chat (including
   Outlook-only and calendar-only users), triage, prep, the inbox route, and
   undo dispatched by `target.provider`.
5. **UI and docs.**
6. **Tests**, then **`npm test` again** with the result shown.

Route paths stay as they are (`/api/gmail/*`), so no client fetch changes
and no broken bookmarks. They become mailbox-neutral inside, dispatching
on the id. Renaming them to `/api/mail/*` can come later.

## Outlook mapping

- **Threads.** `threadId` ↔ `conversationId`. A thread is every message
  with that `conversationId` in any folder (Sent included, as in Gmail),
  oldest first. Sorting happens in code because Graph rejects some
  `$filter` + `$orderby` combinations on `conversationId`.
- **Bodies.** `Prefer: outlook.body-content-type="text"`, so Graph returns
  plain text and the existing quoted-reply stripping applies unchanged.
  `uniqueBody` (only the new part of a reply) is the model's input, the same
  job `stripQuotedReply` does on Gmail. The reading pane gets the full text.
- **Summary fields.** `from.emailAddress.{name,address}`, `subject`,
  `bodyPreview` (snippet), `receivedDateTime`, `isRead`, `conversationId`.
  `bulk` comes from `List-Unsubscribe` in `internetMessageHeaders` when
  Graph returns it on the list call, with `inferenceClassification ===
  "other"` as a second signal. Both are passed to triage as evidence, the
  same as Gmail's `bulk` today.
- **"From me."** `account_email` stored at connect. Aliases aren't detected
  on either provider, the same as today.
- **Archive** = move to the well-known `archive` folder. If an account has
  none, it's created once, named "Archive". **Unarchive** = move each
  message back to the folder id recorded when it was archived (Inbox, for
  triage).
- **Labels ↔ categories.** Graph replaces a message's whole `categories`
  list on PATCH, so tag/untag read the current list and add or remove only
  ours. Undo removes only the category Nexus added. A new name is added to
  the master category list so it shows in Outlook's UI.
- **Trash ↔ Deleted Items.** A move to `deleteditems`, never
  `permanentDelete` (that call won't exist in the provider). Untrash moves
  each message back to its recorded folder. Outlook may empty Deleted
  Items on its own schedule, so the Outlook copy says "Deleted Items" and
  never promises Gmail's 30 days.
- **Drafts.** `createReply` on the newest message in the conversation not
  sent by the user, with our text as `comment`. Outlook keeps the quoted
  original and threading headers. The draft's `webLink` replaces the Gmail
  drafts URL. Undo `DELETE`s the draft, which in Outlook moves it to
  Deleted Items rather than purging it. **No send:** the provider has no
  `/send`, `/reply`, `/replyAll`, `/forward` or `sendMail` call, there is no
  `Mail.Send` scope, and a test asserts that no request URL ends in any of
  those segments.
- **Filters ↔ inbox rules** (`/me/mailFolders/inbox/messageRules`):

  | `FilterCriteria` | Outlook rule |
  |---|---|
  | `from` | `conditions.senderContains` |
  | `to` | `conditions.recipientContains` |
  | `subject` | `conditions.subjectContains` |
  | `hasAttachment` | `conditions.hasAttachments` |
  | `query`: plain words or quoted phrases | `conditions.bodyOrSubjectContains` |
  | `query`: `list:`, `category:`, `older_than:`, `newer_than:`, `label:`, `is:`, other operators | **not supported** → reported (decision B) |
  | `negatedQuery`: plain words / `from:x` | `exceptions.bodyOrSubjectContains` / `exceptions.senderContains` |
  | action | `moveToFolder: deleteditems` (the counterpart of TRASH), never `permanentDelete` |

  `criteriaAreUsable` applies unchanged, so Outlook has the same "must name a
  sender, recipient or subject" guard.
- **Search, kept in one place** (`outlook-rules.ts`). One function turns
  criteria into two things: a KQL `$search` that fetches candidates, and an
  exact **match predicate** that applies the rule's own substring
  semantics. KQL is word-based while rules match substrings, so the KQL
  alone would preview different mail than the rule catches. The preview
  and the backlog sweep both run candidates through the predicate. The
  preview therefore shows exactly what the rule will act on, which is the
  guarantee `criteriaToQuery` gives on Gmail. Graph gives no total count
  for `$search`, so the preview says "at least N" when there were more
  candidates than it scanned.

## Scopes and consent

Added to `lib/microsoft.ts` as a separate, commented `MICROSOFT_MAIL_SCOPES`:

- `Mail.ReadWrite`: read mail, create reply drafts, move messages
  (archive, Deleted Items, restore) and set categories. `Mail.Read` can't
  create drafts or move anything. There's no narrower "drafts only" or
  "move only" delegated scope.
- `MailboxSettings.ReadWrite`: create, list and delete inbox rules
  (`messageRules` requires it) and add master categories. `.Read` can't
  write rules.

Not requested: `Mail.Send`, `Mail.ReadWrite.Shared`, any application
permission.

Incremental: `/api/microsoft/connect?mail=1` asks for calendar + mail
scopes. The state cookie gains a fourth field naming the scope set, so the
callback redeems the code for the same set. `refreshTokens` requests the
user's own set (calendar, or calendar + mail) instead of the constant.
That way enabling mail can't be undone by a refresh, and calendar-only
users never see a mail consent screen. Mail is used only when
`Mail.ReadWrite` is in the granted scope **and** `mail_enabled` is on.

**Migration 006** (`006-microsoft-mail.sql`): `alter table
microsoft_tokens add column mail_enabled boolean not null default false`.
Turning mail off stops all mail reads and writes at once. The grant
itself can only be removed on Microsoft's side, and the UI links there,
the same as disconnect. (The billing plan's future migration moves to 007.)

## Trust rules

- **Approval, logging, undo.** Every Outlook write goes through the same
  routes and gates as Gmail and calls `logAction`. `target` gains
  `provider` (absent = Google, so old rows still undo correctly) and, for
  archive and trash, `restore`: a JSON string of `[{id, folderId}]`, which
  keeps `target` a flat string map with no schema change. Undo dispatches
  on `target.provider` and never falls through to Gmail.
- **Mixed batches.** A chat `archive_messages` call with ids from both
  mailboxes is split into one logged action per mailbox, so each undo goes
  to the right place. Sweeps and rule creation stay single, separately
  approved actions, as on Gmail.
- **Throttling.** `graphRequest` gets up to three attempts on
  429/503/504. It honours `Retry-After` up to 10 s, otherwise backs off
  exponentially with jitter, and past that throws a `throttled` error that
  `gatherMail` reports as "Outlook mail unavailable". Writes use `$batch`
  in groups of 20, one batch at a time.
- **Caching.** `cacheKeys.outlookMail(userId)` with the same 15 s inbox TTL
  as Gmail. `invalidateUserData` clears it, so Nexus's own writes show
  immediately.
- **Isolation.** `gatherMail` returns
  `{ messages, google: SourceStatus, microsoft: SourceStatus }` with
  `Promise.allSettled` and a timeout per mailbox. An expired Microsoft
  token, throttling or an outage gives `microsoft: "auth_expired" |
  "error"` while Gmail mail still flows, and the reverse. The brief's
  existing `mailUnavailable` becomes per-mailbox wording ("Outlook mail
  wasn't available this morning").

## Merged views

- **Gmail-only user:** identical requests, identical prompt text, no
  "Gmail" labels anywhere. A test pins this.
- **Both connected:** inbox, brief, triage, chat and prep read one merged,
  newest-first list. Each mailbox gets a floor (10 of the brief's 40), so a
  busy Gmail can't push Outlook out entirely. Items carry a small
  "Gmail" / "Outlook" tag in the UI. The model is told which mailbox each
  email is in only when there are two, so "reply to the Outlook one" works.
- **Outlook-only, and calendar-only:** the brief, chat and prep run on
  whatever is connected. "Not connected" means *nothing* is connected.
- The VIP rule, triage's bias toward keeping, and the
  draft-never-sends rule apply to both mailboxes unchanged.

## UI

- Calendar/settings footer: "Microsoft connected · you@outlook.com ·
  **Mail: off — Turn on**", which sends the user through
  `/api/microsoft/connect?mail=1`. When on: "Mail: on · Turn off".
- Inbox card: a mailbox tag per row when two are connected. "Open in
  Gmail" becomes "Open in Outlook" (`webLink`) for Outlook rows.
- Filters: with both connected, the form asks which mailbox (decision C).
  The Outlook preview lists any criteria Outlook can't express.
- Copy that says "Gmail" generically becomes "your inbox".

## Tests (Graph mocked via `globalThis.fetch`, no network)

- **Refactor step:** the existing 219 pass, plus a Gmail-provider
  contract test showing the wrapper calls exactly the old functions.
- **Mapping:** Graph message → `EmailSummary` (`ol:` prefix, `bulk`, unread,
  no subject, missing sender); thread assembly by `conversationId` across
  folders and out of order; `uniqueBody` vs full body.
- **Rules:** criteria → messageRule for each field; unsupported operators
  reported, not dropped silently; exceptions; `criteriaAreUsable` still
  enforced; KQL + predicate agree with the rule on a fixture mailbox.
- **Search translation:** quoting, phrases, special characters.
- **Archive / trash / undo:** original folder recorded and restored,
  including a message archived from a folder other than Inbox; categories
  added and removed without touching the user's own.
- **Drafts:** `createReply` + `comment`; undo deletes the draft; **no
  request URL ever ends in `/send`, `/reply`, `/replyAll`, `/forward` or
  `/sendMail`**, checked across every provider method.
- **Throttling:** 429 with Retry-After, 429 without it, then giving up as
  `throttled`.
- **Merged:** Gmail + Outlook in the brief input and triage with correct
  tags, no id collisions, the per-mailbox floor; Outlook failing while
  Gmail succeeds, and the reverse; a Gmail-only snapshot unchanged.
- **Scopes:** mail scopes only on `?mail=1`; the state cookie round trip
  with the scope set; refresh keeps mail scopes; `hasScope` on mail.

## Docs

- `SETUP.md`: add delegated `Mail.ReadWrite` and
  `MailboxSettings.ReadWrite` under the Entra app's API permissions, plus
  migration 006.
- `README.md`: Outlook mail in the feature list.
- Privacy page: what Nexus reads from Outlook (inbox metadata and the
  threads you open or ask about), what it stores (brief summaries, action
  log entries with message ids and folder ids, memory facts that cite a
  message), that it never sends mail, and that deleting your account
  deletes all of it.
- New `MICROSOFT_VERIFICATION.md`, mirroring `GOOGLE_VERIFICATION.md`: a
  Microsoft Partner Center (MPN) account, the publisher domain set to the
  Nexus domain with the `microsoft-identity-association.json` file,
  publisher verification for the blue badge, why work and school tenants
  may still need admin consent, and per-scope justifications.

## Decisions I need from you

**A. Ids.** Recommended: Gmail ids unchanged, Outlook ids prefixed `ol:`.
Prefixing both would be tidier but would orphan cached briefs, memory
citations and undo history for every current user.

**B. Filter criteria Outlook can't express** (`older_than:`, `list:`,
`category:` …). Dropping a narrowing condition makes a trash rule
*broader*.
- (1) Recommended: the Outlook preview is computed from exactly what the
  Outlook rule will do. It shows the broader set and names what was left
  out ("Outlook rules can't check age, so this catches older mail too").
  The user approves that or cancels.
- (2) Refuse to create the Outlook rule whenever anything is unsupported.

**C. Filters with both mailboxes connected.** Recommended: the user picks
Gmail, Outlook or both. "Both" creates two rules, each with its own
preview and its own log entry and undo.

**D. A mail on/off switch.** Recommended: migration 006 adds
`mail_enabled`, so mail can be turned off without disconnecting calendar.
The alternative (no migration: mail is on whenever the scope is granted)
means turning mail off requires disconnecting Microsoft entirely.

**E. Attachments and inline images.** Gmail shows neither today.
Recommended: match that now (plain text, no attachment list) and add an
attachment list to *both* mailboxes as its own change later. The
alternative is building it for both in this change.

## Risks, and what only a live account can confirm

- `internetMessageHeaders` on the list call: whether Graph returns it
  without a per-message GET. If not, `bulk` relies on Focused/Other alone.
- Whether a well-known `archive` folder exists on personal outlook.com
  accounts, and on work accounts with online archiving.
- How Microsoft scopes tokens on refresh after incremental consent. The
  plan requests the set explicitly so it doesn't matter, but it should be
  seen working.
- `createReply` + `comment` formatting in Outlook on the web, desktop and
  mobile, and that the draft threads correctly when replying to an
  external sender.
- How long Deleted Items keeps mail on personal vs work accounts.
- Rule creation on a work tenant where the admin restricts inbox rules or
  forwarding.
- Graph's throttling limits under a real triage of 30 + a 200-message
  sweep.
- Work and school tenants that block user consent to unverified apps for
  `Mail.ReadWrite`: publisher verification (or admin consent) is the fix.
