// The founder sections of the morning brief: who is waiting on a reply,
// what money is moving through the inbox, and what the user has said
// they'll do.
//
// Nexus is aimed at solo founders and small business owners, and these
// three lists are what their morning actually turns on. The model picks
// the items; this file decides what survives. Every item has to cite an
// email (or, for a promise, a calendar event) the model was really shown,
// and the parts that could be misstated — who sent it, when, and any
// dollar amount — are taken from the message itself, not from the
// model's wording. An amount the email doesn't contain is dropped.

export type WaitingItem = {
  // Sender's display name, from the email headers.
  who: string;
  // What they need, in a few words. Model-written.
  about: string;
  // The email's own date (ISO), so "oldest first" is real.
  since: string;
  sourceId: string;
};

export type MoneyItem = {
  // e.g. "Invoice #1042 from Acme is due Friday". Model-written.
  what: string;
  direction: "in" | "out" | "issue";
  // Exactly as it appears in the email, or absent.
  amount?: string;
  sourceId: string;
};

export type PromiseItem = {
  // What the user committed to. Model-written.
  what: string;
  // As the source states it ("Friday", "Dec 3"), or absent.
  due?: string;
  sourceId: string;
  // Which of the two it cites — a promise can come from an email or from
  // an event. Optional only so briefs cached before it existed still read.
  sourceKind?: "email" | "event";
};

export type FounderSections = {
  waitingOnYou: WaitingItem[];
  moneyMoves: MoneyItem[];
  promises: PromiseItem[];
};

export type FounderEmail = {
  id: string;
  from: string;
  fromEmail: string;
  subject: string;
  snippet: string;
  date: string;
};

export const MAX_WAITING = 6;
export const MAX_MONEY = 5;
export const MAX_PROMISES = 5;

