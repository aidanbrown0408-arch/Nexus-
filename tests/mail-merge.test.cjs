const test = require("node:test");
const assert = require("node:assert/strict");
const { mergeMail, mailFloor, gatherMail, unavailableMailboxes } = require("../.test-build/lib/mail/sources.js");
const types = require("../.test-build/lib/mail/types.js");
const { MicrosoftAuthError } = require("../.test-build/lib/microsoft.js");

const mail = (id, date, provider) => ({
  id,
  threadId: `t-${id}`,
  from: "x",
  fromEmail: "x@y.com",
  subject: id,
  snippet: "",
  date,
  unread: true,
  ...(provider ? { provider } : {}),
});

const gmail = [
  mail("g1", "2026-11-28T10:00:00.000Z"),
  mail("g2", "2026-11-28T09:00:00.000Z"),
  mail("g3", "2026-11-28T08:00:00.000Z"),
  mail("g4", "2026-11-28T07:00:00.000Z"),
];
const outlook = [
  mail("ol:o1", "2026-11-27T10:00:00.000Z", "microsoft"),
  mail("ol:o2", "2026-11-27T09:00:00.000Z", "microsoft"),
];

test("one mailbox: the list comes back exactly as it was, just capped", () => {
  assert.deepEqual(mergeMail([gmail], 3, 1), gmail.slice(0, 3));
  assert.deepEqual(mergeMail([gmail, []], 10, 2), gmail);
  assert.deepEqual(mergeMail([], 10, 2), []);
});

test("two mailboxes: newest first, each guaranteed its floor", () => {
  // Gmail's four are all newer, but Outlook still gets its floor of 1.
  const merged = mergeMail([gmail, outlook], 4, 1);
  assert.deepEqual(merged.map((m) => m.id), ["g1", "g2", "g3", "ol:o1"]);
  assert.deepEqual(mergeMail([gmail, outlook], 4, 0).map((m) => m.id), ["g1", "g2", "g3", "g4"]);
  assert.equal(mailFloor(40), 10);
});

test("ids never collide, and every id says which mailbox it's in", () => {
  const merged = mergeMail([gmail, outlook], 10, 2);
  assert.equal(new Set(merged.map((m) => m.id)).size, merged.length);
  assert.deepEqual(merged.map((m) => types.providerOfId(m.id)), [
    "google", "google", "google", "google", "microsoft", "microsoft",
  ]);
  // A Gmail id that happens to look odd is still Gmail; only the prefix decides.
  assert.equal(types.providerOfId("18c2f0a9b3:x"), "google");
  assert.equal(types.fromOutlookRef(types.toOutlookRef("AAMk=")), "AAMk=");
});

test("ids from a mixed selection are grouped per mailbox, order kept", () => {
  const groups = types.groupByProvider(["g1", "ol:a", "g2", "ol:b"]);
  assert.deepEqual([...groups.entries()], [
    ["google", ["g1", "g2"]],
    ["microsoft", ["ol:a", "ol:b"]],
  ]);
});

test("old action log rows (no provider tag) undo against Gmail", () => {
  assert.equal(types.providerOfTarget({ messageIds: "a,b" }), "google");
  assert.equal(types.providerOfTarget({ messageIds: "ol:a", provider: "microsoft" }), "microsoft");
});

function fakeMailbox(provider, list, { fail } = {}) {
  return {
    provider,
    label: provider === "google" ? "Gmail" : "Outlook",
    capabilities: () => ({ read: true, draft: true, modify: true, filters: true }),
    listRecent: async () => {
      if (fail) throw fail;
      return list;
    },
    listInbox: async () => list.map((m) => ({ ...m, bulk: false })),
  };
}

test("both mailboxes connected: one merged list and both statuses ok", async () => {
  const gathered = await gatherMail("u1", 10, {
    open: async (_u, p) => (p === "google" ? fakeMailbox("google", gmail) : fakeMailbox("microsoft", outlook)),
  });
  assert.equal(gathered.messages.length, 6);
  assert.deepEqual(gathered.mailboxes.map((m) => m.provider), ["google", "microsoft"]);
  assert.deepEqual(gathered.status, { google: "ok", microsoft: "ok" });
  assert.equal(gathered.messages.filter((m) => m.provider === "microsoft").length, 2);
});

