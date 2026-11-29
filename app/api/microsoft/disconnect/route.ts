import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { disconnectMicrosoft } from "@/lib/microsoft";
import { errorMessage } from "@/lib/supabase";
import { invalidateUserData } from "@/lib/ttl-cache";

export const runtime = "nodejs";

// Removes the Microsoft connection and nothing else — google_tokens and
// apple_credentials are separate rows Nexus doesn't touch here.
//
// Microsoft has no per-app revoke (see disconnectMicrosoft), so this is
// "Nexus can no longer reach the account" rather than "the grant is gone
// at Microsoft". The response says where to remove it there, and the UI
// shows that link.
export async function POST() {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    await disconnectMicrosoft(userId);
    invalidateUserData(userId);
    return NextResponse.json({
      ok: true,
      revokedAtMicrosoft: false,
      manageUrl: "https://account.live.com/consent/Manage",
      manageUrlWork: "https://myapps.microsoft.com",
    });
  } catch (err) {
    console.error("Microsoft disconnect failed", errorMessage(err));
    return NextResponse.json(
      { error: "Failed to disconnect Microsoft" },
      { status: 500 }
    );
  }
}
