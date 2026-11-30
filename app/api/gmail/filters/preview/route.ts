import { NextResponse, type NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { criteriaAreUsable, type FilterCriteria } from "@/lib/filters";
import { filterTargets, readRequestedMailboxes } from "@/lib/mail/filter-targets";
import {
  MAX_DESCRIPTION_LENGTH,
  parseFilterDescription,
  rejectDangerousCriteria,
} from "@/lib/filter-parse";
import { errorMessage } from "@/lib/supabase";
import { allowRequest, rateLimitedResponse } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Work out what a rule would catch, without creating anything.
//
// This route is the safety mechanism for the whole feature, so it is
// deliberately the only way to reach filter creation: the client can't
// name criteria the user hasn't seen the consequences of. Nothing here
// writes to the account or the log — a preview isn't an action.
export async function POST(request: NextRequest) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!(await allowRequest(userId, "filter"))) return rateLimitedResponse();

  let description: string | undefined;
  let criteria: FilterCriteria | undefined;
  let requested: ReturnType<typeof readRequestedMailboxes> = null;
  try {
    const body = (await request.json()) as {
      description?: unknown;
      criteria?: unknown;
      mailboxes?: unknown;
    };
    requested = readRequestedMailboxes(body.mailboxes);
    if (typeof body.description === "string" && body.description.trim()) {
      description = body.description.trim().slice(0, MAX_DESCRIPTION_LENGTH);
    }
    // An edited preview comes back as criteria rather than prose — the
    // user narrowing what Claude proposed shouldn't have to survive a
    // second round of interpretation.
    if (body.criteria && typeof body.criteria === "object") {
      criteria = body.criteria as FilterCriteria;
    }
    if (!description && !criteria) {
      return NextResponse.json(
        { error: "Describe what you want filtered." },
        { status: 400 }
      );
    }
  } catch {
    return NextResponse.json({ error: "Expected JSON" }, { status: 400 });
  }

  try {
    const targets = await filterTargets(userId, requested);
    if (!targets.ok) {
      return NextResponse.json(targets.body, { status: targets.status });
    }

    let label = "Untitled rule";
    let concern: string | null = null;

    if (!criteria && description) {
      const parsed = await parseFilterDescription(userId, description);
      criteria = parsed.criteria;
      label = parsed.label;
      concern = parsed.concern;
    }

    if (!criteria || !criteriaAreUsable(criteria)) {
      return NextResponse.json(
        {
          error:
            "That's too vague to turn into a rule. Name a sender or a subject.",
          code: "too_broad",
        },
        { status: 422 }
      );
    }

    // Checked on every preview, including edited criteria — the guard
    // has to sit in front of the thing that creates filters, not just in
    // front of the model.
    const danger = rejectDangerousCriteria(criteria);
    if (danger) {
      return NextResponse.json(
        { error: danger, code: "too_broad" },
        { status: 422 }
      );
    }

    // One preview per chosen mailbox, each run against what that
    // mailbox's rule will actually do.
    const finalCriteria = criteria;
    const previews = await Promise.all(
      targets.mailboxes.map(async (mailbox) => ({
        mailbox: mailbox.provider,
        label: mailbox.label,
        preview: await mailbox.previewFilter(finalCriteria),
      }))
    );

    return NextResponse.json({
      criteria,
      label,
      concern,
      // The first mailbox's preview, where a single-mailbox client reads it.
      preview: previews[0].preview,
      previews,
    });
  } catch (err) {
    console.error("Filter preview failed", errorMessage(err));
    return NextResponse.json(
      { error: "Couldn't work out what that would catch.", code: "preview_failed" },
      { status: 503 }
    );
  }
}
