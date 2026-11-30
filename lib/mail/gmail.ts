// Gmail as a MailProvider.
//
// A wrapper and nothing more: every method calls the function that did
// the job before (lib/gmail.ts, lib/filters.ts) with the same arguments,
// so a Gmail-only user's requests are byte-for-byte what they were. The
// existing tests for those files are the proof; nothing about Gmail's
// behaviour lives here.

import type { OAuth2Client } from "google-auth-library";
import * as gmail from "../gmail";
import * as filters from "../filters";
import {
  canDraft,
  googleFailureResponse,
  hasScope,
  GMAIL_MODIFY_SCOPE,
  GMAIL_SETTINGS_SCOPE,
} from "../google";
import { readLabelId, readMessageIds } from "../actions";
import type { MailProvider, MailTag } from "./types";

function errorCode(err: unknown): number | null {
  return typeof err === "object" && err && "code" in err
    ? Number((err as { code: unknown }).code) || null
    : null;
}

export function gmailMailbox(client: OAuth2Client, userId?: string): MailProvider {
  const scope = () => client.credentials.scope;

  return {
    provider: "google",
    label: "Gmail",

    capabilities() {
      return {
        read: true,
        draft: canDraft(scope()),
        modify: hasScope(scope(), GMAIL_MODIFY_SCOPE),
        filters: hasScope(scope(), GMAIL_SETTINGS_SCOPE),
      };
    },

    listRecent(limit, options = {}) {
      return gmail.fetchRecentMessages(client, limit, userId, options);
    },
    listInbox(limit) {
      return gmail.fetchInboxMessages(client, limit);
    },
    fetchThread(messageId, options = {}) {
      return gmail.fetchThread(client, messageId, options);
    },
    ownAddress() {
      return gmail.fetchOwnEmail(client);
    },

    async createReplyDraft(thread, to, body) {
      const draft = await gmail.createReplyDraft(client, thread, to, body);
      return {
        ...draft,
        // Opens the draft itself rather than the inbox, so "review it"
        // is one click and not a search.
        url: `https://mail.google.com/mail/u/0/#drafts?compose=${draft.draftId}`,
        undo: {},
      };
    },
    async deleteDraft(target) {
      if (!target.draftId) return;
      try {
        await gmail.deleteDraft(client, target.draftId);
      } catch (err) {
        // A draft the user already deleted by hand is the outcome we
        // wanted anyway.
        if (errorCode(err) !== 404) throw err;
      }
    },

    async archive(ids) {
      await gmail.archiveMessages(client, ids);
      return {};
    },
    async unarchive(target) {
      await gmail.unarchiveMessages(client, readMessageIds(target));
    },

    async listTags(): Promise<MailTag[]> {
      const labels = await gmail.listLabels(client);
      return labels.map((l) => ({ id: l.id, name: l.name }));
    },
    async ensureTag(name) {
      const label = await gmail.ensureLabel(client, name);
      return { id: label.id, name: label.name };
    },
    async tag(ids, tag) {
      await gmail.applyLabel(client, ids, tag.id);
      return {};
    },
    async untag(target) {
      const labelId = readLabelId(target);
      if (!labelId) return;
      // Strips the label from the messages. The label itself stays —
      // deleting it would take it off anything else that carries it.
      await gmail.removeLabel(client, readMessageIds(target), labelId);
    },

    previewFilter(criteria) {
      return filters.previewFilter(client, criteria);
    },
    listFilters() {
      return filters.listFilters(client);
    },
    createTrashFilter(criteria) {
      return filters.createTrashFilter(client, criteria);
    },
    async deleteFilter(filterId, options = {}) {
      try {
        await filters.deleteFilter(client, filterId);
      } catch (err) {
        if (!(options.ignoreMissing && errorCode(err) === 404)) throw err;
      }
    },
    async trashMatching(criteria) {
      const result = await filters.trashMatching(client, criteria);
      return { ...result, undo: {} };
    },
    async untrash(target) {
      await filters.untrashMessages(client, readMessageIds(target));
    },

    errorStatus: errorCode,
    failure(err, fallback) {
      return googleFailureResponse(err, fallback);
    },
  };
}
