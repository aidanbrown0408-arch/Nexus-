const test = require("node:test");
const assert = require("node:assert/strict");
const { mergeEvents } = require("../.test-build/lib/events.js");

// Google, Outlook and iCloud in one list. The two-source rules in
// merge-events.test.cjs must still hold; these cover what a third source
// and the cross-service fallback add.

const ev = (over) => ({
  id: "x",
  summary: "Board meeting",
  start: "2026-12-02T15:00:00.000Z",
  end: "2026-12-02T16:00:00.000Z",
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

test("three sources merge into one sorted list", () => {
  const merged = mergeEvents(
    [
      [ev({ id: "g", summary: "G", start: "2026-12-02T12:00:00Z", uid: "g" })],
      [ev({ id: "m", source: "microsoft", summary: "M", start: "2026-12-02T09:00:00Z", uid: "m" })],
      [ev({ id: "a", source: "apple", summary: "A", start: "2026-12-02", allDay: true, uid: "a" })],
    ],
    50
  );
  assert.deepEqual(merged.map((e) => e.id), ["a", "m", "g"]);
});

test("the same meeting on Google and Outlook, same UID, shows once — Google's copy", () => {
  const merged = mergeEvents(
    [
      [ev({ id: "g1", uid: "040000008200E00074C5B7101A82E008", hangoutLink: "meet" })],
      [ev({ id: "m1", source: "microsoft", uid: "040000008200E00074C5B7101A82E008" })],
    ],
    50
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0].source, "google");
});

test("Outlook rewrote the UID: title + time + a shared guest still dedupes across services", () => {
  const google = ev({ id: "g1", uid: "abc@google.com", attendees: ["Founder@Startup.com", "vc@fund.com"], attendeeCount: 2 });
  const outlook = ev({ id: "m1", source: "microsoft", uid: "040000008200E000-rewritten", attendees: ["vc@fund.com"], attendeeCount: 2 });
  const merged = mergeEvents([[google], [outlook]], 50);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].id, "g1");
});

test("two private 'Lunch' events on two services with no guests in common stay two", () => {
  const google = ev({ id: "g", summary: "Lunch", uid: "g-lunch" });
  const outlook = ev({ id: "m", source: "microsoft", summary: "Lunch", uid: "m-lunch" });
  assert.equal(mergeEvents([[google], [outlook]], 50).length, 2);

  const withGuests = mergeEvents(
    [
      [ev({ id: "g", summary: "Lunch", uid: "g-lunch", attendees: ["a@x.com"] })],
      [ev({ id: "m", source: "microsoft", summary: "Lunch", uid: "m-lunch", attendees: ["b@y.com"] })],
    ],
    50
  );
  assert.equal(withGuests.length, 2);
});

test("the fallback never applies within one service", () => {
  // Two Outlook calendars, same title and time, same guest, different
  // UIDs: genuinely two events as far as Outlook is concerned.
  const merged = mergeEvents(
    [[
      ev({ id: "m1", source: "microsoft", uid: "u1", attendees: ["a@x.com"], calendarId: "work" }),
      ev({ id: "m2", source: "microsoft", uid: "u2", attendees: ["a@x.com"], calendarId: "home" }),
    ]],
    50
  );
  assert.equal(merged.length, 2);
});

test("a writable Outlook copy displaces a read-only Google one, keeping the key", () => {
  const google = ev({ id: "g1", uid: "shared", canWrite: false });
  const outlook = ev({ id: "m1", source: "microsoft", uid: "shared", canWrite: true });
  const [only] = mergeEvents([[google], [outlook]], 50);
  assert.equal(only.source, "microsoft");
  assert.equal(only.key, "shared|" + new Date("2026-12-02T15:00:00.000Z").getTime());
});

test("one meeting on all three services shows once", () => {
  const merged = mergeEvents(
    [
      [ev({ id: "g", uid: "google-uid", attendees: ["a@x.com"] })],
      [ev({ id: "m", source: "microsoft", uid: "outlook-uid", attendees: ["a@x.com"] })],
      // iCloud copy carries the Outlook UID — matched through the keys
      // the cross-service match registered.
      [ev({ id: "a", source: "apple", uid: "outlook-uid", objectUrl: "https://caldav/a.ics" })],
    ],
    50
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0].id, "g");
});

test("recurring Outlook occurrences sharing a series UID stay separate per occurrence", () => {
  const merged = mergeEvents(
    [[
      ev({ id: "o1", source: "microsoft", uid: "series", start: "2026-12-07T14:00:00Z", end: "2026-12-07T14:30:00Z" }),
      ev({ id: "o2", source: "microsoft", uid: "series", start: "2026-12-14T14:00:00Z", end: "2026-12-14T14:30:00Z" }),
    ]],
    50
  );
  assert.equal(merged.length, 2);
  assert.notEqual(merged[0].key, merged[1].key);
});
