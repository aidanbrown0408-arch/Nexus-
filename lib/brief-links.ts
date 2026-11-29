// What each brief item points at, checked against what was really fetched.
//
// The model writes a `sourceId` for each priority, but nothing used to
// check it — it could name an email that doesn't exist, or an event by
// its raw calendar id rather than the key the rest of Nexus uses. That
// was harmless while the id was only a React key. Now that the brief
// has buttons — Reply drafts against the email, Prep builds a checklist
// for the event — a link has to be real before a button is shown for it.
//
// Same rule as the news and founder sections: kept only if it resolves
// to something the model was actually shown; otherwise dropped, and the
// item simply has no buttons.

export type SourceKind = "email" | "event";

export type LinkedSource = { sourceId: string; sourceKind: SourceKind };

type EventRef = { id: string; key: string };

export type SourceIndex = {
  emails: Set<string>;
  // Event key → key, and raw event id → key, so either spelling the
  // model uses lands on the key prep and the calendar panel use.
  events: Map<string, string>;
};

export function buildSourceIndex(
  emailIds: string[],
  events: EventRef[]
): SourceIndex {
  const map = new Map<string, string>();
  for (const event of events) {
    map.set(event.key, event.key);
    // A key always wins over an id that happens to share its spelling.
    if (!map.has(event.id)) map.set(event.id, event.key);
  }
  return { emails: new Set(emailIds), events: map };
}

/** The verified link for one model-written id, or null if it's not real. */
export function resolveSource(
  raw: unknown,
  index: SourceIndex
): LinkedSource | null {
  if (typeof raw !== "string") return null;
  const id = raw.trim();
  if (!id || id.length > 300) return null;
  if (index.emails.has(id)) return { sourceId: id, sourceKind: "email" };
  const key = index.events.get(id);
  if (key) return { sourceId: key, sourceKind: "event" };
  return null;
}

/**
 * Priorities with their links verified: a real one is kept and labelled
 * with what it points at; anything else is removed from the item.
 */
export function linkPriorities<
  T extends { sourceId?: string; sourceKind?: SourceKind }
>(priorities: T[], index: SourceIndex): T[] {
  return priorities.map((priority) => {
    const { sourceId, sourceKind: _ignored, ...rest } = priority;
    void _ignored;
    const link = resolveSource(sourceId, index);
    return (link ? { ...rest, ...link } : rest) as T;
  });
}
