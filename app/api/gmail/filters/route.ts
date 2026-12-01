import { NextResponse, type NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";
import {
  criteriaAreUsable,
  describeCriteria,
  type FilterCriteria,
} from "@/lib/filters";
import { filterTargets, readRequestedMailboxes } from "@/lib/mail/filter-targets";
import { openMailboxes } from "@/lib/mail/sources";
import { MAILBOX_LABEL, type MailFilter, type MailProviderId } from "@/lib/mail/types";
import { rejectDangerousCriteria } from "@/lib/filter-parse";
import { actionTarget, logAction } from "@/lib/actions";
import { errorMessage } from "@/lib/supabase";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Note on the preview: this route re-validates criteria but cannot prove
// a preview was ever shown — the client sends criteria from its own
// state, and there is no token binding the two. That was worth naming
// rather than implying otherwise, because the safety here comes from
// `criteriaAreUsable` requiring a sender, recipient or subject anchor and
// from `rejectDangerousCriteria`, not from the preview having run.
//
// The user's filters. Nexus's own and Gmail's alike — a rule the user
// wrote in Gmail years ago is still deleting their mail, and hiding it
// here would make this list a worse answer to "what's eating my inbox"
// than Gmail's own settings page.
export async function GET() {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    // Listing is a read, so it shows every mailbox it can rather than
    // none: one mailbox missing the rules permission (or failing to
    // answer) mustn't hide the other mailbox's filters. Only when no
    // mailbox can be listed does this answer with an error, and then the
    // same one creating a filter would give.
    const opened = await openMailboxes(userId);
    const listable = opened.mailboxes.filter((m) => m.capabilities().filters);
    if (!listable.length) {
      const targets = await filterTargets(userId, null);
      if (!targets.ok) {
        return NextResponse.json(targets.body, { status: targets.status });
      }
      return NextResponse.json({ filters: [], mailboxes: [] });
    }

    // Every mailbox's rules, each tagged with where it lives so removing
    // one goes to the right place.
    const lists = await Promise.allSettled(
      listable.map(async (mailbox) =>
        (await mailbox.listFilters()).map((f) => ({ ...f, mailbox: mailbox.provider }))
      )
    );
    const answered = listable.filter((_, i) => lists[i].status === "fulfilled");
    if (!answered.length) {
      throw (lists[0] as PromiseRejectedResult).reason;
    }
    lists.forEach((result, i) => {
      if (result.status === "rejected") {
        console.error(`Filter list: ${listable[i].label} failed`, errorMessage(result.reason));
      }
    });
    const filters = lists.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
    return NextResponse.json({
      filters,
      mailboxes: answered.map((m) => m.provider),
      // Connected mailboxes whose rules couldn't be shown right now.
      unavailable: opened.mailboxes
        .filter((m) => !answered.includes(m))
        .map((m) => MAILBOX_LABEL[m.provider]),
    });
  } catch (err) {
    console.error("Filter list failed", errorMessage(err));
    return NextResponse.json(
      { error: "Couldn't load your filters." },
      { status: 503 }
    );
  }
}

