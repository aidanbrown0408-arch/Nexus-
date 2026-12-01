import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { mailFailure } from "@/lib/mail/registry";
import { firstFailure, gatherMail, unavailableMailboxes } from "@/lib/mail/sources";
import { MAILBOX_LABEL } from "@/lib/mail/types";
import { errorMessage } from "@/lib/supabase";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MESSAGE_LIMIT = 20;

// The inbox card: newest mail from every connected mailbox, as one list.
export async function GET() {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const mail = await gatherMail(userId, MESSAGE_LIMIT, { fresh: true });

    if (!mail.mailboxes.length) {
      // Nothing answered. If something is connected but failed — an
      // expired grant, typically — answer with that mailbox's own
      // `reauth_required`, so the card offers the one thing that fixes it.
      const failed = firstFailure(mail);
      if (failed) {
        console.error(`${MAILBOX_LABEL[failed.provider]} messages fetch failed`, errorMessage(failed.error));
        const { body, status } = await mailFailure(
          failed.provider,
          failed.error,
          `Failed to fetch messages from ${MAILBOX_LABEL[failed.provider]}`
        );
        return NextResponse.json(body, { status });
      }
      return NextResponse.json(
        { error: "Gmail not connected", code: "not_connected" },
        { status: 400 }
      );
    }

    return NextResponse.json({
      messages: mail.messages,
      // Which mailboxes are in this list, so the card tags rows only
      // when there's more than one.
      mailboxes: mail.mailboxes.map((m) => m.provider),
      // Connected but not answering right now — shown as a notice while
      // the other mailbox's mail still renders.
      unavailable: unavailableMailboxes(mail.status).map((p) => MAILBOX_LABEL[p]),
    });
  } catch (err: unknown) {
    console.error("Mail messages fetch failed", errorMessage(err));
    const { body, status } = await mailFailure("google", err, "Failed to fetch messages from Gmail");
    return NextResponse.json(body, { status });
  }
}
