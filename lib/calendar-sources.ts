import {
  CALENDAR_EVENTS_SCOPE,
  CALENDAR_READONLY_SCOPE,
  getAuthorizedClientForUser,
  hasScope,
  isGoogleAuthFailure,
} from "./google";
import { fetchUpcomingEvents, GOOGLE_MAX_EVENTS } from "./calendar";
import { isPast } from "./calendar-window";
import {
  APPLE_MAX_EVENTS,
  AppleAuthError,
  fetchAppleEvents,
  getAppleCredentials,
} from "./apple";
import {
  CALENDARS_READWRITE_SCOPE,
  getMicrosoftClientForUser,
  hasScope as hasMicrosoftScope,
  isMicrosoftAuthFailure,
} from "./microsoft";
import { fetchOutlookEvents, MICROSOFT_MAX_EVENTS } from "./outlook";
import { GraphError } from "./graph";
import { mergeEvents, type EventSummary, type RawEvent } from "./events";
import { errorMessage } from "./supabase";
import { getProfile } from "./profile";
import { cached, cacheKeys } from "./ttl-cache";

// How long one fetch of a calendar is reused. The board, the reminders
// picker, the brief and the assistant all ask for the same week within
// a second or two of each other; this turns four Google + iCloud
// round-trips into one. Short, because a change made in Google Calendar
// itself should show up on the next refresh — Nexus's own writes clear
// it immediately (see logAction).
const CALENDAR_CACHE_MS = 30_000;

// One place that knows how many calendar services exist. Routes ask for
// "the user's events" and get a single merged list back, plus a per-source
// status so the UI can say *which* half is missing when one is.
//
// Every source is optional and independent: any combination of Google,
// Apple and Microsoft can be connected, each can fail on its own, and
// none failing should take the others' events down with it.

export type SourceStatus =
  | "ok"
  // No credentials stored for this service at all.
  | "not_connected"
  // Google or Microsoft: connected, but the grant lacks the Calendar scope.
  | "scope_missing"
  // Google or Microsoft: the grant itself is dead — revoked, or expired the way
  // a Testing-mode consent screen expires refresh tokens after a week.
  // Not "error": retrying never fixes it, reconnecting always does.
  | "auth_expired"
  // Apple only: the app-specific password was wrong or has been revoked.
  | "auth_failed"
  | "error";

export type GatheredEvents = {
  events: EventSummary[];
  google: SourceStatus;
  apple: SourceStatus;
  microsoft: SourceStatus;
  // Whether Google granted the *write* scope, not just the read one.
  // They're separate consents on the same screen, so an account can list
  // events perfectly and refuse every edit and delete. The card needs to
  // know up front: finding out by clicking Delete and getting a 403 is
  // how this reads as a broken button rather than a missing permission.
  googleCanWrite: boolean;
  // Same question for Microsoft: Calendars.ReadWrite granted, as opposed
  // to a tenant that only allowed the read half.
  microsoftCanWrite: boolean;
  // True when there were more events in the window than the limit
  // allowed. A truncated list looks exactly like a complete one, and a
  // calendar app that quietly hides your last three weeks is worse than
  // one that admits it's showing a slice.
  truncated: boolean;
};

// A week's worth fits comfortably in 50. Longer windows need more room,
// but not unbounded room — this is what one card renders and what one
// prompt carries.
function defaultLimitFor(days: number): number {
  if (days <= 7) return 50;
  if (days <= 30) return 150;
  return 300;
}

