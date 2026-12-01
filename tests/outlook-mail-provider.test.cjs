const test = require("node:test");
const assert = require("node:assert/strict");
const { outlookMailbox } = require("../.test-build/lib/mail/outlook.js");
const { retryDelayMs, graphRequest, GraphError } = require("../.test-build/lib/graph.js");

// A tiny fake Outlook mailbox behind a fake Graph. Every request it
// receives — including each one inside a $batch — is recorded, so the
// tests can assert what was (and wasn't) ever called.
function fakeGraph(options = {}) {
  const folders = { inbox: "F-inbox", archive: "F-archive", deleteditems: "F-deleted", drafts: "F-drafts" };
  // Some mailboxes have no well-known Archive folder; Nexus then makes an
  // ordinary top-level folder called "Archive".
  if (options.noArchive) delete folders.archive;
  const userFolders = [];
  const wk = (v) => folders[v] ?? v;
  const person = (name, address) => ({ emailAddress: { name, address } });
  const messages = new Map(
    [
      { id: "m1", conversationId: "c1", parentFolderId: "F-inbox", subject: "Your daily read", from: person("Medium", "noreply@medium.com"), bodyPreview: "stories", receivedDateTime: "2026-11-28T10:00:00Z", isRead: false, categories: [] },
      { id: "m2", conversationId: "c2", parentFolderId: "F-projects", subject: "Weekly digest", from: person("Medium", "noreply@medium.com"), bodyPreview: "more", receivedDateTime: "2026-11-27T10:00:00Z", isRead: true, categories: ["Red"] },
      { id: "m3", conversationId: "c3", parentFolderId: "F-inbox", subject: "Contract", from: person("Dana", "dana@acme.com"), bodyPreview: "please sign", receivedDateTime: "2026-11-26T10:00:00Z", isRead: false, categories: ["Receipts"] },
      { id: "m4", conversationId: "c1", parentFolderId: "F-deleted", subject: "Old medium", from: person("Medium", "noreply@medium.com"), bodyPreview: "x", receivedDateTime: "2026-11-01T10:00:00Z", isRead: true, categories: [] },
    ].map((m) => [m.id, m])
  );
  const rules = [];
  const calls = [];

  function handle(method, path, query, body, headers) {
    calls.push({ method, path, query, body, prefer: headers?.Prefer ?? headers?.prefer ?? "" });
    let match;
    if (method === "GET" && (match = path.match(/^\/me\/mailFolders\/(\w+)$/))) {
      return folders[match[1]] ? [200, { id: folders[match[1]] }] : [404, { error: { code: "ErrorFolderNotFound" } }];
    }
    if (path === "/me/mailFolders") {
      if (method === "POST") {
        // Outlook refuses a second top-level folder with the same name.
        if (userFolders.some((f) => f.displayName === body.displayName)) {
          return [409, { error: { code: "ErrorFolderExists" } }];
        }
        const folder = { id: `F-user-${userFolders.length + 1}`, displayName: body.displayName };
        userFolders.push(folder);
        return [201, folder];
      }
      const wanted = /displayName eq '(.*)'/.exec(query.$filter ?? "")?.[1];
      return [200, { value: userFolders.filter((f) => wanted === undefined || f.displayName === wanted) }];
    }
    if (method === "GET" && path === "/me/mailFolders/inbox/messages") {
      return [200, { value: [...messages.values()].filter((m) => m.parentFolderId === "F-inbox") }];
    }
    if (method === "GET" && path === "/me/messages") {
      return [200, { value: [...messages.values()] }];
    }
    if (method === "GET" && (match = path.match(/^\/me\/messages\/([^/]+)$/))) {
      const m = messages.get(decodeURIComponent(match[1]));
      return m ? [200, m] : [404, { error: { code: "ErrorItemNotFound" } }];
    }
    if (method === "POST" && (match = path.match(/^\/me\/messages\/([^/]+)\/move$/))) {
      const m = messages.get(decodeURIComponent(match[1]));
      if (!m) return [404, {}];
      m.parentFolderId = wk(body.destinationId);
      return [201, m];
    }
    if (method === "PATCH" && (match = path.match(/^\/me\/messages\/([^/]+)$/))) {
      const m = messages.get(decodeURIComponent(match[1]));
      Object.assign(m, body);
      return [200, m];
    }
    if (method === "POST" && (match = path.match(/^\/me\/messages\/([^/]+)\/createReply$/))) {
      const draft = { id: "d1", isDraft: true, parentFolderId: "F-drafts", subject: "RE: Contract", webLink: "https://outlook.live.com/d1" };
      messages.set("d1", draft);
      return [201, draft];
    }
    if (method === "DELETE" && (match = path.match(/^\/me\/messages\/([^/]+)$/))) {
      const m = messages.get(decodeURIComponent(match[1]));
      if (!m) return [404, { error: { code: "ErrorItemNotFound" } }];
      m.parentFolderId = "F-deleted";
      return [204, null];
    }
    if (path === "/me/mailFolders/inbox/messageRules") {
      if (method === "POST") {
        rules.push({ id: `r${rules.length + 1}`, ...body });
        return [201, rules[rules.length - 1]];
      }
      return [200, { value: rules }];
    }
    if (method === "DELETE" && (match = path.match(/^\/me\/mailFolders\/inbox\/messageRules\/(.+)$/))) {
      const i = rules.findIndex((r) => r.id === match[1]);
      if (i === -1) return [404, { error: { code: "ErrorItemNotFound" } }];
      rules.splice(i, 1);
      return [204, null];
    }
    if (path === "/me/outlook/masterCategories") {
      return method === "GET" ? [200, { value: [{ displayName: "Receipts" }] }] : [201, body];
    }
    return [400, { error: { code: "unexpected", message: `${method} ${path}` } }];
  }

  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    assert.equal(u.origin, "https://graph.microsoft.com");
    const path = u.pathname.replace(/^\/v1\.0/, "");
    const body = init.body ? JSON.parse(init.body) : undefined;
    if (path === "/$batch") {
      const responses = body.requests.map((r) => {
        const inner = new URL(`https://graph.microsoft.com/v1.0${r.url}`);
        const [status, b] = handle(r.method, inner.pathname.replace(/^\/v1\.0/, ""), Object.fromEntries(inner.searchParams), r.body, r.headers);
        return { id: r.id, status, body: b };
      });
      calls.push({ method: "POST", path: "/$batch", prefer: "" });
      return new Response(JSON.stringify({ responses }), { status: 200 });
    }
    const [status, b] = handle(init.method ?? "GET", path, Object.fromEntries(u.searchParams), body, init.headers);
    return new Response(b === null ? null : JSON.stringify(b), { status });
  };

  return { fetch, messages, rules, calls, userFolders };
}

