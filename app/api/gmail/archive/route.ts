import { NextResponse, type NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { getMailbox } from "@/lib/mail/registry";
import { categoryNameFromTagId } from "@/lib/mail/outlook-map";
import {
  groupByProvider,
  MAILBOX_LABEL,
  providerOfId,
  type MailProvider,
  type MailProviderId,
  type MailTag,
} from "@/lib/mail/types";
import { actionTarget, logAction } from "@/lib/actions";
import { errorMessage } from "@/lib/supabase";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_IDS = 100;

// Archive an approved batch, optionally labelling it on the way out.
//
// This is the batchable action, and it's allowed to be because archiving
// is a complete no-op on the message itself — Gmail's INBOX is just a
// label, and Outlook's Archive is a folder move Nexus records the way
// back from, so putting it back restores everything. Compare the trash sweep, which is capped and previewed.
//
// The ids come from the client, which is fine here: the user ticked these
// boxes, and the worst a forged id could do is archive a message the same
// user already had access to.
export async function POST(request: NextRequest) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let ids: string[];
  let labelName: string | undefined;
  let labelId: string | undefined;
  try {
    const body = (await request.json()) as {
      ids?: unknown;
      labelName?: unknown;
      labelId?: unknown;
    };
    if (!Array.isArray(body.ids) || !body.ids.length) {
      return NextResponse.json(
        { error: "Nothing selected to archive." },
        { status: 400 }
      );
    }
    ids = body.ids
      .filter((id): id is string => typeof id === "string" && Boolean(id.trim()))
      .slice(0, MAX_IDS);
    if (typeof body.labelName === "string" && body.labelName.trim()) {
      labelName = body.labelName.trim().slice(0, 100);
    }
    if (typeof body.labelId === "string" && body.labelId.trim()) {
      labelId = body.labelId.trim();
    }
  } catch {
    return NextResponse.json({ error: "Expected JSON" }, { status: 400 });
  }

  if (!ids.length) {
    return NextResponse.json(
      { error: "Nothing selected to archive." },
      { status: 400 }
    );
  }

  try {
    // Each mailbox's share is archived and logged on its own, so every
    // undo goes back to the account the messages came from. For a
    // Gmail-only user there is exactly one group, and this is the same
    // two writes and two log rows as before.
    const groups = groupByProvider(ids);
    let appliedLabel: { id: string; name: string } | null = null;
    let lastAction: Awaited<ReturnType<typeof logAction>> = null;

    let pickedLabelName: string | undefined;

    // Every mailbox is opened and checked before anything is written, so
    // a missing permission on the second one can't leave the first one's
    // messages archived behind an error that says nothing happened.
    const opened: { provider: MailProviderId; group: string[]; mailbox: MailProvider }[] = [];
    const mailboxes = await Promise.all(
      [...groups.keys()].map((provider) => getMailbox(userId, provider))
    );
    for (const [i, [provider, group]] of [...groups].entries()) {
      const mailbox = mailboxes[i];
      if (!mailbox) {
        return NextResponse.json(
          { error: `${MAILBOX_LABEL[provider]} not connected`, code: "not_connected" },
          { status: 400 }
        );
      }
      if (!mailbox.capabilities().modify) {
        return NextResponse.json(
          {
            error: "Nexus needs permission to archive your mail.",
            code: "scope_missing",
          },
          { status: 403 }
        );
      }
      opened.push({ provider, group, mailbox });
    }

    // A label picked from the list belongs to one mailbox; messages in the
    // other get a tag of the same name. That name is looked up now, before
    // any write, for the same reason as above.
    if (!labelName && labelId && opened.some((o) => o.provider !== providerOfId(labelId))) {
      const owner =
        opened.find((o) => o.provider === providerOfId(labelId))?.mailbox ??
        (await getMailbox(userId, providerOfId(labelId)).catch(() => null));
      const known = owner ? await owner.listTags().catch(() => []) : [];
      pickedLabelName = known.find((t) => t.id === labelId)?.name;
      if (!pickedLabelName) {
        return NextResponse.json(
          { error: "Couldn't find that label.", code: "archive_failed" },
          { status: 400 }
        );
      }
    }

    for (const { provider, group, mailbox } of opened) {
      const name = MAILBOX_LABEL[provider];

      // Label first, archive second. If the label fails the mail is still
      // in the inbox and the user can retry the whole thing; the other
      // order would leave messages archived and unlabelled, which is
      // harder to notice and harder to find again.
      if (labelName || labelId) {
        let label: MailTag;
        if (labelName) {
          label = await mailbox.ensureTag(labelName);
        } else if (labelId && providerOfId(labelId) === provider) {
          // An Outlook category id carries its name; a Gmail label id doesn't.
          label = {
            id: labelId,
            name: provider === "microsoft" ? categoryNameFromTagId(labelId) : labelId,
          };
        } else {
          label = await mailbox.ensureTag(pickedLabelName as string);
        }
        const tagUndo = await mailbox.tag(group, label);
        appliedLabel = { id: label.id, name: label.name };

        // Logged separately from the archive so each can be undone on its
        // own — un-archiving without stripping the label is a reasonable
        // thing to want.
        await logAction(userId, {
          kind: "label",
          summary: `Labelled ${group.length} message${
            group.length === 1 ? "" : "s"
          } "${appliedLabel.name}"${groups.size > 1 ? ` in ${name}` : ""}`,
          target: { ...actionTarget.messages(group, label.id), ...tagUndo },
          undo: "remove_label",
        });
      }

      const archiveUndo = await mailbox.archive(group);

      lastAction = await logAction(userId, {
        kind: "archive",
        summary: `Archived ${group.length} message${group.length === 1 ? "" : "s"}${
          groups.size > 1 ? ` in ${name}` : ""
        }`,
        target: { ...actionTarget.messages(group), ...archiveUndo },
        undo: "unarchive",
      });
    }

    return NextResponse.json({
      archived: ids.length,
      label: appliedLabel,
      actionId: lastAction?.id ?? null,
    });
  } catch (err) {
    console.error("Archive failed", errorMessage(err));
    return NextResponse.json(
      { error: "Couldn't archive those.", code: "archive_failed" },
      { status: 503 }
    );
  }
}
