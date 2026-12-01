import type { OAuth2Client } from "google-auth-library";
import { replyRecipient } from "./gmail";
import { pickMailbox } from "./mail/registry";
import { groupByProvider, MAILBOX_LABEL, type MailProvider } from "./mail/types";
import { draftReply } from "./drafts";
import { actionTarget, logAction, type ActionRecord } from "./actions";
import { createTask, MAX_TITLE_LENGTH } from "./prep";
import { hasScope, CALENDAR_EVENTS_SCOPE } from "./google";
import {
  createEvent,
  listWritableCalendars,
  validateEventTimes,
} from "./calendar-write";
import {
  createAppleEvent,
  getAppleCredentials,
  listWritableAppleCalendars,
  type AppleCredentials,
} from "./apple";
import {
  createOutlookEvent,
  listWritableOutlookCalendars,
} from "./outlook";
import {
  CALENDARS_READWRITE_SCOPE,
  getMicrosoftClientForUser,
  hasScope as hasMicrosoftScope,
  type MicrosoftClient,
} from "./microsoft";
import {
  describeRecurrence,
  parseRecurrence,
  type Recurrence,
} from "./recurrence";
import type { UserProfileRow } from "./profile";
import { errorMessage } from "./supabase";

// What the chat box is allowed to do.
//
// Nexus has a dozen working action routes and, until now, a chat box that
// could only describe them. This is the layer that lets it act — and the
// rule that shapes which actions are here is the one in ROADMAP.md:
//
//   Reversible actions can be batched. Irreversible actions are always
//   individual, always explicit, and always previewed in full.
//
// Chat is a conversation, not a preview. So only the reversible half is
// exposed: draft, archive, label, and — as of create_event — adding an
// event with nobody invited to it. A guest-free create is a clean
// reversal (deleteEvent on an event nobody else has touched yet, the
// same undo every dashboard create already gets), which is why it
// belongs here even though creating an event sounds like the sort of
// thing that should need a preview.
//
// Deliberately absent, and not by oversight:
//
//   - Sending mail. Nexus has never had the scope and this is not the
//     feature that should introduce it.
//   - Deleting or trashing anything.
//   - Inviting guests to an event. That notifies other people, which
//     makes it irreversible in the way that matters — the invitation
//     has already arrived. create_event has no attendees field at all,
//     not a validated one, so there's no path for the model to invite
//     anyone even by accident.
//
// Those belong behind an explicit confirm, which is a UI, not a tool.

export type ToolContext = {
  userId: string;
  // The Google connection, for Google Calendar. Null when the user has no
  // Google account connected — Outlook and iCloud still work.
  client: OAuth2Client | null;
  profile: UserProfileRow | null;
  // Every mailbox the user has connected. Mail tools act on the one a
  // message id belongs to, never on a default.
  mailboxes: MailProvider[];
};

export type ToolOutcome = {
  // What the model is told happened. Plain prose, because it has to
  // report it to the user in its own words.
  result: string;
  // What actually changed, for the UI to show and offer to undo.
  action?: ActionRecord | null;
  // When one call changed two mailboxes, the other mailbox's row. Each
  // has its own undo, so each is shown.
  moreActions?: ActionRecord[];
};

// Which account to reconnect for a missing mail permission, in the words
// the user knows it by.
function accountName(mailbox: MailProvider): string {
  return mailbox.provider === "google" ? "Google" : "Microsoft";
}

// The ids split by mailbox, each with the mailbox to write to — or, if
// any mailbox is gone or lacks permission, the reason to give instead.
// Checked for every group before the first write, so a problem with the
// second mailbox can't leave the first one changed behind a message that
// says nothing happened.
function writableGroups(
  ids: string[],
  mailboxes: MailProvider[],
  verb: "archive" | "label"
): { mailbox: MailProvider; group: string[] }[] | string {
  const out: { mailbox: MailProvider; group: string[] }[] = [];
  for (const [, group] of groupByProvider(ids)) {
    const mailbox = pickMailbox(mailboxes, group[0]);
    if (!mailbox) return "That mailbox isn't connected any more.";
    if (!mailbox.capabilities().modify) {
      return (
        `Nexus doesn't have permission to ${verb} yet — the user ` +
        `needs to reconnect ${accountName(mailbox)}.`
      );
    }
    out.push({ mailbox, group });
  }
  return out;
}

