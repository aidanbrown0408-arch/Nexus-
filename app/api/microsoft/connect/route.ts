import { NextResponse } from "next/server";
import { randomBytes } from "crypto";
import { auth } from "@clerk/nextjs/server";
import {
  MICROSOFT_OAUTH_STATE_COOKIE,
  buildAuthorizeUrl,
  createPkcePair,
  encodeOAuthState,
  isMicrosoftConfigured,
} from "@/lib/microsoft";
import { isEncryptionConfigured } from "@/lib/crypto";

export const runtime = "nodejs";

// Kicks off the Microsoft consent flow. Same shape as /api/google/connect
// — see that route for why `state` is a random nonce in an httpOnly
// cookie rather than the user id — plus PKCE: the code verifier rides in
// the same cookie, so an authorization code is only redeemable by the
// browser that asked for it.
export async function GET() {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // Tokens are sealed at rest. Starting a consent flow that can't be
  // stored at the end of it would send the user to Microsoft and back for
  // an error.
  if (!isMicrosoftConfigured() || !isEncryptionConfigured()) {
    console.error(
      "Microsoft connect attempted without MICROSOFT_* env vars or TOKEN_ENCRYPTION_KEY"
    );
    return NextResponse.json(
      { error: "Microsoft isn't available right now.", code: "not_configured" },
      { status: 500 }
    );
  }

  const nonce = randomBytes(32).toString("base64url");
  const { verifier, challenge } = createPkcePair();

  const response = NextResponse.redirect(
    buildAuthorizeUrl({ state: nonce, codeChallenge: challenge })
  );
  response.cookies.set({
    name: MICROSOFT_OAUTH_STATE_COOKIE,
    value: encodeOAuthState(nonce, verifier, userId),
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 10 * 60,
  });
  return response;
}
