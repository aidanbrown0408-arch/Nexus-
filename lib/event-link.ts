// Linking a reminder to a calendar event, and unlinking it again.
//
// A linked reminder is an ordinary prep item: same `event_key`, same
// denormalized title and start, so it shows up on that event's checklist
// on the Calendar tab and is captioned with the event's name on the
// Reminders list. Nothing new in the schema — this file is only the rules
// for moving a row between the two shapes, kept pure so they can be
// tested without a database.
//
// The rules turn on one decision: **a linked reminder is due when its
// event is.** That's what "connect this to the meeting" means, and it's
// the only reading under which the row can't end up dated Friday and
// captioned with Thursday's meeting. So:
//
//   - Linking clears the item's own `due_at`, and effectiveDate() falls
//     through to `event_start`.
//   - Unlinking writes the event's start back into `due_at`, so the item
//     stays exactly where it was on the list instead of dropping into
//     No date. Moving it is a separate, deliberate edit.

export type LinkableEvent = {
  key: string;
  summary: string;
  start: string;
};

export type LinkRowState = {
  due_at: string | null;
  event_start: string | null;
};

export type LinkColumns = {
  event_key: string | null;
  event_summary: string | null;
  event_start: string | null;
  due_at: string | null;
};

export const MAX_EVENT_SUMMARY_LENGTH = 300;

// The columns to write when linking `row` to `event` (or unlinking it,
// with null). Returns null for an event that can't be stored — no key, or
// a start that doesn't parse — so the caller can reject the request
// rather than file the reminder against nothing.
export function linkColumns(
  row: LinkRowState,
  event: LinkableEvent | null
): LinkColumns | null {
  if (event === null) {
    return {
      event_key: null,
      event_summary: null,
      event_start: null,
      // Own date first: an item that somehow kept one while linked keeps
      // it. Otherwise inherit the event's, so unlinking doesn't move it.
      due_at: row.due_at ?? row.event_start ?? null,
    };
  }

  const key = event.key.trim();
  const start = new Date(event.start);
  if (!key || Number.isNaN(start.getTime())) return null;

  return {
    event_key: key,
    event_summary:
      event.summary.trim().slice(0, MAX_EVENT_SUMMARY_LENGTH) || null,
    // Normalized the same way generatePrepItems does it: all-day events
    // carry a bare date, and event_start is compared and sorted as an
    // instant.
    event_start: start.toISOString(),
    due_at: null,
  };
}

// Parse the `event` field of a request body. `undefined` means "not in
// this patch", null means "unlink", and anything malformed is "invalid" —
// three answers the route has to keep apart.
export function parseEventField(
  value: unknown
): LinkableEvent | null | undefined | "invalid" {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!value || typeof value !== "object") return "invalid";

  const v = value as Record<string, unknown>;
  if (typeof v.key !== "string" || !v.key.trim()) return "invalid";
  if (typeof v.start !== "string") return "invalid";
  if (Number.isNaN(new Date(v.start).getTime())) return "invalid";

  return {
    key: v.key.trim(),
    summary: typeof v.summary === "string" ? v.summary : "",
    start: v.start,
  };
}
