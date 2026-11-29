"use client";

import { useState } from "react";
import DraftReply from "./DraftReply";
import { useChat } from "./ChatContext";
import { announceCalendarChange } from "./signals";

// The buttons under a brief item: what Nexus can do about it, right
// there, instead of the brief only telling you.
//
//   email items  → Reply (drafts it in Gmail; nothing is sent)
//                  Add to calendar (asks the assistant, which reads the
//                  email and creates the event — or says what's missing)
//   event items  → Prep (builds the meeting's checklist)
//
// Buttons appear only on items whose link the server verified
// (lib/brief-links.ts sets sourceKind), so none of them can point at an
// email or event that isn't real.
//
// Billing plan, step 6: on the free plan each of these will use one of
// the month's 3 actions. No limits exist yet — everyone gets them.

export type LinkedItem = {
  title: string;
  reason?: string;
  sourceId?: string;
  sourceKind?: "email" | "event";
};

const BUTTON =
  "rounded-lg border border-line bg-white px-2.5 py-1 text-xs font-medium " +
  "text-neutral-700 transition-colors hover:bg-surface-soft " +
  "disabled:cursor-not-allowed disabled:opacity-60";

export function BriefItemActions({ item }: { item: LinkedItem }) {
  if (!item.sourceId || !item.sourceKind) return null;
  return item.sourceKind === "email" ? (
    <EmailActions item={item} messageId={item.sourceId} />
  ) : (
    <PrepAction eventKey={item.sourceId} />
  );
}

/** Just Reply — for the narrow "Waiting on you" cards. */
export function ReplyAction({ messageId }: { messageId: string }) {
  const [open, setOpen] = useState(false);
  if (open) return <DraftReply messageId={messageId} autoStart />;
  return (
    <button type="button" onClick={() => setOpen(true)} className={`mt-1.5 ${BUTTON}`}>
      Reply
    </button>
  );
}

function EmailActions({ item, messageId }: { item: LinkedItem; messageId: string }) {
  const [replying, setReplying] = useState(false);
  return (
    <div className="mt-2">
      <div className="flex flex-wrap items-center gap-2">
        {!replying && (
          <button type="button" onClick={() => setReplying(true)} className={BUTTON}>
            Reply
          </button>
        )}
        <AddToCalendar item={item} messageId={messageId} />
      </div>
      {replying && <DraftReply messageId={messageId} autoStart />}
    </div>
  );
}

// Handed to the assistant rather than built here: turning an email into
// an event means reading it for a date, a time and a title, which the
// assistant already does with its create_event tool — including the
// guard that it never invites anyone. Its answer, and the Undo for what
// it did, show up right here under the item.
function AddToCalendar({ item, messageId }: { item: LinkedItem; messageId: string }) {
  const { send, sending, messages, status, undoAction, undoing } = useChat();
  const [askedAt, setAskedAt] = useState<number | null>(null);

  const answer =
    askedAt === null
      ? undefined
      : messages.find((m) => m.role === "assistant" && m.at >= askedAt);
  const waiting = askedAt !== null && !answer && sending;
  const failed =
    askedAt !== null && !answer && !sending && status.kind === "error"
      ? status.message
      : askedAt !== null && !answer && !sending && status.kind === "disconnected"
        ? "Connect Google to let Nexus add events."
        : null;

  async function add() {
    setAskedAt(Date.now());
    await send(
      `Add this to my calendar: "${item.title}"` +
        (item.reason ? ` (${item.reason})` : "") +
        `. It comes from the email with id ${messageId}. Use the date and ` +
        `time that email gives. If it doesn't give a clear date and time, ` +
        `don't guess — tell me what's missing.`
    );
  }

  if (askedAt === null || failed) {
    return (
      <>
        <button
          type="button"
          onClick={add}
          disabled={sending || status.kind === "disconnected"}
          className={BUTTON}
          title={sending ? "Nexus is answering something else — one moment" : undefined}
        >
          Add to calendar
        </button>
        {failed && <span className="text-xs text-red-700">{failed}</span>}
      </>
    );
  }

  if (waiting || !answer) {
    return <span className="text-xs text-neutral-500">Reading the email…</span>;
  }

  return (
    <div className="mt-1 basis-full rounded-xl border border-indigo-100 bg-indigo-50/50 px-3 py-2">
      <p className="whitespace-pre-wrap text-[13px] leading-snug text-neutral-800">
        {answer.content}
      </p>
      {answer.actions?.map((action) => (
        <div key={action.id} className="mt-1.5 flex items-center gap-2 text-xs">
          <span className={action.undone ? "text-neutral-400 line-through" : "text-indigo-900"}>
            {action.summary}
          </span>
          {action.undoable && !action.undone && (
            <button
              type="button"
              onClick={() => undoAction(answer.id, action.id)}
              disabled={undoing === action.id}
              className="font-medium text-indigo-700 underline-offset-2 hover:underline disabled:opacity-60"
            >
              {undoing === action.id ? "Undoing…" : "Undo"}
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

type PrepState =
  | { kind: "idle" }
  | { kind: "working" }
  | { kind: "done"; titles: string[] }
  | { kind: "error"; message: string };

function PrepAction({ eventKey }: { eventKey: string }) {
  const [state, setState] = useState<PrepState>({ kind: "idle" });

  async function prep() {
    setState({ kind: "working" });
    try {
      const res = await fetch("/api/prep/generate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ eventKey }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setState({
          kind: "error",
          message: body?.error ?? "Couldn't build a prep list just now.",
        });
        return;
      }
      const titles = Array.isArray(body.items)
        ? (body.items as { title?: unknown }[])
            .map((i) => (typeof i.title === "string" ? i.title : ""))
            .filter(Boolean)
        : [];
      setState({ kind: "done", titles });
      // The calendar panel shows prep on each event; let it catch up.
      announceCalendarChange();
    } catch {
      setState({ kind: "error", message: "Couldn't reach Nexus. Try again." });
    }
  }

  if (state.kind === "done") {
    return (
      <div className="mt-2 rounded-xl border border-indigo-100 bg-indigo-50/50 px-3 py-2">
        <p className="text-xs font-medium text-indigo-900">
          {state.titles.length
            ? "Prep list added to this meeting"
            : "Nothing obvious to prep — no list added"}
        </p>
        {state.titles.length > 0 && (
          <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[13px] text-neutral-800">
            {state.titles.slice(0, 6).map((title, i) => (
              <li key={i}>{title}</li>
            ))}
          </ul>
        )}
      </div>
    );
  }

  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <button
        type="button"
        onClick={prep}
        disabled={state.kind === "working"}
        className={BUTTON}
      >
        {state.kind === "working" ? "Building prep list…" : "Prep"}
      </button>
      {state.kind === "error" && (
        <span className="text-xs text-red-700">{state.message}</span>
      )}
    </div>
  );
}
