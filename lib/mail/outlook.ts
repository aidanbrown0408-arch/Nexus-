// Outlook mail as a MailProvider, over Microsoft Graph.
//
// What this file will never do, and tests/outlook-mail-provider.test.cjs
// checks against every request it makes:
//
//   - Send. No /send, /reply, /replyAll, /forward or /sendMail call exists
//     here, and Nexus has no Mail.Send permission to make one with. A
//     reply is created with /createReply, which saves a draft.
//   - Permanently delete. "Trash" is a move to Deleted Items; rules move
//     to Deleted Items; there is no /permanentDelete.
//   - Lose the way back. Outlook gives a message a new id when it changes
//     folder unless asked not to, so every call sends
//     Prefer: IdType="ImmutableId", and every move records the folder the
//     message came from, so undo returns it there.

import { replySubject } from "../gmail";
import { criteriaAreUsable, describeCriteria, type FilterCriteria } from "../filters";
import {
  getMicrosoftClientForUser,
  getMicrosoftConnection,
  getMicrosoftMailState,
  microsoftFailureResponse,
  type MicrosoftClient,
  type MicrosoftMailState,
} from "../microsoft";
import {
  GraphError,
  graphBatch,
  graphPaged,
  graphRequest,
  graphStatus,
  prefer,
  PREFER_IMMUTABLE_IDS,
  PREFER_TEXT_BODY,
  type GraphAuth,
} from "../graph";
import { cached, cacheKeys, invalidate } from "../ttl-cache";
import { readLabelId, readMessageIds } from "../actions";
import {
  categoryNameFromTagId,
  categoryTagId,
  decodeRestore,
  encodeRestore,
  graphToSummary,
  graphToThread,
  odataString,
  replyTargetId,
  sortNewestFirst,
  SUMMARY_FIELDS,
  THREAD_FIELDS,
  withCategory,
  withoutCategory,
  type FolderRestore,
  type GraphMessage,
} from "./outlook-map";
import {
  ruleBody,
  ruleMatches,
  ruleToCriteria,
  translateCriteria,
  translationIsAnchored,
  type MatchableMessage,
  type OutlookRuleTranslation,
  type RulePredicates,
} from "./outlook-rules";
import {
  fromOutlookRef,
  toOutlookRef,
  type MailFilter,
  type MailFilterPreview,
  type MailProvider,
  type MailTag,
  type SweepResult,
  type UndoFields,
} from "./types";

const INBOX_CACHE_MS = 15_000;
const FOLDER_CACHE_MS = 60 * 60 * 1000;
// Same bounds as Gmail's preview and sweep (lib/filters.ts).
const PREVIEW_LIMIT = 25;
const SWEEP_LIMIT = 200;
// How many candidates a preview or sweep looks through: Outlook search
// for the rule's terms, plus the most recent mail (substring matches
// search can miss). Bounded so a preview is always a cheap read.
const CANDIDATE_SEARCH_LIMIT = 250;
const CANDIDATE_RECENT_LIMIT = 250;
const THREAD_LIMIT = 50;

const IDS = prefer(PREFER_IMMUTABLE_IDS);
const IDS_TEXT = prefer(PREFER_IMMUTABLE_IDS, PREFER_TEXT_BODY);

const RULES_PATH = "/me/mailFolders/inbox/messageRules";
const RULE_ID_PREFIX = "ol:rule:";

const MATCH_FIELDS = [
  "id",
  "subject",
  "from",
  "sender",
  "toRecipients",
  "ccRecipients",
  "bodyPreview",
  "hasAttachments",
  "receivedDateTime",
  "parentFolderId",
  "isDraft",
];

function isNotFound(err: unknown): boolean {
  return graphStatus(err) === 404 || (err instanceof GraphError && /NotFound/i.test(err.code ?? ""));
}

function toMatchable(m: GraphMessage): MatchableMessage {
  const who = m.from ?? m.sender;
  return {
    senderName: who?.emailAddress?.name ?? "",
    senderAddress: who?.emailAddress?.address ?? "",
    recipients: [...(m.toRecipients ?? []), ...(m.ccRecipients ?? [])].flatMap((r) => [
      r?.emailAddress?.address ?? "",
      r?.emailAddress?.name ?? "",
    ]),
    subject: m.subject ?? "",
    body: m.bodyPreview ?? "",
    hasAttachments: m.hasAttachments === true,
  };
}

/**
 * Open the user's Outlook mailbox, or null when Microsoft isn't
 * connected or Outlook mail isn't turned on (and permitted). Throws the
 * Microsoft auth error when the grant is dead.
 */
