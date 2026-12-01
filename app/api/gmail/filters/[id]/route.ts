import { NextResponse, type NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { getMailboxForId } from "@/lib/mail/registry";
import { MAILBOX_LABEL, providerOfId } from "@/lib/mail/types";
import { logAction } from "@/lib/actions";
import { errorMessage } from "@/lib/supabase";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ id: string }> };

// Turn a rule off. Applies to future mail only — anything already
// trashed stays trashed, and the sweep that moved it has its own undo in
// the action log. Saying so plainly beats implying this is a full revert.
export async function DELETE(_request: NextRequest, context: Context) {
  const params = await context.params;
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    // The filter id says which mailbox it belongs to.
    const mailbox = await getMailboxForId(userId, params.id);
    if (!mailbox) {
      return NextResponse.json(
        { error: `${MAILBOX_LABEL[providerOfId(params.id)]} not connected`, code: "not_connected" },
        { status: 400 }
      );
    }
    if (!mailbox.capabilities().filters) {
      return NextResponse.json(
        {
          error:
            mailbox.provider === "google"
              ? "Nexus needs permission to manage your Gmail filters."
              : "Nexus needs permission to manage your Outlook rules.",
          code: "scope_missing",
        },
        { status: 403 }
      );
    }

    await mailbox.deleteFilter(params.id);

    // Logged like anything else: removing a rule changes what happens to
    // the user's mail, so it belongs in the same history as creating one.
    await logAction(userId, {
      kind: "filter",
      summary:
        mailbox.provider === "google" ? "Turned off a Gmail filter" : "Turned off an Outlook rule",
      target: {
        filterId: params.id,
        ...(mailbox.provider === "microsoft" ? { provider: "microsoft" } : {}),
      },
      undo: "none",
    });

    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("Filter delete failed", errorMessage(err));
    return NextResponse.json(
      { error: "Couldn't remove that rule." },
      { status: 503 }
    );
  }
}
