import { createHash, randomBytes } from "crypto";
import { getSupabaseAdmin, type MicrosoftTokenRow } from "./supabase";
import { isEncryptionConfigured, isSealed, openSecret, sealSecret } from "./crypto";
import { cached, cacheKeys, invalidate } from "./ttl-cache";
import { GraphError, graphRequest } from "./graph";

// Microsoft accounts — Outlook.com, Hotmail, Live, and work or school
// Microsoft 365 — through the Microsoft identity platform.
//
// Shaped after lib/google.ts on purpose: same state-cookie nonce, same
// sealed tokens, same "auth failure means reconnect, anything else is
// ours" split, same per-user client cache. The differences are
// Microsoft's, and each one is noted where it bites:
//
//   - The "common" authority, so one app registration serves personal
//     and work accounts alike.
//   - PKCE on top of the client secret. Microsoft recommends it for
//     confidential clients too; it binds the code to the browser that
//     started the flow, which the state nonce alone doesn't.
//   - Refresh tokens rotate. Every refresh hands back a new one and the
//     new one is what has to be stored.
//   - There is no per-app revoke. See disconnectMicrosoft.

// The httpOnly cookie carrying `nonce:codeVerifier:userId` between the
// connect redirect and the callback. Separate from Google's so the two
// flows can't consume each other's state.
export const MICROSOFT_OAUTH_STATE_COOKIE = "nexus_microsoft_oauth_state";

const AUTHORITY = "https://login.microsoftonline.com/common/oauth2/v2.0";

// The tenant id Microsoft uses for every personal (consumer) account.
export const PERSONAL_ACCOUNT_TENANT = "9188040d-6c67-4c5b-b112-36a304b66dad";

// --- scopes ---------------------------------------------------------------

// Sign-in itself. These three are OpenID Connect scopes, not Graph
// permissions: they get us an id_token naming the account, nothing more.
export const OPENID_SCOPE = "openid";
export const PROFILE_SCOPE = "profile";
export const EMAIL_SCOPE = "email";
// A refresh token. Without it the connection dies an hour after it's
// made. Microsoft doesn't echo it back in the granted `scope` string; a
// refresh token arriving is how its grant shows up.
export const OFFLINE_ACCESS_SCOPE = "offline_access";
// The signed-in user's own profile — their email address and id, so the
// UI can say which Microsoft account is connected. Read-only, self only.
export const USER_READ_SCOPE = "User.Read";
// Read and write the user's own calendars. The first Microsoft scope
// that lets Nexus do something other people find out about: Outlook
// emails guests when a meeting is changed or deleted and, unlike Google,
// offers no way to stay quiet (see lib/outlook.ts). The routes treat it
// accordingly.
export const CALENDARS_READWRITE_SCOPE = "Calendars.ReadWrite";

// Mail, asked for only when the user turns mail on for their Microsoft
// account (incremental consent), so someone who connected for the
// calendar never sees a mail consent screen.
//
// Read the user's mail, save reply drafts, move messages (Archive,
// Deleted Items, and back again for undo) and set categories. Mail.Read
// can't create a draft or move anything, and Graph has no narrower
// "drafts only" or "move only" delegated permission. It does NOT allow
// sending: that's Mail.Send, which Nexus never requests.
export const MAIL_READWRITE_SCOPE = "Mail.ReadWrite";
// Create, list and delete inbox rules (Graph's messageRules require it)
// and add a category to the user's master list so a new one shows up in
// Outlook's own UI. MailboxSettings.Read can't write rules.
export const MAILBOX_SETTINGS_READWRITE_SCOPE = "MailboxSettings.ReadWrite";

// Never requested, on purpose: Mail.Send (Nexus never sends),
// Mail.ReadWrite.Shared (other people's mailboxes), and any application
// (app-only) permission — every scope here is delegated.
export const MICROSOFT_MAIL_SCOPES = [MAIL_READWRITE_SCOPE, MAILBOX_SETTINGS_READWRITE_SCOPE];

// Every Microsoft scope asked for at connect time when mail is off.
// Least privilege: no mail scopes until there's a reason to use them.
export const MICROSOFT_SCOPES = [
  OPENID_SCOPE,
  PROFILE_SCOPE,
  EMAIL_SCOPE,
  OFFLINE_ACCESS_SCOPE,
  USER_READ_SCOPE,
  CALENDARS_READWRITE_SCOPE,
];