// Only when two mailboxes are in play does the user need telling which
// one something happened in.
function inMailbox(mailbox: MailProvider, mailboxes: MailProvider[]): string {
  return mailboxes.length > 1 ? ` in ${MAILBOX_LABEL[mailbox.provider]}` : "";
}

export const CHAT_TOOLS = [
  {
    name: "draft_reply",
    description:
      "Write a reply to an email thread and save it to the user's Gmail " +
      "drafts. Nothing is sent — the draft waits for them to review. Use " +
      "this whenever the user asks you to reply to, answer, decline or " +
      "follow up on a message.",
    input_schema: {
      type: "object" as const,
      properties: {
        messageId: {
          type: "string",
          description:
            "The id of a message in the thread, taken exactly from the " +
            "email list you were given.",
        },
        instruction: {
          type: "string",
          description:
            "How the reply should go, in the user's words — 'decline " +
            "politely', 'ask for the deck', 'say yes to Thursday'. Omit " +
            "to let the reply be inferred from the thread.",
        },
      },
      required: ["messageId"],
    },
  },
  {
    name: "archive_messages",
    description:
      "Move messages out of the inbox. Reversible — archived mail is " +
      "still searchable and can be restored from the activity log. Use " +
      "for newsletters, receipts and notifications the user is done with.",
    input_schema: {
      type: "object" as const,
      properties: {
        messageIds: {
          type: "array",
          items: { type: "string" },
          description: "Message ids, taken exactly from the email list.",
        },
        summary: {
          type: "string",
          description:
            "One short phrase naming what these are, for the activity " +
            "log — e.g. 'four newsletters' or 'Amazon shipping updates'.",
        },
      },
      required: ["messageIds", "summary"],
    },
  },
  {
    name: "label_messages",
    description:
      "Put a Gmail label on messages, creating the label if it doesn't " +
      "exist. Reversible. Does not archive them — combine with " +
      "archive_messages if the user wants both.",
    input_schema: {
      type: "object" as const,
      properties: {
        messageIds: {
          type: "array",
          items: { type: "string" },
          description: "Message ids, taken exactly from the email list.",
        },
        label: { type: "string", description: "The label name." },
      },
      required: ["messageIds", "label"],
    },
  },
  {
    name: "create_event",
    description:
      "Add an event to the user's Google, Outlook or iCloud calendar. Never " +
      "invites anyone — there is no way to pass guests to this tool, so " +
      "use it freely for personal appointments, classes, blocked time, " +
      "reminders, anything with nobody else on it. If the user wants " +
      "guests invited, tell them to add it from the dashboard instead of " +
      "using this tool. When the event repeats on a regular pattern " +
      "(a class that meets certain weekdays, 'every Monday', 'daily " +
      "until the 20th'), pass recurrence so it's created as one series " +
      "rather than asking you to create each date separately.",
    input_schema: {
      type: "object" as const,
      properties: {
        summary: { type: "string", description: "The event's title." },
        start: {
          type: "string",
          description:
            "Start of the first (or only) occurrence, as a local " +
            "date-time like '2026-08-26T08:20:00'. A bare date " +
            "('2026-08-26') for an all-day event.",
        },
        end: {
          type: "string",
          description:
            "End of the first occurrence, same format as start. For an " +
            "all-day event, the last day it covers — the same date as " +
            "start for a one-day event.",
        },
        allDay: {
          type: "boolean",
          description: "True for an all-day event. Defaults to false.",
        },
        location: {
          type: "string",
          description: "Where it is, if known. Optional.",
        },
        calendar: {
          type: "string",
          description:
            "Which calendar to put it on, matching the `calendar` name " +
            "shown on one of the user's existing events (e.g. 'School', " +
            "'Work'). Omit to use their default calendar.",
        },
        recurrence: {
          type: "object",
          description:
            "Omit for a one-off event. Otherwise describes the repeat " +
            "rule for a series starting at `start`.",
          properties: {
            frequency: {
              type: "string",
              enum: ["daily", "weekly", "monthly", "yearly"],
            },
            interval: {
              type: "number",
              description: "Every N units — 2 for 'every other week'. Defaults to 1.",
            },
            byDay: {
              type: "array",
              items: {
                type: "string",
                enum: ["MO", "TU", "WE", "TH", "FR", "SA", "SU"],
              },
              description:
                "For a weekly rule that meets specific weekdays, e.g. a " +
                "class on Wed/Thu/Fri: ['WE','TH','FR'].",
            },
            count: {
              type: "number",
              description: "Number of occurrences. Use this or `until`, not both.",
            },
            until: {
              type: "string",
              description: "Last possible date, YYYY-MM-DD, inclusive.",
            },
          },
        },
      },
      required: ["summary", "start", "end"],
    },
  },
  {
    name: "create_task",
    description:
      "Add something to the user's reminders list — a thing they need to " +
      "do, with no meeting attached. Use this whenever they say 'remind " +
      "me to…', 'add … to my list', 'I need to …', or mention a chore or " +
      "errand they want kept track of. This is not a calendar event: it " +
      "takes no time slot and nothing appears on their calendar, so " +
      "prefer it over create_event for anything that's a task rather " +
      "than an appointment. One call per task — if they list three " +
      "things, call this three times.",
    input_schema: {
      type: "object" as const,
      properties: {
        title: {
          type: "string",
          description:
            "The task, in the user's own words and as short as they said " +
            "it — 'call the dentist', 'renew the passport'. Not a " +
            "sentence about the task.",
        },
        dueDate: {
          type: "string",
          description:
            "When it's due, as a local date ('2026-09-18') or date-time " +
            "('2026-09-18T15:00:00'). Resolve words like 'Friday' or " +
            "'next week' against today's date, which you were given. " +
            "Omit entirely if they didn't say when — an invented " +
            "deadline is worse than none.",
        },
      },
      required: ["title"],
    },
  },
];

