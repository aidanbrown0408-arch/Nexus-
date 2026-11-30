import { NextResponse, type NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";
import {
  getAuthorizedClientForUser,
  googleErrorReason,
  hasScope,
  CALENDAR_EVENTS_SCOPE,
} from "@/lib/google";
import {
  deleteEvent,
  snapshotEvent,
  updateEvent,
  validateEventTimes,
} from "@/lib/calendar-write";
import {
  deleteAppleEvent,
  getAppleCredentials,
  snapshotAppleEvent,
  updateAppleEvent,
} from "@/lib/apple";
import {
  CALENDARS_READWRITE_SCOPE,
  getMicrosoftClientForUser,
  hasScope as hasMicrosoftScope,
  isMicrosoftAuthFailure,
  microsoftFailureResponse,
  type MicrosoftClient,
} from "@/lib/microsoft";
import {
  deleteOutlookEvent,
  outlookGuestImpact,
  snapshotOutlookEvent,
  updateOutlookEvent,
} from "@/lib/outlook";
import { GraphError } from "@/lib/graph";
import { getProfile } from "@/lib/profile";
import { logAction } from "@/lib/actions";
import { errorMessage } from "@/lib/supabase";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ id: string }> };

const MAX_SUMMARY = 200;
const MAX_TEXT = 2000;

// The Microsoft connection for a write, or the response explaining why
// there isn't a usable one.
async function microsoftWriter(
  userId: string
): Promise<{ client: MicrosoftClient } | { response: NextResponse }> {
  const client = await getMicrosoftClientForUser(userId);
  if (!client) {
    return {
      response: NextResponse.json(
        { error: "Microsoft not connected", code: "not_connected" },
        { status: 400 }
      ),
    };
  }
  if (!hasMicrosoftScope(client.scope, CALENDARS_READWRITE_SCOPE)) {
    return {
      response: NextResponse.json(
        {
          error: "Nexus needs permission to change your Outlook calendar.",
          code: "scope_missing",
        },
        { status: 403 }
      ),
    };
  }
  return { client };
}

function outlookFailure(err: unknown, verb: "delete" | "change", fallback: string) {
  if (isMicrosoftAuthFailure(err)) {
    const { body, status } = microsoftFailureResponse(err, fallback);
    return NextResponse.json(body, { status });
  }
  if (err instanceof GraphError && err.status === 403) {
    return NextResponse.json(
      {
        error: `Outlook won't let this account ${verb} that event${
          err.message ? `: ${err.message}` : "."
        }`,
        code: "forbidden",
      },
      { status: 403 }
    );
  }
  if (err instanceof GraphError && (err.status === 404 || err.status === 410)) {
    return NextResponse.json(
      { error: "That event is no longer there.", code: "not_found" },
      { status: 404 }
    );
  }
  return NextResponse.json(
    { error: fallback, code: verb === "delete" ? "delete_failed" : "update_failed" },
    { status: 503 }
  );
}

// Outlook emails a meeting's guests whenever its organizer changes or
// deletes it, and Graph offers no way to stop that. Google's routes make
// notifying an explicit opt-in; here it can't be opted out of, so it has
// to be explicitly *acknowledged* instead. The dialog sends
// acknowledgeNotify after showing "Outlook will email your N guests".
// Anything that skipped the dialog gets this answer rather than a
// cancellation going out.
function guestsWouldBeNotified(guestCount: number, verb: "delete" | "change") {
  return NextResponse.json(
    {
      error: `Outlook will email ${guestCount} guest${
        guestCount === 1 ? "" : "s"
      } if you ${verb} this meeting, and that can't be turned off. Confirm to go ahead.`,
      code: "guests_will_be_notified",
      guestCount,
    },
    { status: 409 }
  );
}

