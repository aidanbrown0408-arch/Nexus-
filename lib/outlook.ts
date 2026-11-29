import type { RawEvent } from "./events";
import { calendarWindow } from "./calendar-window";
import {
  instantToZonedWallClock,
  isValidTimezone,
  zonedParts,
  zonedWallClockToInstant,
} from "./clock";
import { GraphError, graphPaged, graphRequest, PREFER_UTC, type GraphAuth } from "./graph";
import { toGraphRecurrence, type GraphRecurrence, type Recurrence } from "./recurrence";
import { allDayEnd, type WritableCalendar, type WrittenEvent } from "./calendar-write";

// Outlook Calendar, via Microsoft Graph.
//
// The third calendar source, written to the same contract as the other
// two: everything that comes out of here is a RawEvent, so the Calendar
// card, the brief and chat never learn a third service exists.
//
// The one place Outlook genuinely differs is who finds out. Google lets
// Nexus change or delete a meeting with `sendUpdates: "none"`; Graph has
// no such switch. Deleting a meeting from the organizer's calendar emails
// every guest a cancellation, and changing it emails an update. So:
//
//   - Events where that's true carry `guestsAlwaysNotified`, and the
//     confirm dialogs say "Outlook will email your guests" instead of
//     offering a quiet option that wouldn't be honoured.
//   - Restoring a deleted meeting with guests re-sends their invitations
//     (Graph always invites on create). The undo confirm says so first.
//   - Nothing here batches. One event, one call, one confirmation.

export const MICROSOFT_MAX_EVENTS = 250;
// Matches Google and Apple: enough to know who a meeting is with.
const MAX_ATTENDEES = 20;
// Attendees on a create or restore. Graph's own cap is 500.
const MAX_WRITE_ATTENDEES = 50;
// How many recurring series we look up the series UID for, per load.
const MAX_SERIES_LOOKUPS = 60;
// Action-log rows are JSON in a text column; an event body can be a
// full HTML email. Past this, the body is left out of the snapshot.
const MAX_SNAPSHOT_BODY = 50_000;

// --- Graph shapes (only what Nexus reads) --------------------------------

export type GraphDateTime = { dateTime?: string; timeZone?: string };

export type GraphAttendee = {
  emailAddress?: { address?: string | null; name?: string | null } | null;
  type?: string | null;
};

export type GraphEvent = {
  id?: string;
  subject?: string | null;
  start?: GraphDateTime | null;
  end?: GraphDateTime | null;
  isAllDay?: boolean;
  isCancelled?: boolean;
  isOrganizer?: boolean;
  isOnlineMeeting?: boolean;
  onlineMeetingProvider?: string | null;
  location?: { displayName?: string | null } | null;
  attendees?: GraphAttendee[] | null;
  onlineMeeting?: { joinUrl?: string | null } | null;
  onlineMeetingUrl?: string | null;
  seriesMasterId?: string | null;
  type?: string | null;
  iCalUId?: string | null;
  webLink?: string | null;
  body?: { contentType?: string; content?: string } | null;
  recurrence?: GraphRecurrence | null;
  originalStartTimeZone?: string | null;
  showAs?: string | null;
  sensitivity?: string | null;
  importance?: string | null;
  isReminderOn?: boolean;
  reminderMinutesBeforeStart?: number;
  categories?: string[] | null;
  responseRequested?: boolean;
  allowNewTimeProposals?: boolean;
};

export type GraphCalendar = {
  id?: string;
  name?: string | null;
  canEdit?: boolean;
  isDefaultCalendar?: boolean;
};

export type OutlookCalendarRef = { id: string; name: string | null; canEdit: boolean };

const EVENT_LIST_FIELDS = [
  "id",
  "subject",
  "start",
  "end",
  "isAllDay",
  "isCancelled",
  "isOrganizer",
  "location",
  "attendees",
  "onlineMeeting",
  "onlineMeetingUrl",
  "seriesMasterId",
  "type",
  "iCalUId",
].join(",");