async function withGraph(fn, options) {
  const graph = fakeGraph(options);
  const original = globalThis.fetch;
  globalThis.fetch = graph.fetch;
  try {
    const box = outlookMailbox(
      { accessToken: "token" },
      `user-${Math.random()}`,
      { enabled: true, granted: true, rulesGranted: true }
    );
    await fn(box, graph);
  } finally {
    globalThis.fetch = original;
  }
  // The rule this whole file exists for: nothing Nexus does in Outlook
  // can send mail or delete it for good.
  for (const call of graph.calls) {
    assert.doesNotMatch(
      call.path,
      /\/(send|reply|replyAll|forward|sendMail|permanentDelete)$/i,
      `forbidden endpoint called: ${call.method} ${call.path}`
    );
  }
  return graph;
}

test("the inbox list maps Graph messages and asks for immutable ids", async () => {
  await withGraph(async (box, graph) => {
    const list = await box.listRecent(20);
    assert.deepEqual(list.map((m) => m.id), ["ol:m1", "ol:m3"]);
    assert.ok(list.every((m) => m.provider === "microsoft"));
    const call = graph.calls.find((c) => c.path === "/me/mailFolders/inbox/messages");
    assert.match(call.prefer, /IdType="ImmutableId"/);
  });
});

test("archive records each message's folder and undo puts it back there", async () => {
  await withGraph(async (box, graph) => {
    // m2 lives in a project folder, not the Inbox.
    const undo = await box.archive(["ol:m1", "ol:m2"]);
    assert.equal(undo.provider, "microsoft");
    assert.equal(graph.messages.get("m1").parentFolderId, "F-archive");
    assert.equal(graph.messages.get("m2").parentFolderId, "F-archive");
    await box.unarchive({ messageIds: "ol:m1,ol:m2", ...undo });
    assert.equal(graph.messages.get("m1").parentFolderId, "F-inbox");
    assert.equal(graph.messages.get("m2").parentFolderId, "F-projects");
  });
});

