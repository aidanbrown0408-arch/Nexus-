import { NextResponse, type NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { replyRecipient } from "@/lib/gmail";
import { getMailboxForId } from "@/lib/mail/registry";
import { MAILBOX_LABEL, providerOfId } from "@/lib/mail/types";
import { draftReply, MAX_INSTRUCTION_LENGTH } from "@/lib/drafts";
import { getProfile, type UserProfileRow } from "@/lib/profile";
import { actionTarget, logAction } from "@/lib/actions";
import { errorMessage } from "@/lib/supabase";
import { allowRequest, rateLimitedResponse } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Draft a reply to one thread and save it to the user's drafts, in
// whichever mailbox (Gmail or Outlook) the message lives in.
//
// The first action Nexus takes on an account, and the safest one it
// could: nothing is sent, and the worst outcome is a draft the user
// deletes. That's why it ships before archive, label, or anything on the
// calendar — it establishes the propose-then-approve shape without
// putting anything at risk while the shape is still being proven.
//
// The client posts a message id and nothing else. The thread is re-fetched
// here rather than accepted from the browser, so a reply can't be drafted
// against text the user never received.
export async function POST(request: NextRequest) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!(await allowRequest(userId, "draft"))) return rateLimitedResponse();

  let messageId: string;
  let instruction: string | undefined;
  try {
    const body = (await request.json()) as {
      messageId?: unknown;
      instruction?: unknown;
    };
    if (typeof body.messageId !== "string" || !body.messageId.trim()) {
      return NextResponse.json(
        { error: "messageId is required" },
        { status: 400 }
      );
    }
    messageId = body.messageId.trim();
    if (typeof body.instruction === "string" && body.instruction.trim()) {
      instruction = body.instruction.trim().slice(0, MAX_INSTRUCTION_LENGTH);
    }
  } catch {
    return NextResponse.json({ error: "Expected JSON" }, { status: 400 });
  }

  // The message id says which mailbox to draft in; it is never guessed.
  const name = MAILBOX_LABEL[providerOfId(messageId)];
  let mailbox: Awaited<ReturnType<typeof getMailboxForId>> = null;
  try {
    mailbox = await getMailboxForId(userId, messageId);
    if (!mailbox) {
      return NextResponse.json(
        { error: `${name} not connected`, code: "not_connected" },
        { status: 400 }
      );
    }

    // A grant from before drafts existed can read mail but not write a
    // draft. Checking up front turns a 403 into a prompt the UI can act
    // on. (On Gmail this accepts gmail.modify or the older gmail.compose.)
    if (!mailbox.capabilities().draft) {
      return NextResponse.json(
        {
          error: `Nexus needs permission to create drafts in your ${name}.`,
          code: "scope_missing",
        },
        { status: 403 }
      );
    }

    // The thread, the user's own address and their profile don't depend
    // on each other, so they load side by side rather than one after
    // another.
    //
    // Knowing which messages are the user's own changes both who the
    // reply is addressed to and how the model reads the thread. Not fatal
    // if it fails — a draft addressed to the last sender is still right
    // most of the time.
    //
    // The profile is how they said they want replies to sound. A missing
    // or unreadable one degrades the voice, not the feature — the draft
    // is still worth having, so this never fails the request.
    const [thread, selfEmail, profile] = await Promise.all([
      mailbox.fetchThread(messageId),
      mailbox.ownAddress().catch((err): string | null => {
        console.error("Draft: own address unavailable", errorMessage(err));
        return null;
      }),
      getProfile(userId).catch((err): UserProfileRow | null => {
        console.error("Draft: profile unavailable", errorMessage(err));
        return null;
      }),
    ]);

    const { body, note } = await draftReply(
      userId,
      thread,
      selfEmail,
      instruction,
      profile
    );
    const to = replyRecipient(thread, selfEmail);

    const draft = await mailbox.createReplyDraft(thread, to, body);

    // Logged after the write, with what it takes to undo it. An action
    // the user can't see in the log is an action they can't trust.
    const action = await logAction(userId, {
      kind: "draft_reply",
      summary: `Drafted a reply to ${to} about "${thread.subject}"`,
      target: { ...actionTarget.draft(draft.draftId, draft.threadId), ...draft.undo },
      undo: "delete_draft",
    });

    return NextResponse.json({
      draft: {
        id: draft.draftId,
        threadId: draft.threadId,
        to: draft.to,
        subject: draft.subject,
        body: draft.body,
        // Opens the draft itself rather than the inbox, so "review it"
        // is one click and not a search.
        url: draft.url,
      },
      note,
      actionId: action?.id ?? null,
    });
  } catch (err: unknown) {
    console.error("Draft reply failed", errorMessage(err));

    const code =
      mailbox?.errorStatus(err) ??
      (typeof err === "object" && err && "code" in err
        ? (err as { code: number }).code
        : null);
    if (code === 401) {
      return NextResponse.json(
        { error: `${name} needs reconnecting.`, code: "not_connected" },
        { status: 401 }
      );
    }
    if (code === 403) {
      return NextResponse.json(
        {
          error: `Nexus needs permission to create drafts in your ${name}.`,
          code: "scope_missing",
        },
        { status: 403 }
      );
    }

    return NextResponse.json(
      { error: "Couldn't draft a reply just now.", code: "draft_unavailable" },
      { status: 503 }
    );
  }
}