// --- times ---------------------------------------------------------------

// Graph names zones the Windows way ("Eastern Standard Time") unless told
// otherwise. Nexus always asks for UTC (PREFER_UTC), so this table is a
// fallback for the handful of zones that matter most if a response ever
// ignores that, not a full mapping.
const WINDOWS_ZONES: Record<string, string> = {
  "Eastern Standard Time": "America/New_York",
  "Central Standard Time": "America/Chicago",
  "Mountain Standard Time": "America/Denver",
  "US Mountain Standard Time": "America/Phoenix",
  "Pacific Standard Time": "America/Los_Angeles",
  "Alaskan Standard Time": "America/Anchorage",
  "Hawaiian Standard Time": "Pacific/Honolulu",
  "GMT Standard Time": "Europe/London",
  "W. Europe Standard Time": "Europe/Berlin",
  "Romance Standard Time": "Europe/Paris",
  "Central Europe Standard Time": "Europe/Budapest",
  "India Standard Time": "Asia/Kolkata",
  "China Standard Time": "Asia/Shanghai",
  "Tokyo Standard Time": "Asia/Tokyo",
  "AUS Eastern Standard Time": "Australia/Sydney",
  "Singapore Standard Time": "Asia/Singapore",
};

function isUtcName(zone: string | undefined | null): boolean {
  if (!zone) return true;
  const z = zone.trim().toLowerCase();
  return z === "utc" || z === "etc/utc" || z === "coordinated universal time" || z === "gmt" || z === "z";
}

// Graph's dateTime is "2026-12-01T14:00:00.0000000" — seven fractional
// digits, no offset. Trim to milliseconds so Date can read it.
function trimFraction(value: string): string {
  return value.trim().replace(/(\.\d{3})\d*$/, "$1").replace(/Z$/i, "");
}

/**
 * A timed Graph dateTime as an ISO instant in UTC ("…Z") — the same
 * convention the Apple side produces. Google's own strings carry an
 * offset instead; everything downstream parses both identically.
 * Returns "" when the value can't be read.
 */
export function graphTimeToIso(value: GraphDateTime | null | undefined): string {
  if (!value?.dateTime) return "";
  const wall = trimFraction(value.dateTime);
  let date: Date;
  if (isUtcName(value.timeZone)) {
    date = new Date(`${wall}Z`);
  } else {
    const zone = WINDOWS_ZONES[value.timeZone as string] ?? (value.timeZone as string);
    date = isValidTimezone(zone) ? zonedWallClockToInstant(wall, zone) : new Date(`${wall}Z`);
  }
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

/**
 * An all-day Graph dateTime as a bare YYYY-MM-DD, the shape Google and
 * Apple use for all-day events.
 *
 * Graph documents all-day events as midnight-to-midnight in one zone.
 * With PREFER_UTC that should come back as T00:00:00 UTC, but a response
 * that converted the event's own midnight to UTC would land on the wrong
 * side of the date line — midnight in Tokyo is 15:00 the previous day in
 * UTC. Rounding to the nearest midnight undoes that for any offset up to
 * ±12h, and is a no-op for the expected case.
 */
export function graphAllDayDate(value: GraphDateTime | null | undefined): string {
  if (!value?.dateTime) return "";
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})/.exec(value.dateTime.trim());
  if (!match) return "";
  const [, y, m, d, h] = match;
  const date = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
  if (Number(h) >= 12) date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

// --- mapping -------------------------------------------------------------

function attendeeEmails(event: GraphEvent): string[] {
  return (event.attendees ?? [])
    .map((a) => a?.emailAddress?.address?.trim() ?? "")
    .filter((email) => email.includes("@"));
}