test("without a well-known Archive folder, one 'Archive' folder is made once and reused", async () => {
  await withGraph(
    async (box, graph) => {
      await box.archive(["ol:m1"]);
      // A second archive must find the folder made by the first, not try
      // to create it again (Outlook would refuse the duplicate name).
      await box.archive(["ol:m3"]);
      assert.equal(graph.userFolders.length, 1);
      assert.equal(graph.messages.get("m1").parentFolderId, "F-user-1");
      assert.equal(graph.messages.get("m3").parentFolderId, "F-user-1");
    },
    { noArchive: true }
  );
});

test("an existing 'Archive' folder is used rather than made again", async () => {
  await withGraph(
    async (box, graph) => {
      graph.userFolders.push({ id: "F-mine", displayName: "Archive" });
      await box.archive(["ol:m1"]);
      assert.equal(graph.userFolders.length, 1);
      assert.equal(graph.messages.get("m1").parentFolderId, "F-mine");
    },
    { noArchive: true }
  );
});

test("a message that can't be found isn't recorded, so undo never 'restores' it", async () => {
  await withGraph(async (box, graph) => {
    const undo = await box.archive(["ol:m1", "ol:missing"]);
    assert.deepEqual(JSON.parse(undo.restore), [["m1", "F-inbox"]]);
    await assert.rejects(box.archive(["ol:missing"]), (err) => err instanceof GraphError);
    assert.equal(graph.messages.get("m1").parentFolderId, "F-archive");
  });
});

test("a backlog sweep moves to Deleted Items (never permanent) and undo restores each folder", async () => {
  await withGraph(async (box, graph) => {
    const result = await box.trashMatching({ from: "medium.com" });
    // m4 was already in Deleted Items, and Dana's mail doesn't match.
    assert.deepEqual(result.ids.sort(), ["ol:m1", "ol:m2"]);
    assert.equal(result.totalMatched, 2);
    assert.equal(graph.messages.get("m1").parentFolderId, "F-deleted");
    assert.equal(graph.messages.get("m3").parentFolderId, "F-inbox");
    await box.untrash({ messageIds: result.ids.join(","), ...result.undo });
    assert.equal(graph.messages.get("m1").parentFolderId, "F-inbox");
    assert.equal(graph.messages.get("m2").parentFolderId, "F-projects");
  });
});

test("the preview shows exactly what the rule would catch, and names what Outlook can't do", async () => {
  await withGraph(async (box) => {
    const preview = await box.previewFilter({ from: "medium.com", query: "older_than:1y" });
    assert.deepEqual(preview.messages.map((m) => m.id), ["ol:m1", "ol:m2"]);
    assert.equal(preview.totalEstimate, 2);
    assert.deepEqual(preview.unsupported, ["age (older than)"]);
    await assert.rejects(box.previewFilter({ query: "list:x" }), /match everything/);
  });
});

test("a rule is created as 'move to Deleted Items', and removed on undo", async () => {
  await withGraph(async (box, graph) => {
    const filter = await box.createTrashFilter({ from: "medium.com", negatedQuery: "from:editor" });
    assert.match(filter.id, /^ol:rule:/);
    const rule = graph.rules[0];
    assert.deepEqual(rule.actions, { moveToFolder: "F-deleted", stopProcessingRules: false });
    assert.deepEqual(rule.conditions, { senderContains: ["medium.com"] });
    assert.deepEqual(rule.exceptions, { senderContains: ["editor"] });
    const listed = await box.listFilters();
    assert.equal(listed[0].trashes, true);
    await box.deleteFilter(filter.id);
    assert.equal(graph.rules.length, 0);
    // Already gone counts as removed when undoing.
    await box.deleteFilter(filter.id, { ignoreMissing: true });
    await assert.rejects(box.deleteFilter(filter.id));
  });
});

