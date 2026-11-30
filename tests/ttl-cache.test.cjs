const test = require("node:test");
const assert = require("node:assert/strict");
const {
  cached,
  invalidate,
  invalidateUserData,
  cacheKeys,
  mapSettledLimited,
} = require("../.test-build/lib/ttl-cache.js");

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

test("concurrent callers share one load", async () => {
  let calls = 0;
  const load = async () => {
    calls += 1;
    await tick(5);
    return calls;
  };
  const [a, b, c] = await Promise.all([
    cached("t:share", 1000, load),
    cached("t:share", 1000, load),
    cached("t:share", 1000, load),
  ]);
  assert.equal(calls, 1);
  assert.deepEqual([a, b, c], [1, 1, 1]);
});

test("a settled value is reused until its TTL lapses", async () => {
  let calls = 0;
  const load = async () => ++calls;
  await cached("t:ttl", 20, load);
  await cached("t:ttl", 20, load);
  assert.equal(calls, 1);
  await tick(30);
  await cached("t:ttl", 20, load);
  assert.equal(calls, 2);
});

test("failures are not cached", async () => {
  let calls = 0;
  const load = async () => {
    calls += 1;
    if (calls === 1) throw new Error("boom");
    return "ok";
  };
  await assert.rejects(cached("t:fail", 1000, load), /boom/);
  assert.equal(await cached("t:fail", 1000, load), "ok");
  assert.equal(calls, 2);
});

test("a TTL of zero (computed from the value) keeps nothing", async () => {
  let calls = 0;
  const load = async () => (++calls, null);
  await cached("t:zero", (v) => (v ? 1000 : 0), load);
  await cached("t:zero", (v) => (v ? 1000 : 0), load);
  assert.equal(calls, 2);
});

test("invalidate during a load stops it being stored", async () => {
  let calls = 0;
  const load = async () => {
    calls += 1;
    await tick(5);
    return calls;
  };
  const first = cached("t:race", 1000, load);
  invalidate("t:race");
  await first;
  await cached("t:race", 1000, load);
  assert.equal(calls, 2);
});

test("invalidateUserData clears that user's mail and calendar only", async () => {
  let calls = 0;
  const load = async () => ++calls;
  await cached(`${cacheKeys.gmail("u1")}x`, 1000, load);
  await cached(`${cacheKeys.calendar("u1")}x`, 1000, load);
  await cached(`${cacheKeys.gmail("u2")}x`, 1000, load);
  invalidateUserData("u1");
  await cached(`${cacheKeys.gmail("u1")}x`, 1000, load);
  await cached(`${cacheKeys.calendar("u1")}x`, 1000, load);
  await cached(`${cacheKeys.gmail("u2")}x`, 1000, load);
  assert.equal(calls, 5);
});

test("mapSettledLimited bounds concurrency and keeps order", async () => {
  let running = 0;
  let peak = 0;
  const results = await mapSettledLimited([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
    running += 1;
    peak = Math.max(peak, running);
    await tick(3);
    running -= 1;
    if (n === 4) throw new Error("four");
    return n * 10;
  });
  assert.ok(peak <= 3);
  assert.equal(results[3].status, "rejected");
  assert.deepEqual(
    results.filter((r) => r.status === "fulfilled").map((r) => r.value),
    [10, 20, 30, 50, 60, 70]
  );
});
