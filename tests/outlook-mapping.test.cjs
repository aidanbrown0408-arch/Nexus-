const test = require("node:test");
const assert = require("node:assert/strict");
const {
  graphEventToRawEvent,
  graphTimeToIso,
  graphAllDayDate,
  toGraphDateTime,
  restorableSnapshot,
} = require("../.test-build/lib/outlook.js");
const { toGraphRecurrence } = require("../.test-build/lib/recurrence.js");

// Every Graph → EventSummary case the Outlook path has to get right.
// Pure functions only: no network, no Microsoft account.

const CAL = { id: "cal-1", name: "Calendar", canEdit: true };

const graph = (over) => ({
  id: "AAMk-1",
  subject: "Design review",
  start: { dateTime: "2026-12-01T14:00:00.0000000", timeZone: "UTC" },
  end: { dateTime: "2026-12-01T15:00:00.0000000", timeZone: "UTC" },
  isAllDay: false,
  isCancelled: false,
  isOrganizer: true,
  location: { displayName: "Room 4" },
  attendees: [],
  onlineMeeting: null,
  seriesMasterId: null,
  type: "singleInstance",
  iCalUId: "040000008200E00074C5B7101A82E008-single",
  ...over,
});

test("a timed event maps to the shared shape, in UTC", () => {
  const e = graphEventToRawEvent(graph(), CAL);
  assert.equal(e.source, "microsoft");
  assert.equal(e.id, "AAMk-1");
  assert.equal(e.summary, "Design review");
  assert.equal(e.start, "2026-12-01T14:00:00.000Z");
  assert.equal(e.end, "2026-12-01T15:00:00.000Z");
  assert.equal(e.allDay, false);
  assert.equal(e.location, "Room 4");
  assert.equal(e.calendarName, "Calendar");
  assert.equal(e.calendarId, "cal-1");
  assert.equal(e.canWrite, true);
  assert.equal(e.objectUrl, null);
  assert.equal(e.recurringEventId, null);
  assert.equal(e.uid, "040000008200E00074C5B7101A82E008-single");
  assert.equal(e.guestsAlwaysNotified, false);
  // Same instant Google would give as an offset string.
  assert.equal(new Date(e.start).getTime(), new Date("2026-12-01T09:00:00-05:00").getTime());
});

test("an all-day event becomes bare dates with an exclusive end", () => {
  const e = graphEventToRawEvent(
    graph({
      isAllDay: true,
      start: { dateTime: "2026-12-03T00:00:00.0000000", timeZone: "UTC" },
      end: { dateTime: "2026-12-04T00:00:00.0000000", timeZone: "UTC" },
    }),
    CAL
  );
  assert.equal(e.allDay, true);
  assert.equal(e.start, "2026-12-03");
  assert.equal(e.end, "2026-12-04");
});

test("a multi-day all-day event keeps its whole span", () => {
  const e = graphEventToRawEvent(
    graph({
      isAllDay: true,
      start: { dateTime: "2026-12-20T00:00:00.0000000", timeZone: "UTC" },
      end: { dateTime: "2026-12-27T00:00:00.0000000", timeZone: "UTC" },
    }),
    CAL
  );
  assert.equal(e.start, "2026-12-20");
  assert.equal(e.end, "2026-12-27");
});

test("an all-day date shifted into UTC from another zone rounds back to its day", () => {
  // Midnight in Tokyo is 15:00 the previous day in UTC; midnight in New
  // York is 05:00 the same day. Both mean the 3rd.
  assert.equal(graphAllDayDate({ dateTime: "2026-12-02T15:00:00.0000000", timeZone: "UTC" }), "2026-12-03");
  assert.equal(graphAllDayDate({ dateTime: "2026-12-03T05:00:00.0000000", timeZone: "UTC" }), "2026-12-03");
  assert.equal(graphAllDayDate({ dateTime: "2026-12-03T00:00:00.0000000", timeZone: "UTC" }), "2026-12-03");
});

test("a timed event in a named zone is normalised to the right UTC instant", () => {
  // IANA name, winter (UTC-5).
  assert.equal(
    graphTimeToIso({ dateTime: "2026-12-01T09:00:00.0000000", timeZone: "America/New_York" }),
    "2026-12-01T14:00:00.000Z"
  );
  // Windows name, summer (UTC-7).
  assert.equal(
    graphTimeToIso({ dateTime: "2026-07-01T09:00:00.0000000", timeZone: "Pacific Standard Time" }),
    "2026-07-01T16:00:00.000Z"
  );
  // The DST changeover day itself: 9am on 8 March 2026 in New York is
  // already EDT (UTC-4).
  assert.equal(
    graphTimeToIso({ dateTime: "2026-03-08T09:00:00", timeZone: "America/New_York" }),
    "2026-03-08T13:00:00.000Z"
  );
  assert.equal(graphTimeToIso({ dateTime: "not a date", timeZone: "UTC" }), "");
});

test("a recurring occurrence carries its series id and the series UID", () => {
  const occurrence = graph({
    id: "AAMk-occ-3",
    type: "occurrence",
    seriesMasterId: "AAMk-master",
    // Graph's iCalUId is per-occurrence and never matches another service.
    iCalUId: "per-occurrence-uid",
  });
  const withMaster = graphEventToRawEvent(
    occurrence,
    CAL,
    new Map([["AAMk-master", "series-uid"]])
  );
  assert.equal(withMaster.recurringEventId, "AAMk-master");
  assert.equal(withMaster.uid, "series-uid");

  // Master not looked up: still a stable, unique uid for this occurrence.
  const without = graphEventToRawEvent(occurrence, CAL);
  assert.equal(without.uid, "per-occurrence-uid");
});