test("a reply is saved as a draft with createReply, and undo deletes only the draft", async () => {
  await withGraph(async (box, graph) => {
    const thread = {
      threadId: "ol:c3",
      subject: "Contract",
      messages: [{ id: "ol:m3", fromEmail: "dana@acme.com" }],
    };
    const draft = await box.createReplyDraft(thread, "dana@acme.com", "Signed, thanks.");
    assert.equal(draft.draftId, "ol:d1");
    assert.equal(draft.url, "https://outlook.live.com/d1");
    const call = graph.calls.find((c) => c.path.endsWith("/createReply"));
    assert.equal(call.path, "/me/messages/m3/createReply");
    assert.deepEqual(call.body, { comment: "Signed, thanks." });
    await box.deleteDraft({ draftId: draft.draftId, ...draft.undo });
    assert.equal(graph.messages.get("d1").parentFolderId, "F-deleted");
    assert.equal(graph.messages.get("m3").parentFolderId, "F-inbox");
    // Deleting a draft the user already removed is fine.
    await box.deleteDraft({ draftId: "ol:nope" });
  });
});

test("categories: only messages that didn't have it are tagged, and undo removes only those", async () => {
  await withGraph(async (box, graph) => {
    const tag = await box.ensureTag("receipts");
    assert.deepEqual(tag, { id: "ol:cat:Receipts", name: "Receipts" });
    const undo = await box.tag(["ol:m1", "ol:m3"], tag);
    // m3 already carried Receipts, so only m1 is recorded.
    assert.equal(undo.tagged, "ol:m1");
    assert.deepEqual(graph.messages.get("m1").categories, ["Receipts"]);
    await box.untag({ messageIds: "ol:m1,ol:m3", labelId: tag.id, ...undo });
    assert.deepEqual(graph.messages.get("m1").categories, []);
    assert.deepEqual(graph.messages.get("m3").categories, ["Receipts"]);
  });
});

test("no Outlook mail method ever reaches a send or permanent-delete endpoint", async () => {
  const graph = await withGraph(async (box) => {
    await box.listRecent(5);
    await box.listInbox(5);
    await box.archive(["ol:m1"]);
    await box.tag(["ol:m3"], { id: "ol:cat:Bills", name: "Bills" });
    await box.previewFilter({ from: "medium.com" });
    const f = await box.createTrashFilter({ from: "medium.com" });
    await box.deleteFilter(f.id);
    await box.trashMatching({ from: "dana" });
    await box.createReplyDraft(
      { threadId: "ol:c3", subject: "x", messages: [{ id: "ol:m3", fromEmail: "dana@acme.com" }] },
      "dana@acme.com",
      "hi"
    );
  });
  assert.ok(graph.calls.length > 15);
});

test("capabilities follow the user's mail switch and Microsoft's grant", () => {
  const off = outlookMailbox({ accessToken: "t" }, "u", { enabled: false, granted: true, rulesGranted: true });
  assert.deepEqual(off.capabilities(), { read: false, draft: false, modify: false, filters: false });
  const noRules = outlookMailbox({ accessToken: "t" }, "u", { enabled: true, granted: true, rulesGranted: false });
  assert.deepEqual(noRules.capabilities(), { read: true, draft: true, modify: true, filters: false });
});

test("throttling: Retry-After honoured when short, backoff without it, then give up", () => {
  assert.equal(retryDelayMs(0, "2"), 2000);
  assert.equal(retryDelayMs(0, "0"), 250);
  assert.equal(retryDelayMs(0, "60"), null);
  assert.equal(retryDelayMs(0, null, () => 0), 500);
  assert.equal(retryDelayMs(1, null, () => 0.5), 1500);
  assert.equal(retryDelayMs(2, null), null);
});

test("a long Retry-After is reported as throttled instead of waited out", async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response("{}", { status: 429, headers: { "Retry-After": "120" } });
  };
  try {
    await assert.rejects(graphRequest({ accessToken: "t" }, "GET", "/me/messages"), (err) => {
      assert.equal(err.code, "throttled");
      return true;
    });
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = original;
  }
});