// The Graph permissions that have to be in the granted scope string for
// the connection to be complete. The OIDC scopes and offline_access
// aren't reliably echoed back, so they aren't checked here.
export const MICROSOFT_REQUIRED_SCOPES = [USER_READ_SCOPE, CALENDARS_READWRITE_SCOPE];

/** The scopes to ask for: the calendar set, plus mail when it's on. */
export function scopesFor(mail: boolean): string[] {
  return mail ? [...MICROSOFT_SCOPES, ...MICROSOFT_MAIL_SCOPES] : MICROSOFT_SCOPES;
}

/**
 * The scope set this user's grant was made for, judged from what was
 * granted. Used on refresh, so a token refresh asks for exactly what the
 * user agreed to — never narrower (which would silently switch mail off)
 * and never wider (which would fail).
 */
export function scopesForGrant(storedScope: string | null | undefined): string[] {
  return scopesFor(hasScope(storedScope, MAIL_READWRITE_SCOPE));
}

const GRAPH_RESOURCE_PREFIX = "https://graph.microsoft.com/";

// Microsoft writes granted Graph scopes either bare ("Calendars.ReadWrite")
// or resource-qualified ("https://graph.microsoft.com/Calendars.ReadWrite"),
// and treats them case-insensitively. Normalise both sides before
// comparing, and match whole members — "Calendars.Read" must not satisfy
// "Calendars.ReadWrite" or the reverse.
function normaliseScope(scope: string): string {
  const s = scope.trim();
  return (s.toLowerCase().startsWith(GRAPH_RESOURCE_PREFIX)
    ? s.slice(GRAPH_RESOURCE_PREFIX.length)
    : s
  ).toLowerCase();
}

export function hasScope(
  storedScope: string | null | undefined,
  scope: string
): boolean {
  if (!storedScope) return false;
  const wanted = normaliseScope(scope);
  return storedScope.split(/\s+/).filter(Boolean).map(normaliseScope).includes(wanted);
}

export function missingScopes(
  storedScope: string | null | undefined,
  wanted: string[] = MICROSOFT_REQUIRED_SCOPES
): string[] {
  return wanted.filter((scope) => !hasScope(storedScope, scope));
}

// --- configuration --------------------------------------------------------

type MicrosoftConfig = { clientId: string; clientSecret: string; redirectUri: string };

export function getMicrosoftConfig(): MicrosoftConfig {
  const clientId = process.env.MICROSOFT_CLIENT_ID;
  const clientSecret = process.env.MICROSOFT_CLIENT_SECRET;
  const redirectUri = process.env.MICROSOFT_REDIRECT_URI;
  if (!clientId || !clientSecret || !redirectUri) {
    throw new Error(
      "Microsoft OAuth is not configured. Set MICROSOFT_CLIENT_ID, MICROSOFT_CLIENT_SECRET, and MICROSOFT_REDIRECT_URI in .env.local."
    );
  }
  return { clientId, clientSecret, redirectUri };
}

export function isMicrosoftConfigured(): boolean {
  try {
    getMicrosoftConfig();
    return true;
  } catch {
    return false;
  }
}

// --- PKCE and the authorize URL -------------------------------------------

export function createPkcePair(): { verifier: string; challenge: string } {
  // 32 random bytes → 43 base64url characters, the minimum RFC 7636 allows
  // and plenty of entropy.
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: pkceChallenge(verifier) };
}

export function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

export function buildAuthorizeUrl(params: {
  state: string;
  codeChallenge: string;
  scopes?: string[];
}): string {
  const { clientId, redirectUri } = getMicrosoftConfig();
  const url = new URL(`${AUTHORITY}/authorize`);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_mode", "query");
  url.searchParams.set("scope", (params.scopes ?? MICROSOFT_SCOPES).join(" "));
  url.searchParams.set("state", params.state);
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  // Someone with both a personal and a work account should pick one on
  // purpose rather than get whichever browser session happens to be
  // signed in.
  url.searchParams.set("prompt", "select_account");
  return url.toString();
}

