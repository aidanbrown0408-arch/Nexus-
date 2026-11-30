import { NextResponse, type NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";
import {
  getMicrosoftConnection,
  getMicrosoftMailState,
  setMicrosoftMailEnabled,
} from "@/lib/microsoft";
import { errorMessage } from "@/lib/supabase";
import { invalidateUserData } from "@/lib/ttl-cache";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Turn Outlook mail on or off for a connected Microsoft account.
//
// Off is immediate and needs nothing from Microsoft: Nexus stops reading
// and writing Outlook mail. The permission stays granted on Microsoft's
// side until the user removes it there.
//
// On needs the mail permission. If it was granted before (mail was on,
// then turned off), this switches it straight back on. Otherwise the
// answer is "go through Microsoft's consent", and the client follows
// `connect` to /api/microsoft/connect?mail=1.
export async function POST(request: NextRequest) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const body = (await request.json().catch(() => null)) as { enabled?: unknown } | null;
  if (typeof body?.enabled !== "boolean") {
    return NextResponse.json({ error: "enabled must be true or false" }, { status: 400 });
  }

  try {
    const connection = await getMicrosoftConnection(userId);
    if (!connection) {
      return NextResponse.json(
        { error: "Microsoft isn't connected.", code: "not_connected" },
        { status: 400 }
      );
    }

    if (body.enabled) {
      const state = await getMicrosoftMailState(userId);
      if (!state.granted) {
        return NextResponse.json({ connect: "/api/microsoft/connect?mail=1" });
      }
    }

    await setMicrosoftMailEnabled(userId, body.enabled);
    // Cached Outlook mail (or its absence) is now wrong either way.
    invalidateUserData(userId);
    return NextResponse.json({ ok: true, enabled: body.enabled });
  } catch (err) {
    console.error("Outlook mail toggle failed", errorMessage(err));
    return NextResponse.json(
      { error: "Couldn't change that just now.", code: "mail_toggle_failed" },
      { status: 503 }
    );
  }
}
