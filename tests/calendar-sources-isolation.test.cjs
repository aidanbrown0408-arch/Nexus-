const test = require("node:test");
const assert = require("node:assert/strict");

// gatherEvents with every service mocked at its module boundary. The
// compiled CommonJS reads imported functions off the exporting module's
// `exports` object at call time, so replacing them there is enough — no
// Supabase, Google, iCloud or Graph is ever reached.

const google = require("../.test-build/lib/google.js");
const calendar = require("../.test-build/lib/calendar.js");
const apple = require("../.test-build/lib/apple.js");
const microsoft = require("../.test-build/lib/microsoft.js");
const outlook = require("../.test-build/lib/outlook.js");
const { gatherEvents, noCalendarConnected } = require("../.test-build/lib/calendar-sources.js");

const original = {
  googleClient: google.getAuthorizedClientForUser,
  fetchGoogle: calendar.fetchUpcomingEvents,
  appleCreds: apple.getAppleCredentials,
  fetchApple: apple.fetchAppleEvents,
  msClient: microsoft.getMicrosoftClientForUser,
  fetchOutlook: outlook.fetchOutlookEvents,
};

const ev = (over) => ({
  id: "x",
  summary: "Thing",
  start: "2099-12-02T15:00:00.000Z",
  end: "2099-12-02T16:00:00.000Z",
  allDay: false,
  location: null,
  attendeeCount: 0,
  hangoutLink: null,
  source: "google",
  calendarName: null,
  calendarId: "cal",
  canWrite: true,
  objectUrl: null,
  recurringEventId: null,
  uid: null,
  attendees: [],
  ...over,
});

const GOOGLE_EVENTS = [ev({ id: "g1", summary: "Google one", uid: "g1" })];
const APPLE_EVENTS = [ev({ id: "a1", summary: "Apple one", source: "apple", uid: "a1", objectUrl: "u" })];
const OUTLOOK_EVENTS = [ev({ id: "m1", summary: "Outlook one", source: "microsoft", uid: "m1" })];

function connect({ googleOn = true, appleOn = true, msClient, fetchOutlook } = {}) {
  google.getAuthorizedClientForUser = async () =>
    googleOn
      ? { credentials: { scope: `${google.CALENDAR_READONLY_SCOPE} ${google.CALENDAR_EVENTS_SCOPE}` } }
      : null;
  calendar.fetchUpcomingEvents = async () => GOOGLE_EVENTS;
  apple.getAppleCredentials = async () => (appleOn ? { appleId: "a@icloud.com", appPassword: "x" } : null);
  apple.fetchAppleEvents = async () => APPLE_EVENTS;
  microsoft.getMicrosoftClientForUser =
    msClient ?? (async () => ({ accessToken: "t", expiresAt: Date.now() + 3600e3, scope: "User.Read Calendars.ReadWrite" }));
  outlook.fetchOutlookEvents = fetchOutlook ?? (async () => OUTLOOK_EVENTS);
}

let n = 0;
const user = () => `user_isolation_${++n}`;
const quiet = () => {
  const e = console.error;
  console.error = () => {};
  return () => (console.error = e);
};

test.afterEach(() => {
  google.getAuthorizedClientForUser = original.googleClient;
  calendar.fetchUpcomingEvents = original.fetchGoogle;
  apple.getAppleCredentials = original.appleCreds;
  apple.fetchAppleEvents = original.fetchApple;
  microsoft.getMicrosoftClientForUser = original.msClient;
  outlook.fetchOutlookEvents = original.fetchOutlook;
});

test("a user with only Google sees exactly what they saw before", async () => {
  connect({ appleOn: false, msClient: async () => null });
  const r = await gatherEvents(user(), 7, undefined, { timeZone: "UTC" });
  assert.deepEqual(r.events.map((e) => e.id), ["g1"]);
  assert.equal(r.google, "ok");
  assert.equal(r.apple, "not_connected");
  assert.equal(r.microsoft, "not_connected");
  assert.equal(r.microsoftCanWrite, false);
  assert.equal(noCalendarConnected(r), false);
});

test("Google + Apple + Microsoft merge into one list", async () => {
  connect();
  const r = await gatherEvents(user(), 7, undefined, { timeZone: "UTC" });
  assert.deepEqual(r.events.map((e) => e.id).sort(), ["a1", "g1", "m1"]);
  assert.equal(r.microsoft, "ok");
  assert.equal(r.microsoftCanWrite, true);
});

test("an expired Microsoft token degrades to Outlook unavailable; Google and Apple still load", async () => {
  connect({
    msClient: async () => {
      throw new microsoft.MicrosoftAuthError("invalid_grant");
    },
  });
  const r = await gatherEvents(user(), 7, undefined, { timeZone: "UTC" });
  assert.equal(r.microsoft, "auth_expired");
  assert.equal(r.google, "ok");
  assert.equal(r.apple, "ok");
  assert.deepEqual(r.events.map((e) => e.id).sort(), ["a1", "g1"]);
});

test("a Graph 401 mid-fetch is also auth_expired, not an error", async () => {
  const { GraphError } = require("../.test-build/lib/graph.js");
  connect({
    fetchOutlook: async () => {
      throw new GraphError(401, "InvalidAuthenticationToken", "expired");
    },
  });
  const r = await gatherEvents(user(), 7, undefined, { timeZone: "UTC" });
  assert.equal(r.microsoft, "auth_expired");
  assert.deepEqual(r.events.map((e) => e.id).sort(), ["a1", "g1"]);
});

test("a Microsoft outage is 'error' and costs nothing else", async () => {
  const restore = quiet();
  try {
    connect({
      fetchOutlook: async () => {
        throw new Error("ECONNRESET");
      },
    });
    const r = await gatherEvents(user(), 7, undefined, { timeZone: "UTC" });
    assert.equal(r.microsoft, "error");
    assert.equal(r.google, "ok");
    assert.deepEqual(r.events.map((e) => e.id).sort(), ["a1", "g1"]);
  } finally {
    restore();
  }
});

test("a grant without calendar access is scope_missing", async () => {
  connect({ msClient: async () => ({ accessToken: "t", expiresAt: Date.now() + 3600e3, scope: "User.Read" }) });
  const r = await gatherEvents(user(), 7, undefined, { timeZone: "UTC" });
  assert.equal(r.microsoft, "scope_missing");
  assert.equal(r.events.length, 2);
});

test("Microsoft alone counts as a connected calendar", async () => {
  connect({ googleOn: false, appleOn: false });
  const r = await gatherEvents(user(), 7, undefined, { timeZone: "UTC" });
  assert.equal(noCalendarConnected(r), false);
  assert.deepEqual(r.events.map((e) => e.id), ["m1"]);
});

test("nothing connected anywhere is the not_connected case", async () => {
  connect({ googleOn: false, appleOn: false, msClient: async () => null });
  const r = await gatherEvents(user(), 7, undefined, { timeZone: "UTC" });
  assert.equal(noCalendarConnected(r), true);
});
