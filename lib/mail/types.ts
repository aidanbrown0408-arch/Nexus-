// One shape for every mailbox Nexus can work with.
//
// Nexus started on Gmail, and everything that touches mail — the inbox
// card, the brief, triage, chat's tools, drafts, filters and undo — used
// to call lib/gmail.ts and lib/filters.ts directly. Adding Outlook means
// those callers stop asking "Gmail, do X" and start asking "the mailbox
// this message lives in, do X". This file is that question.
//
// Rules every provider keeps (and tests check):
//
//   - Nothing is ever sent. There is no send method here, and neither
//     provider has a send call or a send scope.
//   - Nothing is ever permanently deleted. Trash means Gmail's Trash or
//     Outlook's Deleted Items, both recoverable.
//   - Every write hands back what its undo needs, as flat string fields
//     for the action log (lib/actions.ts). Undo is given those fields
//     back and must go to the same mailbox.

import type { CreatedDraft, EmailSummary, EmailThread } from "../gmail";
import type {
  FilterCriteria,
  FilterPreview,
  GmailFilter,
  SweepResult,
} from "../filters";

export type { EmailSummary, EmailThread, CreatedDraft, FilterCriteria, FilterPreview, SweepResult };

export type MailProviderId = "google" | "microsoft";

export const MAILBOX_LABEL: Record<MailProviderId, string> = {
  google: "Gmail",
  microsoft: "Outlook",
};

// Same vocabulary as the calendar sources, so the UI can treat a mailbox
// that's down the same way it treats a calendar that's down.
export type MailboxStatus =
  | "ok"
  | "not_connected"
  | "scope_missing"
  | "auth_expired"
  | "auth_failed"
  | "error";

// What this connection is allowed to do. Checked before a write so the
// user is told "reconnect to allow X" instead of getting a 403.
export type MailCapabilities = {
  read: boolean;
  draft: boolean;
  // Archive, label/category, move to Trash and back.
  modify: boolean;
  // Gmail filters / Outlook inbox rules.
  filters: boolean;
};

export type MailTag = { id: string; name: string };

// A filter or rule as Nexus shows it. `GmailFilter` is the existing shape;
// Outlook rules are mapped into it, with `notes` for anything that
// doesn't translate.
export type MailFilter = GmailFilter & { notes?: string[] };

export type MailFilterPreview = FilterPreview & {
  // Set when the preview is a lower bound ("at least 25") rather than a
  // count — Outlook search doesn't give totals.
  atLeast?: boolean;
  // Criteria this mailbox can't express. The preview was run on what the
  // rule will actually do, so these are listed for the user, never hidden.
  unsupported?: string[];
};

// Extra fields an action log row needs, beyond the message ids, to undo a
// write in this mailbox. Empty for Gmail (whose ids are all it needs).
export type UndoFields = Record<string, string>;

export type DraftResult = CreatedDraft & {
  // Opens the draft itself in the mailbox's own web app.
  url: string;
  undo: UndoFields;
};

export interface MailProvider {
  readonly provider: MailProviderId;
  /** "Gmail" / "Outlook" — for UI and messages to the user. */
  readonly label: string;

  capabilities(): MailCapabilities;

  /** Newest inbox mail. `fresh` skips the short shared cache. */
  listRecent(limit: number, options?: { fresh?: boolean }): Promise<EmailSummary[]>;
  /** Inbox mail with the `bulk` signal, for triage. */
  listInbox(limit: number): Promise<EmailSummary[]>;
  fetchThread(messageId: string, options?: { full?: boolean }): Promise<EmailThread>;
  /** The address this mailbox considers "me". */
  ownAddress(): Promise<string | null>;

  /** Save a reply as a draft. Never sends. */
  createReplyDraft(thread: EmailThread, to: string, body: string): Promise<DraftResult>;
  /** Undo a draft. Already gone counts as done. */
  deleteDraft(target: Record<string, string>): Promise<void>;

  archive(ids: string[]): Promise<UndoFields>;
  unarchive(target: Record<string, string>): Promise<void>;

  listTags(): Promise<MailTag[]>;
  ensureTag(name: string): Promise<MailTag>;
  tag(ids: string[], tag: MailTag): Promise<UndoFields>;
  untag(target: Record<string, string>): Promise<void>;

  previewFilter(criteria: FilterCriteria): Promise<MailFilterPreview>;
  listFilters(): Promise<MailFilter[]>;
  createTrashFilter(criteria: FilterCriteria): Promise<MailFilter>;
  /** `ignoreMissing`: a filter that's already gone counts as removed. */
  deleteFilter(filterId: string, options?: { ignoreMissing?: boolean }): Promise<void>;
  trashMatching(criteria: FilterCriteria): Promise<SweepResult & { undo: UndoFields }>;
  untrash(target: Record<string, string>): Promise<void>;

  /** HTTP status of a failed call, when the error carries one. */
  errorStatus(err: unknown): number | null;
  /** The JSON error response for a failed read, with reconnect hints. */
  failure(err: unknown, fallback: string): { body: Record<string, unknown>; status: number };
}

// --- ids ---------------------------------------------------------------
//
// Gmail ids are exactly what they always were, so every cached brief,
// memory citation and undo row from before Outlook keeps working.
// Outlook ids carry a prefix, so the two can never collide and any id
// says which mailbox it belongs to.

export const OUTLOOK_ID_PREFIX = "ol:";

export function providerOfId(id: string): MailProviderId {
  return id.startsWith(OUTLOOK_ID_PREFIX) ? "microsoft" : "google";
}

export function toOutlookRef(graphId: string): string {
  return `${OUTLOOK_ID_PREFIX}${graphId}`;
}

export function fromOutlookRef(ref: string): string {
  return ref.startsWith(OUTLOOK_ID_PREFIX) ? ref.slice(OUTLOOK_ID_PREFIX.length) : ref;
}

/** Which mailbox an action log row belongs to. Rows from before Outlook have no tag: Gmail. */
export function providerOfTarget(target: Record<string, string>): MailProviderId {
  return target.provider === "microsoft" ? "microsoft" : "google";
}

/** Split ids by mailbox, keeping each group's order. */
export function groupByProvider(ids: string[]): Map<MailProviderId, string[]> {
  const groups = new Map<MailProviderId, string[]>();
  for (const id of ids) {
    const p = providerOfId(id);
    const list = groups.get(p) ?? [];
    list.push(id);
    groups.set(p, list);
  }
  return groups;
}