export async function openOutlookMailbox(userId: string): Promise<MailProvider | null> {
  const state = await getMicrosoftMailState(userId);
  if (!state.enabled || !state.granted) return null;
  const client = await getMicrosoftClientForUser(userId);
  if (!client) return null;
  return outlookMailbox(client, userId, state);
}

export function outlookMailbox(
  client: MicrosoftClient | GraphAuth,
  userId: string,
  state: MicrosoftMailState
): MailProvider {
  const auth: GraphAuth = { accessToken: client.accessToken };
  const key = (suffix: string) => `${cacheKeys.outlookMail(userId)}${suffix}`;

  // Well-known folder → its real id, cached for an hour. Rules and the
  // "is it already in Deleted Items?" check need the id, not the name.
  function folderId(wellKnown: "inbox" | "deleteditems" | "drafts" | "archive"): Promise<string> {
    return cached(key(`folder:${wellKnown}`), FOLDER_CACHE_MS, async () => {
      const folder = await graphRequest<{ id: string }>(auth, "GET", `/me/mailFolders/${wellKnown}`, {
        query: { $select: "id" },
        headers: IDS,
      });
      if (!folder?.id) throw new GraphError(404, "ErrorFolderNotFound", `No ${wellKnown} folder`);
      return folder.id;
    });
  }

  // Outlook accounts usually have an Archive folder (well-known name
  // "archive"); some don't. Then use a top-level folder called "Archive",
  // creating it the first time, rather than refusing to archive. The
  // lookup comes first and the answer is cached: a folder Nexus created
  // isn't the well-known one, so without it every archive after the first
  // would try to create "Archive" again and fail on the name clash.
  function archiveFolderId(): Promise<string> {
    return cached(key("folder:archive-resolved"), FOLDER_CACHE_MS, async () => {
      try {
        return await folderId("archive");
      } catch (err) {
        if (!isNotFound(err)) throw err;
        const existing = await graphRequest<{ value?: { id: string }[] }>(auth, "GET", "/me/mailFolders", {
          query: { $filter: `displayName eq ${odataString("Archive")}`, $select: "id", $top: 1 },
          headers: IDS,
        });
        if (existing?.value?.[0]?.id) return existing.value[0].id;
        const created = await graphRequest<{ id: string }>(auth, "POST", "/me/mailFolders", {
          body: { displayName: "Archive" },
          headers: IDS,
        });
        if (!created?.id) throw err;
        return created.id;
      }
    });
  }

  async function list(limit: number, withBulk: boolean) {
    const fields = withBulk ? [...SUMMARY_FIELDS, "internetMessageHeaders"] : SUMMARY_FIELDS;
    const page = await graphRequest<{ value?: GraphMessage[] }>(
      auth,
      "GET",
      "/me/mailFolders/inbox/messages",
      {
        query: {
          $select: fields.join(","),
          $orderby: "receivedDateTime desc",
          $top: limit,
        },
        headers: IDS,
      }
    );
    return sortNewestFirst((page?.value ?? []).map((m) => graphToSummary(m, { withBulk })));
  }

  // Record where each message is, then move it. Returns only the ones
  // that actually moved, so undo never "restores" a message that didn't go.
  async function moveRecorded(ids: string[], destination: string): Promise<FolderRestore[]> {
    const graphIds = ids.map(fromOutlookRef);
    const where = await graphBatch(
      auth,
      graphIds.map((id, i) => ({
        id: String(i),
        method: "GET" as const,
        url: `/me/messages/${encodeURIComponent(id)}?$select=parentFolderId`,
        headers: IDS,
      }))
    );
    const origin = new Map<string, string>();
    for (const r of where) {
      const folder = (r.body as { parentFolderId?: string } | null)?.parentFolderId;
      if (r.status === 200 && folder) origin.set(graphIds[Number(r.id)], folder);
    }
    const movable = graphIds.filter((id) => origin.has(id));
    const moved = await graphBatch(
      auth,
      movable.map((id, i) => ({
        id: String(i),
        method: "POST" as const,
        url: `/me/messages/${encodeURIComponent(id)}/move`,
        body: { destinationId: destination },
        headers: IDS,
      }))
    );
    const records: FolderRestore[] = [];
    for (const r of moved) {
      if (r.status >= 200 && r.status < 300) {
        const id = movable[Number(r.id)];
        records.push({ id, folderId: origin.get(id) as string });
      }
    }
    if (ids.length && !records.length) {
      throw new GraphError(409, "move_failed", "None of those messages could be moved");
    }
    return records;
  }

  // Put messages back where they were. A folder that no longer exists
  // sends the message to the Inbox instead of leaving it stranded.
  async function restore(records: FolderRestore[]): Promise<void> {
    if (!records.length) return;
    const results = await graphBatch(
      auth,
      records.map((r, i) => ({
        id: String(i),
        method: "POST" as const,
        url: `/me/messages/${encodeURIComponent(r.id)}/move`,
        body: { destinationId: r.folderId },
        headers: IDS,
      }))
    );
    const retry = results
      .filter((r) => r.status === 404 || r.status === 400)
      .map((r) => records[Number(r.id)]);
    if (retry.length) {
      await graphBatch(
        auth,
        retry.map((r, i) => ({
          id: String(i),
          method: "POST" as const,
          url: `/me/messages/${encodeURIComponent(r.id)}/move`,
          body: { destinationId: "inbox" },
          headers: IDS,
        }))
      );
    }
  }

  // Candidates for a preview or sweep: Outlook search for the rule's
  // terms (finds older matches) plus the newest mail (finds substring
  // matches search can miss). ruleMatches then decides, exactly as the
  // rule will.
  async function candidates(t: OutlookRuleTranslation): Promise<{ messages: GraphMessage[]; capped: boolean }> {
    const select = MATCH_FIELDS.join(",");
    const [searched, recent] = await Promise.all([
      t.kql
        ? graphPaged<GraphMessage>(
            auth,
            "/me/messages",
            { query: { $search: `"${t.kql.replace(/"/g, "'")}"`, $select: select, $top: 50 }, headers: IDS },
            CANDIDATE_SEARCH_LIMIT
          ).catch(() => ({ items: [] as GraphMessage[], more: false }))
        : Promise.resolve({ items: [] as GraphMessage[], more: false }),
      graphPaged<GraphMessage>(
        auth,
        "/me/messages",
        { query: { $select: select, $orderby: "receivedDateTime desc", $top: 50 }, headers: IDS },
        CANDIDATE_RECENT_LIMIT
      ),
    ]);
    const seen = new Map<string, GraphMessage>();
    for (const m of [...searched.items, ...recent.items]) if (!seen.has(m.id)) seen.set(m.id, m);
    return { messages: [...seen.values()], capped: searched.more || recent.more };
  }

  async function matching(criteria: FilterCriteria) {
    const t = translateCriteria(criteria);
    if (!criteriaAreUsable(criteria) || !translationIsAnchored(t)) {
      throw new Error("Refusing to act on criteria that match everything");
    }
    const [{ messages, capped }, deleted, drafts] = await Promise.all([
      candidates(t),
      folderId("deleteditems"),
      folderId("drafts").catch(() => ""),
    ]);
    const hits = messages
      .filter((m) => !m.isDraft && m.parentFolderId !== deleted && m.parentFolderId !== drafts)
      .filter((m) => ruleMatches(t, toMatchable(m)))
      .sort((a, b) => ((a.receivedDateTime ?? "") < (b.receivedDateTime ?? "") ? 1 : -1));
    return { t, hits, capped, deleted };
  }

  async function setCategories(ids: string[], change: (current: string[] | null) => string[] | null) {
    const graphIds = ids.map(fromOutlookRef);
    const current = await graphBatch(
      auth,
      graphIds.map((id, i) => ({
        id: String(i),
        method: "GET" as const,
        url: `/me/messages/${encodeURIComponent(id)}?$select=categories`,
        headers: IDS,
      }))
    );
    const updates: { id: string; categories: string[] }[] = [];
    for (const r of current) {
      if (r.status !== 200) continue;
      const next = change((r.body as { categories?: string[] } | null)?.categories ?? []);
      if (next) updates.push({ id: graphIds[Number(r.id)], categories: next });
    }
    const results = await graphBatch(
      auth,
      updates.map((u, i) => ({
        id: String(i),
        method: "PATCH" as const,
        url: `/me/messages/${encodeURIComponent(u.id)}`,
        body: { categories: u.categories },
        headers: IDS,
      }))
    );
    return results.filter((r) => r.status >= 200 && r.status < 300).map((r) => updates[Number(r.id)].id);
  }

  const mailbox: MailProvider = {
    provider: "microsoft",
    label: "Outlook",

    capabilities() {
      const mail = state.enabled && state.granted;
      return { read: mail, draft: mail, modify: mail, filters: mail && state.rulesGranted };
    },

    listRecent(limit, options = {}) {
      // Same as Gmail: `fresh` skips any reused copy but still stores the
      // result, so the assistant's next question reuses it.
      if (options.fresh) invalidate(key(`recent:${limit}`));
      return cached(key(`recent:${limit}`), INBOX_CACHE_MS, () => list(limit, false));
    },
    listInbox(limit) {
      return list(limit, true);
    },

    async fetchThread(messageId, options = {}) {
      const id = fromOutlookRef(messageId);
      const one = await graphRequest<GraphMessage>(auth, "GET", `/me/messages/${encodeURIComponent(id)}`, {
        query: { $select: "id,conversationId" },
        headers: IDS,
      });
      if (!one?.conversationId) throw new Error("Message has no conversation");
      // Every folder (Sent included), like a Gmail thread. Sorted in code:
      // Graph rejects some $filter + $orderby pairs on conversationId.
      const { items } = await graphPaged<GraphMessage>(
        auth,
        "/me/messages",
        {
          query: {
            $filter: `conversationId eq ${odataString(one.conversationId)}`,
            $select: THREAD_FIELDS.join(","),
            $top: THREAD_LIMIT,
          },
          headers: IDS_TEXT,
        },
        THREAD_LIMIT
      );
      return graphToThread(items.length ? items : [one], options);
    },

    async ownAddress() {
      const connection = await getMicrosoftConnection(userId);
      return connection?.email ?? null;
    },

    async createReplyDraft(thread, to, body) {
      const target = fromOutlookRef(replyTargetId(thread, to));
      // createReply saves a draft in the user's Drafts folder, threaded
      // and addressed to the sender, with our text above the quoted
      // original. It does not send: that would be /reply or /send.
      const draft = await graphRequest<GraphMessage>(
        auth,
        "POST",
        `/me/messages/${encodeURIComponent(target)}/createReply`,
        { body: { comment: body }, headers: IDS }
      );
      if (!draft?.id) throw new Error("Outlook returned no draft");
      return {
        draftId: toOutlookRef(draft.id),
        messageId: toOutlookRef(draft.id),
        threadId: thread.threadId,
        to,
        subject: draft.subject?.trim() || replySubject(thread.subject),
        body,
        url: draft.webLink ?? "https://outlook.office.com/mail/drafts",
        undo: { provider: "microsoft" },
      };
    },
    async deleteDraft(target) {
      if (!target.draftId) return;
      try {
        // Removes the draft. In Outlook this lands in Deleted Items rather
        // than vanishing, which is the recoverable side of the line.
        await graphRequest(auth, "DELETE", `/me/messages/${encodeURIComponent(fromOutlookRef(target.draftId))}`, {
          headers: IDS,
        });
      } catch (err) {
        if (!isNotFound(err)) throw err;
      }
    },

    async archive(ids) {
      const records = await moveRecorded(ids, await archiveFolderId());
      return { provider: "microsoft", restore: encodeRestore(records) };
    },
    async unarchive(target) {
      await restore(decodeRestore(target.restore));
    },

    async listTags(): Promise<MailTag[]> {
      try {
        const res = await graphRequest<{ value?: { displayName?: string }[] }>(
          auth,
          "GET",
          "/me/outlook/masterCategories"
        );
        return (res?.value ?? [])
          .map((c) => c.displayName?.trim() ?? "")
          .filter(Boolean)
          .sort((a, b) => a.localeCompare(b))
          .map((name) => ({ id: categoryTagId(name), name }));
      } catch {
        return [];
      }
    },
    async ensureTag(name) {
      const trimmed = name.trim();
      const existing = (await mailbox.listTags()).find((t) => t.name.toLowerCase() === trimmed.toLowerCase());
      if (existing) return existing;
      // Added to the master list so it shows in Outlook's own UI. If that
      // isn't permitted, a category on a message still works without it.
      await graphRequest(auth, "POST", "/me/outlook/masterCategories", {
        body: { displayName: trimmed, color: "preset7" },
      }).catch(() => null);
      return { id: categoryTagId(trimmed), name: trimmed };
    },
    async tag(ids, tag) {
      const name = categoryNameFromTagId(tag.id) || tag.name;
      // Only messages that didn't already carry the category are recorded,
      // so undo never strips a category the user put there themselves.
      const added = await setCategories(ids, (current) => withCategory(current, name));
      return { provider: "microsoft", tagged: added.map(toOutlookRef).join(",") };
    },
    async untag(target) {
      const labelId = readLabelId(target);
      if (!labelId) return;
      const name = categoryNameFromTagId(labelId);
      const ids = target.tagged !== undefined
        ? target.tagged.split(",").map((s) => s.trim()).filter(Boolean)
        : readMessageIds(target);
      if (!ids.length) return;
      await setCategories(ids, (current) => withoutCategory(current, name));
    },

    async previewFilter(criteria): Promise<MailFilterPreview> {
      const { t, hits, capped } = await matching(criteria);
      return {
        query: t.kql,
        totalEstimate: hits.length,
        atLeast: capped,
        unsupported: [...t.unsupported, ...t.notes],
        messages: hits.slice(0, PREVIEW_LIMIT).map((m) => {
          const who = m.from ?? m.sender;
          const name = who?.emailAddress?.name ?? "";
          const address = who?.emailAddress?.address ?? "";
          return {
            id: toOutlookRef(m.id),
            from: name && address && name !== address ? `${name} <${address}>` : address || name,
            subject: m.subject?.trim() || "(no subject)",
            date: m.receivedDateTime ?? new Date().toISOString(),
          };
        }),
      };
    },

    async listFilters(): Promise<MailFilter[]> {
      const [{ items }, deleted] = await Promise.all([
        graphPaged<{
          id: string;
          displayName?: string;
          isEnabled?: boolean;
          conditions?: RulePredicates;
          exceptions?: RulePredicates;
          actions?: {
            delete?: boolean;
            permanentDelete?: boolean;
            moveToFolder?: string;
            forwardTo?: unknown[];
            redirectTo?: unknown[];
          };
        }>(auth, RULES_PATH, {}, 200),
        folderId("deleteditems").catch(() => ""),
      ]);
      return items.map((rule) => {
        const a = rule.actions ?? {};
        const notes: string[] = [];
        if (a.permanentDelete) notes.push("Permanently deletes (set up outside Nexus)");
        if (a.forwardTo?.length || a.redirectTo?.length) notes.push("Forwards mail");
        if (rule.isEnabled === false) notes.push("Turned off");
        if (rule.displayName) notes.push(rule.displayName);
        return {
          id: `${RULE_ID_PREFIX}${rule.id}`,
          criteria: ruleToCriteria(rule),
          trashes: Boolean(a.delete || a.permanentDelete || (deleted && a.moveToFolder === deleted)),
          addLabelIds: [],
          removeLabelIds: [],
          notes,
        };
      });
    },

    async createTrashFilter(criteria) {
      const t = translateCriteria(criteria);
      if (!criteriaAreUsable(criteria) || !translationIsAnchored(t)) {
        throw new Error("Refusing to create a filter that matches everything");
      }
      const deleted = await folderId("deleteditems");
      const created = await graphRequest<{ id: string }>(auth, "POST", RULES_PATH, {
        body: ruleBody(t, `Nexus: ${describeCriteria(criteria)}`, deleted),
      });
      if (!created?.id) throw new Error("Outlook returned no rule id");
      return {
        id: `${RULE_ID_PREFIX}${created.id}`,
        criteria,
        trashes: true,
        addLabelIds: [],
        removeLabelIds: [],
        notes: [...t.unsupported, ...t.notes],
      };
    },
    async deleteFilter(filterId, options = {}) {
      const id = filterId.startsWith(RULE_ID_PREFIX) ? filterId.slice(RULE_ID_PREFIX.length) : fromOutlookRef(filterId);
      try {
        await graphRequest(auth, "DELETE", `${RULES_PATH}/${encodeURIComponent(id)}`);
      } catch (err) {
        if (!(options.ignoreMissing && isNotFound(err))) throw err;
      }
    },

    async trashMatching(criteria): Promise<SweepResult & { undo: UndoFields }> {
      const { hits, capped, deleted } = await matching(criteria);
      const chosen = hits.slice(0, SWEEP_LIMIT);
      const truncated = capped || hits.length > SWEEP_LIMIT;
      if (!chosen.length) {
        return { ids: [], totalMatched: 0, truncated: false, undo: { provider: "microsoft" } };
      }
      // Deleted Items, never a permanent delete. Each message's folder is
      // recorded so "undo" puts it back where it was.
      const records = await moveRecorded(chosen.map((m) => toOutlookRef(m.id)), deleted);
      return {
        ids: records.map((r) => toOutlookRef(r.id)),
        totalMatched: hits.length,
        truncated,
        undo: { provider: "microsoft", restore: encodeRestore(records) },
      };
    },
    async untrash(target) {
      await restore(decodeRestore(target.restore));
    },

    errorStatus: graphStatus,
    failure(err, fallback) {
      if (err instanceof GraphError && err.code === "throttled") {
        return {
          body: { error: "Outlook is busy right now — try again in a minute.", code: "throttled" },
          status: 503,
        };
      }
      return microsoftFailureResponse(err, fallback);
    },
  };

  return mailbox;
}
