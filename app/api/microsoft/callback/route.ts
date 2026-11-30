import { NextResponse, type NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";
import {
  CALENDARS_READWRITE_SCOPE,
  MICROSOFT_OAUTH_STATE_COOKIE,
  decodeOAuthState,
  exchangeCode,
  fetchMicrosoftAccount,
  hasScope,
  MAIL_READWRITE_SCOPE,
  missingScopes,
  saveMicrosoftTokens,
  scopesFor,
  setMicrosoftMailEnabled,
} from "@/lib/microsoft";
import { secretsMatch } from "@/lib/crypto";
import { errorMessage } from "@/lib/supabase";
import { invalidateUserData } from "@/lib/ttl-cache";

export const runtime = "nodejs";

function dashboardUrl(req: NextRequest, params: Record<string, string> = {}) {
  const base = process.env.NEXT_PUBLIC_APP_URL ?? req.nextUrl.origin;
  const url = new URL("/dashboard", base);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return url;
}

// Every exit clears the one-time state cookie, as on the Google side.
function leave(req: NextRequest, params: Record<string, string> = {}) {
  const response = NextResponse.redirect(dashboardUrl(req, params));
  response.cookies.set({
    name: MICROSOFT_OAUTH_STATE_COOKIE,
    value: "",
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 0,
  });
  return response;
}

export async function GET(req: NextRequest) {
  const { userId } = await auth();
  if (!userId) {
    return leave(req, { microsoft: "unauthorized" });
  }

  const code = req.nextUrl.searchParams.get("code");
  const state = req.nextUrl.searchParams.get("state");
  const errorParam = req.nextUrl.searchParams.get("error");

  if (errorParam) {
    // access_denied is the user clicking Cancel. Anything else (an admin
    // has blocked user consent, say) is worth a line in the log — the
    // description names the policy, never a token.
    if (errorParam !== "access_denied") {
      console.warn(
        `Microsoft OAuth error for ${userId}: ${errorParam}`,
        (req.nextUrl.searchParams.get("error_description") ?? "").split(/\r?\n/)[0].slice(0, 300)
      );
    }
    return leave(req, {
      microsoft: errorParam === "access_denied" ? "denied" : "blocked",
    });
  }

  const stored = decodeOAuthState(req.cookies.get(MICROSOFT_OAUTH_STATE_COOKIE)?.value ?? "");
  if (
    !code ||
    !state ||
    !stored ||
    !secretsMatch(state, stored.nonce) ||
    stored.userId !== userId
  ) {
    console.warn(`Microsoft OAuth callback rejected for ${userId}: bad state`);
    return leave(req, { microsoft: "error" });
  }

  try {
    // Redeemed for exactly the scopes the consent screen asked for.
    const tokens = await exchangeCode(code, stored.verifier, scopesFor(Boolean(stored.mail)));
    const account = await fetchMicrosoftAccount(tokens);
    const { scope } = await saveMicrosoftTokens(userId, tokens, account);
    // Events cached from before may belong to a different Microsoft
    // account than the one just connected.
    invalidateUserData(userId);

    // Mail goes on only when it was asked for *and* granted: Microsoft's
    // consent screen can come back without it (a work tenant that blocks
    // the permission, say).
    let mailOutcome: string | null = null;
    if (stored.mail) {
      if (hasScope(scope, MAIL_READWRITE_SCOPE)) {
        try {
          await setMicrosoftMailEnabled(userId, true);
          mailOutcome = "on";
        } catch (err) {
          console.error("Outlook mail could not be turned on", errorMessage(err));
          mailOutcome = "setup_needed";
        }
      } else {
        mailOutcome = "not_granted";
      }
    }

    // A work tenant's policy, or the user unticking a box, can leave the
    // grant short of what was asked. Say so rather than show "connected".
    const missing = missingScopes(scope);
    if (missing.length > 0 || !tokens.refresh_token) {
      console.warn(
        `Microsoft connected for ${userId} without:`,
        [...missing, ...(tokens.refresh_token ? [] : ["offline_access"])].join(" ")
      );
      return leave(req, {
        microsoft: "partial",
        calendarWrite: hasScope(scope, CALENDARS_READWRITE_SCOPE) ? "yes" : "no",
        ...(mailOutcome ? { outlookMail: mailOutcome } : {}),
      });
    }

    return leave(req, {
      microsoft: "connected",
      ...(mailOutcome ? { outlookMail: mailOutcome } : {}),
    });
  } catch (err) {
    console.error("Microsoft OAuth callback failed", errorMessage(err));
    return leave(req, { microsoft: "error" });
  }
}
