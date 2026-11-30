import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import {
  MICROSOFT_REQUIRED_SCOPES,
  PERSONAL_ACCOUNT_TENANT,
  getMicrosoftClientForUser,
  getMicrosoftConnection,
  getMicrosoftMailState,
  isMicrosoftAuthFailure,
  missingScopes,
} from "@/lib/microsoft";
import { errorMessage } from "@/lib/supabase";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Mirrors /api/google/status: whether a row exists, which account, what
// was granted, and — with ?check=1 — whether the grant still works.
export async function GET(request: Request) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const connection = await getMicrosoftConnection(userId);
    const mail = connection
      ? await getMicrosoftMailState(userId).catch(() => null)
      : null;

    let healthy: boolean | null = null;
    if (connection && new URL(request.url).searchParams.get("check") === "1") {
      try {
        await getMicrosoftClientForUser(userId);
        healthy = true;
      } catch (err) {
        // Microsoft itself unreachable is not the user's to fix.
        healthy = isMicrosoftAuthFailure(err) ? false : null;
      }
    }

    return NextResponse.json({
      connected: Boolean(connection),
      healthy,
      email: connection?.email ?? null,
      accountType: connection
        ? connection.tenantId === PERSONAL_ACCOUNT_TENANT
          ? "personal"
          : "work"
        : null,
      granted: connection?.scope ? connection.scope.split(/\s+/).filter(Boolean) : [],
      missing: connection ? missingScopes(connection.scope) : MICROSOFT_REQUIRED_SCOPES,
      // Outlook mail: on in Nexus, and permitted by Microsoft. Both are
      // needed; `granted` without `enabled` means it was turned off here.
      mail: {
        enabled: Boolean(mail?.enabled && mail.granted),
        granted: Boolean(mail?.granted),
        rules: Boolean(mail?.rulesGranted),
      },
    });
  } catch (err) {
    console.error("Microsoft status check failed", errorMessage(err));
    return NextResponse.json(
      { error: "Failed to check Microsoft status" },
      { status: 500 }
    );
  }
}