// Ids come from a model that was handed a list of them. It can still
// invent one, and Gmail answers a bad id with a 400 for the whole batch,
// so anything not in the list the model was given is dropped first.
function knownIds(requested: unknown, known: Set<string>): string[] {
  if (!Array.isArray(requested)) return [];
  const ids: string[] = [];
  for (const id of requested) {
    if (typeof id === "string" && known.has(id) && !ids.includes(id)) {
      ids.push(id);
    }
  }
  return ids;
}

// Pick which calendar create_event lands on. `wanted` is whatever name
// the model passed (possibly empty); matched case-insensitively against
// both services rather than just Google, since a user's "School"
// calendar is just as likely to be the iCloud one. No match, or no name
// given at all, falls back to the user's primary Google calendar — the
// same default the dashboard form refuses to guess, but a chat tool
// with no calendar picker in front of it has to land somewhere. After
// Google comes the default Outlook calendar, then iCloud, so adding
// Microsoft changes nothing for anyone whose Google calendar was
// already the fallback.
async function pickCalendar(
  userId: string,
  client: OAuth2Client | null,
  wanted: string
): Promise<
  | { source: "google"; id: string; name: string }
  | { source: "apple"; id: string; name: string; credentials: AppleCredentials }
  | { source: "microsoft"; id: string; name: string; microsoft: MicrosoftClient }
  | null
