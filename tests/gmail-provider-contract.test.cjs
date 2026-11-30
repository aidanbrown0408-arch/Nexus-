const test = require("node:test");
const assert = require("node:assert/strict");

// The Gmail provider must be a pure pass-through to the functions that
// did the job before (lib/gmail.ts, lib/filters.ts). Each one is swapped
// for a recorder, so these tests show exactly which original function a
// provider method reaches and with what arguments.
const gmail = require("../.test-build/lib/gmail.js");
const filters = require("../.test-build/lib/filters.js");
const { gmailMailbox } = require("../.test-build/lib/mail/gmail.js");

function record(mod, names) {
  const calls = [];
  const originals = {};
  for (const name of names) {
    originals[name] = mod[name];
    mod[name] = async (...args) => {
      calls.push([name, ...args.slice(1)]);
      if (name === "createReplyDraft") return { draftId: "D1", messageId: "M", threadId: "T", to: "x", subject: "s", body: "b" };
      if (name === "trashMatching") return { ids: ["a"], totalMatched: 1, truncated: false };
      if (name === "listLabels") return [{ id: "Label_1", name: "Receipts", system: false }];
      if (name === "ensureLabel") return { id: "Label_2", name: args[1], system: false };
      return [];
    };
  }
  return { calls, restore: () => Object.assign(mod, originals) };
}

const client = { credentials: { scope: "https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/gmail.settings.basic" } };

test("every Gmail provider method calls the original function with the same arguments", async () => {
  const g = record(gmail, [
    "fetchRecentMessages", "fetchInboxMessages", "fetchThread", "fetchOwnEmail", "createReplyDraft",
    "deleteDraft", "archiveMessages", "unarchiveMessages", "listLabels", "ensureLabel", "applyLabel", "removeLabel",
  ]);
  const f = record(filters, ["previewFilter", "listFilters", "createTrashFilter", "deleteFilter", "trashMatching", "untrashMessages"]);
  try {
    const box = gmailMailbox(client, "user_1");
    await box.listRecent(20, { fresh: true });
    await box.listInbox(40);
    await box.fetchThread("m1", { full: true });
    await box.ownAddress();
    const draft = await box.createReplyDraft({ threadId: "T" }, "dana@acme.com", "hi");
    await box.deleteDraft({ draftId: "D1", threadId: "T" });
    await box.archive(["a", "b"]);
    await box.unarchive({ messageIds: "a,b" });
    await box.listTags();
    await box.ensureTag("Bills");
    await box.tag(["a"], { id: "Label_2", name: "Bills" });
    await box.untag({ messageIds: "a", labelId: "Label_2" });
    await box.previewFilter({ from: "x.com" });
    await box.listFilters();
    await box.createTrashFilter({ from: "x.com" });
    await box.deleteFilter("F1");
    const sweep = await box.trashMatching({ from: "x.com" });
    await box.untrash({ messageIds: "a" });

    assert.deepEqual(g.calls, [
      ["fetchRecentMessages", 20, "user_1", { fresh: true }],
      ["fetchInboxMessages", 40],
      ["fetchThread", "m1", { full: true }],
      ["fetchOwnEmail"],
      ["createReplyDraft", { threadId: "T" }, "dana@acme.com", "hi"],
      ["deleteDraft", "D1"],
      ["archiveMessages", ["a", "b"]],
      ["unarchiveMessages", ["a", "b"]],
      ["listLabels"],
      ["ensureLabel", "Bills"],
      ["applyLabel", ["a"], "Label_2"],
      ["removeLabel", ["a"], "Label_2"],
    ]);
    assert.deepEqual(f.calls, [
      ["previewFilter", { from: "x.com" }],
      ["listFilters"],
      ["createTrashFilter", { from: "x.com" }],
      ["deleteFilter", "F1"],
      ["trashMatching", { from: "x.com" }],
      ["untrashMessages", ["a"]],
    ]);
    // Same Gmail draft link as before, and nothing extra in the undo row.
    assert.equal(draft.url, "https://mail.google.com/mail/u/0/#drafts?compose=D1");
    assert.deepEqual(draft.undo, {});
    assert.deepEqual(sweep.undo, {});
  } finally {
    g.restore();
    f.restore();
  }
});

test("Gmail permissions map to the same checks the routes used before", () => {
  const box = gmailMailbox(client, "u");
  assert.deepEqual(box.capabilities(), { read: true, draft: true, modify: true, filters: true });
  const readOnly = gmailMailbox({ credentials: { scope: "https://www.googleapis.com/auth/gmail.readonly" } }, "u");
  assert.deepEqual(readOnly.capabilities(), { read: true, draft: false, modify: false, filters: false });
});

test("a Gmail draft or filter that's already gone counts as undone", async () => {
  const notFound = Object.assign(new Error("gone"), { code: 404 });
  const origDraft = gmail.deleteDraft;
  const origFilter = filters.deleteFilter;
  gmail.deleteDraft = async () => { throw notFound; };
  filters.deleteFilter = async () => { throw notFound; };
  try {
    const box = gmailMailbox(client, "u");
    await box.deleteDraft({ draftId: "D" });
    await box.deleteFilter("F", { ignoreMissing: true });
    await assert.rejects(box.deleteFilter("F"));
  } finally {
    gmail.deleteDraft = origDraft;
    filters.deleteFilter = origFilter;
  }
});
