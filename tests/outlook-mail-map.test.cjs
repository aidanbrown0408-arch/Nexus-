const test = require("node:test");
const assert = require("node:assert/strict");
const map = require("../.test-build/lib/mail/outlook-map.js");

const msg = (over = {}) => ({
  id: "AAMk1",
  conversationId: "CONV1",
  subject: "Quarterly numbers",
  bodyPreview: "Hi Aidan,\r\n\r\n\r\nHere are the numbers.",
  receivedDateTime: "2026-11-28T15:00:00Z",
  isRead: false,
  from: { emailAddress: { name: "Dana Lee", address: "dana@acme.com" } },
  ...over,
});

test("a Graph message maps to the same summary shape as Gmail, with an ol: id", () => {
  const s = map.graphToSummary(msg());
  assert.deepEqual(s, {
    id: "ol:AAMk1",
    threadId: "ol:CONV1",
    from: "Dana Lee",
    fromEmail: "dana@acme.com",
    subject: "Quarterly numbers",
    snippet: "Hi Aidan, Here are the numbers.",
    date: "2026-11-28T15:00:00.000Z",
    unread: true,
    provider: "microsoft",
  });
});

test("missing subject, sender name and read state read like Gmail's", () => {
  const s = map.graphToSummary(
    msg({ subject: "  ", isRead: true, from: { emailAddress: { address: "x@y.com" } } })
  );
  assert.equal(s.subject, "(no subject)");
  assert.equal(s.from, "x@y.com");
  assert.equal(s.unread, false);
  const noSender = map.graphToSummary(msg({ from: null, sender: null }));
  assert.equal(noSender.from, "(unknown sender)");
});

test("bulk comes from List-Unsubscribe when headers are present, else Focused/Other", () => {
  const withHeader = msg({ internetMessageHeaders: [{ name: "List-Unsubscribe", value: "<x>" }] });
  const withoutHeader = msg({ internetMessageHeaders: [{ name: "Subject", value: "x" }], inferenceClassification: "other" });
  assert.equal(map.isBulk(withHeader), true);
  // Headers were returned and have no List-Unsubscribe: not bulk, even if "other".
  assert.equal(map.isBulk(withoutHeader), false);
  assert.equal(map.isBulk(msg({ inferenceClassification: "other" })), true);
  assert.equal(map.isBulk(msg({ inferenceClassification: "focused" })), false);
  assert.equal(map.graphToSummary(withHeader, { withBulk: true }).bulk, true);
  assert.equal("bulk" in map.graphToSummary(withHeader), false);
});

test("a conversation becomes a thread oldest first, drafts left out, threaded by conversationId", () => {
  const thread = map.graphToThread([
    msg({ id: "m3", receivedDateTime: "2026-11-28T12:00:00Z", isDraft: true, body: { content: "unsent" } }),
    msg({
      id: "m2",
      receivedDateTime: "2026-11-28T11:00:00Z",
      from: { emailAddress: { name: "Me", address: "me@outlook.com" } },
      toRecipients: [{ emailAddress: { name: "Dana Lee", address: "dana@acme.com" } }],
      body: { content: "Thanks!\r\n\r\nOn Tue, Dana wrote:\r\n> old" },
      uniqueBody: { content: "Thanks!" },
      internetMessageId: "<m2@outlook>",
      webLink: "https://outlook.live.com/owa/?ItemID=m2",
    }),
    msg({ id: "m1", receivedDateTime: "2026-11-28T10:00:00Z", body: { content: "First" } }),
  ]);
  assert.deepEqual(thread.messages.map((m) => m.id), ["ol:m1", "ol:m2"]);
  assert.equal(thread.threadId, "ol:CONV1");
  assert.equal(thread.lastMessageId, "ol:m2");
  assert.equal(thread.lastRfcMessageId, "<m2@outlook>");
  assert.equal(thread.messages[1].to, "Dana Lee <dana@acme.com>");
  // The model gets only the new text; the reading pane gets everything.
  assert.equal(thread.messages[1].body, "Thanks!");
  const full = map.graphToThread([msg({ id: "m2", body: { content: "Thanks!\r\n\r\n> old" }, uniqueBody: { content: "Thanks!" } })], { full: true });
  assert.equal(full.messages[0].body, "Thanks!\n\n> old");
  assert.equal(thread.webUrl, "https://outlook.live.com/owa/?ItemID=m2");
});

test("without uniqueBody, quoted replies are stripped the same way as Gmail", () => {
  const t = map.graphToThread([msg({ body: { content: "Yes, Thursday.\nOn Mon, Dana wrote:\n> can you?" } })]);
  assert.equal(t.messages[0].body, "Yes, Thursday.");
});

test("a thread of only drafts is an error, not an empty thread", () => {
  assert.throws(() => map.graphToThread([msg({ isDraft: true })]), /no messages/);
});

test("the reply goes to the newest message from the person being answered", () => {
  const thread = {
    messages: [
      { id: "ol:a", fromEmail: "dana@acme.com" },
      { id: "ol:b", fromEmail: "me@outlook.com" },
      { id: "ol:c", fromEmail: "Dana@Acme.com" },
      { id: "ol:d", fromEmail: "me@outlook.com" },
    ],
  };
  assert.equal(map.replyTargetId(thread, "dana@acme.com"), "ol:c");
  assert.equal(map.replyTargetId(thread, "nobody@x.com"), "ol:d");
});

test("folder restore records round-trip and skip anything malformed", () => {
  const records = [
    { id: "AAMk1", folderId: "inboxId" },
    { id: "AAMk2", folderId: "projectsFolder" },
  ];
  assert.deepEqual(map.decodeRestore(map.encodeRestore(records)), records);
  assert.deepEqual(map.decodeRestore(undefined), []);
  assert.deepEqual(map.decodeRestore("not json"), []);
  assert.deepEqual(map.decodeRestore(JSON.stringify([["a"], ["b", "f"], [1, 2], ["", "x"]])), [
    { id: "b", folderId: "f" },
  ]);
});

test("categories are added and removed without touching the user's own", () => {
  assert.deepEqual(map.withCategory(["Red"], "Receipts"), ["Red", "Receipts"]);
  assert.equal(map.withCategory(["receipts"], "Receipts"), null);
  assert.deepEqual(map.withoutCategory(["Red", "Receipts"], "receipts"), ["Red"]);
  assert.equal(map.withoutCategory(["Red"], "Receipts"), null);
  assert.equal(map.categoryNameFromTagId(map.categoryTagId("Bills")), "Bills");
});

test("OData string literals escape quotes", () => {
  assert.equal(map.odataString("it's"), "'it''s'");
});
