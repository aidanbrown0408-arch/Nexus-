// Which mailboxes a user has, and opening the one a message lives in.
//
// Callers never construct a provider themselves. They ask for "the
// user's mailboxes" (for reads that merge) or "the mailbox for this id /
// this log row" (for writes and undo), so a write can't land in the
// wrong account: the id or the row decides, never a default.

import { getAuthorizedClientForUser } from "../google";
import { gmailMailbox } from "./gmail";
import {
  providerOfId,
  providerOfTarget,
  type MailProvider,
  type MailProviderId,
} from "./types";

// Opening the Outlook mailbox lives in lib/mail/outlook.ts; it's loaded
// lazily so Gmail-only paths never pull in Graph code.
type Opener = (userId: string) => Promise<MailProvider | null>;

const openers: Record<MailProviderId, Opener> = {
  async google(userId) {
    const client = await getAuthorizedClientForUser(userId);
    return client ? gmailMailbox(client, userId) : null;
  },
  async microsoft(userId) {
    const { openOutlookMailbox } = await import("./outlook");
    return openOutlookMailbox(userId);
  },
};

/**
 * One mailbox, or null when it isn't connected (or, for Outlook, mail
 * isn't turned on). Throws the provider's auth error when the grant is
 * dead, so callers can answer "reconnect" rather than "not connected".
 */
export function getMailbox(
  userId: string,
  provider: MailProviderId
): Promise<MailProvider | null> {
  return openers[provider](userId);
}

/** The mailbox a message id belongs to. */
export function getMailboxForId(userId: string, id: string): Promise<MailProvider | null> {
  return getMailbox(userId, providerOfId(id));
}

/** The mailbox an action log row was written against. */
export function getMailboxForTarget(
  userId: string,
  target: Record<string, string>
): Promise<MailProvider | null> {
  return getMailbox(userId, providerOfTarget(target));
}

/** From a list already opened, the one an id belongs to. */
export function pickMailbox(mailboxes: MailProvider[], id: string): MailProvider | null {
  const wanted = providerOfId(id);
  return mailboxes.find((m) => m.provider === wanted) ?? null;
}

export const MAIL_PROVIDERS: MailProviderId[] = ["google", "microsoft"];

/**
 * The error response for a failure that happened before (or while)
 * opening a mailbox — an expired grant thrown by getMailbox, say — in
 * that provider's own words.
 */
export async function mailFailure(
  provider: MailProviderId,
  err: unknown,
  fallback: string
): Promise<{ body: Record<string, unknown>; status: number }> {
  if (provider === "microsoft") {
    const { microsoftFailureResponse } = await import("../microsoft");
    return microsoftFailureResponse(err, fallback);
  }
  const { googleFailureResponse } = await import("../google");
  return googleFailureResponse(err, fallback);
}
