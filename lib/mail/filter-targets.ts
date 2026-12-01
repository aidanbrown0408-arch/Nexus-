// Which mailboxes a filter request is for.
//
// With one mailbox connected, that one — exactly as before. With two, the
// user picks (the filters card has a Gmail / Outlook choice), and each
// chosen mailbox gets its own preview, its own rule, its own log entry
// and its own undo. Nothing here creates a rule in a mailbox that wasn't
// asked for.

import { firstFailure, openMailboxes, type MailboxOpener } from "./sources";
import { mailFailure } from "./registry";
import type { MailProvider, MailProviderId } from "./types";

export type FilterTargets =
  | { ok: true; mailboxes: MailProvider[] }
  | { ok: false; body: Record<string, unknown>; status: number };

export function readRequestedMailboxes(raw: unknown): MailProviderId[] | null {
  if (!Array.isArray(raw)) return null;
  const wanted = raw.filter((p): p is MailProviderId => p === "google" || p === "microsoft");
  return wanted.length ? [...new Set(wanted)] : null;
}

export async function filterTargets(
  userId: string,
  requested: MailProviderId[] | null,
  // Injectable for tests; defaults to the real registry.
  open?: MailboxOpener
): Promise<FilterTargets> {
  const opened = await openMailboxes(userId, open);
  if (!opened.mailboxes.length) {
    const failed = firstFailure(opened);
    if (failed) {
      const { body, status } = await mailFailure(failed.provider, failed.error, "Couldn't reach your mail.");
      return { ok: false, body, status };
    }
    return { ok: false, body: { error: "Gmail not connected", code: "not_connected" }, status: 400 };
  }
  const chosen = requested
    ? opened.mailboxes.filter((m) => requested.includes(m.provider))
    : opened.mailboxes;
  if (!chosen.length) {
    return {
      ok: false,
      body: { error: "That mailbox isn't connected.", code: "not_connected" },
      status: 400,
    };
  }
  const allowed = chosen.filter((m) => m.capabilities().filters);
  // No mailbox named: the ones that allow filters, as long as one does.
  // A mailbox the user explicitly picked that can't take a rule is
  // reported, never silently dropped.
  if (!requested && allowed.length) return { ok: true, mailboxes: allowed };
  if (allowed.length < chosen.length || !allowed.length) {
    const missing = chosen.find((m) => !m.capabilities().filters) ?? chosen[0];
    return {
      ok: false,
      body: {
        error:
          missing.provider === "google"
            ? "Nexus needs permission to manage your Gmail filters."
            : "Nexus needs permission to manage your Outlook rules.",
        code: "scope_missing",
        mailbox: missing.provider,
      },
      status: 403,
    };
  }
  return { ok: true, mailboxes: allowed };
}
