// Linking a reminder to a calendar event, and unlinking it. The rule
// under test: a linked reminder is due when its event is, and unlinking
// leaves it where it was on the list. See lib/event-link.ts.
const test = require("node:test");
const assert = require("node:assert/strict");
const { linkColumns, parseEventField } = require("../.test-build/lib/event-link.js");
const { effectiveDate } = require("../.test-build/lib/prep.js");

const event = { key: "g:abc@2026-10-23", summary: "  Board sync ", start: "2026-10-23T14:00:00Z" };

test("linking clears the item's own date so it follows the event", () => {
  const cols = linkColumns({ due_at: "2026-10-30T16:00:00.000Z", event_start: null }, event);
  assert.deepEqual(cols, {
    event_key: "g:abc@2026-10-23",
    event_summary: "Board sync",
    event_start: "2026-10-23T14:00:00.000Z",
    due_at: null,
  });
  assert.equal(
    effectiveDate({ dueAt: cols.due_at, eventStart: cols.event_start }),
    "2026-10-23T14:00:00.000Z"
  );
});

test("an all-day event's bare date is stored as an instant", () => {
  const cols = linkColumns({ due_at: null, event_start: null }, { ...event, start: "2026-10-23" });
  assert.ok(!Number.isNaN(Date.parse(cols.event_start)));
  assert.match(cols.event_start, /Z$/);
});

test("unlinking keeps the item on the date its event gave it", () => {
  const cols = linkColumns({ due_at: null, event_start: "2026-10-23T14:00:00.000Z" }, null);
  assert.deepEqual(cols, {
    event_key: null,
    event_summary: null,
    event_start: null,
    due_at: "2026-10-23T14:00:00.000Z",
  });
});

test("unlinking prefers an own date if one survived", () => {
  const cols = linkColumns(
    { due_at: "2026-10-30T16:00:00.000Z", event_start: "2026-10-23T14:00:00.000Z" },
    null
  );
  assert.equal(cols.due_at, "2026-10-30T16:00:00.000Z");
});

test("unlinking an undated item leaves it undated", () => {
  assert.equal(linkColumns({ due_at: null, event_start: null }, null).due_at, null);
});

test("an event with no key or a bad start can't be linked", () => {
  assert.equal(linkColumns({ due_at: null, event_start: null }, { ...event, key: "  " }), null);
  assert.equal(linkColumns({ due_at: null, event_start: null }, { ...event, start: "Friday" }), null);
});

test("an untitled event is stored as null, not an empty string", () => {
  assert.equal(linkColumns({ due_at: null, event_start: null }, { ...event, summary: "  " }).event_summary, null);
});

test("parseEventField keeps absent, unlink and invalid apart", () => {
  assert.equal(parseEventField(undefined), undefined);
  assert.equal(parseEventField(null), null);
  assert.equal(parseEventField("g:abc"), "invalid");
  assert.equal(parseEventField({ key: "g:abc" }), "invalid");
  assert.equal(parseEventField({ key: "", start: event.start }), "invalid");
  assert.equal(parseEventField({ key: "g:abc", start: "not a date" }), "invalid");
  assert.deepEqual(parseEventField({ key: " g:abc ", start: event.start, summary: 5 }), {
    key: "g:abc",
    summary: "",
    start: event.start,
  });
});
