const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createOutlookEvent,
  deleteOutlookEvent,
  snapshotOutlookEvent,
  restoreOutlookEvent,
  fetchOutlookEvents,
  updateOutlookEvent,
} = require("../.test-build/lib/outlook.js");
const { graphPaged, GraphError } = require("../.test-build/lib/graph.js");

// The Outlook write path against a mocked Graph. globalThis.fetch is the
// only thing lib/graph.ts calls, so replacing it is the whole mock — no
// request ever leaves the process.

const AUTH = { accessToken: "test-access-token" };
const realFetch = globalThis.fetch;

function mockGraph(handler) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const call = {
      url: String(url),
      method: init.method ?? "GET",
      headers: init.headers ?? {},
      body: init.body ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const { status = 200, json } = (await handler(call)) ?? {};
    return new Response(json === undefined ? null : JSON.stringify(json), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  };
  return calls;
}

test.afterEach(() => {
  globalThis.fetch = realFetch;
});

test("create posts to the chosen calendar, in UTC, with guests and an exclusive all-day end", async () => {
  const calls = mockGraph(() => ({
    status: 201,
    json: {
      id: "new-1",
      subject: "Offsite",
      isAllDay: true,
      start: { dateTime: "2026-12-10T00:00:00.0000000", timeZone: "UTC" },
      end: { dateTime: "2026-12-12T00:00:00.0000000", timeZone: "UTC" },
      webLink: "https://outlook.office365.com/owa/?itemid=new-1",
    },
  }));
  const written = await createOutlookEvent(AUTH, {
    calendarId: "cal/1",
    summary: "Offsite",
    start: "2026-12-10",
    end: "2026-12-11", // last day, inclusive — the form's convention
    allDay: true,
    attendees: ["a@example.com", "not-an-email"],
    timeZone: "America/New_York",
  });

  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.method, "POST");
  assert.equal(call.url, "https://graph.microsoft.com/v1.0/me/calendars/cal%2F1/events");
  assert.equal(call.headers.Authorization, "Bearer test-access-token");
  assert.equal(call.body.isAllDay, true);
  assert.deepEqual(call.body.start, { dateTime: "2026-12-10T00:00:00", timeZone: "America/New_York" });
  assert.deepEqual(call.body.end, { dateTime: "2026-12-12T00:00:00", timeZone: "America/New_York" });
  assert.deepEqual(call.body.attendees, [{ emailAddress: { address: "a@example.com" }, type: "required" }]);
  assert.equal(written.id, "new-1");
  assert.equal(written.start, "2026-12-10");
  assert.equal(written.htmlLink, "https://outlook.office365.com/owa/?itemid=new-1");
});

test("delete treats an already-deleted event as done, and surfaces other failures", async () => {
  mockGraph(() => ({ status: 404, json: { error: { code: "ErrorItemNotFound", message: "gone" } } }));
  await deleteOutlookEvent(AUTH, "cal-1", "missing");

  mockGraph(() => ({ status: 403, json: { error: { code: "ErrorAccessDenied", message: "Access is denied." } } }));
  await assert.rejects(deleteOutlookEvent(AUTH, "cal-1", "x"), (err) => {
    assert.ok(err instanceof GraphError);
    assert.equal(err.status, 403);
    assert.equal(err.code, "ErrorAccessDenied");
    // Never the token.
    assert.ok(!err.message.includes("test-access-token"));
    return true;
  });
});

const MASTER = {
  subject: "Weekly sync",
  body: { contentType: "html", content: "<p>Agenda</p>" },
  start: { dateTime: "2026-12-07T14:00:00.0000000", timeZone: "UTC" },
  end: { dateTime: "2026-12-07T14:30:00.0000000", timeZone: "UTC" },
  isAllDay: false,
  location: { displayName: "Room 2" },
  attendees: [{ emailAddress: { address: "b@example.com", name: "B" }, type: "optional" }],
  recurrence: {
    pattern: { type: "weekly", interval: 1, daysOfWeek: ["monday"], firstDayOfWeek: "sunday" },
    range: { type: "noEnd", startDate: "2026-12-07", recurrenceTimeZone: "Eastern Standard Time" },
  },
  type: "seriesMaster",
  isOnlineMeeting: false,
  isOrganizer: true,
  showAs: "busy",
  sensitivity: "normal",
  importance: "high",
  isReminderOn: true,
  reminderMinutesBeforeStart: 10,
  categories: ["Blue category"],
  responseRequested: true,
  allowNewTimeProposals: false,
  originalStartTimeZone: "Eastern Standard Time",
};