> {
  const googleCalendars = client
    ? await listWritableCalendars(client).catch(() => [])
    : [];

  let microsoft: MicrosoftClient | null = null;
  try {
    microsoft = await getMicrosoftClientForUser(userId);
  } catch {
    // Microsoft simply isn't in play for this pick.
  }
  const outlookCalendars =
    microsoft && hasMicrosoftScope(microsoft.scope, CALENDARS_READWRITE_SCOPE)
      ? await listWritableOutlookCalendars(microsoft).catch(() => [])
      : [];

  let appleCredentials: AppleCredentials | null = null;
  try {
    appleCredentials = await getAppleCredentials(userId);
  } catch {
    // Apple simply isn't in play for this pick.
  }
  const appleCalendars = appleCredentials
    ? await listWritableAppleCalendars(appleCredentials).catch(() => [])
    : [];

  if (wanted) {
    const needle = wanted.toLowerCase();
    const google = googleCalendars.find((c) => c.name.toLowerCase() === needle);
    if (google) return { source: "google", id: google.id, name: google.name };
    const outlook = outlookCalendars.find((c) => c.name.toLowerCase() === needle);
    if (outlook && microsoft) {
      return { source: "microsoft", id: outlook.id, name: outlook.name, microsoft };
    }
    const apple = appleCalendars.find((c) => c.name.toLowerCase() === needle);
    if (apple && appleCredentials) {
      return {
        source: "apple",
        id: apple.url,
        name: apple.name,
        credentials: appleCredentials,
      };
    }
  }

  const primary = googleCalendars.find((c) => c.primary) ?? googleCalendars[0];
  if (primary) return { source: "google", id: primary.id, name: primary.name };

  const outlookDefault = outlookCalendars.find((c) => c.primary) ?? outlookCalendars[0];
  if (outlookDefault && microsoft) {
    return { source: "microsoft", id: outlookDefault.id, name: outlookDefault.name, microsoft };
  }

  const fallbackApple = appleCalendars[0];
  if (fallbackApple && appleCredentials) {
    return {
      source: "apple",
      id: fallbackApple.url,
      name: fallbackApple.name,
      credentials: appleCredentials,
    };
  }

  return null;
}

// A date or date-time the model wrote in the user's local terms, turned
// into an instant.
//
// A bare date becomes local noon rather than local midnight. Midnight
// turned into an ISO instant lands on the previous day for anyone west of
// UTC, which would file "due Friday" under Thursday — and a to-do list
// that moves your deadlines a day earlier is worse than no list.
function parseLocalDue(raw: string): { iso: string; label: string } | null {
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(raw);
  const parsed = dateOnly
    ? (() => {
        const [y, m, d] = raw.split("-").map(Number);
        return new Date(y, m - 1, d, 12, 0, 0, 0);
      })()
    : new Date(raw);

  if (Number.isNaN(parsed.getTime())) return null;

  return {
    iso: parsed.toISOString(),
    label: parsed.toLocaleDateString(undefined, {
      weekday: "long",
      month: "short",
      day: "numeric",
    }),
  };
}