function joinLink(event: GraphEvent): string | null {
  const url = event.onlineMeeting?.joinUrl ?? event.onlineMeetingUrl ?? null;
  return url && /^https:\/\//i.test(url) ? url : null;
}

/**
 * One Graph event (a calendarView instance) as a RawEvent. Null for
 * anything that shouldn't be on the calendar — cancelled, no id, no
 * readable start.
 *
 * `seriesUids` maps a series master's id to its iCalUId. Graph's
 * iCalUId is documented as *different for every occurrence* of a
 * recurring series, while Google's iCalUID and iCloud's UID name the
 * series — so an occurrence's own iCalUId can never match the same
 * meeting on another service. The master's can. When the master wasn't
 * looked up, the occurrence's own iCalUId is used: still unique and
 * stable for that occurrence, just not cross-service.
 *
 * Exported for testing: this is the part of the Outlook path that can be
 * exercised without a live Microsoft account.
 */
export function graphEventToRawEvent(
  event: GraphEvent,
  calendar: OutlookCalendarRef,
  seriesUids: Map<string, string> = new Map()
): RawEvent | null {
  if (!event.id || event.isCancelled) return null;

  const allDay = event.isAllDay === true;
  const start = allDay ? graphAllDayDate(event.start) : graphTimeToIso(event.start);
  if (!start) return null;
  let end = allDay ? graphAllDayDate(event.end) : graphTimeToIso(event.end);
  if (!end) end = start;

  const emails = attendeeEmails(event);
  const seriesUid = event.seriesMasterId ? seriesUids.get(event.seriesMasterId) : undefined;

  return {
    id: event.id,
    summary: event.subject?.trim() || "(no title)",
    start,
    end,
    allDay,
    location: event.location?.displayName?.trim() || null,
    attendeeCount: emails.length,
    hangoutLink: joinLink(event),
    source: "microsoft",
    calendarName: calendar.name,
    calendarId: calendar.id,
    canWrite: calendar.canEdit,
    // Graph events are addressed by id (+ calendar), like Google's.
    objectUrl: null,
    recurringEventId: event.seriesMasterId ?? null,
    uid: seriesUid ?? event.iCalUId ?? null,
    attendees: emails.slice(0, MAX_ATTENDEES),
    guestsAlwaysNotified: event.isOrganizer === true && emails.length > 0,
  };
}

// --- reading -------------------------------------------------------------

async function listCalendars(client: GraphAuth): Promise<GraphCalendar[]> {
  const { items } = await graphPaged<GraphCalendar>(
    client,
    "/me/calendars",
    { query: { $select: "id,name,canEdit,isDefaultCalendar", $top: 100 } },
    200
  );
  return items.filter((c) => c.id);
}

// The series UID for each recurring master, in $batch calls of 20 (Graph's
// limit). Best effort: a failure here costs cross-service dedupe for those
// occurrences, never the events themselves.
async function lookupSeriesUids(client: GraphAuth, masterIds: string[]): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const ids = masterIds.slice(0, MAX_SERIES_LOOKUPS);
  for (let i = 0; i < ids.length; i += 20) {
    const chunk = ids.slice(i, i + 20);
    try {
      const res = await graphRequest<{
        responses?: { id?: string; status?: number; body?: { iCalUId?: string } }[];
      }>(client, "POST", "/$batch", {
        body: {
          requests: chunk.map((id, n) => ({
            id: String(n),
            method: "GET",
            url: `/me/events/${encodeURIComponent(id)}?$select=iCalUId`,
          })),
        },
      });
      for (const r of res?.responses ?? []) {
        const id = chunk[Number(r.id)];
        if (id && r.status === 200 && r.body?.iCalUId) found.set(id, r.body.iCalUId);
      }
    } catch (err) {
      console.error(
        "Outlook series lookup failed",
        err instanceof Error ? err.message : err
      );
    }
  }
  return found;
}