test("snapshot reads the times in the event's own zone, and restore replays them exactly", async () => {
  const calls = mockGraph((call) => {
    if (call.method === "GET" && call.headers.Prefer === 'outlook.timezone="Eastern Standard Time"') {
      return {
        json: {
          start: { dateTime: "2026-12-07T09:00:00.0000000", timeZone: "Eastern Standard Time" },
          end: { dateTime: "2026-12-07T09:30:00.0000000", timeZone: "Eastern Standard Time" },
        },
      };
    }
    if (call.method === "GET") return { json: MASTER };
    return { status: 201, json: { id: "restored-1", subject: "Weekly sync" } };
  });

  const snapshot = await snapshotOutlookEvent(AUTH, "cal-1", "master-1");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].headers.Prefer, 'outlook.timezone="UTC"');
  assert.deepEqual(snapshot.start, { dateTime: "2026-12-07T09:00:00.000", timeZone: "Eastern Standard Time" });
  assert.deepEqual(snapshot.recurrence, MASTER.recurrence);
  assert.equal(snapshot.body.content, "<p>Agenda</p>");
  assert.equal(snapshot.bodyDropped, false);
  // Survives the action log's JSON round trip.
  const stored = JSON.parse(JSON.stringify(snapshot));

  const restored = await restoreOutlookEvent(AUTH, stored);
  const post = calls[2];
  assert.equal(post.method, "POST");
  assert.equal(post.url, "https://graph.microsoft.com/v1.0/me/calendars/cal-1/events");
  assert.deepEqual(post.body.start, snapshot.start);
  assert.deepEqual(post.body.end, snapshot.end);
  assert.deepEqual(post.body.recurrence, MASTER.recurrence);
  assert.deepEqual(post.body.body, { contentType: "html", content: "<p>Agenda</p>" });
  assert.deepEqual(post.body.attendees, [{ emailAddress: { address: "b@example.com", name: "B" }, type: "optional" }]);
  assert.deepEqual(post.body.location, { displayName: "Room 2" });
  assert.equal(post.body.importance, "high");
  assert.equal(post.body.reminderMinutesBeforeStart, 10);
  assert.deepEqual(post.body.categories, ["Blue category"]);
  assert.equal(post.body.showAs, "busy");
  assert.equal(post.body.allowNewTimeProposals, false);
  assert.equal(restored.id, "restored-1");
});

test("a snapshot of a gone event is null, and a Teams meeting's body isn't kept", async () => {
  mockGraph(() => ({ status: 404, json: { error: { code: "ErrorItemNotFound" } } }));
  assert.equal(await snapshotOutlookEvent(AUTH, "cal-1", "gone"), null);

  mockGraph(() => ({
    json: { ...MASTER, type: "occurrence", isOnlineMeeting: true, originalStartTimeZone: "UTC" },
  }));
  const s = await snapshotOutlookEvent(AUTH, "cal-1", "occ");
  assert.equal(s.body, null);
  assert.equal(s.bodyDropped, true);
  // An occurrence never carries the series rule.
  assert.equal(s.recurrence, null);
});

test("editing a Teams meeting's description is skipped so its join link survives", async () => {
  const calls = mockGraph((call) =>
    call.method === "GET"
      ? { json: { isOnlineMeeting: true, type: "singleInstance" } }
      : { json: { id: "e1", subject: "New title", start: MASTER.start, end: MASTER.end } }
  );
  const res = await updateOutlookEvent(AUTH, "cal-1", "e1", {
    summary: "New title",
    start: "2026-12-07T14:00:00.000Z",
    end: "2026-12-07T14:30:00.000Z",
    allDay: false,
    description: "new notes",
  });
  const patch = calls.find((c) => c.method === "PATCH");
  assert.equal(patch.body.body, undefined);
  assert.equal(patch.body.subject, "New title");
  assert.equal(res.bodySkipped, true);
});

test("reading pages through calendars and refuses to follow a nextLink off Graph", async () => {
  const calls = mockGraph((call) => {
    if (call.url.includes("/me/calendars?")) {
      return { json: { value: [{ id: "c1", name: "Calendar", canEdit: true }] } };
    }
    if (call.url.includes("/calendarView") && !call.url.includes("page=2")) {
      return {
        json: {
          value: [{ id: "e1", subject: "One", start: { dateTime: "2026-12-01T10:00:00", timeZone: "UTC" }, end: { dateTime: "2026-12-01T11:00:00", timeZone: "UTC" } }],
          "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/calendars/c1/calendarView?page=2",
        },
      };
    }
    return {
      json: { value: [{ id: "e2", subject: "Two", isCancelled: true, start: { dateTime: "2026-12-02T10:00:00", timeZone: "UTC" }, end: { dateTime: "2026-12-02T11:00:00", timeZone: "UTC" } }] },
    };
  });
  const events = await fetchOutlookEvents(AUTH, 7, "America/New_York");
  assert.deepEqual(events.map((e) => e.id), ["e1"]);
  const view = calls.find((c) => c.url.includes("/calendarView"));
  assert.equal(view.headers.Prefer, 'outlook.timezone="UTC"');
  assert.ok(view.url.includes("startDateTime="));

  mockGraph(() => ({ json: { value: [], "@odata.nextLink": "https://evil.example.com/steal" } }));
  await assert.rejects(graphPaged(AUTH, "/me/calendars", {}, 50), (err) => {
    assert.equal(err.code, "untrusted_url");
    return true;
  });
});

test("one unreadable calendar doesn't sink the rest; all failing throws", async () => {
  mockGraph((call) => {
    if (call.url.includes("/me/calendars?")) {
      return { json: { value: [{ id: "ok", name: "A", canEdit: true }, { id: "bad", name: "B", canEdit: true }] } };
    }
    if (call.url.includes("/calendars/bad/")) return { status: 500, json: { error: { code: "boom" } } };
    return { json: { value: [{ id: "e1", subject: "Kept", start: { dateTime: "2026-12-01T10:00:00", timeZone: "UTC" }, end: { dateTime: "2026-12-01T11:00:00", timeZone: "UTC" } }] } };
  });
  const original = console.error;
  console.error = () => {};
  try {
    assert.deepEqual((await fetchOutlookEvents(AUTH, 7, "UTC")).map((e) => e.id), ["e1"]);

    mockGraph((call) =>
      call.url.includes("/me/calendars?")
        ? { json: { value: [{ id: "x", name: "X", canEdit: true }] } }
        : { status: 401, json: { error: { code: "InvalidAuthenticationToken" } } }
    );
    await assert.rejects(fetchOutlookEvents(AUTH, 7, "UTC"), (err) => err.status === 401);
  } finally {
    console.error = original;
  }
});