// Delete one calendar event, Google or Apple.
//
// One event per request, deliberately — there is no batch endpoint and
// there shouldn't be. Cancelling a Google meeting can email its guests,
// and that mail is the part no undo reaches. The client has to pass
// `notifyGuests` explicitly to send it; the default is silence. Apple
// events here never carry guests (see lib/apple.ts), so that question
// doesn't come up for them.
//
// The event is snapshotted before removal so the action log can restore
// it. That restore brings the meeting back with a new id, not the old
// one — the log's summary says as much.
export async function DELETE(request: NextRequest, context: Context) {
  const params = await context.params;
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const url = new URL(request.url);
  // Explicit per service. This used to be `=== "apple" ? "apple" :
  // "google"`, under which any other value — a third service included —
  // was quietly treated as Google.
  const rawSource = url.searchParams.get("source");
  const source =
    rawSource === "apple" || rawSource === "microsoft" ? rawSource : "google";
  if (rawSource && rawSource !== source) {
    return NextResponse.json({ error: "Unknown calendar type." }, { status: 400 });
  }
  const notifyGuests = url.searchParams.get("notifyGuests") === "true";

  // --- Microsoft ------------------------------------------------------------
  if (source === "microsoft") {
    const calendarId = url.searchParams.get("calendarId");
    const seriesId = url.searchParams.get("seriesId");
    const scope = url.searchParams.get("scope") === "series" ? "series" : "one";
    const targetId = scope === "series" && seriesId ? seriesId : params.id;
    const acknowledged = url.searchParams.get("acknowledgeNotify") === "true";

    if (!calendarId) {
      return NextResponse.json(
        {
          error: "Nexus doesn't know which Outlook calendar that event is on.",
          code: "unsupported_source",
        },
        { status: 422 }
      );
    }

    try {
      const writer = await microsoftWriter(userId);
      if ("response" in writer) return writer.response;
      const { client } = writer;

      const snapshot = await snapshotOutlookEvent(client, calendarId, targetId);
      if (!snapshot) {
        return NextResponse.json({ ok: true, alreadyGone: true });
      }

      const guestCount = snapshot.attendees.length;
      const notifies = snapshot.isOrganizer && guestCount > 0;
      if (notifies && !acknowledged) {
        return guestsWouldBeNotified(guestCount, "delete");
      }

      await deleteOutlookEvent(client, calendarId, targetId);

      const what =
        scope === "series" && seriesId
          ? `the whole "${snapshot.summary}" series`
          : `"${snapshot.summary}"`;
      const action = await logAction(userId, {
        kind: "event_delete",
        summary: notifies
          ? `Deleted ${what} from Outlook (${guestCount} guest${
              guestCount === 1 ? "" : "s"
            }, notified by Outlook)`
          : guestCount > 0
            ? `Removed ${what} from your Outlook calendar (you were a guest)`
            : `Deleted ${what} from your Outlook calendar`,
        target: { snapshot: JSON.stringify(snapshot), source: "microsoft" },
        undo: "restore_event",
      });

      return NextResponse.json({
        ok: true,
        actionId: action?.id ?? null,
        guestsNotified: notifies,
        deletedSeries: scope === "series" && Boolean(seriesId),
        seriesId: scope === "series" ? seriesId : null,
      });
    } catch (err) {
      console.error("Outlook event delete failed", errorMessage(err));
      return outlookFailure(err, "delete", "Couldn't delete that Outlook event.");
    }
  }

  // --- Apple --------------------------------------------------------------
  if (source === "apple") {
    const calendarUrl = url.searchParams.get("calendarId");
    const objectUrl = url.searchParams.get("objectUrl");
    if (!calendarUrl || !objectUrl) {
      return NextResponse.json(
        {
          error: "Nexus doesn't have enough to find that iCloud event.",
          code: "unsupported_source",
        },
        { status: 422 }
      );
    }

    try {
      const credentials = await getAppleCredentials(userId);
      if (!credentials) {
        return NextResponse.json(
          { error: "Apple Calendar not connected", code: "not_connected" },
          { status: 400 }
        );
      }

      const snapshot = await snapshotAppleEvent(credentials, calendarUrl, objectUrl);
      if (!snapshot) {
        // Gone already — usually the page was open a while. Nothing to do
        // and nothing to log.
        return NextResponse.json({ ok: true, alreadyGone: true });
      }

      await deleteAppleEvent(credentials, objectUrl);

      const action = await logAction(userId, {
        kind: "event_delete",
        summary: `Deleted "${snapshot.summary}" from your iCloud calendar`,
        target: { snapshot: JSON.stringify(snapshot), source: "apple" },
        undo: "restore_event",
      });

      return NextResponse.json({
        ok: true,
        actionId: action?.id ?? null,
        guestsNotified: false,
        deletedSeries: false,
        seriesId: null,
      });
    } catch (err) {
      console.error("Apple event delete failed", errorMessage(err));
      // The specific reasons iCloud refuses are ones the user can act
      // on — a read-only shared calendar, an event already removed on
      // another device. Flattening them all to "Couldn't delete that
      // event" left the only visible symptom being a button that
      // appeared to do nothing. The update branch below already passed
      // these through; delete never did.
      return NextResponse.json(
        {
          error:
            err instanceof Error &&
            /read-only|no longer there|refused/i.test(err.message)
              ? err.message
              : "Couldn't delete that iCloud event.",
          code: "delete_failed",
        },
        { status: 503 }
      );
    }
  }

  // --- Google ---------------------------------------------------------------
  const calendarId = url.searchParams.get("calendarId");
  // For a repeating event: which id to delete. `series` targets the
  // master event and takes every occurrence with it; anything else
  // targets the single instance the user clicked. There's no default
  // that's right for both, which is why the confirm dialog asks.
  const seriesId = url.searchParams.get("seriesId");
  const scope = url.searchParams.get("scope") === "series" ? "series" : "one";
  const targetId = scope === "series" && seriesId ? seriesId : params.id;

  if (!calendarId) {
    return NextResponse.json(
      {
        error: "Nexus can only delete Google Calendar events with a calendar id.",
        code: "unsupported_source",
      },
      { status: 422 }
    );
  }

  try {
    const client = await getAuthorizedClientForUser(userId);
    if (!client) {
      return NextResponse.json(
        { error: "Calendar not connected", code: "not_connected" },
        { status: 400 }
      );
    }
    if (!hasScope(client.credentials.scope, CALENDAR_EVENTS_SCOPE)) {
      // This fired once against an account whose stored grant was
      // complete, which meant the scope was being lost between the
      // database and here rather than never granted. Saying what the
      // check actually saw turns that from a guess into a fact — dev
      // only, since it's noise in a real user's face.
      console.error(
        "Calendar write scope missing at delete. Client scope:",
        client.credentials.scope ?? "(none)"
      );
      return NextResponse.json(
        {
          error: "Nexus needs permission to change your calendar.",
          code: "scope_missing",
          ...(process.env.NODE_ENV !== "production"
            ? { debug: { clientScope: client.credentials.scope ?? null } }
            : {}),
        },
        { status: 403 }
      );
    }

    const snapshot = await snapshotEvent(client, calendarId, targetId);
    if (!snapshot) {
      // Gone already — usually the page was open a while. Nothing to do
      // and nothing to log.
      return NextResponse.json({ ok: true, alreadyGone: true });
    }

    await deleteEvent(client, calendarId, targetId, notifyGuests);

    const guestCount = snapshot.attendees.length;
    // Named in the log because the two are very different acts. "Deleted
    // the whole series" is something someone will want to find later.
    const what =
      scope === "series" && seriesId
        ? `the whole "${snapshot.summary}" series`
        : `"${snapshot.summary}"`;

    const action = await logAction(userId, {
      kind: "event_delete",
      summary:
        guestCount > 0
          ? `Deleted ${what} (${guestCount} guest${
              guestCount === 1 ? "" : "s"
            }${notifyGuests ? ", notified" : ", not notified"})`
          : `Deleted ${what}`,
      // The whole snapshot rides in the log so the undo needs nothing
      // else. `target` is a flat string map, so it goes in as JSON.
      target: { snapshot: JSON.stringify(snapshot) },
      undo: "restore_event",
    });

    return NextResponse.json({
      ok: true,
      actionId: action?.id ?? null,
      guestsNotified: notifyGuests && guestCount > 0,
      // Lets the client drop every row of the series rather than just
      // the one that was clicked.
      deletedSeries: scope === "series" && Boolean(seriesId),
      seriesId: scope === "series" ? seriesId : null,
    });
  } catch (err) {
    console.error("Event delete failed", errorMessage(err));
    const code =
      typeof err === "object" && err && "code" in err
        ? (err as { code: number }).code
        : null;
    if (code === 403) {
      // The scope was already checked above, so a 403 reaching here is
      // usually about *this event* rather than the connection: a guest
      // trying to delete the organizer's meeting, or a calendar the
      // account only subscribes to. Reporting those as "reconnect
      // Google" sends the user round a loop that can't terminate,
      // because the grant they're being asked to give is already given.
      const { reason, detail, scopeRelated } = googleErrorReason(err);
      console.error("Google refused the delete", { reason, detail });

      if (scopeRelated) {
        return NextResponse.json(
          {
            error: "Nexus needs permission to change your calendar.",
            code: "scope_missing",
          },
          { status: 403 }
        );
      }

      const message =
        reason === "forbiddenForNonOrganizer"
          ? "Google won't let this account delete that event — you're a guest on it, not the organizer. Decline it in Google Calendar instead."
          : detail
            ? `Google refused: ${detail}`
            : "Google refused to delete that event, and didn't say why.";

      return NextResponse.json(
        { error: message, code: "forbidden", reason },
        { status: 403 }
      );
    }
    if (code === 404 || code === 410) {
      return NextResponse.json(
        { error: "That event is no longer there.", code: "not_found" },
        { status: 404 }
      );
    }
    return NextResponse.json(
      { error: "Couldn't delete that event.", code: "delete_failed" },
      { status: 503 }
    );
  }
}

