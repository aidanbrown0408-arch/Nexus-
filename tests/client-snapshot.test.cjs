const test = require("node:test");
const assert = require("node:assert/strict");

// The store only works in a browser; give it a window before loading.
globalThis.window = globalThis.window ?? {};
const {
  claimSnapshots,
  readSnapshot,
  writeSnapshot,
  dropSnapshot,
} = require("../.test-build/lib/client-snapshot.js");

test("a panel's snapshot comes back for the same user", () => {
  claimSnapshots("user_a");
  writeSnapshot("inbox", ["m1", "m2"]);
  claimSnapshots("user_a");
  assert.deepEqual(readSnapshot("inbox"), ["m1", "m2"]);
});

test("a different user never sees the previous user's snapshot", () => {
  claimSnapshots("user_a");
  writeSnapshot("inbox", ["secret"]);
  claimSnapshots("user_b");
  assert.equal(readSnapshot("inbox"), undefined);
  // And switching back doesn't resurrect it either.
  claimSnapshots("user_a");
  assert.equal(readSnapshot("inbox"), undefined);
});

test("signed out reads and writes nothing", () => {
  claimSnapshots("user_a");
  writeSnapshot("brief", { x: 1 });
  claimSnapshots(null);
  assert.equal(readSnapshot("brief"), undefined);
  writeSnapshot("brief", { x: 2 });
  claimSnapshots(null);
  assert.equal(readSnapshot("brief"), undefined);
});

test("auth still loading leaves the owner as it was", () => {
  claimSnapshots("user_c");
  writeSnapshot("calendar", 7);
  claimSnapshots(undefined);
  assert.equal(readSnapshot("calendar"), 7);
});

test("a dropped snapshot is gone", () => {
  claimSnapshots("user_d");
  writeSnapshot("brief", 1);
  dropSnapshot("brief");
  assert.equal(readSnapshot("brief"), undefined);
});
