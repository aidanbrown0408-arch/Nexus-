import { NextResponse, type NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { getMailboxForId, mailFailure } from "@/lib/mail/registry";
import { MAILBOX_LABEL, providerOfId } from "@/lib/mail/types";
import { errorMessage } from "@/lib/supabase";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const messageId = request.nextUrl.searchParams.get("messageId")?.trim();
  if (!messageId) {
    return NextResponse.json(
      { error: "messageId is required" },
      { status: 400 }
    );
  }

  // The id says which mailbox the message lives in.
  const provider = providerOfId(messageId);
  try {
    const mailbox = await getMailboxForId(userId, messageId);
    if (!mailbox) {
      return NextResponse.json(
        { error: `${MAILBOX_LABEL[provider]} not connected`, code: "not_connected" },
        { status: 400 }
      );
    }

    const thread = await mailbox.fetchThread(messageId, { full: true });
    return NextResponse.json({ thread });
  } catch (err: unknown) {
    console.error(`${MAILBOX_LABEL[provider]} thread fetch failed`, errorMessage(err));
    const { body, status } = await mailFailure(provider, err, "Couldn't open that email.");
    return NextResponse.json(body, { status });
  }
}
