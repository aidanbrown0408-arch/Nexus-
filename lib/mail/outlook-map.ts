// Microsoft Graph messages → the shapes the rest of Nexus already uses.
//
// Pure functions, no network: everything here is tested against fixture
// Graph responses (tests/outlook-mail-map.test.cjs). The rule is that an
// Outlook message must look to the brief, triage, chat and drafts exactly
// like a Gmail one, except for its `ol:` id and `provider` tag.

import { stripQuotedReply, type EmailSummary, type EmailThread, type ThreadMessage } from "../gmail";
import { toOutlookRef } from "./types";

type GraphAddress = { emailAddress?: { name?: string | null; address?: string | null } | null } | null;

export type GraphMessage = {
  id: string;
  conversationId?: string | null;
  subject?: string | null;
  bodyPreview?: string | null;
  receivedDateTime?: string | null;
  sentDateTime?: string | null;
  isRead?: boolean | null;
  isDraft?: boolean | null;
  hasAttachments?: boolean | null;
  from?: GraphAddress;
  sender?: GraphAddress;
  toRecipients?: GraphAddress[] | null;
  ccRecipients?: GraphAddress[] | null;
  internetMessageId?: string | null;
  internetMessageHeaders?: { name?: string | null; value?: string | null }[] | null;
  inferenceClassification?: "focused" | "other" | null;
  parentFolderId?: string | null;
  categories?: string[] | null;
  webLink?: string | null;
  body?: { contentType?: string | null; content?: string | null } | null;
  uniqueBody?: { contentType?: string | null; content?: string | null } | null;
};

// The same caps the Gmail side uses (lib/gmail.ts), for the same reasons:
// the model doesn't need five copies of a quoted chain, and one runaway
// newsletter mustn't wedge the reading pane.
const MAX_BODY_CHARS = 4000;
const MAX_FULL_BODY_CHARS = 200_000;
const SNIPPET_CHARS = 160;

// What Nexus asks Graph for on a list, and nothing more.
export const SUMMARY_FIELDS = [
  "id",
  "conversationId",
  "subject",
  "bodyPreview",
  "receivedDateTime",
  "isRead",
  "from",
  "sender",
  "inferenceClassification",
];

export const THREAD_FIELDS = [
  "id",
  "conversationId",
  "subject",
  "from",
  "sender",
  "toRecipients",
  "ccRecipients",
  "receivedDateTime",
  "sentDateTime",
  "internetMessageId",
  "isDraft",
  "body",
  "uniqueBody",
  "webLink",
];

function person(addr: GraphAddress | undefined): { name: string; email: string } {
  const email = addr?.emailAddress?.address?.trim() ?? "";
  const name = addr?.emailAddress?.name?.trim() || email;
  return { name, email };
}

// "Name <a@b.com>, c@d.com" — the same text a Gmail To/Cc header carries.
function recipients(list: GraphAddress[] | null | undefined): string {
  return (list ?? [])
    .map((r) => {
      const { name, email } = person(r);
      if (!email) return name;
      return name && name !== email ? `${name} <${email}>` : email;
    })
    .filter(Boolean)
    .join(", ");
}

function isoOr(value: string | null | undefined, fallback: string): string {
  if (!value) return fallback;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : fallback;
}