// The state cookie's value, and reading it back. Kept here so the
// connect and callback routes can't disagree about the format.
//
// Format: `nonce[.mail]:verifier:userId`. The optional `.mail` says this
// consent asked for mail too, so the callback redeems the code for the
// same scopes it asked for. It rides on the nonce segment because the
// nonce and verifier are base64url (no "." and no ":"), while the Clerk
// id is everything after the second colon and may contain anything.
export function encodeOAuthState(
  nonce: string,
  verifier: string,
  userId: string,
  options: { mail?: boolean } = {}
): string {
  return `${nonce}${options.mail ? ".mail" : ""}:${verifier}:${userId}`;
}

export function decodeOAuthState(
  stored: string
): { nonce: string; verifier: string; userId: string; mail?: true } | null {
  const first = stored.indexOf(":");
  const second = first === -1 ? -1 : stored.indexOf(":", first + 1);
  if (first <= 0 || second <= first + 1 || second === stored.length - 1) return null;
  let nonce = stored.slice(0, first);
  const mail = nonce.endsWith(".mail");
  if (mail) nonce = nonce.slice(0, -".mail".length);
  if (!nonce || nonce.includes(".")) return null;
  return {
    nonce,
    verifier: stored.slice(first + 1, second),
    userId: stored.slice(second + 1),
    ...(mail ? { mail: true as const } : {}),
  };
}

// --- token endpoint -------------------------------------------------------

export type MicrosoftTokenResponse = {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  id_token?: string;
};

// A connection that can't be renewed: the user has to reconnect. Same
// role as GoogleAuthError — it's what carries "reconnect" to the card
// instead of a generic 500.
export class MicrosoftAuthError extends Error {
  readonly reason: string;

  constructor(reason: string, message?: string) {
    super(message ?? "Your Microsoft connection has expired.");
    this.name = "MicrosoftAuthError";
    this.reason = reason;
  }
}

// Anything else the token endpoint refused. Never carries the request
// body, which holds the code or the refresh token.
export class MicrosoftTokenError extends Error {
  readonly error: string;
  readonly codes: number[];

  constructor(error: string, codes: number[], description: string) {
    super(`Microsoft token endpoint: ${error}${description ? ` — ${description}` : ""}`);
    this.name = "MicrosoftTokenError";
    this.error = error;
    this.codes = codes;
  }
}

// Token-endpoint answers that mean the grant itself is dead or needs the
// user back at the consent screen:
//   invalid_grant          revoked, expired, password changed, wrong account
//   interaction_required   MFA or a Conditional Access sign-in frequency
//   consent_required       consent withdrawn, or new scopes need it
//   login_required         session gone
// And the AADSTS numbers behind the common ones: 70008 / 700082 (refresh
// token expired from inactivity), 50173 (grant expired after a password
// change), 65001 (consent), 50076 / 50079 (MFA), 70043 (sign-in
// frequency), 50078.
//
// Deliberately absent: invalid_client. That's our client secret being
// wrong or expired — reconnecting can't fix it, and telling the user it
// would sends them round a loop. It stays an ordinary error and gets
// logged for us.
const REAUTH_ERRORS = ["invalid_grant", "interaction_required", "consent_required", "login_required"];
const REAUTH_CODES = [70008, 700082, 50173, 65001, 50076, 50079, 70043, 50078];

/** Whether this failure means the user has to reconnect Microsoft. */
export function isMicrosoftAuthFailure(err: unknown): boolean {
  if (err instanceof MicrosoftAuthError) return true;
  if (err instanceof MicrosoftTokenError) {
    return (
      REAUTH_ERRORS.includes(err.error) ||
      err.codes.some((code) => REAUTH_CODES.includes(code))
    );
  }
  // Graph answers a dead or wrong token with 401 InvalidAuthenticationToken.
  if (err instanceof GraphError) {
    return err.status === 401 || err.code === "InvalidAuthenticationToken";
  }
  return false;
}

/** One failure, turned into what a route should answer with. */
export function microsoftFailureResponse(
  err: unknown,
  fallback: string
): { body: { error: string; code?: string }; status: number } {
  if (isMicrosoftAuthFailure(err)) {
    return {
      body: {
        error: "Your Microsoft connection has expired — reconnect to restore access.",
        code: "reauth_required",
      },
      status: 401,
    };
  }
  return { body: { error: fallback }, status: 500 };
}

