import { NextResponse, type NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { deletePrepItem, updatePrepItem } from "@/lib/prep";
import { errorMessage } from "@/lib/supabase";
import { parseEventField, type LinkableEvent } from "@/lib/event-link";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ id: string }> };

// Tick an item off, rename it, move its due date, or link it to a
// calendar event (`event: { key, summary, start }`, or `event: null` to
// unlink). Both write paths
// in lib/prep filter on
// the Clerk user id as well as the row id — an id guessed from another
// account matches nothing rather than updating it.
export async function PATCH(request: NextRequest, context: Context) {
  const params = await context.params;
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const body = (await request.json()) as {
      done?: unknown;
      title?: unknown;
      dueAt?: unknown;
      event?: unknown;
    };

    const patch: {
      done?: boolean;
      title?: string;
      dueAt?: string | null;
      event?: LinkableEvent | null;
    } = {};
    if (typeof body.done === "boolean") patch.done = body.done;
    if (typeof body.title === "string" && body.title.trim()) {
      patch.title = body.title.trim();
    }

    // Explicit null clears the date — moving something back to "No date"
    // is a real edit, not a no-op, so it can't be conflated with the key
    // simply being absent from the body.
    if (body.dueAt === null) {
      patch.dueAt = null;
    } else if (typeof body.dueAt === "string") {
      const due = new Date(body.dueAt);
      if (Number.isNaN(due.getTime())) {
        return NextResponse.json(
          { error: "That date didn't parse" },
          { status: 400 }
        );
      }
      patch.dueAt = due.toISOString();
    }

    // The event's title and start are taken from the client, the same
    // trust the add-prep route already extends: the user is picking from
    // a list of their own events that's on screen, and re-fetching two
    // calendar APIs to confirm a caption isn't worth the wait. The key is
    // only ever matched against this user's own rows.
    const event = parseEventField(body.event);
    if (event === "invalid") {
      return NextResponse.json(
        { error: "That event is missing a key or a start time" },
        { status: 400 }
      );
    }
    if (event !== undefined) {
      patch.event = event;
      // Linking means "due when the event is" — a date in the same patch
      // would contradict that, so the link wins.
      delete patch.dueAt;
    }

    if (!Object.keys(patch).length) {
      return NextResponse.json(
        { error: "Nothing to update" },
        { status: 400 }
      );
    }

    const item = await updatePrepItem(userId, params.id, patch);
    if (!item) {
      return NextResponse.json({ error: "Item not found" }, { status: 404 });
    }

    return NextResponse.json({ item });
  } catch (err) {
    console.error("Prep item update failed", errorMessage(err));
    return NextResponse.json(
      { error: "Couldn't update that item" },
      { status: 500 }
    );
  }
}

export async function DELETE(_request: NextRequest, context: Context) {
  const params = await context.params;
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    await deletePrepItem(userId, params.id);
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("Prep item delete failed", errorMessage(err));
    return NextResponse.json(
      { error: "Couldn't remove that item" },
      { status: 500 }
    );
  }
}