test("cancelled events are dropped", () => {
  assert.equal(graphEventToRawEvent(graph({ isCancelled: true }), CAL), null);
});

test("events without an id or a readable start are dropped", () => {
  assert.equal(graphEventToRawEvent(graph({ id: undefined }), CAL), null);
  assert.equal(graphEventToRawEvent(graph({ start: { dateTime: "" } }), CAL), null);
});

test("the Teams join link becomes the meeting link", () => {
  const e = graphEventToRawEvent(
    graph({ onlineMeeting: { joinUrl: "https://teams.microsoft.com/l/meetup-join/abc" } }),
    CAL
  );
  assert.equal(e.hangoutLink, "https://teams.microsoft.com/l/meetup-join/abc");

  const legacy = graphEventToRawEvent(
    graph({ onlineMeeting: null, onlineMeetingUrl: "https://join.skype.com/xyz" }),
    CAL
  );
  assert.equal(legacy.hangoutLink, "https://join.skype.com/xyz");

  // Only https links are offered as "Join meeting".
  const bad = graphEventToRawEvent(graph({ onlineMeeting: { joinUrl: "javascript:alert(1)" } }), CAL);
  assert.equal(bad.hangoutLink, null);
});

test("attendees are carried, capped, and mark organizer meetings as notifying", () => {
  const attendees = Array.from({ length: 25 }, (_, i) => ({
    emailAddress: { address: `guest${i}@example.com`, name: `Guest ${i}` },
    type: "required",
  }));
  const organized = graphEventToRawEvent(graph({ attendees }), CAL);
  assert.equal(organized.attendeeCount, 25);
  assert.equal(organized.attendees.length, 20);
  assert.equal(organized.attendees[0], "guest0@example.com");
  assert.equal(organized.guestsAlwaysNotified, true);

  const asGuest = graphEventToRawEvent(graph({ attendees, isOrganizer: false }), CAL);
  assert.equal(asGuest.guestsAlwaysNotified, false);
});

test("untitled events and read-only calendars", () => {
  const e = graphEventToRawEvent(graph({ subject: "  " }), { id: "shared", name: "Team", canEdit: false });
  assert.equal(e.summary, "(no title)");
  assert.equal(e.canWrite, false);
});

// --- writes: the shapes sent to Graph ------------------------------------

test("one-off timed writes go in UTC; all-day and recurring in the user's zone", () => {
  assert.deepEqual(toGraphDateTime("2026-12-01T14:30:00.000Z", false, null), {
    dateTime: "2026-12-01T14:30:00",
    timeZone: "UTC",
  });
  assert.deepEqual(toGraphDateTime("2026-12-01T14:30:00.000Z", false, "America/New_York"), {
    dateTime: "2026-12-01T09:30:00",
    timeZone: "America/New_York",
  });
  assert.deepEqual(toGraphDateTime("2026-12-03", true, "Europe/London"), {
    dateTime: "2026-12-03T00:00:00",
    timeZone: "Europe/London",
  });
});

test("recurrence translates to Graph's patterned form", () => {
  assert.deepEqual(
    toGraphRecurrence({ frequency: "weekly", interval: 1, byDay: ["MO", "WE"], count: 10 }, "2026-12-07", "America/New_York"),
    {
      pattern: { type: "weekly", interval: 1, daysOfWeek: ["monday", "wednesday"], firstDayOfWeek: "sunday" },
      range: { type: "numbered", startDate: "2026-12-07", numberOfOccurrences: 10, recurrenceTimeZone: "America/New_York" },
    }
  );
  // No byDay: the start date's weekday (7 Dec 2026 is a Monday).
  assert.deepEqual(
    toGraphRecurrence({ frequency: "weekly", interval: 2 }, "2026-12-07").pattern.daysOfWeek,
    ["monday"]
  );
  assert.deepEqual(toGraphRecurrence({ frequency: "monthly", interval: 1, until: "2027-06-30" }, "2026-12-15"), {
    pattern: { type: "absoluteMonthly", interval: 1, dayOfMonth: 15 },
    range: { type: "endDate", startDate: "2026-12-15", endDate: "2027-06-30" },
  });
  assert.deepEqual(toGraphRecurrence({ frequency: "yearly", interval: 1 }, "2026-12-25").pattern, {
    type: "absoluteYearly",
    interval: 1,
    dayOfMonth: 25,
    month: 12,
  });
  assert.equal(toGraphRecurrence({ frequency: "daily", interval: 1 }, "2026-12-01").range.type, "noEnd");
});

test("a guest's deleted copy is restored without its guest list", () => {
  const snapshot = {
    provider: "microsoft",
    calendarId: "cal-1",
    eventId: "x",
    summary: "Their meeting",
    start: { dateTime: "2026-12-01T09:00:00", timeZone: "UTC" },
    end: { dateTime: "2026-12-01T10:00:00", timeZone: "UTC" },
    allDay: false,
    location: null,
    body: null,
    bodyDropped: false,
    attendees: [{ address: "a@example.com", name: null, type: "required" }],
    recurrence: null,
    isOnlineMeeting: true,
    onlineMeetingProvider: "teamsForBusiness",
    isOrganizer: false,
    showAs: null,
    sensitivity: null,
    importance: null,
    isReminderOn: null,
    reminderMinutesBeforeStart: null,
    categories: [],
    responseRequested: null,
    allowNewTimeProposals: null,
  };
  const replay = restorableSnapshot(snapshot);
  assert.equal(replay.attendees.length, 0);
  assert.equal(replay.isOnlineMeeting, false);
  // An organizer's snapshot is replayed untouched.
  assert.equal(restorableSnapshot({ ...snapshot, isOrganizer: true }).attendees.length, 1);
});