// Outlook's plain-text conversion leaves Windows line endings and runs of
// blank lines where HTML spacing used to be.
function tidy(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Is this a bulk mailing? The List-Unsubscribe header when Graph sent the
 * headers; otherwise Outlook's own Focused/Other split, which is the
 * closest signal it offers. Passed to triage as evidence, never as a rule
 * — the same role `bulk` plays for Gmail.
 */
export function isBulk(message: GraphMessage): boolean {
  const headers = message.internetMessageHeaders;
  if (Array.isArray(headers)) {
    return headers.some((h) => (h.name ?? "").toLowerCase() === "list-unsubscribe");
  }
  return message.inferenceClassification === "other";
}

/** One Graph message as an inbox row. */
export function graphToSummary(
  message: GraphMessage,
  options: { withBulk?: boolean } = {}
): EmailSummary {
  const now = new Date().toISOString();
  const from = person(message.from ?? message.sender);
  return {
    id: toOutlookRef(message.id),
    threadId: toOutlookRef(message.conversationId || message.id),
    from: from.name || "(unknown sender)",
    fromEmail: from.email,
    subject: message.subject?.trim() || "(no subject)",
    snippet: tidy(message.bodyPreview ?? "").replace(/\s+/g, " ").slice(0, SNIPPET_CHARS),
    date: isoOr(message.receivedDateTime ?? message.sentDateTime, now),
    unread: message.isRead === false,
    ...(options.withBulk ? { bulk: isBulk(message) } : {}),
    provider: "microsoft",
  };
}

/** Newest first, like the Gmail list (ties keep their order). */
export function sortNewestFirst(messages: EmailSummary[]): EmailSummary[] {
  return [...messages].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

function messageDate(m: GraphMessage): string {
  return m.receivedDateTime ?? m.sentDateTime ?? "";
}

/**
 * A conversation's messages as an EmailThread, oldest first. Drafts are
 * left out — a half-written reply isn't part of what was said. `full` is
 * for the reading pane (whole body); otherwise each message is only its
 * own new text, which is what the model drafts against.
 */
export function graphToThread(
  messages: GraphMessage[],
  options: { full?: boolean } = {}
): EmailThread {
  const real = messages.filter((m) => !m.isDraft);
  if (!real.length) throw new Error("Thread has no messages");
  const ordered = [...real].sort((a, b) => {
    const x = messageDate(a);
    const y = messageDate(b);
    return x < y ? -1 : x > y ? 1 : 0;
  });
  const now = new Date().toISOString();

  const threadMessages: ThreadMessage[] = ordered.map((m) => {
    const from = person(m.from ?? m.sender);
    const full = tidy(m.body?.content ?? "") || tidy(m.bodyPreview ?? "");
    const own = tidy(m.uniqueBody?.content ?? "");
    return {
      id: toOutlookRef(m.id),
      from: from.name,
      fromEmail: from.email,
      to: recipients(m.toRecipients),
      cc: recipients(m.ccRecipients),
      date: isoOr(messageDate(m), now),
      body: options.full
        ? full.slice(0, MAX_FULL_BODY_CHARS)
        : (own || stripQuotedReply(full)).slice(0, MAX_BODY_CHARS),
    };
  });

  const first = ordered[0];
  const last = ordered[ordered.length - 1];
  return {
    threadId: toOutlookRef(first.conversationId || first.id),
    subject: first.subject?.trim() || "(no subject)",
    messages: threadMessages,
    lastMessageId: toOutlookRef(last.id),
    lastRfcMessageId: last.internetMessageId ?? "",
    // Graph doesn't expose References; createReply sets the threading
    // headers itself, so nothing downstream needs it for Outlook.
    lastReferences: "",
    ...(last.webLink ? { webUrl: last.webLink } : {}),
  };
}

/**
 * Which message to call createReply on: the newest one sent by the person
 * the reply is addressed to, so Outlook addresses and threads it exactly
 * as lib/gmail.ts's replyRecipient chose. Falls back to the newest.
 */
export function replyTargetId(thread: EmailThread, to: string): string {
  const wanted = to.trim().toLowerCase();
  for (let i = thread.messages.length - 1; i >= 0; i--) {
    if (thread.messages[i].fromEmail.toLowerCase() === wanted) return thread.messages[i].id;
  }
  return thread.messages[thread.messages.length - 1].id;
}

// Escape a value for a Graph OData string literal.
export function odataString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

// --- folder moves, for undo ------------------------------------------------

export type FolderRestore = { id: string; folderId: string };

export function encodeRestore(records: FolderRestore[]): string {
  return JSON.stringify(records.map((r) => [r.id, r.folderId]));
}

/** Read back what encodeRestore stored. Anything malformed is skipped. */
export function decodeRestore(raw: string | undefined): FolderRestore[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry) =>
      Array.isArray(entry) &&
      typeof entry[0] === "string" &&
      typeof entry[1] === "string" &&
      entry[0] &&
      entry[1]
        ? [{ id: entry[0], folderId: entry[1] }]
        : []
    );
  } catch {
    return [];
  }
}

// --- categories (Outlook's labels) -----------------------------------------

export const CATEGORY_ID_PREFIX = "ol:cat:";

export function categoryTagId(name: string): string {
  return `${CATEGORY_ID_PREFIX}${name}`;
}

export function categoryNameFromTagId(id: string): string {
  return id.startsWith(CATEGORY_ID_PREFIX) ? id.slice(CATEGORY_ID_PREFIX.length) : id;
}

/** A message's categories with `name` added (case-insensitive); null if already there. */
export function withCategory(current: string[] | null | undefined, name: string): string[] | null {
  const list = current ?? [];
  if (list.some((c) => c.toLowerCase() === name.toLowerCase())) return null;
  return [...list, name];
}

/** A message's categories with `name` removed; null if it wasn't there. */
export function withoutCategory(current: string[] | null | undefined, name: string): string[] | null {
  const list = current ?? [];
  const next = list.filter((c) => c.toLowerCase() !== name.toLowerCase());
  return next.length === list.length ? null : next;
}