// Create a trashing filter, and optionally clear the matching backlog.
//
// These are two actions, logged separately, because they have different
// blast radii and different undos. Removing the filter stops future mail
// being trashed; it does not bring back what the sweep already moved.
export async function POST(request: NextRequest) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let criteria: FilterCriteria;
  let label: string;
  let sweepExisting = false;
  let requested: ReturnType<typeof readRequestedMailboxes> = null;
  try {
    const body = (await request.json()) as {
      criteria?: unknown;
      label?: unknown;
      sweepExisting?: unknown;
      mailboxes?: unknown;
    };
    requested = readRequestedMailboxes(body.mailboxes);
    if (!body.criteria || typeof body.criteria !== "object") {
      return NextResponse.json(
        { error: "criteria is required" },
        { status: 400 }
      );
    }
    criteria = body.criteria as FilterCriteria;
    label = typeof body.label === "string" ? body.label.trim() : "Untitled rule";
    sweepExisting = body.sweepExisting === true;
  } catch {
    return NextResponse.json({ error: "Expected JSON" }, { status: 400 });
  }

  if (!criteriaAreUsable(criteria)) {
    return NextResponse.json(
      { error: "Those criteria would match everything.", code: "too_broad" },
      { status: 422 }
    );
  }
  // Re-checked here even though preview already did. This is the route
  // that actually creates the thing, so it can't rely on a client having
  // been through the preview honestly.
  const danger = rejectDangerousCriteria(criteria);
  if (danger) {
    return NextResponse.json({ error: danger, code: "too_broad" }, { status: 422 });
  }

  try {
    const targets = await filterTargets(userId, requested);
    if (!targets.ok) {
      return NextResponse.json(targets.body, { status: targets.status });
    }
    if (sweepExisting) {
      const cannotMove = targets.mailboxes.find((m) => !m.capabilities().modify);
      if (cannotMove) {
        return NextResponse.json(
          {
            error: "Nexus needs permission to move existing mail to Trash.",
            code: "scope_missing",
          },
          { status: 403 }
        );
      }
    }

    const description = describeCriteria(criteria);
    const several = targets.mailboxes.length > 1;
    const results: {
      mailbox: MailProviderId;
      filter: MailFilter;
      sweptCount: number;
      sweepRemaining: number;
      actionId: string | null;
      sweepActionId: string | null;
    }[] = [];

    // One mailbox at a time, each its own rule and its own log rows.
    for (const mailbox of targets.mailboxes) {
      const where = several ? ` in ${MAILBOX_LABEL[mailbox.provider]}` : "";
      const trashWord = mailbox.provider === "google" ? "Trash" : "Deleted Items";
      const filter = await mailbox.createTrashFilter(criteria);

      const filterAction = await logAction(userId, {
        kind: "filter",
        summary: `Created a rule sending new mail ${description} to ${trashWord}${where} — "${label}"`,
        target: {
          filterId: filter.id,
          ...(mailbox.provider === "microsoft" ? { provider: "microsoft" } : {}),
        },
        undo: "remove_filter",
      });

      // The sweep is its own action with its own log row carrying the ids
      // it moved. Undoing it restores exactly those messages rather than
      // everything currently sitting in Trash.
      let swept: string[] = [];
      let sweepActionId: string | null = null;
      let sweepRemaining = 0;

      if (sweepExisting) {
        const result = await mailbox.trashMatching(criteria);
        swept = result.ids;
        // What's left behind after one page. Reported so the log entry and
        // the card can both say "200 of about 1,400" — a user told the
        // backlog is cleared when 1,200 remain will find out the hard way.
        sweepRemaining = result.truncated
          ? Math.max(0, result.totalMatched - swept.length)
          : 0;

        if (swept.length) {
          const sweepAction = await logAction(userId, {
            kind: "trash",
            summary:
              `Moved ${swept.length} existing message${
                swept.length === 1 ? "" : "s"
              } ${description} to ${trashWord}${where}` +
              (sweepRemaining
                ? ` (about ${sweepRemaining} more still match)`
                : ""),
            target: { ...actionTarget.messages(swept), ...result.undo },
            undo: "untrash",
          });
          sweepActionId = sweepAction?.id ?? null;
        }
      }

      results.push({
        mailbox: mailbox.provider,
        filter,
        sweptCount: swept.length,
        sweepRemaining,
        actionId: filterAction?.id ?? null,
        sweepActionId,
      });
    }

    const first = results[0];
    return NextResponse.json({
      // The first mailbox's result, where a single-mailbox client reads it.
      filter: first.filter,
      label,
      sweptCount: results.reduce((n, r) => n + r.sweptCount, 0),
      sweepRemaining: results.reduce((n, r) => n + r.sweepRemaining, 0),
      actionId: first.actionId,
      sweepActionId: first.sweepActionId,
      results,
    });
  } catch (err) {
    console.error("Filter create failed", errorMessage(err));
    return NextResponse.json(
      { error: "Couldn't create that rule.", code: "create_failed" },
      { status: 503 }
    );
  }
}