test("Outlook failing never blocks Gmail: its mail still comes back", async () => {
  const gathered = await gatherMail("u1", 10, {
    open: async (_u, p) => {
      if (p === "microsoft") throw new MicrosoftAuthError("invalid_grant");
      return fakeMailbox("google", gmail);
    },
  });
  assert.deepEqual(gathered.messages.map((m) => m.id), gmail.map((m) => m.id));
  assert.deepEqual(gathered.status, { google: "ok", microsoft: "auth_expired" });
  assert.deepEqual(unavailableMailboxes(gathered.status), ["microsoft"]);
});

test("a mailbox whose read fails is dropped and marked, the other still answers", async () => {
  const gathered = await gatherMail("u1", 10, {
    open: async (_u, p) =>
      p === "google" ? fakeMailbox("google", gmail, { fail: new Error("Gmail 500") }) : fakeMailbox("microsoft", outlook),
  });
  assert.deepEqual(gathered.messages.map((m) => m.id), ["ol:o1", "ol:o2"]);
  assert.deepEqual(gathered.status, { google: "error", microsoft: "ok" });
  assert.ok(gathered.errors.google instanceof Error);
});

test("a Gmail-only user gets exactly Gmail's list: no tags added, no floor applied", async () => {
  const gathered = await gatherMail("u1", 3, {
    open: async (_u, p) => (p === "google" ? fakeMailbox("google", gmail) : null),
  });
  assert.deepEqual(gathered.messages, gmail.slice(0, 3));
  assert.deepEqual(gathered.status, { google: "ok", microsoft: "not_connected" });
  assert.equal(gathered.messages.some((m) => "provider" in m), false);
});

test("triage reads the inbox (with bulk) from every mailbox it may tidy", async () => {
  const gathered = await gatherMail("u1", 10, {
    inbox: true,
    open: async (_u, p) => (p === "google" ? fakeMailbox("google", gmail) : fakeMailbox("microsoft", outlook)),
    only: (m) => m.provider === "microsoft",
  });
  assert.deepEqual(gathered.messages.map((m) => m.id), ["ol:o1", "ol:o2"]);
  assert.ok(gathered.messages.every((m) => m.bulk === false));
});

test("mailboxes already opened aren't opened again, and their statuses carry through", async () => {
  let opens = 0;
  const opened = {
    mailboxes: [fakeMailbox("google", gmail)],
    status: { google: "ok", microsoft: "auth_expired" },
    errors: { microsoft: new MicrosoftAuthError("invalid_grant") },
  };
  const gathered = await gatherMail("u1", 10, {
    opened,
    open: async () => {
      opens++;
      return null;
    },
  });
  assert.equal(opens, 0);
  assert.deepEqual(gathered.messages.map((m) => m.id), gmail.map((m) => m.id));
  assert.deepEqual(gathered.status, { google: "ok", microsoft: "auth_expired" });
  // The caller's own record is left as it was.
  assert.deepEqual(opened.status, { google: "ok", microsoft: "auth_expired" });
});

const { filterTargets } = require("../.test-build/lib/mail/filter-targets.js");

function mailboxWithFilters(provider, filters) {
  return { ...fakeMailbox(provider, []), capabilities: () => ({ read: true, draft: true, modify: true, filters }) };
}

test("filters: with no mailbox named, only the ones allowed to hold rules are used", async () => {
  const open = async (_u, p) => (p === "google" ? mailboxWithFilters("google", true) : mailboxWithFilters("microsoft", false));
  const targets = await filterTargets("u1", null, open);
  assert.equal(targets.ok, true);
  assert.deepEqual(targets.mailboxes.map((m) => m.provider), ["google"]);
});

test("filters: a mailbox the user picked that can't hold rules is reported, not skipped", async () => {
  const open = async (_u, p) => (p === "google" ? mailboxWithFilters("google", true) : mailboxWithFilters("microsoft", false));
  const targets = await filterTargets("u1", ["google", "microsoft"], open);
  assert.equal(targets.ok, false);
  assert.equal(targets.status, 403);
  assert.equal(targets.body.mailbox, "microsoft");
});

test("filters: no mailbox allowed at all is a permission error", async () => {
  const open = async (_u, p) => (p === "google" ? mailboxWithFilters("google", false) : null);
  const targets = await filterTargets("u1", null, open);
  assert.equal(targets.ok, false);
  assert.equal(targets.body.code, "scope_missing");
});
