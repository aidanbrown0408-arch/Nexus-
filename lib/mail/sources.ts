// Every connected mailbox, read together — the mail counterpart of
// lib/calendar-sources.ts.
//
// The inbox card, the brief, chat, triage and prep all ask for "the
// user's recent mail" and get one newest-first list back, plus a status
// per mailbox. Both mailboxes are read at once, each with its own
// timeout, so a slow or failing Outlook never holds up Gmail (and the
// reverse): the one that failed is reported as unavailable and the other
// still answers.
//
// A Gmail-only user gets exactly the list they got before: one mailbox
// means no merging, no tags and no floor.

import { isGoogleAuthFailure } from "../google";
import { isMicrosoftAuthFailure } from "../microsoft";
import { errorMessage } from "../supabase";
import { getMailbox, MAIL_PROVIDERS } from "./registry";
import type { EmailSummary, MailboxStatus, MailProvider, MailProviderId } from "./types";

const MAILBOX_TIMEOUT_MS = 12_000;

export type GatheredMail = {
  messages: EmailSummary[];
  // Mailboxes that opened and answered, in provider order.
  mailboxes: MailProvider[];
  status: Record<MailProviderId, MailboxStatus>;
  // The error behind each failed mailbox, so a route whose only mailbox
  // failed can answer with that mailbox's own "reconnect" response.
  errors: Partial<Record<MailProviderId, unknown>>;
};

function statusFor(err: unknown): MailboxStatus {
  if (isGoogleAuthFailure(err) || isMicrosoftAuthFailure(err)) return "auth_expired";
  return "error";
}

function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out`)), MAILBOX_TIMEOUT_MS);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

/**
 * Merge per-mailbox lists (each newest first) into one newest-first list
 * of at most `limit`. With two mailboxes each is guaranteed `floor`
 * places when it has that much mail, so a busy Gmail can't push Outlook
 * out of the brief entirely (or the reverse). With one mailbox the list
 * is returned as is, capped.
 */
export function mergeMail(lists: EmailSummary[][], limit: number, floor: number): EmailSummary[] {
  const nonEmpty = lists.filter((l) => l.length);
  if (nonEmpty.length <= 1) return (nonEmpty[0] ?? []).slice(0, limit);

  const byNewest = (a: EmailSummary, b: EmailSummary) =>
    a.date < b.date ? 1 : a.date > b.date ? -1 : 0;
  const reserved = nonEmpty.flatMap((l) => l.slice(0, Math.min(floor, l.length)));
  const taken = new Set(reserved.map((m) => m.id));
  const rest = nonEmpty
    .flat()
    .filter((m) => !taken.has(m.id))
    .sort(byNewest);
  const room = Math.max(0, limit - reserved.length);
  return [...reserved, ...rest.slice(0, room)].sort(byNewest).slice(0, limit);
}

/** A quarter of the list each, at least, when two mailboxes are connected. */
export function mailFloor(limit: number): number {
  return Math.floor(limit / 4);
}

/**
 * Open every mailbox the user has. Statuses say which aren't connected
 * and which failed to open (expired grant, outage).
 */
export type MailboxOpener = (userId: string, provider: MailProviderId) => Promise<MailProvider | null>;

export async function openMailboxes(
  userId: string,
  // Injectable for tests; defaults to the real registry.
  open: MailboxOpener = getMailbox
): Promise<Omit<GatheredMail, "messages">> {
  const status = { google: "not_connected", microsoft: "not_connected" } as Record<
    MailProviderId,
    MailboxStatus
  >;
  const errors: GatheredMail["errors"] = {};
  const opened = await Promise.allSettled(MAIL_PROVIDERS.map((p) => open(userId, p)));
  const mailboxes: MailProvider[] = [];
  opened.forEach((result, i) => {
    const provider = MAIL_PROVIDERS[i];
    if (result.status === "fulfilled") {
      if (result.value) {
        mailboxes.push(result.value);
        status[provider] = "ok";
      }
    } else {
      status[provider] = statusFor(result.reason);
      errors[provider] = result.reason;
      console.error(`Mail: ${provider} mailbox unavailable`, errorMessage(result.reason));
    }
  });
  return { mailboxes, status, errors };
}

/**
 * Recent mail across every connected mailbox. `inbox: true` reads with
 * the bulk signal, for triage. A mailbox whose read fails is dropped
 * from `mailboxes` and marked in `status`; the others still answer.
 */
export async function gatherMail(
  userId: string,
  limit: number,
  options: {
    fresh?: boolean;
    inbox?: boolean;
    only?: (m: MailProvider) => boolean;
    open?: MailboxOpener;
    // Mailboxes the caller already opened with openMailboxes, so they
    // aren't opened a second time.
    opened?: Omit<GatheredMail, "messages">;
  } = {}
): Promise<GatheredMail> {
  const opened = options.opened
    ? {
        mailboxes: options.opened.mailboxes,
        status: { ...options.opened.status },
        errors: { ...options.opened.errors },
      }
    : await openMailboxes(userId, options.open);
  const candidates = opened.mailboxes.filter(options.only ?? (() => true));

  const reads = await Promise.allSettled(
    candidates.map((m) =>
      withTimeout(
        options.inbox ? m.listInbox(limit) : m.listRecent(limit, { fresh: options.fresh }),
        m.label
      )
    )
  );

  const mailboxes: MailProvider[] = [];
  const lists: EmailSummary[][] = [];
  reads.forEach((result, i) => {
    const mailbox = candidates[i];
    if (result.status === "fulfilled") {
      mailboxes.push(mailbox);
      lists.push(result.value);
    } else {
      opened.status[mailbox.provider] = statusFor(result.reason);
      opened.errors[mailbox.provider] = result.reason;
      console.error(`Mail: ${mailbox.label} read failed`, errorMessage(result.reason));
    }
  });

  return {
    messages: mergeMail(lists, limit, mailFloor(limit)),
    mailboxes,
    status: opened.status,
    errors: opened.errors,
  };
}

/** The first mailbox that failed, and its error — for a route with nothing else to show. */
export function firstFailure(
  gathered: Pick<GatheredMail, "errors">
): { provider: MailProviderId; error: unknown } | null {
  for (const provider of MAIL_PROVIDERS) {
    if (provider in gathered.errors) return { provider, error: gathered.errors[provider] };
  }
  return null;
}

/** Mailboxes that are connected but couldn't be read right now. */
export function unavailableMailboxes(status: Record<MailProviderId, MailboxStatus>): MailProviderId[] {
  return MAIL_PROVIDERS.filter((p) => status[p] !== "ok" && status[p] !== "not_connected");
}
