const test = require("node:test");
const assert = require("node:assert/strict");
const ms = require("../.test-build/lib/microsoft.js");

test("mail scopes are exactly Mail.ReadWrite and MailboxSettings.ReadWrite", () => {
  assert.deepEqual(ms.MICROSOFT_MAIL_SCOPES, ["Mail.ReadWrite", "MailboxSettings.ReadWrite"]);
  const everything = ms.scopesFor(true).join(" ");
  for (const forbidden of ["Mail.Send", "Mail.ReadWrite.Shared", ".default"]) {
    assert.equal(everything.includes(forbidden), false, forbidden);
  }
});

test("calendar-only users are never asked for mail", () => {
  assert.deepEqual(ms.scopesFor(false), ms.MICROSOFT_SCOPES);
  assert.ok(!ms.MICROSOFT_SCOPES.some((s) => /^mail/i.test(s)));
  assert.deepEqual(ms.scopesFor(true), [...ms.MICROSOFT_SCOPES, ...ms.MICROSOFT_MAIL_SCOPES]);
});

test("a refresh asks for exactly what the user granted, so mail can't silently drop", () => {
  assert.deepEqual(ms.scopesForGrant("openid User.Read Calendars.ReadWrite"), ms.scopesFor(false));
  assert.deepEqual(
    ms.scopesForGrant("User.Read Calendars.ReadWrite https://graph.microsoft.com/Mail.ReadWrite"),
    ms.scopesFor(true)
  );
  // Mail.Read alone is not Mail.ReadWrite.
  assert.deepEqual(ms.scopesForGrant("User.Read Mail.Read"), ms.scopesFor(false));
});

test("the state cookie carries the mail choice and still reads old values", () => {
  const withMail = ms.encodeOAuthState("nonce_1", "verifier-2", "user_2abc:odd", { mail: true });
  assert.deepEqual(ms.decodeOAuthState(withMail), {
    nonce: "nonce_1",
    verifier: "verifier-2",
    userId: "user_2abc:odd",
    mail: true,
  });
  const old = ms.encodeOAuthState("nonce_1", "verifier-2", "user_x");
  assert.deepEqual(ms.decodeOAuthState(old), { nonce: "nonce_1", verifier: "verifier-2", userId: "user_x" });
  assert.equal(ms.decodeOAuthState(".mail:v:u"), null);
  assert.equal(ms.decodeOAuthState("a.b:v:u"), null);
});

test("the consent URL asks for mail only when mail is on", () => {
  process.env.MICROSOFT_CLIENT_ID = "client-123";
  process.env.MICROSOFT_CLIENT_SECRET = "secret";
  process.env.MICROSOFT_REDIRECT_URI = "http://localhost:3000/api/microsoft/callback";
  const off = new URL(ms.buildAuthorizeUrl({ state: "s", codeChallenge: "c" }));
  const on = new URL(ms.buildAuthorizeUrl({ state: "s", codeChallenge: "c", scopes: ms.scopesFor(true) }));
  assert.equal(off.searchParams.get("scope").includes("Mail.ReadWrite"), false);
  assert.ok(on.searchParams.get("scope").split(" ").includes("Mail.ReadWrite"));
  assert.ok(on.searchParams.get("scope").split(" ").includes("MailboxSettings.ReadWrite"));
});

test("the code is redeemed for the scopes the consent screen asked for", async () => {
  const seen = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    seen.push(new URLSearchParams(init.body).get("scope"));
    return new Response(JSON.stringify({ access_token: "a" }), { status: 200 });
  };
  try {
    await ms.exchangeCode("code", "verifier", ms.scopesFor(true));
    await ms.exchangeCode("code", "verifier");
  } finally {
    globalThis.fetch = original;
  }
  assert.ok(seen[0].includes("Mail.ReadWrite"));
  assert.equal(seen[1].includes("Mail.ReadWrite"), false);
});