// Change an event's own fields — title, time, all-day, location,
// description. Guests and recurrence rules aren't editable here; see the
// comment on updateEvent (Google) and updateAppleEvent (Apple) for why.
//
// The target decides which service handles this, the same way create
// does: the client sends `source` alongside whatever addresses the event
// on that service, rather than Nexus guessing from the shape of an id.
export async function PATCH(request: NextRequest, context: Context) {
  const params = await context.params;
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let location: string | undefined;
  let description: string | undefined;

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Expected JSON" }, { status: 400 });
  }

  if (typeof body.summary !== "string" || !body.summary.trim()) {
    return NextResponse.json(
      { error: "Give the event a title." },
      { status: 400 }
    );
  }
  if (typeof body.start !== "string" || typeof body.end !== "string") {
    return NextResponse.json(
      { error: "start and end are required" },
      { status: 400 }
    );
  }
  if (
    body.source !== "google" &&
    body.source !== "apple" &&
    body.source !== "microsoft"
  ) {
    return NextResponse.json(
      { error: "Unknown calendar type." },
      { status: 400 }
    );
  }
  const source = body.source;
  const summary = body.summary.trim().slice(0, MAX_SUMMARY);
  const start = body.start;
  const end = body.end;
  const allDay = body.allDay === true;
  if (typeof body.location === "string" && body.location.trim()) {
    location = body.location.trim().slice(0, MAX_TEXT);
  }
  if (typeof body.description === "string" && body.description.trim()) {
    description = body.description.trim().slice(0, MAX_TEXT);
  }

  const invalid = validateEventTimes(start, end, allDay);
  if (invalid) {
    return NextResponse.json({ error: invalid }, { status: 422 });
  }

  // --- Microsoft ------------------------------------------------------------
  if (source === "microsoft") {
    const calendarId = typeof body.calendarId === "string" ? body.calendarId : "";
    if (!calendarId) {
      return NextResponse.json(
        { error: "Nexus doesn't know which Outlook calendar that event is on." },
        { status: 422 }
      );
    }

    try {
      const writer = await microsoftWriter(userId);
      if ("response" in writer) return writer.response;
      const { client } = writer;

      const impact = await outlookGuestImpact(client, calendarId, params.id);
      if (!impact) {
        return NextResponse.json(
          { error: "That event is no longer there.", code: "not_found" },
          { status: 404 }
        );
      }
      // A guest can't move someone else's meeting — Outlook would at best
      // change only their own copy, which then disagrees with everyone
      // else's. Same answer Google gives as forbiddenForNonOrganizer.
      if (!impact.isOrganizer && impact.guestCount > 0) {
        return NextResponse.json(
          {
            error:
              "You're a guest on this meeting, not the organizer, so Outlook won't let Nexus change it.",
            code: "forbidden",
          },
          { status: 403 }
        );
      }
      if (impact.guestCount > 0 && body.acknowledgeNotify !== true) {
        return guestsWouldBeNotified(impact.guestCount, "change");
      }

      const timeZone = await getProfile(userId)
        .then((p) => p?.timezone ?? null)
        .catch(() => null);

      const event = await updateOutlookEvent(client, calendarId, params.id, {
        summary,
        start,
        end,
        allDay,
        location,
        description,
        timeZone,
      });

      const action = await logAction(userId, {
        kind: "event_update",
        summary:
          impact.guestCount > 0
            ? `Updated "${event.summary}" on Outlook (${impact.guestCount} guest${
                impact.guestCount === 1 ? "" : "s"
              } notified by Outlook)`
            : `Updated "${event.summary}" on your Outlook calendar`,
        target: { eventId: event.id, calendarId, source: "microsoft" },
        undo: "none",
      });

      return NextResponse.json({
        event,
        actionId: action?.id ?? null,
        guestsNotified: impact.guestCount > 0,
        // A Teams meeting's body holds its join link; the description
        // edit was left out rather than risk removing it.
        descriptionSkipped: event.bodySkipped,
      });
    } catch (err) {
      console.error("Outlook event update failed", errorMessage(err));
      return outlookFailure(err, "change", "Couldn't update that Outlook event.");
    }
  }

  // --- Apple ----------------------------------------------------------------
  if (source === "apple") {
    const calendarUrl = typeof body.calendarId === "string" ? body.calendarId : "";
    const objectUrl = typeof body.objectUrl === "string" ? body.objectUrl : "";
    if (!calendarUrl || !objectUrl) {
      return NextResponse.json(
        {
          error: "Nexus doesn't have enough to find that iCloud event.",
          code: "unsupported_source",
        },
        { status: 422 }
      );
    }

    try {
      const credentials = await getAppleCredentials(userId);
      if (!credentials) {
        return NextResponse.json(
          { error: "Apple Calendar not connected", code: "not_connected" },
          { status: 400 }
        );
      }

      await updateAppleEvent(credentials, calendarUrl, objectUrl, {
        summary,
        start,
        end,
        allDay,
        location,
        description,
      });

      const action = await logAction(userId, {
        kind: "event_update",
        summary: `Updated "${summary}" on your iCloud calendar`,
        target: {},
        undo: "none",
      });

      return NextResponse.json({
        event: {
          id: params.id,
          calendarId: calendarUrl,
          summary,
          start,
          end,
          htmlLink: null,
        },
        actionId: action?.id ?? null,
      });
    } catch (err) {
      console.error("Apple event update failed", errorMessage(err));
      return NextResponse.json(
        {
          error:
            err instanceof Error && /read-only|no longer there/.test(err.message)
              ? err.message
              : "Couldn't update that iCloud event.",
          code: "update_failed",
        },
        { status: 503 }
      );
    }
  }

  // --- Google -----------------------------------------------------------
  const calendarId = typeof body.calendarId === "string" ? body.calendarId : "";
  if (!calendarId) {
    return NextResponse.json(
      { error: "Nexus doesn't know which calendar that event is on." },
      { status: 422 }
    );
  }

  try {
    const client = await getAuthorizedClientForUser(userId);
    if (!client) {
      return NextResponse.json(
        { error: "Calendar not connected", code: "not_connected" },
        { status: 400 }
      );
    }
    if (!hasScope(client.credentials.scope, CALENDAR_EVENTS_SCOPE)) {
      return NextResponse.json(
        {
          error: "Nexus needs permission to change your calendar.",
          code: "scope_missing",
        },
        { status: 403 }
      );
    }

    const event = await updateEvent(client, calendarId, params.id, {
      summary,
      start,
      end,
      allDay,
      location,
      description,
    });

    const action = await logAction(userId, {
      kind: "event_update",
      summary: `Updated "${event.summary}"`,
      target: { eventId: event.id, calendarId: event.calendarId, source: "google" },
      undo: "none",
    });

    return NextResponse.json({ event, actionId: action?.id ?? null });
  } catch (err) {
    console.error("Event update failed", errorMessage(err));
    const code =
      typeof err === "object" && err && "code" in err
        ? (err as { code: number }).code
        : null;
    if (code === 403) {
      // Same reasoning as DELETE above — a 403 here is more often about
      // this event than about the connection.
      const { reason, detail, scopeRelated } = googleErrorReason(err);
      console.error("Google refused the update", { reason, detail });

      if (scopeRelated) {
        return NextResponse.json(
          {
            error: "Nexus needs permission to change your calendar.",
            code: "scope_missing",
          },
          { status: 403 }
        );
      }
      return NextResponse.json(
        {
          error:
            reason === "forbiddenForNonOrganizer"
              ? "Google won't let this account change that event — you're a guest on it, not the organizer."
              : detail
                ? `Google refused: ${detail}`
                : "Google refused to change that event, and didn't say why.",
          code: "forbidden",
          reason,
        },
        { status: 403 }
      );
    }
    if (code === 404 || code === 410) {
      return NextResponse.json(
        { error: "That event is no longer there.", code: "not_found" },
        { status: 404 }
      );
    }
    return NextResponse.json(
      { error: "Couldn't update that event.", code: "update_failed" },
      { status: 503 }
    );
  }
}