async function gatherGoogle(
  userId: string,
  days: number,
  timeZone: string | null
): Promise<{ events: RawEvent[]; status: SourceStatus; canWrite: boolean }> {
  try {
    const client = await getAuthorizedClientForUser(userId);
    if (!client) return { events: [], status: "not_connected", canWrite: false };

    // Calendar was added after Gmail, so an account connected earlier
    // holds a token that predates the scope. The API would answer with a
    // bare 403; naming it here lets the UI offer a reconnect.
    if (!hasScope(client.credentials.scope, CALENDAR_READONLY_SCOPE)) {
      return { events: [], status: "scope_missing", canWrite: false };
    }

    return {
      events: await fetchUpcomingEvents(client, days, timeZone),
      status: "ok",
      canWrite: hasScope(client.credentials.scope, CALENDAR_EVENTS_SCOPE),
    };
  } catch (err: unknown) {
    const code =
      typeof err === "object" && err && "code" in err
        ? (err as { code: number }).code
        : null;
    if (code === 403) {
      return { events: [], status: "scope_missing", canWrite: false };
    }
    if (isGoogleAuthFailure(err)) {
      return { events: [], status: "auth_expired", canWrite: false };
    }
    console.error("Google Calendar fetch failed", errorMessage(err));
    return { events: [], status: "error", canWrite: false };
  }
}

const APPLE_TIMEOUT_MS = 12_000;
// Graph is usually quick, but one slow tenant shouldn't hold the card
// and the brief hostage any more than iCloud is allowed to.
const MICROSOFT_TIMEOUT_MS = 12_000;

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

async function gatherApple(
  userId: string,
  days: number,
  timeZone: string | null
): Promise<{ events: RawEvent[]; status: SourceStatus }> {
  try {
    const credentials = await getAppleCredentials(userId);
    if (!credentials) return { events: [], status: "not_connected" };

    // iCloud's CalDAV server can stall for tens of seconds. Without a
    // ceiling, one slow iCloud call held up the whole calendar card and
    // the brief along with it — Google's events sat ready and unshown.
    // Past the ceiling, Apple is reported as unreachable for this load
    // and everything else renders.
    return {
      events: await withTimeout(
        fetchAppleEvents(credentials, days, timeZone),
        APPLE_TIMEOUT_MS,
        "iCloud Calendar timed out"
      ),
      status: "ok",
    };
  } catch (err: unknown) {
    // App-specific passwords don't expire, but users do revoke them —
    // and unlike OAuth there's no refresh to attempt, so this always
    // means "ask for a new one".
    if (err instanceof AppleAuthError) {
      return { events: [], status: "auth_failed" };
    }
    console.error("Apple Calendar fetch failed", errorMessage(err));
    return { events: [], status: "error" };
  }
}

async function gatherMicrosoft(
  userId: string,
  days: number,
  timeZone: string | null
): Promise<{ events: RawEvent[]; status: SourceStatus; canWrite: boolean }> {
  try {
    const client = await getMicrosoftClientForUser(userId);
    if (!client) return { events: [], status: "not_connected", canWrite: false };

    const canWrite = hasMicrosoftScope(client.scope, CALENDARS_READWRITE_SCOPE);
    if (!canWrite && !hasMicrosoftScope(client.scope, "Calendars.Read")) {
      return { events: [], status: "scope_missing", canWrite: false };
    }

    return {
      events: await withTimeout(
        fetchOutlookEvents(client, days, timeZone),
        MICROSOFT_TIMEOUT_MS,
        "Outlook Calendar timed out"
      ),
      status: "ok",
      canWrite,
    };
  } catch (err: unknown) {
    if (isMicrosoftAuthFailure(err)) {
      return { events: [], status: "auth_expired", canWrite: false };
    }
    // A 403 from Graph on a calendar read is a permission the tenant
    // didn't grant, not a dead token.
    if (err instanceof GraphError && err.status === 403) {
      return { events: [], status: "scope_missing", canWrite: false };
    }
    console.error("Outlook Calendar fetch failed", errorMessage(err));
    return { events: [], status: "error", canWrite: false };
  }
}

