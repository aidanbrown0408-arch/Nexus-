const test = require("node:test");
const assert = require("node:assert/strict");
const { resolveFounderSections } = require("../.test-build/lib/founder.js");

const emails = [
  { id: "m1", from: "Dana Lee <dana@acme.co>", fromEmail: "dana@acme.co", subject: "Quote for 20 units?", snippet: "Can you send pricing", date: "2026-11-16T14:00:00Z" },
  { id: "m2", from: "Sam <sam@x.io>", fromEmail: "sam@x.io", subject: "Following up", snippet: "Any update on the proposal you said you'd send?", date: "2026-11-14T10:00:00Z" },
  { id: "m3", from: "Stripe <no-reply@stripe.com>", fromEmail: "no-reply@stripe.com", subject: "Payout of $1,200.00 sent", snippet: "Your payout is on its way", date: "2026-11-18T08:00:00Z" },
];

test("waiting items cite real emails, take sender/date from the email, oldest first", () => {
  const r = resolveFounderSections(
    { waitingOnYou: [
      { about: "Wants a quote", sourceId: "m1" },
      { about: "Proposal follow-up", sourceId: "m2" },
      { about: "Invented", sourceId: "nope" },
      { about: "Dup", sourceId: "m1" },
    ] },
    emails, []
  );
  assert.deepEqual(r.waitingOnYou.map((w) => w.sourceId), ["m2", "m1"]);
  assert.equal(r.waitingOnYou[1].who, "Dana Lee");
});

test("an amount is kept only when the email states it", () => {
  const r = resolveFounderSections(
    { moneyMoves: [
      { what: "Stripe payout", direction: "in", amount: "$1,200", sourceId: "m3" },
      { what: "Made up", direction: "in", amount: "$1,500", sourceId: "m1" },
    ] },
    emails, []
  );
  assert.equal(r.moneyMoves[0].amount, "$1,200");
  assert.equal(r.moneyMoves[1].amount, undefined);
});

test("bad direction is dropped; promises may cite an event key", () => {
  const r = resolveFounderSections(
    {
      moneyMoves: [{ what: "x", direction: "sideways", sourceId: "m3" }],
      promises: [
        { what: "Send the proposal", sourceId: "m2" },
        { what: "Finish deck", due: "today", sourceId: "evt-1" },
        { what: "Ghost", sourceId: "evt-9" },
      ],
    },
    emails, ["evt-1"]
  );
  assert.equal(r.moneyMoves.length, 0);
  assert.deepEqual(r.promises.map((p) => p.what), ["Send the proposal", "Finish deck"]);
});

test("missing fields yield empty lists", () => {
  const r = resolveFounderSections({}, emails, []);
  assert.deepEqual(r, { waitingOnYou: [], moneyMoves: [], promises: [] });
});
