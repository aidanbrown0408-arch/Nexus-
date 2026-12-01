import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { mailFailure } from "@/lib/mail/registry";
import {
  firstFailure,
  gatherMail,
  openMailboxes,
  unavailableMailboxes,
} from "@/lib/mail/sources";
import { MAILBOX_LABEL } from "@/lib/mail/types";
import { proposeArchive } from "@/lib/triage";
import { getProfile, type UserProfileRow } from "@/lib/profile";
import { errorMessage } from "@/lib/supabase";
import { allowRequest, rateLimitedResponse } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// How much inbox to look at in one pass. Big enough that the result feels
// worth the click, small enough that the model sees each message properly
// rather than skimming two hundred.
const SCAN_LIMIT = 40;

// Propose what to archive. Writes nothing.
//
// The scope check runs here even though this route only reads, so the
// user finds out they need to reconnect before spending a model call and
// picking through a list they can't act on.
export async function GET() {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!(await allowRequest(userId, "triage"))) return rateLimitedResponse();

  // Only needed for the model call, but nothing stops it loading while
  // the mail does. A missing profile degrades triage, it doesn't stop it.
  const profileWork = getProfile(userId).catch((err): UserProfileRow | null => {
    console.error("Triage: profile unavailable", errorMessage(err));
    return null;
  });

  try {
    // Every mailbox, but only the ones Nexus may tidy: proposing archives
    // the user can't approve is a list they can't act on.
    const opened = await openMailboxes(userId);
    if (!opened.mailboxes.length) {
      const failed = firstFailure(opened);
      if (failed) {
        const { body, status } = await mailFailure(
          failed.provider,
          failed.error,
          "Couldn't scan your inbox just now."
        );
        return NextResponse.json(body, { status });
      }
      return NextResponse.json(
        { error: "Gmail not connected", code: "not_connected" },
        { status: 400 }
      );
    }
    const tidyable = opened.mailboxes.filter((m) => m.capabilities().modify);
    if (!tidyable.length) {
      return NextResponse.json(
        {
          error: "Nexus needs permission to archive and label your mail.",
          code: "scope_missing",
        },
        { status: 403 }
      );
    }

    const mail = await gatherMail(userId, SCAN_LIMIT, {
      inbox: true,
      only: (m) => m.capabilities().modify,
      opened,
    });
    const messages = mail.messages;
    if (!messages.length) {
      if (!mail.mailboxes.length) {
        const failed = firstFailure(mail);
        if (failed) throw failed.error;
      }
      return NextResponse.json({ proposals: [], labels: [], scanned: 0 });
    }

    // Who the user said matters and what they said is noise. Loaded
    // before the model call rather than alongside it because triage
    // without the profile is the version that proposes archiving a
    // co-founder — better to spend a round trip than to get that wrong.
    const profile = await profileWork;

    // Labels ride along so the "also label these" dropdown is populated
    // by the time the user has read the list, rather than after.
    const [result, labels] = await Promise.all([
      proposeArchive(userId, messages, profile),
      // Gmail labels and Outlook categories, one list. A name in both
      // mailboxes is offered once; the archive route applies it to each.
      Promise.all(mail.mailboxes.map((m) => m.listTags().catch(() => []))).then((lists) => {
        const seen = new Set<string>();
        return lists.flat().filter((t) => {
          const k = t.name.toLowerCase();
          if (seen.has(k)) return false;
          seen.add(k);
          return true;
        });
      }),
    ]);

    return NextResponse.json({
      proposals: result.proposals,
      vipProtected: result.vipProtected,
      labels,
      scanned: messages.length,
      mailboxes: mail.mailboxes.map((m) => m.provider),
      unavailable: unavailableMailboxes(mail.status).map((p) => MAILBOX_LABEL[p]),
    });
  } catch (err) {
    console.error("Triage failed", errorMessage(err));
    return NextResponse.json(
      { error: "Couldn't scan your inbox just now.", code: "triage_failed" },
      { status: 503 }
    );
  }
}