async function postToken(form: Record<string, string>): Promise<MicrosoftTokenResponse> {
  const response = await fetch(`${AUTHORITY}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(15_000),
  });
  let data: Record<string, unknown> = {};
  try {
    data = (await response.json()) as Record<string, unknown>;
  } catch {
    // fall through with an empty body
  }
  if (!response.ok || typeof data.access_token !== "string") {
    const error = typeof data.error === "string" ? data.error : `http_${response.status}`;
    const codes = Array.isArray(data.error_codes)
      ? (data.error_codes as unknown[]).filter((c): c is number => typeof c === "number")
      : [];
    // The description can be long and includes a trace id; the first
    // line is the useful part. It never contains the token.
    const description =
      typeof data.error_description === "string"
        ? data.error_description.split(/\r?\n/)[0].slice(0, 300)
        : "";
    throw new MicrosoftTokenError(error, codes, description);
  }
  return data as unknown as MicrosoftTokenResponse;
}

export async function exchangeCode(
  code: string,
  codeVerifier: string,
  scopes: string[] = MICROSOFT_SCOPES
): Promise<MicrosoftTokenResponse> {
  const { clientId, clientSecret, redirectUri } = getMicrosoftConfig();
  return postToken({
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
    scope: scopes.join(" "),
  });
}

export async function refreshTokens(
  refreshToken: string,
  scopes: string[] = MICROSOFT_SCOPES
): Promise<MicrosoftTokenResponse> {
  const { clientId, clientSecret } = getMicrosoftConfig();
  return postToken({
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    scope: scopes.join(" "),
  });
}

// The id_token's claims, read without verifying its signature. That's
// safe here and only here: it came straight back from Microsoft's token
// endpoint over TLS in exchange for our client secret, so there is no
// party in between who could have forged it. It is used for the tenant
// id and nothing that grants access.
export function readIdTokenClaims(idToken: string | undefined): Record<string, unknown> {
  if (!idToken) return {};
  const payload = idToken.split(".")[1];
  if (!payload) return {};
  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

// --- storage --------------------------------------------------------------

// "No such table" from Postgres or PostgREST — migration 005 not applied
// yet. Read as "not connected" rather than an error, so deploying this
// code before running the migration can't put an "Outlook unavailable"
// banner in front of every Google-only user.
function isMissingTable(error: { code?: string } | null): boolean {
  return error?.code === "42P01" || error?.code === "PGRST205";
}

// A column that isn't there yet — migration 006 not run. Mail reads as
// off rather than failing, so calendar keeps working in the meantime.
function isMissingColumn(error: { code?: string; message?: string } | null): boolean {
  return (
    error?.code === "42703" ||
    error?.code === "PGRST204" ||
    /column .*mail_enabled/i.test(error?.message ?? "")
  );
}

const MAIL_STATE_CACHE_MS = 60_000;

export type MicrosoftMailState = {
  // The user turned Outlook mail on in Nexus.
  enabled: boolean;
  // Microsoft granted Mail.ReadWrite. Both are needed to read mail.
  granted: boolean;
  // MailboxSettings.ReadWrite, for inbox rules.
  rulesGranted: boolean;
};

/** Whether Outlook mail is on for this user. Never throws on a missing migration. */
export function getMicrosoftMailState(userId: string): Promise<MicrosoftMailState> {
  // Under the client's cache prefix, so forgetMicrosoftClient (connect,
  // disconnect) clears it too.
  return cached(`${cacheKeys.microsoftClient(userId)}:mail`, MAIL_STATE_CACHE_MS, async () => {
    const off = { enabled: false, granted: false, rulesGranted: false };
    const { data, error } = await getSupabaseAdmin()
      .from("microsoft_tokens")
      .select("mail_enabled, scope")
      .eq("user_id", userId)
      .maybeSingle<Pick<MicrosoftTokenRow, "mail_enabled" | "scope">>();
    if (isMissingTable(error) || isMissingColumn(error)) return off;
    if (error) throw error;
    if (!data) return off;
    return {
      enabled: data.mail_enabled === true,
      granted: hasScope(data.scope, MAIL_READWRITE_SCOPE),
      rulesGranted: hasScope(data.scope, MAILBOX_SETTINGS_READWRITE_SCOPE),
    };
  });
}

/** Turn Outlook mail on or off. Throws if migration 006 hasn't run. */
export async function setMicrosoftMailEnabled(userId: string, enabled: boolean): Promise<void> {
  const { error } = await getSupabaseAdmin()
    .from("microsoft_tokens")
    .update({ mail_enabled: enabled, updated_at: new Date().toISOString() })
    .eq("user_id", userId);
  if (isMissingColumn(error)) {
    throw new Error("Outlook mail needs supabase/migrations/006-microsoft-mail.sql to be run first.");
  }
  if (error) throw error;
  forgetMicrosoftClient(userId);
}

export type MicrosoftAccount = { email: string | null; msUserId: string | null; tenantId: string | null };

/** Who the token belongs to: Graph /me, with the id_token as fallback. */
export async function fetchMicrosoftAccount(
  tokens: MicrosoftTokenResponse
): Promise<MicrosoftAccount> {
  const claims = readIdTokenClaims(tokens.id_token);
  const tenantId = typeof claims.tid === "string" ? claims.tid : null;
  try {
    const me = await graphRequest<{ id?: string; mail?: string | null; userPrincipalName?: string }>(
      { accessToken: tokens.access_token },
      "GET",
      "/me",
      { query: { $select: "id,mail,userPrincipalName" } }
    );
    // Personal accounts usually have no `mail`; their sign-in name is
    // the address.
    return {
      email: me?.mail || me?.userPrincipalName || (claims.preferred_username as string) || null,
      msUserId: me?.id ?? null,
      tenantId,
    };
  } catch {
    return {
      email:
        (typeof claims.email === "string" && claims.email) ||
        (typeof claims.preferred_username === "string" && claims.preferred_username) ||
        null,
      msUserId: typeof claims.oid === "string" ? claims.oid : null,
      tenantId,
    };
  }
}

/**
 * Store a fresh grant. A reconnect can't come out worse than the
 * connection it replaced: a missing refresh token or scope keeps the
 * stored one — unless the user connected a *different* Microsoft account,
 * in which case nothing of the old one is kept.
 */
export async function saveMicrosoftTokens(
  userId: string,
  tokens: MicrosoftTokenResponse,
  account: MicrosoftAccount
): Promise<{ scope: string | null }> {
  const supabase = getSupabaseAdmin();
  const { data: existing } = await supabase
    .from("microsoft_tokens")
    .select("refresh_token, scope, ms_user_id")
    .eq("user_id", userId)
    .maybeSingle<Pick<MicrosoftTokenRow, "refresh_token" | "scope" | "ms_user_id">>();

  const sameAccount =
    !existing || !existing.ms_user_id || !account.msUserId || existing.ms_user_id === account.msUserId;
  const keptRefresh = sameAccount && existing?.refresh_token ? openSecret(existing.refresh_token) : null;
  const scope = tokens.scope ?? (sameAccount ? existing?.scope ?? null : null);

  const { error } = await supabase.from("microsoft_tokens").upsert(
    {
      user_id: userId,
      access_token: sealSecret(tokens.access_token),
      refresh_token: tokens.refresh_token
        ? sealSecret(tokens.refresh_token)
        : keptRefresh
          ? sealSecret(keptRefresh)
          : null,
      token_expiry: tokens.expires_in
        ? new Date(Date.now() + tokens.expires_in * 1000).toISOString()
        : null,
      scope,
      account_email: account.email,
      ms_user_id: account.msUserId,
      tenant_id: account.tenantId,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id" }
  );
  if (error) throw error;
  forgetMicrosoftClient(userId);
  return { scope };
}

/** Whether a row exists, and for which account — without decrypting. */
export async function getMicrosoftConnection(
  userId: string
): Promise<{ email: string | null; scope: string | null; tenantId: string | null } | null> {
  const { data, error } = await getSupabaseAdmin()
    .from("microsoft_tokens")
    .select("account_email, scope, tenant_id")
    .eq("user_id", userId)
    .maybeSingle<Pick<MicrosoftTokenRow, "account_email" | "scope" | "tenant_id">>();
  if (isMissingTable(error)) return null;
  if (error) throw error;
  if (!data) return null;
  return { email: data.account_email, scope: data.scope, tenantId: data.tenant_id };
}

// Disconnect. Microsoft's identity platform has no per-app equivalent of
// Google's revoke endpoint: the only API that kills refresh tokens,
// revokeSignInSessions, signs the user out of *every* app on a work
// account, needs an extra admin-grade permission, and isn't supported
// for personal accounts at all. So "what it can" is: forget the cached
// client and delete the stored tokens, after which Nexus has no way to
// reach the account. The UI points the user at Microsoft's own page for
// removing the grant if they want it gone at Microsoft's end too.
export async function disconnectMicrosoft(userId: string): Promise<void> {
  forgetMicrosoftClient(userId);
  const { error } = await getSupabaseAdmin()
    .from("microsoft_tokens")
    .delete()
    .eq("user_id", userId);
  if (error) throw error;
  forgetMicrosoftClient(userId);
}

// --- the authorized client ------------------------------------------------

export type MicrosoftClient = {
  accessToken: string;
  // Epoch ms.
  expiresAt: number;
  scope: string;
};

const CLIENT_CACHE_MAX_MS = 10 * 60 * 1000;
const CLIENT_EXPIRY_MARGIN_MS = 5 * 60 * 1000;

/**
 * A Graph-ready client for this user, shared across concurrent requests
 * and reused while its token has comfortably longer than the margin left.
 * Null when Microsoft isn't connected. Throws MicrosoftAuthError when the
 * grant is dead.
 */
export function getMicrosoftClientForUser(userId: string): Promise<MicrosoftClient | null> {
  return cached(
    cacheKeys.microsoftClient(userId),
    (client) => {
      if (!client) return 0;
      return Math.min(CLIENT_CACHE_MAX_MS, client.expiresAt - Date.now() - CLIENT_EXPIRY_MARGIN_MS);
    },
    () => loadMicrosoftClient(userId)
  );
}

export function forgetMicrosoftClient(userId: string): void {
  invalidate(cacheKeys.microsoftClient(userId));
}

async function loadMicrosoftClient(userId: string): Promise<MicrosoftClient | null> {
  const supabase = getSupabaseAdmin();
  const { data, error } = await supabase
    .from("microsoft_tokens")
    .select("access_token, refresh_token, token_expiry, scope")
    .eq("user_id", userId)
    .maybeSingle<Pick<MicrosoftTokenRow, "access_token" | "refresh_token" | "token_expiry" | "scope">>();
  if (isMissingTable(error)) return null;
  if (error) throw error;
  if (!data) return null;

  const storedAccess = openSecret(data.access_token);
  const storedRefresh = data.refresh_token ? openSecret(data.refresh_token) : null;
  const expiresAt = data.token_expiry ? new Date(data.token_expiry).getTime() : 0;
  const scope = data.scope ?? "";
  const needsSealing = isEncryptionConfigured() && !isSealed(data.access_token);

  // Still good for a while: use it as is.
  if (expiresAt - Date.now() > CLIENT_EXPIRY_MARGIN_MS && !needsSealing) {
    return { accessToken: storedAccess, expiresAt, scope };
  }

  if (!storedRefresh) {
    throw new MicrosoftAuthError(
      "no_refresh_token",
      "Microsoft didn't give Nexus a refresh token, so the connection couldn't be renewed. Reconnecting fixes it."
    );
  }

  let tokens: MicrosoftTokenResponse;
  try {
    // Asks for exactly what this user granted — with mail if they turned
    // it on — so a refresh never quietly drops mail access.
    tokens = await refreshTokens(storedRefresh, scopesForGrant(scope));
  } catch (err) {
    if (isMicrosoftAuthFailure(err)) {
      const reason = err instanceof MicrosoftTokenError ? err.error : "invalid_grant";
      console.error(`Microsoft token refresh failed for ${userId}: ${reason}`);
      throw new MicrosoftAuthError(reason);
    }
    throw err;
  }

  const nextExpiry = Date.now() + (tokens.expires_in ?? 3600) * 1000;
  // Never narrowed by a response that happened to omit the scope.
  const nextScope = tokens.scope || scope;

  // Persisted inside this request, before returning — the rotated
  // refresh token is the only one guaranteed to keep working, and a
  // serverless freeze after the response would lose it.
  const { error: updateError } = await supabase
    .from("microsoft_tokens")
    .update({
      access_token: sealSecret(tokens.access_token),
      refresh_token: sealSecret(tokens.refresh_token ?? storedRefresh),
      token_expiry: new Date(nextExpiry).toISOString(),
      scope: nextScope || null,
      updated_at: new Date().toISOString(),
    })
    .eq("user_id", userId);
  if (updateError) {
    // The old refresh token stays valid (Microsoft doesn't revoke it on
    // use), so a failed write costs a refresh next time, not the
    // connection.
    console.error("Microsoft token persist failed", updateError.message);
  }

  return { accessToken: tokens.access_token, expiresAt: nextExpiry, scope: nextScope };
}
