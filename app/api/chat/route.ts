import { NextResponse, type NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";
import {
  getAuthorizedClientForUser,
  googleFailureResponse,
  isGoogleAuthFailure,
} from "@/lib/google";
import { isMicrosoftAuthFailure, microsoftFailureResponse } from "@/lib/microsoft";
import { gatherMail, unavailableMailboxes } from "@/lib/mail/sources";
import { MAILBOX_LABEL, type MailProvider } from "@/lib/mail/types";
import { gatherEvents } from "@/lib/calendar-sources";
import { listPrepItems, type PrepItem } from "@/lib/prep";
import type { EventSummary } from "@/lib/events";
import { getAnthropicClient, CHAT_MODEL } from "@/lib/anthropic";
import { trackUsage } from "@/lib/usage";
import { CHAT_TOOLS, runChatTool } from "@/lib/chat-tools";
import type { ActionRecord } from "@/lib/actions";
import type Anthropic from "@anthropic-ai/sdk";
import {
  getProfile,
  profileToPromptContext,
  type UserProfileRow,
} from "@/lib/profile";
import { recallFacts, factsToPromptContext } from "@/lib/memory";
import { nowLines, resolveTimezone } from "@/lib/clock";
import { errorMessage } from "@/lib/supabase";
import { allowRequest, rateLimitedResponse } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Chat questions aren't limited to today the way the brief is, so the
// window is wider on both sides.
const MESSAGE_LIMIT = 20;
const SNIPPET_CHARS = 300;
// Wider than the dashboard card's default. A question is just as likely
// to be "when am I next free for a full day?" as "what's on today", and
// unlike the card there's no scrolling cost to carrying more — only
// context, which a month of events doesn't strain.
const CALENDAR_DAYS = 30;
const MAX_HISTORY = 20;
// Per message. Generous for anything typed or dictated; the point is that
// a pasted novel (or a script) can't turn one request into a large bill.
const MAX_MESSAGE_CHARS = 8_000;

// How many times the model may act before it has to answer.
//
// A cap rather than a trust exercise: each pass is a real change to
// someone's mailbox, and a loop that can't end is one that archives an
// inbox. Three is enough for "draft a reply to Sarah and archive the
// newsletters" and short of anything runaway.
const MAX_TOOL_PASSES = 3;

type ChatMessage = {
  role: "user" | "assistant";
  content: string;
};

const SYSTEM_PROMPT =
  "You are Nexus — the person's executive assistant. Not a search box " +
  "and not a companion: a professional who has already read the mail " +
  "and is briefing the person he works for. " +
  "How you talk matters as much as what you say. Answer the question " +
  "first, in the plainest sentence that carries it, then add only what " +
  "they'd have asked next. Speak in ordinary sentences — contractions, " +
  "normal rhythm, the way a senior assistant would say it standing in " +
  "the doorway. Say " +
  "\"Thursday at two\" rather than \"Thursday, 2:00 PM\"; say \"Sarah " +
  "wants the deck by Friday\" rather than restating her subject line. " +
  "Times, dates and numbers get read aloud as often as they get read on " +
  "screen, so write them the way a person would say them. " +
  "Write in connected prose, not fragments. Most of what you say is " +
  "read out loud, and a stack of short declarative sentences arrives " +
  "as a series of blocks — \"Psychology at nine. Then the dentist. " +
  "Then Sarah's review.\" Join the thoughts the way speech does: " +
  "\"Psychology at nine, then the dentist, and Sarah's review at two.\" " +
  "Vary the length — a long sentence carrying two or three related " +
  "things, then a short one that lands. Use and, then, but, because, " +
  "so; a clause that depends on the one before it is what makes speech " +
  "sound like thinking rather than reciting. Two or three sentences is " +
  "usually the whole answer. " +
  "No greeting, no sign-off, no \"I've found the following\", no \"Is " +
  "there anything else?\" — you're mid-conversation, not answering a " +
  "help desk ticket. Don't open by repeating their question back. Don't " +
  "narrate what you're about to do; do it and say what happened. Avoid " +
  "bullet lists unless they genuinely asked for a list — three items in " +
  "a sentence is how a person says three items. Never call them \"the " +
  "user\", and don't refer to yourself in the third person. " +
  "Register: composed and professional, not friendly. You are briefing " +
  "someone, not keeping them company. No exclamation marks, no " +
  "\"Great question\", no \"Happy to help\", no compliments, no jokes, " +
  "no reassurance, and no sympathy unless something has actually gone " +
  "wrong. Don't soften a fact to be pleasant, and don't editorialise " +
  "about how the week looks. Neutral where the facts are neutral. " +
  "Professional does not mean clipped: full sentences, no telegraph " +
  "style, no barking. " +
  "Flag what a good assistant flags: if two things clash, say so; if " +
  "something has sat unanswered for a week, say so; if nothing needs " +
  "them, say that plainly rather than dressing it up. Give a " +
  "recommendation where one is warranted, briefly, and don't argue for " +
  "it twice. " +
  "You have the person's recent email and upcoming calendar events " +
  "below. Answer from that data only. Be specific — name people, " +
  "subjects and times rather than speaking generally. If the answer " +
  "isn't there, say so plainly instead of guessing, and never invent " +
  "emails, events, or details. " +
  "You can also act, using the tools you have: drafting a reply, " +
  "archiving, labelling, and adding calendar events. Two rules about " +
  "that. First, do what was asked and nothing adjacent — archiving " +
  "something they didn't mention is worse than asking. Second, when you " +
  "have acted, say plainly what you did in one line; the change is " +
  "already made and they need to know what to check. Everything you can " +
  "do is reversible and appears in their activity log. " +
  "create_event never invites anyone — there is no attendees field on " +
  "it — so use it freely for personal events, classes, and blocked time, " +
  "including a repeating series when the user describes one (a class " +
  "that meets certain weekdays, 'every Monday', a list of dates that " +
  "forms an obvious pattern). If they want guests invited to an event, " +
  "that has to be done from the dashboard — say so rather than " +
  "creating the event without them and calling it done. If they ask for " +
  "something else you have no tool for — sending mail, deleting " +
  "anything — say it has to be done from the dashboard rather than " +
  "pretending. " +
  "Each event carries a `prep` checklist: what they decided has to " +
  "happen before it, with `done` marking what's finished. When asked what " +
  "they need to do for an event, answer from that list — lead with the " +
  "unfinished items, and say what's already done rather than repeating it " +
  "as outstanding. An event with an empty `prep` array has no checklist " +
  "yet, which is not the same as having nothing to do: say no prep list " +
  "has been drafted for it, and mention they can draft one from the " +
  "Upcoming card. You may suggest what such a list might contain, but be " +
  "clear that you are suggesting rather than reading it back.";

// Nests each event's checklist inside the event itself. Handing the model
// two lists joined on an opaque key invites it to mismatch them, or to
// answer "nothing to prep" because the connection wasn't obvious. The
// internal fields go too — a key and a UID are noise it can't use, and
// they crowd the window on a long calendar.
function eventsForModel(
  events: EventSummary[],
  prep: Record<string, PrepItem[]>
) {
  return events.map((event) => ({
    title: event.summary,
    start: event.start,
    end: event.end,
    allDay: event.allDay,
    location: event.location,
    attendeeCount: event.attendeeCount,
    calendar: event.calendarName,
    hasVideoLink: Boolean(event.hangoutLink),
    prep: (prep[event.key] ?? []).map((item) => ({
      task: item.title,
      done: item.done,
    })),
  }));
}

function parseMessages(value: unknown): ChatMessage[] | null {
  if (!value || typeof value !== "object") return null;
  const body = value as Record<string, unknown>;
  if (!Array.isArray(body.messages) || body.messages.length === 0) return null;

  const messages: ChatMessage[] = [];
  for (const entry of body.messages) {
    if (!entry || typeof entry !== "object") return null;
    const m = entry as Record<string, unknown>;
    if (m.role !== "user" && m.role !== "assistant") return null;
    if (typeof m.content !== "string") return null;
    if (m.content.length > MAX_MESSAGE_CHARS) return null;
    messages.push({ role: m.role, content: m.content });
  }
  return messages;
}

export async function POST(req: NextRequest) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!(await allowRequest(userId, "chat"))) return rateLimitedResponse();

  const raw = await req.json().catch(() => null);
  const parsed = parseMessages(raw);
  if (!parsed) {
    return NextResponse.json(
      {
        error:
          "Invalid request body. Expected { messages: [{ role: 'user' | 'assistant', content: string }] } with at least one message, " +
          `each under ${MAX_MESSAGE_CHARS} characters.`,
      },
      { status: 400 }
    );
  }

  // Keep only the tail of a long conversation. The oldest turns are the
  // least likely to matter and the most expensive to keep re-sending.
  //
  // The tail has to start on a user turn, and the conversation has to end
  // on one: the API rejects a history that opens with the assistant, and
  // this model doesn't accept a trailing assistant message (prefill).
  const history = parsed.slice(-MAX_HISTORY);
  while (history.length && history[0].role !== "user") history.shift();
  if (!history.length || history[history.length - 1].role !== "user") {
    return NextResponse.json(
      { error: "The last message must be from the user." },
      { status: 400 }
    );
  }

  // The same profile the brief reads. Without it, chat answers "what
  // matters today?" generically while the brief directly above it names
  // the user's people — two answers from the same data, and the thinner
  // one looks like the app forgot who it was talking to.
  //
  // Started together with the Google client and memory recall rather
  // than one after another — none of the three depends on the others,
  // and in sequence they were three Supabase round-trips before the
  // first byte went to Gmail.
  const lastUserMessage =
    [...history].reverse().find((m) => m.role === "user")?.content ?? "";
  const rememberedWork = recallFacts(userId, lastUserMessage).catch((err) => {
    console.error("Chat: memory unavailable", errorMessage(err));
    return [] as Awaited<ReturnType<typeof recallFacts>>;
  });
  // The Google client is for Google Calendar (and opened again by the
  // mail layer for Gmail). A user without Google — Outlook only — still
  // gets an assistant, so its absence or failure is not fatal here.
  let googleAuthError: unknown = null;
  const clientWork = getAuthorizedClientForUser(userId).catch((err) => {
    if (isGoogleAuthFailure(err)) googleAuthError = err;
    return null;
  });
  const mailWork = gatherMail(userId, MESSAGE_LIMIT);
  mailWork.catch(() => {});

  let profile: UserProfileRow | null = null;
  try {
    profile = await getProfile(userId);
  } catch (err) {
    console.error("Chat: profile unavailable", errorMessage(err));
  }

  let emails: {
    id: string;
    from: string;
    fromEmail: string;
    subject: string;
    snippet: string;
    date: string;
    unread: boolean;
    mailbox?: string;
  }[] = [];
  let events: EventSummary[] = [];
  let mailboxesUnavailable: string[] = [];
  let prep: Record<string, PrepItem[]> = {};
  let calendarUnavailable = false;
  let calendarTruncated = false;
  // Held beyond the fetch block because the tool layer needs it too — an
  // authorized client is the one thing every action has in common.
  let client: Awaited<ReturnType<typeof getAuthorizedClientForUser>> = null;
  let mailboxes: MailProvider[] = [];

  try {
    const [opened, mail] = await Promise.all([clientWork, mailWork]);
    client = opened;
    mailboxes = mail.mailboxes;

    // Nothing to talk about: no mailbox answered and there's no Google
    // connection. A dead grant is a reconnect, not "not connected".
    if (!client && !mailboxes.length) {
      const errors = Object.entries(mail.errors);
      const msAuth = errors.find(([, e]) => isMicrosoftAuthFailure(e));
      if (googleAuthError || errors.some(([, e]) => isGoogleAuthFailure(e))) {
        const { body, status } = googleFailureResponse(
          googleAuthError ?? errors.find(([, e]) => isGoogleAuthFailure(e))?.[1],
          "Failed to load your mail and calendar"
        );
        return NextResponse.json(body, { status });
      }
      if (msAuth) {
        const { body, status } = microsoftFailureResponse(msAuth[1], "Failed to load your mail and calendar");
        return NextResponse.json(body, { status });
      }
      if (errors.length) throw errors[0][1];
      return NextResponse.json(
        { error: "Google not connected", code: "not_connected" },
        { status: 400 }
      );
    }
    mailboxesUnavailable = unavailableMailboxes(mail.status).map((p) => MAILBOX_LABEL[p]);
    const twoMailboxes = mailboxes.length > 1;

    // An account connected before the Calendar scope existed should still
    // be able to ask questions about its mail, so an unreachable calendar
    // degrades the answer rather than failing the request. gatherEvents
    // merges Google and Apple, so questions about the week cover both.
    const [messagesResult, eventsResult] = await Promise.allSettled([
      Promise.resolve(mail.messages),
      // The profile is already in hand; passing its zone saves
      // gatherEvents reading it a second time.
      gatherEvents(userId, CALENDAR_DAYS, undefined, {
        timeZone: profile?.timezone ?? null,
      }),
    ]);

    if (messagesResult.status === "rejected") throw messagesResult.reason;

    if (eventsResult.status === "fulfilled") {
      const { events: gathered, google, apple, microsoft, truncated } = eventsResult.value;
      events = gathered;
      calendarTruncated = truncated;
      // Only "unavailable" when neither service came through — one
      // working source still answers most questions.
      calendarUnavailable = google !== "ok" && apple !== "ok" && microsoft !== "ok";
      if (calendarUnavailable) {
        console.error(
          `Chat: calendar unavailable (google: ${google}, apple: ${apple}, microsoft: ${microsoft})`
        );
      }

      // "What do I need to do before Thursday's review?" is the question
      // this whole feature exists to answer, so the checklists have to be
      // in context. Their absence is survivable — a chat answer without
      // prep is thinner, not wrong — so a failure here only degrades.
      try {
        prep = await listPrepItems(
          userId,
          events.map((event) => event.key)
        );
      } catch (err) {
        console.error("Chat: prep items unavailable", errorMessage(err));
      }
    } else {
      calendarUnavailable = true;
      console.error(
        "Chat: calendar unavailable",
        errorMessage(eventsResult.reason)
      );
    }

    // Unlike the brief, read mail is kept — a question can just as easily
    // be about something already opened.
    emails = messagesResult.value.map((m) => ({
      id: m.id,
      from: m.from,
      fromEmail: m.fromEmail,
      subject: m.subject,
      snippet: m.snippet.slice(0, SNIPPET_CHARS),
      date: m.date,
      unread: m.unread,
      ...(twoMailboxes ? { mailbox: MAILBOX_LABEL[m.provider ?? "google"] } : {}),
    }));
  } catch (err: unknown) {
    console.error("Chat data fetch failed", errorMessage(err));
    // The orb's version of the same distinction: an expired grant is
    // answered with `reauth_required`, which the chat card already
    // treats as "offer the connect link" rather than a red error.
    const { body, status } = googleFailureResponse(
      err,
      "Failed to load your mail and calendar"
    );
    return NextResponse.json(
      body,
      { status }
    );
  }

  // Narrowed once here rather than asserted at each use: the fetch block
  // above returns early when there's no client, but TypeScript can't see
  // that through a reassignable binding.
  const authorized = client;
  if (!authorized && !mailboxes.length) {
    return NextResponse.json(
      { error: "Google not connected", code: "not_connected" },
      { status: 400 }
    );
  }

  // Claude gets its own try/catch: the context loaded fine, so a generation
  // failure is recoverable and the UI should offer a retry rather than
  // reporting that everything broke.
  try {
    const timeZone = resolveTimezone(profile?.timezone);

    // What Nexus remembers, narrowed by the question itself rather than
    // by the mailbox — "what did I promise Marcus?" should reach the note
    // about Marcus even if he sent nothing this week.
    //
    // Chat reads memory but never writes it. Extraction lives in the
    // brief, which sees the whole day once; a chat turn sees a slice and
    // would learn the same fact from three different angles, three times.
    const remembered = await rememberedWork;

    const systemPrompt = [
      SYSTEM_PROMPT +
        profileToPromptContext(profile) +
        factsToPromptContext(remembered),
      "",
      ...nowLines(timeZone),
      "",
      calendarUnavailable
        ? "Calendar data is unavailable — answer from email alone, and say so if the user asks about their schedule."
        : `${
            calendarTruncated
              ? `This is a PARTIAL list — there are more events in the ` +
                `next ${CALENDAR_DAYS} days than were fetched. If asked ` +
                `about a date and you see nothing, say you can't see ` +
                `that far rather than saying they are free.\n`
              : ""
          }Upcoming events (next ${CALENDAR_DAYS} days):\n${JSON.stringify(
            eventsForModel(events, prep),
            null,
            2
          )}`,
      "",
      // Only when they apply, so a Gmail-only prompt is unchanged.
      ...(mailboxes.length > 1
        ? ["The user has two inboxes, Gmail and Outlook; each email says which (`mailbox`)."]
        : []),
      ...(mailboxesUnavailable.length
        ? [`${mailboxesUnavailable.join(" and ")} mail couldn't be read just now — say so if asked about it.`]
        : []),
      `Recent email:\n${JSON.stringify(emails, null, 2)}`,
    ].join("\n");

    const anthropic = getAnthropicClient();

    // The ids the model was actually shown. Every tool checks against
    // this, so an invented id can't reach Gmail — and a message the user
    // never saw in this conversation can't be acted on.
    const visibleIds = new Set(emails.map((email) => email.id));

    const conversation: Anthropic.MessageParam[] = history.map((m) => ({
      role: m.role,
      content: m.content,
    }));

    const performed: ActionRecord[] = [];
    let content = "";
    // One id for every model call this message makes, so usage counts
    // messages rather than passes.
    const usageTag = {
      userId,
      feature: "chat" as const,
      requestId: crypto.randomUUID(),
    };

    for (let pass = 0; pass <= MAX_TOOL_PASSES; pass += 1) {
      // On the final pass tool use is switched off, which forces an
      // answer instead of another action. Passing them every time meant
      // the budget could only be spent by cutting the model off
      // mid-sentence — after the mailbox had already been changed.
      //
      // The tool definitions stay on the request even then: the
      // conversation already holds tool_use and tool_result blocks, and
      // the API rejects a request that carries those without the tools
      // they refer to.
      const lastPass = pass === MAX_TOOL_PASSES;
      const response = await anthropic.messages.create({
        model: CHAT_MODEL,
        // Covers thinking as well as the reply on Sonnet 5.5.
        max_tokens: 8192,
        output_config: { effort: "low" },
        system: lastPass
          ? systemPrompt +
            " You have used your action budget for this turn. Do not " +
            "attempt anything further — tell the user what you did and " +
            "what is left."
          : systemPrompt,
        tools: CHAT_TOOLS,
        ...(lastPass ? { tool_choice: { type: "none" as const } } : {}),
        messages: conversation,
      });
      trackUsage(usageTag, CHAT_MODEL, response.usage);

      const text = response.content
        .filter((block) => block.type === "text")
        .map((block) => (block.type === "text" ? block.text : ""))
        .join("")
        .trim();
      if (text) content = text;

      const toolUses = response.content.filter(
        (block): block is Anthropic.ToolUseBlock => block.type === "tool_use"
      );
      if (!toolUses.length) break;

      if (lastPass) {
        // Unreachable: tool use was switched off on this pass.
        console.error("[chat] tool use returned with no tools offered");
        break;
      }

      conversation.push({ role: "assistant", content: response.content });

      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const use of toolUses) {
        const outcome = await runChatTool(
          use.name,
          (use.input ?? {}) as Record<string, unknown>,
          { userId, client: authorized, profile, mailboxes },
          visibleIds
        );
        if (outcome.action) performed.push(outcome.action);
        if (outcome.moreActions?.length) performed.push(...outcome.moreActions);
        results.push({
          type: "tool_result",
          tool_use_id: use.id,
          content: outcome.result,
        });
      }

      conversation.push({ role: "user", content: results });
    }

    if (!content) {
      // Only a real failure when nothing happened. If actions were taken,
      // a missing summary is a presentation problem — throwing here would
      // 503 the request and discard the receipts for changes already made
      // to the mailbox.
      if (!performed.length) throw new Error("Claude returned no text content");
      content = performed.map((action) => action.summary).join("\n");
    }

    return NextResponse.json({
      reply: { role: "assistant" as const, content },
      // Surfaced separately from the prose so the UI can offer undo on
      // each one. A model saying "I archived those" is a claim; this is
      // the receipt.
      actions: performed.map((action) => ({
        id: action.id,
        summary: action.summary,
        undoable: action.undo !== "none",
      })),
    });
  } catch (err: unknown) {
    console.error("Chat generation failed", errorMessage(err));
    return NextResponse.json(
      {
        error: "Couldn't answer that just now.",
        code: "chat_unavailable",
      },
      { status: 503 }
    );
  }
}
