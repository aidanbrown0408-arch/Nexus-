const test = require("node:test");
const assert = require("node:assert/strict");
const {
  buildSourceIndex,
  resolveSource,
  linkPriorities,
} = require("../.test-build/lib/brief-links.js");

const index = buildSourceIndex(
  ["msg-1", "msg-2"],
  [
    { id: "gcal-abc", key: "google:primary:gcal-abc" },
    { id: "ical-uid-9", key: "apple:home:ical-uid-9" },
  ]
);

test("a real email id is kept and marked as email", () => {
  assert.deepEqual(resolveSource("msg-1", index), { sourceId: "msg-1", sourceKind: "email" });
});

test("an event cited by its key stays as the key", () => {
  assert.deepEqual(resolveSource("google:primary:gcal-abc", index), {
    sourceId: "google:primary:gcal-abc",
    sourceKind: "event",
  });
});

test("an event cited by its raw id is mapped to the key Prep needs", () => {
  assert.deepEqual(resolveSource("ical-uid-9", index), {
    sourceId: "apple:home:ical-uid-9",
    sourceKind: "event",
  });
});

test("made-up, empty, or non-string ids are dropped", () => {
  for (const raw of ["msg-404", "", "   ", undefined, null, 42, {}, "x".repeat(301)]) {
    assert.equal(resolveSource(raw, index), null, `kept ${String(raw)}`);
  }
});

test("surrounding whitespace doesn't stop a real id resolving", () => {
  assert.deepEqual(resolveSource(" msg-2 ", index), { sourceId: "msg-2", sourceKind: "email" });
});

test("priorities keep verified links and lose invented ones", () => {
  const out = linkPriorities(
    [
      { title: "Reply to Dana", reason: "r", source: "email", sourceId: "msg-1" },
      { title: "Board call", reason: "r", source: "calendar", sourceId: "gcal-abc" },
      { title: "Ghost", reason: "r", source: "email", sourceId: "msg-404" },
      { title: "No link", reason: "r", source: "email" },
      // A sourceKind the model (or an old cache) supplied is never trusted.
      { title: "Forged", reason: "r", source: "email", sourceId: "nope", sourceKind: "email" },
    ],
    index
  );
  assert.deepEqual(out, [
    { title: "Reply to Dana", reason: "r", source: "email", sourceId: "msg-1", sourceKind: "email" },
    { title: "Board call", reason: "r", source: "calendar", sourceId: "google:primary:gcal-abc", sourceKind: "event" },
    { title: "Ghost", reason: "r", source: "email" },
    { title: "No link", reason: "r", source: "email" },
    { title: "Forged", reason: "r", source: "email" },
  ]);
});
