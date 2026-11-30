const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const ms = require("../.test-build/lib/microsoft.js");
const { GraphError } = require("../.test-build/lib/graph.js");

// Least privilege: exactly these, and no mail scope until Prompt 2 asks
// for it incrementally.
test("asks for exactly the calendar-only scope set", () => {
  assert.deepEqual([...ms.MICROSOFT_SCOPES].sort(), [
    "Calendars.ReadWrite",
    "User.Read",
    "email",
    "offline_access",
    "openid",
    "profile",
  ]);
  assert.ok(!ms.MICROSOFT_SCOPES.some((s) => /^mail\./i.test(s)));
});

test("hasScope matches bare and resource-qualified names, case-insensitively, whole members only", () => {
  const granted =
    "openid profile email https://graph.microsoft.com/Calendars.ReadWrite https://graph.microsoft.com/User.Read";
  assert.ok(ms.hasScope(granted, "Calendars.ReadWrite"));
  assert.ok(ms.hasScope("calendars.readwrite user.read", "Calendars.ReadWrite"));
  assert.ok(!ms.hasScope("Calendars.Read", "Calendars.ReadWrite"));
  assert.ok(!ms.hasScope("Calendars.ReadWrite", "Calendars.Read"));
  assert.ok(!ms.hasScope(null, "User.Read"));
  assert.deepEqual(ms.missingScopes("User.Read"), ["Calendars.ReadWrite"]);
  assert.deepEqual(ms.missingScopes(granted), []);
});

test("PKCE challenge is S256 of the verifier, base64url", () => {
  const { verifier, challenge } = ms.createPkcePair();
  assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(challenge, createHash("sha256").update(verifier).digest("base64url"));
  assert.notEqual(ms.createPkcePair().verifier, verifier);
});

test("the state cookie round-trips and rejects malformed values", () => {
  const encoded = ms.encodeOAuthState("nonce_1", "verifier-2", "user_2abc:odd");
  assert.deepEqual(ms.decodeOAuthState(encoded), {
    nonce: "nonce_1",
    verifier: "verifier-2",
    userId: "user_2abc:odd",
  });
  for (const bad of ["", "nonce", "nonce:verifier", ":v:u", "n::u", "n:v:"]) {
    assert.equal(ms.decodeOAuthState(bad), null, bad);
  }
});

test("the authorize URL uses the common tenant, PKCE, and the configured redirect", () => {
  process.env.MICROSOFT_CLIENT_ID = "client-123";
  process.env.MICROSOFT_CLIENT_SECRET = "secret";
  process.env.MICROSOFT_REDIRECT_URI = "http://localhost:3000/api/microsoft/callback";
  const url = new URL(ms.buildAuthorizeUrl({ state: "s1", codeChallenge: "c1" }));
  assert.equal(url.origin + url.pathname, "https://login.microsoftonline.com/common/oauth2/v2.0/authorize");
  assert.equal(url.searchParams.get("client_id"), "client-123");
  assert.equal(url.searchParams.get("redirect_uri"), "http://localhost:3000/api/microsoft/callback");
  assert.equal(url.searchParams.get("code_challenge"), "c1");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("state"), "s1");
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("scope"), ms.MICROSOFT_SCOPES.join(" "));
});

test("auth failures mean reconnect; our own misconfiguration and outages don't", () => {
  const tokenErr = (error, codes = []) => new ms.MicrosoftTokenError(error, codes, "");
  assert.ok(ms.isMicrosoftAuthFailure(new ms.MicrosoftAuthError("no_refresh_token")));
  assert.ok(ms.isMicrosoftAuthFailure(tokenErr("invalid_grant", [70008])));
  assert.ok(ms.isMicrosoftAuthFailure(tokenErr("interaction_required", [50076])));
  assert.ok(ms.isMicrosoftAuthFailure(tokenErr("http_400", [700082])));
  assert.ok(ms.isMicrosoftAuthFailure(new GraphError(401, "InvalidAuthenticationToken", "x")));
  // A wrong client secret is ours to fix — reconnecting can't help.
  assert.ok(!ms.isMicrosoftAuthFailure(tokenErr("invalid_client", [7000215])));
  assert.ok(!ms.isMicrosoftAuthFailure(new GraphError(503, "ServiceUnavailable", "x")));
  assert.ok(!ms.isMicrosoftAuthFailure(new Error("socket hang up")));

  const { body, status } = ms.microsoftFailureResponse(tokenErr("invalid_grant"), "fallback");
  assert.equal(status, 401);
  assert.equal(body.code, "reauth_required");
});

test("token exchange sends the verifier and never leaks the code into errors", async () => {
  const realFetch = globalThis.fetch;
  let sent;
  globalThis.fetch = async (_url, init) => {
    sent = new URLSearchParams(init.body);
    return new Response(
      JSON.stringify({
        error: "invalid_grant",
        error_codes: [70008],
        error_description: "AADSTS70008: The provided authorization code or refresh token has expired.\r\nTrace ID: abc",
      }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  };
  try {
    await assert.rejects(ms.exchangeCode("secret-code", "the-verifier"), (err) => {
      assert.ok(err instanceof ms.MicrosoftTokenError);
      assert.ok(ms.isMicrosoftAuthFailure(err));
      assert.ok(!err.message.includes("secret-code"));
      assert.ok(!err.message.includes("Trace ID"));
      return true;
    });
    assert.equal(sent.get("code_verifier"), "the-verifier");
    assert.equal(sent.get("grant_type"), "authorization_code");
    assert.equal(sent.get("redirect_uri"), "http://localhost:3000/api/microsoft/callback");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("id_token claims are read for the tenant only", () => {
  const payload = Buffer.from(JSON.stringify({ tid: ms.PERSONAL_ACCOUNT_TENANT, preferred_username: "me@outlook.com" })).toString("base64url");
  const claims = ms.readIdTokenClaims(`x.${payload}.y`);
  assert.equal(claims.tid, ms.PERSONAL_ACCOUNT_TENANT);
  assert.deepEqual(ms.readIdTokenClaims("garbage"), {});
  assert.deepEqual(ms.readIdTokenClaims(undefined), {});
});