export async function runChatTool(
  name: string,
  input: Record<string, unknown>,
  context: ToolContext,
  visibleIds: Set<string>
): Promise<ToolOutcome> {
  const { userId, client, profile, mailboxes } = context;

  try {
    if (name === "draft_reply") {
      const messageId = String(input.messageId ?? "");
      if (!visibleIds.has(messageId)) {
        return { result: "No such message in the list you were given." };
      }
      const mailbox = pickMailbox(mailboxes, messageId);
      if (!mailbox) return { result: "That mailbox isn't connected any more." };
      if (!mailbox.capabilities().draft) {
        return {
          result:
            "Nexus doesn't have permission to create drafts yet — the " +
            `user needs to reconnect ${accountName(mailbox)}.`,
        };
      }

      // Fetched side by side: neither needs the other. A failed own-address
      // lookup isn't fatal — a draft addressed to the last sender is right
      // most of the time.
      const [thread, selfEmail] = await Promise.all([
        mailbox.fetchThread(messageId),
        mailbox.ownAddress().catch(() => null),
      ]);

      const instruction =
        typeof input.instruction === "string" ? input.instruction : undefined;
      const { body } = await draftReply(userId, thread, selfEmail, instruction, profile);
      const to = replyRecipient(thread, selfEmail);
      const draft = await mailbox.createReplyDraft(thread, to, body);

      const action = await logAction(userId, {
        kind: "draft_reply",
        summary: `Drafted a reply to ${to} about "${thread.subject}"`,
        target: { ...actionTarget.draft(draft.draftId, draft.threadId), ...draft.undo },
        undo: "delete_draft",
      });

      return {
        // The draft's text goes back to the model so it can show the user
        // what it wrote rather than claiming a draft exists and leaving
        // them to go find it.
        result: `Draft saved to ${mailbox.label}, addressed to ${to}. The text is:\n\n${body}`,
        action,
      };
    }

    if (name === "archive_messages") {
      const ids = knownIds(input.messageIds, visibleIds);
      if (!ids.length) return { result: "None of those ids are in the list." };
      const what = String(input.summary ?? "messages").slice(0, 80);

      // One write and one log row per mailbox, so each undo goes back to
      // the account those messages came from.
      const targets = writableGroups(ids, mailboxes, "archive");
      if (typeof targets === "string") return { result: targets };
      const actions: ActionRecord[] = [];
      for (const { mailbox, group } of targets) {
        const undo = await mailbox.archive(group);
        const action = await logAction(userId, {
          kind: "archive",
          summary: `Archived ${group.length} message${group.length === 1 ? "" : "s"}${inMailbox(
            mailbox,
            mailboxes
          )} — ${what}`,
          target: { ...actionTarget.messages(group), ...undo },
          undo: "unarchive",
        });
        if (action) actions.push(action);
      }

      return {
        result: `Archived ${ids.length}. Undoable.`,
        action: actions[0] ?? null,
        moreActions: actions.slice(1),
      };
    }

    if (name === "label_messages") {
      const ids = knownIds(input.messageIds, visibleIds);
      const labelName = String(input.label ?? "").trim();
      if (!ids.length) return { result: "None of those ids are in the list." };
      if (!labelName) return { result: "No label name given." };

      const actions: ActionRecord[] = [];
      let applied = labelName;
      const targets = writableGroups(ids, mailboxes, "label");
      if (typeof targets === "string") return { result: targets };
      for (const { mailbox, group } of targets) {
        const label = await mailbox.ensureTag(labelName);
        applied = label.name;
        const undo = await mailbox.tag(group, label);
        const action = await logAction(userId, {
          kind: "label",
          summary: `Labelled ${group.length} message${group.length === 1 ? "" : "s"} "${label.name}"${inMailbox(
            mailbox,
            mailboxes
          )}`,
          target: { ...actionTarget.messages(group, label.id), ...undo },
          undo: "remove_label",
        });
        if (action) actions.push(action);
      }

      return {
        result: `Labelled ${ids.length} as "${applied}".`,
        action: actions[0] ?? null,
        moreActions: actions.slice(1),
      };
    }

    if (name === "create_event") {
      const summary = String(input.summary ?? "").trim().slice(0, 200);
      if (!summary) return { result: "No event title given." };

      const start = typeof input.start === "string" ? input.start : "";
      const end = typeof input.end === "string" ? input.end : "";
      if (!start || !end) {
        return { result: "Need both a start and an end time." };
      }

      const allDay = input.allDay === true;
      const invalidTimes = validateEventTimes(start, end, allDay);
      if (invalidTimes) return { result: invalidTimes };

      const location =
        typeof input.location === "string" && input.location.trim()
          ? input.location.trim().slice(0, 2000)
          : undefined;

      let recurrence: Recurrence | null = null;
      if (input.recurrence) {
        recurrence = parseRecurrence(input.recurrence);
        if (!recurrence) {
          return {
            result:
              "That repeat rule didn't parse — describe it more simply " +
              "(e.g. weekly on specific weekdays, with a count or an end " +
              "date), or ask the user to set it up from the dashboard.",
          };
        }
      }

      const wanted =
        typeof input.calendar === "string" ? input.calendar.trim() : "";
      const target = await pickCalendar(userId, client, wanted);
      if (!target) {
        if (client && !hasScope(client.credentials.scope, CALENDAR_EVENTS_SCOPE)) {
          return {
            result:
              "Nexus doesn't have permission to add calendar events yet " +
              "— the user needs to reconnect Google.",
          };
        }
        return {
          result:
            "No writable calendar found — the user needs to connect " +
            "Google, Microsoft or iCloud Calendar first.",
        };
      }

      const repeatsSuffix = recurrence
        ? ` — ${describeRecurrence(recurrence).toLowerCase()}`
        : "";

      if (target.source === "google") {
        if (!client || !hasScope(client.credentials.scope, CALENDAR_EVENTS_SCOPE)) {
          return {
            result:
              "Nexus doesn't have permission to add calendar events yet " +
              "— the user needs to reconnect Google.",
          };
        }
        const event = await createEvent(client, {
          summary,
          start,
          end,
          allDay,
          location,
          calendarId: target.id,
          recurrence: recurrence ?? undefined,
        });
        const action = await logAction(userId, {
          kind: "event_create",
          summary: `Added "${event.summary}" to ${target.name}${repeatsSuffix}`,
          target: {
            eventId: event.id,
            calendarId: event.calendarId,
            source: "google",
          },
          undo: "delete_event",
        });
        return {
          result: `Added "${event.summary}" to ${target.name}${repeatsSuffix}.`,
          action,
        };
      }

      if (target.source === "microsoft") {
        // No attendees, same as every other path this tool has — so
        // nothing here can send an invitation.
        const event = await createOutlookEvent(target.microsoft, {
          calendarId: target.id,
          summary,
          start,
          end,
          allDay,
          location,
          recurrence: recurrence ?? undefined,
          timeZone: profile?.timezone ?? null,
        });
        const action = await logAction(userId, {
          kind: "event_create",
          summary: `Added "${event.summary}" to ${target.name} (Outlook)${repeatsSuffix}`,
          target: {
            eventId: event.id,
            calendarId: event.calendarId,
            source: "microsoft",
          },
          undo: "delete_event",
        });
        return {
          result: `Added "${event.summary}" to ${target.name}${repeatsSuffix}.`,
          action,
        };
      }

      const created = await createAppleEvent(target.credentials, {
        calendarUrl: target.id,
        summary,
        start,
        end,
        allDay,
        location,
        recurrence: recurrence ?? undefined,
      });
      const action = await logAction(userId, {
        kind: "event_create",
        summary: `Added "${summary}" to ${target.name}${repeatsSuffix}`,
        target: { objectUrl: created.objectUrl, source: "apple" },
        undo: "delete_event",
      });
      return {
        result: `Added "${summary}" to ${target.name}${repeatsSuffix}.`,
        action,
      };
    }

    if (name === "create_task") {
      const title = String(input.title ?? "").trim();
      if (!title) {
        return { result: "A task needs a title." };
      }

      // Parsed here rather than trusted, and rejected rather than
      // silently dropped. A model that produced "Friday" instead of a
      // date has misunderstood something, and filing the task undated
      // would hide that from both of us.
      let dueAt: string | null = null;
      let dueLabel = "";
      if (typeof input.dueDate === "string" && input.dueDate.trim()) {
        const parsed = parseLocalDue(input.dueDate.trim());
        if (!parsed) {
          return {
            result:
              "That due date didn't parse. Use a date like 2026-09-18, " +
              "or leave it out.",
          };
        }
        dueAt = parsed.iso;
        dueLabel = parsed.label;
      }

      const item = await createTask(userId, {
        title: title.slice(0, MAX_TITLE_LENGTH),
        dueAt,
        source: "chat",
      });

      const action = await logAction(userId, {
        kind: "task_create",
        summary: `Added "${item.title}" to your reminders${
          dueLabel ? `, due ${dueLabel}` : ""
        }`,
        target: actionTarget.task(item.id),
        undo: "delete_task",
      });

      return {
        result: `Added "${item.title}" to their reminders${
          dueLabel ? `, due ${dueLabel}` : " with no date"
        }.`,
        action,
      };
    }

    return { result: `Unknown tool: ${name}` };
  } catch (err) {
    console.error(`Chat tool ${name} failed`, errorMessage(err));
    // Handed back to the model rather than thrown, so it can tell the
    // user what didn't work instead of the whole turn failing.
    return { result: `That didn't work: ${errorMessage(err)}` };
  }
}