/**
 * Events from midnight today (in the user's zone) through `days` ahead,
 * across every Outlook calendar, recurring series expanded into
 * instances. Same window and same contract as fetchUpcomingEvents and
 * fetchAppleEvents. One unreadable calendar doesn't sink the rest; every
 * calendar failing throws, so a dead token surfaces as such rather than
 * as an empty-but-"ok" calendar.
 */
export async function fetchOutlookEvents(
  client: GraphAuth,
  days: number,
  timeZone?: string | null
): Promise<RawEvent[]> {
  const { start, end } = calendarWindow(days, timeZone);
  const calendars = await listCalendars(client);

  const results = await Promise.allSettled(
    calendars.map((calendar) =>
      graphPaged<GraphEvent>(
        client,
        `/me/calendars/${encodeURIComponent(calendar.id as string)}/calendarView`,
        {
          query: {
            startDateTime: start.toISOString(),
            endDateTime: end.toISOString(),
            $select: EVENT_LIST_FIELDS,
            $orderby: "start/dateTime",
            $top: 100,
          },
          headers: { Prefer: PREFER_UTC },
        },
        MICROSOFT_MAX_EVENTS
      )
    )
  );

  const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
  if (calendars.length && rejected.length === calendars.length) {
    throw rejected[0].reason;
  }

  const raw: { event: GraphEvent; calendar: OutlookCalendarRef }[] = [];
  results.forEach((result, i) => {
    const c = calendars[i];
    if (result.status === "rejected") {
      console.error(
        "Outlook calendar fetch failed",
        result.reason instanceof Error ? result.reason.message : result.reason
      );
      return;
    }
    const ref: OutlookCalendarRef = {
      id: c.id as string,
      name: c.name ?? null,
      canEdit: c.canEdit === true,
    };
    for (const event of result.value.items) raw.push({ event, calendar: ref });
  });

  const masterIds = Array.from(
    new Set(raw.map((r) => r.event.seriesMasterId).filter((id): id is string => Boolean(id)))
  );
  const seriesUids = masterIds.length ? await lookupSeriesUids(client, masterIds) : new Map();

  const events = raw
    .map(({ event, calendar }) => graphEventToRawEvent(event, calendar, seriesUids))
    .filter((e): e is RawEvent => e !== null);

  events.sort((a, b) => new Date(a.start).getTime() - new Date(b.start).getTime());
  return events.slice(0, MICROSOFT_MAX_EVENTS);
}

