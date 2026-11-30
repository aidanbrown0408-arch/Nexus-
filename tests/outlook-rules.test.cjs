const test = require("node:test");
const assert = require("node:assert/strict");
const r = require("../.test-build/lib/mail/outlook-rules.js");

const m = (over = {}) => ({
  senderName: "Medium Daily Digest",
  senderAddress: "noreply@medium.com",
  recipients: ["me@outlook.com"],
  subject: "Your daily read",
  body: "Stories picked for you",
  hasAttachments: false,
  ...over,
});

test("the Gmail query tokenizer handles phrases, operators, negation and grouping", () => {
  assert.deepEqual(
    r.tokenizeGmailQuery('invoice "past due" from:billing -label:x (a OR b)').map((t) => [t.negated, t.key, t.value, t.phrase]),
    [
      [false, null, "invoice", false],
      [false, null, "past due", true],
      [false, "from", "billing", false],
      [true, "label", "x", false],
      [false, null, "(", false],
      [false, null, "a", false],
      [false, null, "OR", false],
      [false, null, "b", false],
      [false, null, ")", false],
    ]
  );
});

test("each structured field maps to its Outlook rule condition", () => {
  const t = r.translateCriteria({ from: "medium.com", to: "me+news@outlook.com", subject: "digest", hasAttachment: true });
  assert.deepEqual(t.conditions, {
    senderContains: ["medium.com"],
    recipientContains: ["me+news@outlook.com"],
    subjectContains: ["digest"],
    hasAttachments: true,
  });
  assert.deepEqual(t.unsupported, []);
  assert.equal(t.kql, 'from:"medium.com" to:"me+news@outlook.com" subject:"digest" hasattachments:true');
});

test("Gmail operators Outlook can't express are reported, never dropped silently", () => {
  const t = r.translateCriteria({ from: "news.com", query: "older_than:1y list:weekly category:promotions" });
  assert.deepEqual(t.unsupported, ["age (older than)", "mailing list", "Gmail category"]);
  // The rule that will actually be created keeps only what Outlook can do.
  assert.deepEqual(t.conditions, { senderContains: ["news.com"] });
});

test("plain query words become one body-or-subject phrase, with a note", () => {
  const t = r.translateCriteria({ from: "acme.com", query: "weekly roundup" });
  assert.deepEqual(t.conditions.bodyOrSubjectContains, ["weekly roundup"]);
  assert.equal(t.notes.length, 1);
  const one = r.translateCriteria({ from: "acme.com", query: "roundup" });
  assert.deepEqual(one.notes, []);
});

test("field operators inside the query map where Outlook has the field", () => {
  const t = r.translateCriteria({ subject: "x", query: "from:bob has:attachment" });
  assert.deepEqual(t.conditions.senderContains, ["bob"]);
  assert.equal(t.conditions.hasAttachments, true);
});

test("exceptions translate, and ones Outlook can't express are reported", () => {
  const t = r.translateCriteria({ from: "medium.com", negatedQuery: "from:boss@medium.com important is:starred" });
  assert.deepEqual(t.exceptions, { senderContains: ["boss@medium.com"], bodyOrSubjectContains: ["important"] });
  assert.deepEqual(t.unsupported, ["the exception for read/starred state"]);
});

test("a translation must still name a sender, recipient or subject", () => {
  assert.equal(r.translationIsAnchored(r.translateCriteria({ from: "x" })), true);
  assert.equal(r.translationIsAnchored(r.translateCriteria({ query: "list:foo" })), false);
  assert.equal(r.translationIsAnchored(r.translateCriteria({ hasAttachment: true })), false);
});

test("matching uses Outlook's rule semantics: substring, AND across conditions", () => {
  const t = r.translateCriteria({ from: "medium.com", subject: "daily" });
  assert.equal(r.ruleMatches(t, m()), true);
  assert.equal(r.ruleMatches(t, m({ subject: "Weekly" })), false);
  // Substring of the address, not a whole word — what the rule will do.
  assert.equal(r.ruleMatches(r.translateCriteria({ from: "dium.co" }), m()), true);
  // Sender name counts too.
  assert.equal(r.ruleMatches(r.translateCriteria({ from: "digest" }), m()), true);
  assert.equal(r.ruleMatches(r.translateCriteria({ from: "MEDIUM" }), m()), true);
});

test("any matching exception exempts the message", () => {
  const t = r.translateCriteria({ from: "medium.com", negatedQuery: "from:boss" });
  assert.equal(r.ruleMatches(t, m()), true);
  assert.equal(r.ruleMatches(t, m({ senderAddress: "boss@medium.com" })), false);
});

test("the rule body moves to Deleted Items and never deletes", () => {
  const t = r.translateCriteria({ from: "medium.com", negatedQuery: "from:boss" });
  const body = r.ruleBody(t, "Nexus: from medium.com", "deletedItemsId");
  assert.deepEqual(body.actions, { moveToFolder: "deletedItemsId", stopProcessingRules: false });
  assert.equal(JSON.stringify(body).includes("permanentDelete"), false);
  assert.equal("delete" in body.actions, false);
  assert.deepEqual(body.conditions, { senderContains: ["medium.com"] });
  assert.deepEqual(body.exceptions, { senderContains: ["boss"] });
  const noExceptions = r.ruleBody(r.translateCriteria({ from: "x" }), "n", "d");
  assert.equal("exceptions" in noExceptions, false);
});

test("an existing Outlook rule reads back into filter terms", () => {
  assert.deepEqual(
    r.ruleToCriteria({
      conditions: { senderContains: ["a.com", "b.com"], subjectContains: ["sale"] },
      exceptions: { senderContains: ["vip@a.com"] },
    }),
    {
      from: "a.com or b.com",
      to: undefined,
      subject: "sale",
      hasAttachment: undefined,
      query: undefined,
      negatedQuery: "from:vip@a.com",
    }
  );
});
