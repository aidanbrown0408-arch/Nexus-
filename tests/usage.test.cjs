const test = require("node:test");
const assert = require("node:assert/strict");
const { costOf } = require("../.test-build/lib/usage.js");

test("a brief-sized call costs what the price list says", () => {
  // 10,000 in at $2/M + 1,500 out at $10/M = $0.02 + $0.015
  assert.equal(
    costOf("claude-sonnet-5-5", { input_tokens: 10_000, output_tokens: 1_500 }),
    0.035
  );
});

test("cache reads and writes are priced separately", () => {
  // 1M cache-read at $0.10 + 1M cache-write at $2.50
  assert.equal(
    costOf("claude-sonnet-5-5", {
      cache_read_input_tokens: 1_000_000,
      cache_creation_input_tokens: 1_000_000,
    }),
    2.6
  );
});

test("an unknown model is recorded as cost unknown, not free", () => {
  assert.equal(costOf("some-future-model", { input_tokens: 1000 }), null);
});

test("missing or nonsense counts are treated as zero", () => {
  assert.equal(
    costOf("claude-sonnet-5-5", {
      input_tokens: null,
      output_tokens: undefined,
      cache_read_input_tokens: -5,
      cache_creation_input_tokens: Number.NaN,
    }),
    0
  );
});

test("tiny calls round to the millionth of a dollar", () => {
  // 1 output token = $0.00001
  assert.equal(costOf("claude-sonnet-5-5", { output_tokens: 1 }), 0.00001);
});