/** Calendars the account can put an event on, default first. */
export async function listWritableOutlookCalendars(client: GraphAuth): Promise<WritableCalendar[]> {
  return (await listCalendars(client))
    .filter((c) => c.canEdit === true)
    .map((c) => ({
      id: c.id as string,
      name: c.name ?? "(unnamed)",
      source: "microsoft" as const,
      primary: c.isDefaultCalendar === true,
    }))
    .sort((a, b) => {
      if (a.primary !== b.primary) return a.primary ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
}

// --- writing -------------------------------------------------------------

function eventPath(calendarId: string, eventId: string): string {
  return `/me/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`;
}

/**
 * A caller's time (ISO instant, or YYYY-MM-DD for all-day) in Graph's
 * { dateTime, timeZone } form. One-off timed events go in UTC — an
 * instant needs no zone. All-day events and anything recurring go in the
 * user's own zone, because there the zone changes the meaning: an
 * all-day event is midnight-to-midnight *somewhere*, and a 9am weekly
 * standup authored in UTC would drift to 8am or 10am across a DST change.
 */
export function toGraphDateTime(
  value: string,
  allDay: boolean,
  zone: string | null
): { dateTime: string; timeZone: string } {
  if (allDay) {
    return { dateTime: `${value.slice(0, 10)}T00:00:00`, timeZone: zone ?? "UTC" };
  }
  const date = new Date(value);
  if (zone) return { dateTime: instantToZonedWallClock(date, zone), timeZone: zone };
  return { dateTime: date.toISOString().slice(0, 19), timeZone: "UTC" };
}

function usableZone(timeZone: string | null | undefined): string | null {
  return timeZone && isValidTimezone(timeZone) ? timeZone : null;
}

function writtenFrom(
  res: GraphEvent | null,
  calendarId: string,
  fallback: { summary: string; start: string; end: string }
): WrittenEvent {
  const allDay = res?.isAllDay === true;
  return {
    id: res?.id ?? "",
    calendarId,
    summary: res?.subject ?? fallback.summary,
    start: (allDay ? graphAllDayDate(res?.start) : graphTimeToIso(res?.start)) || fallback.start,
    end: (allDay ? graphAllDayDate(res?.end) : graphTimeToIso(res?.end)) || fallback.end,
    htmlLink: res?.webLink ?? null,
  };
}

export type NewOutlookEvent = {
  calendarId: string;
  summary: string;
  start: string;
  end: string;
  allDay: boolean;
  location?: string;
  description?: string;
  attendees?: string[];
  recurrence?: Recurrence;
  // The user's IANA zone, for all-day and recurring events.
  timeZone?: string | null;
};

// Callers give an all-day event's end as its last day (inclusive), the
// same as for Google and iCloud. Graph wants the next midnight.
function graphEnd(start: string, end: string, allDay: boolean, zone: string | null) {
  return allDay ? toGraphDateTime(allDayEnd(start, end).date, true, zone) : toGraphDateTime(end, false, zone);
}

export async function createOutlookEvent(
  client: GraphAuth,
  event: NewOutlookEvent
): Promise<WrittenEvent> {
  const tz = usableZone(event.timeZone);
  const zoned = event.allDay || Boolean(event.recurrence) ? tz : null;

  const attendees = (event.attendees ?? [])
    .map((email) => email.trim())
    .filter((email) => email.includes("@"))
    .slice(0, MAX_WRITE_ATTENDEES);

  const startDay = event.allDay
    ? event.start.slice(0, 10)
    : zonedParts(new Date(event.start), zoned ?? "UTC").day;

  // Graph sends invitations the moment an event with attendees is
  // created — the same thing createEvent does on Google when there are
  // guests, which is why the create route only lets guests through when
  // the user named them.
  const res = await graphRequest<GraphEvent>(
    client,
    "POST",
    `/me/calendars/${encodeURIComponent(event.calendarId)}/events`,
    {
      headers: { Prefer: PREFER_UTC },
      body: {
        subject: event.summary,
        body: event.description ? { contentType: "text", content: event.description } : undefined,
        start: toGraphDateTime(event.start, event.allDay, zoned),
        end: graphEnd(event.start, event.end, event.allDay, zoned),
        isAllDay: event.allDay,
        location: event.location ? { displayName: event.location } : undefined,
        attendees: attendees.length
          ? attendees.map((address) => ({ emailAddress: { address }, type: "required" }))
          : undefined,
        recurrence: event.recurrence
          ? toGraphRecurrence(event.recurrence, startDay, zoned)
          : undefined,
      },
    }
  );

  return writtenFrom(res, event.calendarId, event);
}

export type OutlookEventEdit = {
  summary: string;
  start: string;
  end: string;
  allDay: boolean;
  location?: string;
  description?: string;
  timeZone?: string | null;
};

/**
 * Change an event's own fields. Like updateEvent on Google, it never
 * touches the guest list or the recurrence rule. Unlike Google, Outlook
 * emails the guests an update whenever the organizer changes a meeting;
 * the edit dialog says so for events where that's the case.
 *
 * The body of a Teams meeting carries the join details as a blob Graph
 * asks clients to preserve. Replacing it would leave the meeting
 * without its link, so a description edit is skipped on online meetings
 * and the caller is told (`bodySkipped`).
 */
export async function updateOutlookEvent(
  client: GraphAuth,
  calendarId: string,
  eventId: string,
  edit: OutlookEventEdit
): Promise<WrittenEvent & { bodySkipped: boolean }> {
  const tz = usableZone(edit.timeZone);
  const current = await graphRequest<GraphEvent>(client, "GET", eventPath(calendarId, eventId), {
    query: { $select: "isOnlineMeeting,type" },
  });
  const bodySkipped = Boolean(edit.description) && current?.isOnlineMeeting === true;
  const zoned = edit.allDay || current?.type === "seriesMaster" ? tz : null;

  const res = await graphRequest<GraphEvent>(client, "PATCH", eventPath(calendarId, eventId), {
    headers: { Prefer: PREFER_UTC },
    body: {
      subject: edit.summary,
      start: toGraphDateTime(edit.start, edit.allDay, zoned),
      end: graphEnd(edit.start, edit.end, edit.allDay, zoned),
      isAllDay: edit.allDay,
      // Left out when not given, so an edit that didn't touch them leaves
      // them alone — same as the Google patch.
      location: edit.location ? { displayName: edit.location } : undefined,
      body:
        edit.description && !bodySkipped
          ? { contentType: "text", content: edit.description }
          : undefined,
    },
  });

  return { ...writtenFrom(res, calendarId, edit), id: res?.id ?? eventId, bodySkipped };
}

// Everything needed to put a deleted Outlook event back, kept as close
// to Graph's own representation as possible so the restore replays it
// rather than reinterpreting it. Times are stored in the event's own
// zone (not UTC), and the recurrence pattern verbatim, so a restored
// weekly series lands on the same wall-clock time after DST it did
// before.
export type OutlookEventSnapshot = {
  provider: "microsoft";
  calendarId: string;
  eventId: string;
  summary: string;
  start: GraphDateTime;
  end: GraphDateTime;
  allDay: boolean;
  location: string | null;
  body: { contentType: string; content: string } | null;
  // Left out because it was too large to keep, or because it's a Teams
  // meeting whose body is mostly the old join link. Shown in the undo.
  bodyDropped: boolean;
  attendees: { address: string; name: string | null; type: string }[];
  recurrence: GraphRecurrence | null;
  isOnlineMeeting: boolean;
  onlineMeetingProvider: string | null;
  isOrganizer: boolean;
  showAs: string | null;
  sensitivity: string | null;
  importance: string | null;
  isReminderOn: boolean | null;
  reminderMinutesBeforeStart: number | null;
  categories: string[];
  responseRequested: boolean | null;
  allowNewTimeProposals: boolean | null;
};

const SNAPSHOT_FIELDS = [
  "subject",
  "body",
  "start",
  "end",
  "isAllDay",
  "location",
  "attendees",
  "recurrence",
  "type",
  "isOnlineMeeting",
  "onlineMeetingProvider",
  "isOrganizer",
  "showAs",
  "sensitivity",
  "importance",
  "isReminderOn",
  "reminderMinutesBeforeStart",
  "categories",
  "responseRequested",
  "allowNewTimeProposals",
  "originalStartTimeZone",
].join(",");

// Graph's `Prefer: outlook.timezone` takes the same names it hands out
// in originalStartTimeZone. The value goes into a header, so anything
// that isn't a plain zone name is refused rather than passed through.
function preferZone(zone: string): string | null {
  return /^[A-Za-z0-9_+\-./ ()]{1,64}$/.test(zone) ? `outlook.timezone="${zone}"` : null;
}

/**
 * Read an event back before it's deleted. Null when it's already gone.
 * Two reads when the event has a zone of its own: the first learns the
 * zone, the second gets the times *in* it, so the restore can replay
 * them exactly.
 */
export async function snapshotOutlookEvent(
  client: GraphAuth,
  calendarId: string,
  eventId: string
): Promise<OutlookEventSnapshot | null> {
  let e: GraphEvent | null;
  try {
    e = await graphRequest<GraphEvent>(client, "GET", eventPath(calendarId, eventId), {
      query: { $select: SNAPSHOT_FIELDS },
      headers: { Prefer: PREFER_UTC },
    });
  } catch (err) {
    if (err instanceof GraphError && (err.status === 404 || err.status === 410)) return null;
    throw err;
  }
  if (!e) return null;

  let start = e.start ?? {};
  let end = e.end ?? {};
  const zone = e.originalStartTimeZone ?? "";
  const prefer = zone && !isUtcName(zone) && !zone.startsWith("tzone://") ? preferZone(zone) : null;
  if (prefer) {
    try {
      const zoned = await graphRequest<GraphEvent>(client, "GET", eventPath(calendarId, eventId), {
        query: { $select: "start,end" },
        headers: { Prefer: prefer },
      });
      if (zoned?.start?.dateTime && zoned?.end?.dateTime) {
        start = zoned.start;
        end = zoned.end;
      }
    } catch {
      // Keep the UTC times: right instant, possibly wrong zone for DST.
    }
  }

  const content = e.body?.content ?? "";
  const bodyDropped =
    Boolean(content) && (e.isOnlineMeeting === true || content.length > MAX_SNAPSHOT_BODY);

  return {
    provider: "microsoft",
    calendarId,
    eventId,
    summary: e.subject?.trim() || "(no title)",
    start: { dateTime: start.dateTime ? trimFraction(start.dateTime) : undefined, timeZone: start.timeZone ?? "UTC" },
    end: { dateTime: end.dateTime ? trimFraction(end.dateTime) : undefined, timeZone: end.timeZone ?? "UTC" },
    allDay: e.isAllDay === true,
    location: e.location?.displayName?.trim() || null,
    body:
      content && !bodyDropped
        ? { contentType: e.body?.contentType ?? "text", content }
        : null,
    bodyDropped,
    attendees: (e.attendees ?? [])
      .map((a) => ({
        address: a?.emailAddress?.address?.trim() ?? "",
        name: a?.emailAddress?.name ?? null,
        type: a?.type ?? "required",
      }))
      .filter((a) => a.address.includes("@"))
      .slice(0, MAX_WRITE_ATTENDEES),
    // An occurrence's recurrence is null; only the master carries the
    // rule. Restoring a single deleted occurrence therefore brings it
    // back as a one-off — the same as restoreEvent on Google.
    recurrence: e.type === "seriesMaster" ? e.recurrence ?? null : null,
    isOnlineMeeting: e.isOnlineMeeting === true,
    onlineMeetingProvider: e.onlineMeetingProvider ?? null,
    isOrganizer: e.isOrganizer === true,
    showAs: e.showAs ?? null,
    sensitivity: e.sensitivity ?? null,
    importance: e.importance ?? null,
    isReminderOn: typeof e.isReminderOn === "boolean" ? e.isReminderOn : null,
    reminderMinutesBeforeStart:
      typeof e.reminderMinutesBeforeStart === "number" ? e.reminderMinutesBeforeStart : null,
    categories: e.categories ?? [],
    responseRequested: typeof e.responseRequested === "boolean" ? e.responseRequested : null,
    allowNewTimeProposals:
      typeof e.allowNewTimeProposals === "boolean" ? e.allowNewTimeProposals : null,
  };
}

/**
 * Delete one event (or, given a series master id, the whole series).
 * Already gone is the state we wanted. If the user organized it and it
 * has guests, Outlook emails them a cancellation — there's no way to ask
 * it not to, which is why the confirm says so.
 */
export async function deleteOutlookEvent(
  client: GraphAuth,
  calendarId: string,
  eventId: string
): Promise<void> {
  try {
    await graphRequest(client, "DELETE", eventPath(calendarId, eventId));
  } catch (err) {
    if (err instanceof GraphError && (err.status === 404 || err.status === 410)) return;
    throw err;
  }
}

/**
 * Put a deleted event back from its snapshot. Same title, times (in
 * their original zone), location, body, guests, recurrence pattern,
 * reminder, categories, show-as and sensitivity. What it can't give back,
 * and the undo says so: the old id and UID, a Teams meeting's old join
 * link (a new one is made), and any single occurrences of a series that
 * had been moved. Guests get a new invitation — Graph always sends one
 * when an event with attendees is created.
 */
export async function restoreOutlookEvent(
  client: GraphAuth,
  snapshot: OutlookEventSnapshot
): Promise<WrittenEvent> {
  snapshot = restorableSnapshot(snapshot);
  const res = await graphRequest<GraphEvent>(
    client,
    "POST",
    `/me/calendars/${encodeURIComponent(snapshot.calendarId)}/events`,
    {
      headers: { Prefer: PREFER_UTC },
      body: {
        subject: snapshot.summary,
        body: snapshot.body ?? undefined,
        start: snapshot.start,
        end: snapshot.end,
        isAllDay: snapshot.allDay,
        location: snapshot.location ? { displayName: snapshot.location } : undefined,
        attendees: snapshot.attendees.length
          ? snapshot.attendees.map((a) => ({
              emailAddress: { address: a.address, ...(a.name ? { name: a.name } : {}) },
              type: a.type,
            }))
          : undefined,
        recurrence: snapshot.recurrence ?? undefined,
        isOnlineMeeting: snapshot.isOnlineMeeting || undefined,
        onlineMeetingProvider:
          snapshot.isOnlineMeeting && snapshot.onlineMeetingProvider
            ? snapshot.onlineMeetingProvider
            : undefined,
        showAs: snapshot.showAs ?? undefined,
        sensitivity: snapshot.sensitivity ?? undefined,
        importance: snapshot.importance ?? undefined,
        isReminderOn: snapshot.isReminderOn ?? undefined,
        reminderMinutesBeforeStart: snapshot.reminderMinutesBeforeStart ?? undefined,
        categories: snapshot.categories.length ? snapshot.categories : undefined,
        responseRequested: snapshot.responseRequested ?? undefined,
        allowNewTimeProposals: snapshot.allowNewTimeProposals ?? undefined,
      },
    }
  );

  return writtenFrom(res, snapshot.calendarId, {
    summary: snapshot.summary,
    start: snapshot.start.dateTime ?? "",
    end: snapshot.end.dateTime ?? "",
  });
}

/**
 * Who finds out if this event changes: whether the user organized it and
 * how many guests it has. Null when the event is gone. The routes check
 * this before any change, so a caller that skipped the dialog can't
 * cancel a meeting on twelve people by accident.
 */
export async function outlookGuestImpact(
  client: GraphAuth,
  calendarId: string,
  eventId: string
): Promise<{ isOrganizer: boolean; guestCount: number } | null> {
  try {
    const e = await graphRequest<GraphEvent>(client, "GET", eventPath(calendarId, eventId), {
      query: { $select: "isOrganizer,attendees" },
    });
    if (!e) return null;
    return { isOrganizer: e.isOrganizer === true, guestCount: attendeeEmails(e).length };
  } catch (err) {
    if (err instanceof GraphError && (err.status === 404 || err.status === 410)) return null;
    throw err;
  }
}

/**
 * The snapshot a restore should replay. When the user was a *guest* on
 * the deleted meeting, re-creating it with its guest list would make the
 * user the organizer of a brand-new meeting and invite everyone —
 * including the real organizer — to it. So a guest's copy comes back as
 * a private event on their own calendar, with no attendees.
 */
export function restorableSnapshot(snapshot: OutlookEventSnapshot): OutlookEventSnapshot {
  if (snapshot.isOrganizer) return snapshot;
  return { ...snapshot, attendees: [], isOnlineMeeting: false, onlineMeetingProvider: null };
}