function str(v: unknown, max = 160): string {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

function cleanName(from: string, fromEmail: string): string {
  const name = from.replace(/<[^>]*>/g, "").replace(/"/g, "").trim();
  return name || fromEmail || "Someone";
}

function toIso(date: string): string {
  const t = new Date(date).getTime();
  return Number.isNaN(t) ? "" : new Date(t).toISOString();
}

// An amount is only kept if the email literally contains it. Compared on
// digits so "$1,200" in the model's answer matches "$1200.00" or
// "1,200 USD" in the message, but "$1,500" never matches "$1,200".
function amountIsGrounded(amount: string, email: FounderEmail): boolean {
  const digits = amount.replace(/[^0-9.]/g, "").replace(/\.0+$/, "");
  if (!digits || !/\d/.test(digits)) return false;
  const haystack = `${email.subject} ${email.snippet}`;
  const found = haystack.match(/\d[\d,]*(?:\.\d+)?/g) ?? [];
  return found.some(
    (n) => n.replace(/,/g, "").replace(/\.0+$/, "") === digits
  );
}

export const FOUNDER_SCHEMA = {
  waitingOnYou: {
    type: "array",
    minItems: 0,
    maxItems: MAX_WAITING,
    description:
      "Unread emails from a real person — customer, lead, partner, " +
      "vendor, investor — who is waiting on a reply from the user. Not " +
      "newsletters, receipts, notifications or automated mail. Empty is " +
      "a fine answer.",
    items: {
      type: "object",
      properties: {
        about: {
          type: "string",
          description: "What they need, 3-10 words. e.g. 'Wants a quote for 20 units'.",
        },
        sourceId: { type: "string", description: "The email's id, exactly as given." },
      },
      required: ["about", "sourceId"],
    },
  },
  moneyMoves: {
    type: "array",
    minItems: 0,
    maxItems: MAX_MONEY,
    description:
      "Money moving through the unread email: invoices to pay or chase, " +
      "payments received, failed charges, quotes, renewals, refunds. " +
      "Empty is a fine answer.",
    items: {
      type: "object",
      properties: {
        what: {
          type: "string",
          description: "One short line, e.g. 'Stripe payout landed' or 'Acme invoice due Friday'.",
        },
        direction: {
          type: "string",
          enum: ["in", "out", "issue"],
          description: "in: money coming to them. out: money they owe. issue: something failed or is disputed.",
        },
        amount: {
          type: "string",
          description: "Only if the email states it, copied exactly (e.g. '$1,200'). Otherwise omit.",
        },
        sourceId: { type: "string", description: "The email's id, exactly as given." },
      },
      required: ["what", "direction", "sourceId"],
    },
  },
  promises: {
    type: "array",
    minItems: 0,
    maxItems: MAX_PROMISES,
    description:
      "Things the user has committed to that the data shows: someone " +
      "following up on something the user said they'd send or do, or " +
      "unfinished prep on today's events. Never infer a promise the data " +
      "doesn't show. Empty is a fine answer.",
    items: {
      type: "object",
      properties: {
        what: { type: "string", description: "What they committed to, short." },
        due: { type: "string", description: "When, only if the source says. Otherwise omit." },
        sourceId: {
          type: "string",
          description: "The email id or event key this comes from, exactly as given.",
        },
      },
      required: ["what", "sourceId"],
    },
  },
} as const;

export const FOUNDER_PROMPT =
  "Most users are solo founders and small business owners. Besides the " +
  "priorities, fill three lists the way their chief of staff would: " +
  "waitingOnYou (people waiting on a reply), moneyMoves (money moving " +
  "through the inbox) and promises (what they have committed to). Each " +
  "item cites the id it came from. Copy an amount only if the email " +
  "states it. A priority may also appear in one of these lists. ";

export function emptyFounderSections(): FounderSections {
  return { waitingOnYou: [], moneyMoves: [], promises: [] };
}

// Keeps only items that cite something the model was shown, rebuilds the
// factual parts from the source, de-duplicates, and orders "waiting" by
// how long the person has been waiting (oldest first).
export function resolveFounderSections(
  raw: Record<string, unknown>,
  emails: FounderEmail[],
  eventKeys: string[]
): FounderSections {
  const byId = new Map(emails.map((e) => [e.id, e]));
  const events = new Set(eventKeys);
  const out = emptyFounderSections();

  const seenWaiting = new Set<string>();
  for (const item of Array.isArray(raw.waitingOnYou) ? raw.waitingOnYou : []) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const email = byId.get(str(r.sourceId, 200));
    const about = str(r.about, 120);
    if (!email || !about || seenWaiting.has(email.id)) continue;
    seenWaiting.add(email.id);
    out.waitingOnYou.push({
      who: cleanName(email.from, email.fromEmail),
      about,
      since: toIso(email.date),
      sourceId: email.id,
    });
  }
  out.waitingOnYou.sort((a, b) => (a.since || "9").localeCompare(b.since || "9"));
  out.waitingOnYou = out.waitingOnYou.slice(0, MAX_WAITING);

  const seenMoney = new Set<string>();
  for (const item of Array.isArray(raw.moneyMoves) ? raw.moneyMoves : []) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const email = byId.get(str(r.sourceId, 200));
    const what = str(r.what, 140);
    const direction = r.direction;
    if (!email || !what || seenMoney.has(email.id)) continue;
    if (direction !== "in" && direction !== "out" && direction !== "issue") continue;
    seenMoney.add(email.id);
    const amount = str(r.amount, 40);
    out.moneyMoves.push({
      what,
      direction,
      ...(amount && amountIsGrounded(amount, email) ? { amount } : {}),
      sourceId: email.id,
    });
    if (out.moneyMoves.length >= MAX_MONEY) break;
  }

  for (const item of Array.isArray(raw.promises) ? raw.promises : []) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const sourceId = str(r.sourceId, 200);
    const what = str(r.what, 140);
    if (!what || (!byId.has(sourceId) && !events.has(sourceId))) continue;
    const due = str(r.due, 40);
    out.promises.push({
      what,
      ...(due ? { due } : {}),
      sourceId,
      sourceKind: byId.has(sourceId) ? "email" : "event",
    });
    if (out.promises.length >= MAX_PROMISES) break;
  }

  return out;
}