// Events across every connected calendar service, merged into one sorted
// list.
//
// Both sources now fetch from local midnight rather than from `now`, so
// that the calendar board can show what already happened today instead of
// announcing "nothing scheduled" at 6pm. Everything else that reads this
// — the brief, chat, prep — wants what's still ahead, so finished events
// are filtered back out here unless the caller asks for them.
export async function gatherEvents(
  userId: string,
  days: number,
  limit: number = defaultLimitFor(days),
  options: { includePast?: boolean; timeZone?: string | null } = {}
): Promise<GatheredEvents> {
  // Which midnight the window starts at depends on whose calendar this
  // is — see lib/calendar-window.ts for what went wrong when it didn't.
  // Callers that already hold the profile pass the zone in; the rest
  // pay one read for it rather than silently getting the host's.
  let timeZone = options.timeZone ?? null;
  if (!timeZone) {
    try {
      timeZone = (await getProfile(userId))?.timezone ?? null;
    } catch (err) {
      // A profile that can't be read is not a reason to show no
      // calendar. resolveTimezone falls back to the host.
      console.error("Calendar: timezone unavailable", errorMessage(err));
    }
  }

  // Sequential would mean waiting on a slow CalDAV round-trip before
  // Google even starts. Neither call depends on the other.
  // Only a good answer is kept: a failure or a missing connection is
  // asked again next time, so reconnecting shows up straight away.
  const keep = (result: { status: SourceStatus }) =>
    result.status === "ok" ? CALENDAR_CACHE_MS : 0;
  const zoneKey = timeZone ?? "";
  const [google, apple, microsoft] = await Promise.all([
    cached(`${cacheKeys.calendar(userId)}google:${days}:${zoneKey}`, keep, () =>
      gatherGoogle(userId, days, timeZone)
    ),
    cached(`${cacheKeys.calendar(userId)}apple:${days}:${zoneKey}`, keep, () =>
      gatherApple(userId, days, timeZone)
    ),
    cached(`${cacheKeys.calendar(userId)}microsoft:${days}:${zoneKey}`, keep, () =>
      gatherMicrosoft(userId, days, timeZone)
    ),
  ]);

  // Merged without a cap first, so the count is known before anything is
  // discarded. Merging straight to `limit` would make a truncated list
  // indistinguishable from a complete one.
  // Google, then Outlook, then iCloud: richest record first. An Outlook
  // copy carries guests and a Teams link that the iCloud copy of the
  // same meeting usually doesn't.
  const mergedAll = mergeEvents(
    [google.events, microsoft.events, apple.events],
    Number.MAX_SAFE_INTEGER
  );

  const merged = options.includePast
    ? mergedAll
    : mergedAll.filter((event) => !isPast(event));

  // Truncation can happen twice: here, and inside each source, which
  // clips its own fetch before the merge ever sees it. Checking only the
  // merge missed the worse case — one busy Google calendar with 400
  // events in 90 days returns exactly 250, the merge is under its limit,
  // and the card asserts a complete list with 150 events silently gone.
  const clippedUpstream =
    google.events.length >= GOOGLE_MAX_EVENTS ||
    apple.events.length >= APPLE_MAX_EVENTS ||
    microsoft.events.length >= MICROSOFT_MAX_EVENTS;

  return {
    // Google first on purpose: where the same meeting exists on both
    // services, its record carries the attendee count and Meet link the
    // iCloud copy usually lacks, and mergeEvents keeps the first one.
    events: merged.slice(0, limit),
    google: google.status,
    apple: apple.status,
    microsoft: microsoft.status,
    googleCanWrite: google.canWrite,
    microsoftCanWrite: microsoft.canWrite,
    truncated: merged.length > limit || clippedUpstream,
  };
}

// True when the user has no calendar service connected at all — the one
// case where a route should answer with an error rather than an empty
// list, because there's an action for the user to take.
export function noCalendarConnected(result: GatheredEvents): boolean {
  return (
    result.google === "not_connected" &&
    result.apple === "not_connected" &&
    result.microsoft === "not_connected"
  );
}
