"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { dropSnapshot, readSnapshot, writeSnapshot } from "@/lib/client-snapshot";
import { briefToSpeech } from "@/lib/brief-speech";
import { useSpeaker } from "./useSpeech";
import { BriefItemActions, ReplyAction } from "./BriefActions";

type Priority = {
  title: string;
  reason: string;
  source: "email" | "calendar" | "both";
  sourceId?: string;
  // Present only when the server verified sourceId (lib/brief-links.ts);
  // it's what decides which buttons the item gets.
  sourceKind?: "email" | "event";
};

// No editorial line here on purpose — see the comment on NewsHighlight in
// app/api/brief/route.ts. Title, source, and URL are all real data
// straight from the fetched article; nothing about this item is written
// by a model.
type NewsHighlight = {
  title: string;
  source: string;
  url: string;
  category: "financial" | "industry" | "us" | "world";
};

type WaitingItem = { who: string; about: string; since: string; sourceId: string };
type MoneyItem = {
  what: string;
  direction: "in" | "out" | "issue";
  amount?: string;
  sourceId: string;
};
type PromiseItem = {
  what: string;
  due?: string;
  sourceId: string;
  sourceKind?: "email" | "event";
};

type Brief = {
  greeting: string;
  headline: string;
  priorities: Priority[];
  waitingOnYou?: WaitingItem[];
  moneyMoves?: MoneyItem[];
  promises?: PromiseItem[];
  scheduleNote: string;
  calendarUnavailable?: boolean;
  mailUnavailable?: boolean;
  mailboxesUnavailable?: string[];
  newsHighlights?: NewsHighlight[];
  situation?: string;
  newsUnavailable?: "fetch_failed";
  marketsUnavailable?: "not_configured" | "fetch_failed";
  markets?: MarketSnapshot;
};

type Quote = {
  symbol: string;
  label: string;
  price: number;
  change: number;
  changePercent: number;
};

type MarketSnapshot = {
  quotes: Quote[];
  fetchedAt: string;
};

const NEWS_CATEGORY_LABEL: Record<NewsHighlight["category"], string> = {
  financial: "Markets",
  industry: "Industry",
  us: "U.S.",
  world: "World",
};

// Direction is carried by the arrow and the sign, not by the color alone.
// Red and green are the two hues a colorblind reader is least likely to
// separate, and this is a row made entirely of red and green numbers —
// so the glyph does the work and the color reinforces it.
function QuoteTile({ quote }: { quote: Quote }) {
  const down = quote.changePercent < 0;
  const flat = quote.changePercent === 0;
  const arrow = flat ? "–" : down ? "▼" : "▲";
  const tone = flat
    ? "text-neutral-500"
    : down
      ? "text-rose-700"
      : "text-emerald-700";

  // Bitcoin is five digits and the ETFs are three; whole dollars keeps
  // the row from turning into a column of decimals nobody reads.
  const price =
    quote.price >= 1000
      ? Math.round(quote.price).toLocaleString("en-US")
      : quote.price.toFixed(2);

  return (
    <div className="min-w-[104px]">
      <p className="nx-label">
        {quote.label}
      </p>
      <p className="mt-0.5 text-sm font-medium tabular-nums text-neutral-800">
        ${price}
      </p>
      <p className={`text-xs font-medium tabular-nums ${tone}`}>
        {arrow} {quote.changePercent > 0 ? "+" : ""}
        {quote.changePercent.toFixed(2)}%
      </p>
    </div>
  );
}

// Only shown once the numbers are old enough for it to matter. A
// timestamp on live prices is noise; a timestamp on prices from three
// hours ago is the whole story.
function snapshotAge(fetchedAt: string): string | null {
  const at = new Date(fetchedAt);
  if (Number.isNaN(at.getTime())) return null;
  const minutes = Math.floor((Date.now() - at.getTime()) / 60000);
  if (minutes < 20) return null;
  if (minutes < 120) return `as of ${minutes} minutes ago`;
  // Past a day, a bare clock time reads as today — "as of 4:31 PM" for
  // prices from yesterday afternoon is worse than no label at all.
  if (minutes < 24 * 60) {
    return `as of ${at.toLocaleTimeString("en-US", {
      hour: "numeric",
      minute: "2-digit",
    })}`;
  }
  return `as of ${at.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
  })}`;
}

const BRIEF_SNAPSHOT = "brief";

type Status =
  | { kind: "loading" }
  | { kind: "disconnected" }
  // Google was connected and no longer is — a reconnect, not a retry.
  | { kind: "expired" }
  | { kind: "error"; message: string }
  | { kind: "ready"; brief: Brief };

const SOURCE_LABEL: Record<Priority["source"], string> = {
  email: "Email",
  calendar: "Calendar",
  both: "Email + Calendar",
};

// "Written 7:04 AM" while it's today's; a date once it isn't, so a brief
// left open overnight can't read as this morning's.
function formatGeneratedAt(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  const sameDay = at.toDateString() === new Date().toDateString();
  return sameDay
    ? at.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })
    : at.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

export default function BriefSection({
  variant = "bar",
  onOpenChange,
}: {
  // Lets the Home board rearrange itself when the brief opens (it keeps
  // a slim assistant bar above it so you can still talk).
  onOpenChange?: (open: boolean) => void;
  // "bar" is the quiet strip under the assistant on the board. "page" is
  // the Morning Brief tab, where the brief is the only thing on screen —
  // so it opens already open, and the disclosure button goes away: there
  // is nothing to collapse it back to.
  variant?: "bar" | "page";
} = {}) {
  const page = variant === "page";
  // Coming back to a page that showed the brief a moment ago starts from
  // that brief rather than a spinner; the fetch below still runs.
  const [snapshot] = useState(() =>
    readSnapshot<{ brief: Brief; generatedAt: string | null }>(BRIEF_SNAPSHOT)
  );
  const [status, setStatus] = useState<Status>(() =>
    snapshot ? { kind: "ready", brief: snapshot.brief } : { kind: "loading" }
  );
  const [refreshing, setRefreshing] = useState(false);
  // Collapsed by default: the canvas gives the brief one quiet bar under
  // the assistant, and only opens it when asked, so the orb keeps the
  // middle of the screen.
  const [open, setOpen] = useState(page);
  useEffect(() => {
    onOpenChange?.(open);
  }, [open, onOpenChange]);
  const [generatedAt, setGeneratedAt] = useState<string | null>(
    () => snapshot?.generatedAt ?? null
  );

  useEffect(() => {
    if (status.kind === "ready") {
      writeSnapshot(BRIEF_SNAPSHOT, { brief: status.brief, generatedAt });
    } else if (status.kind !== "loading" && status.kind !== "error") {
      dropSnapshot(BRIEF_SNAPSHOT);
    }
  }, [status, generatedAt]);

  // Listening to the brief rather than reading it.
  //
  // The spoken version is assembled from the same object on screen (see
  // lib/brief-speech.ts), so there is nothing to fetch and nothing that
  // can disagree with the card. `prime` runs inside the click because
  // iOS only grants audio the permission to play during a gesture.
  const { speak, cancel: cancelSpeech, speaking, supported: canSpeak, prime } =
    useSpeaker();

  const toggleListen = useCallback(() => {
    if (speaking) {
      cancelSpeech();
      return;
    }
    if (status.kind !== "ready") return;
    prime();
    speak(briefToSpeech(status.brief));
  }, [speaking, status, prime, speak, cancelSpeech]);

  // A brief left talking to an empty room. Collapsing the panel or
  // leaving the page stops it — speechSynthesis and the audio element
  // both outlive the component otherwise.
  useEffect(() => cancelSpeech, [cancelSpeech]);
  useEffect(() => {
    if (!open) cancelSpeech();
  }, [open, cancelSpeech]);

  // `regenerate` is the difference between "show me the brief" and "spend
  // a model call on a new one". The first is what a page load does; the
  // second only ever happens because the user asked.
  const [rewriteError, setRewriteError] = useState<string | null>(null);
  const hasBriefRef = useRef(Boolean(snapshot));

  const fetchBrief = useCallback(async (regenerate = false) => {
    setRefreshing(true);
    setRewriteError(null);
    try {
      // The browser's zone is sent so a user who skipped the timezone
      // question still gets a brief keyed to their day rather than the
      // server's. The profile's answer wins where there is one.
      const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const params = new URLSearchParams();
      if (regenerate) params.set("refresh", "1");
      if (zone) params.set("tz", zone);

      const res = await fetch(`/api/brief?${params.toString()}`, {
        cache: "no-store",
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        if (body?.code === "not_connected") {
          hasBriefRef.current = false;
          setGeneratedAt(null);
          setStatus({ kind: "disconnected" });
          return;
        }
        if (body?.code === "reauth_required") {
          hasBriefRef.current = false;
          setGeneratedAt(null);
          setStatus({ kind: "expired" });
          return;
        }
        throw new Error(body?.error ?? "Failed to load your brief");
      }
      const body = (await res.json()) as {
        brief: Brief;
        generatedAt?: string;
      };
      setGeneratedAt(body.generatedAt ?? null);
      hasBriefRef.current = true;
      setStatus({ kind: "ready", brief: body.brief });
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Failed to load your brief";
      // A rewrite that fails must not take the brief already on screen
      // with it. The old one is still true, still stored, and still
      // better than red text where a brief used to be.
      // Decided from a ref rather than inside a setStatus updater:
      // updaters must be pure (React runs them twice in dev), and calling
      // other setters from inside one is a side effect.
      if (hasBriefRef.current) {
        setRewriteError(message);
      } else {
        setGeneratedAt(null);
        setStatus({ kind: "error", message });
      }
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    // No argument: a page load reads the stored brief. React's
    // development double-render therefore costs two Supabase reads
    // rather than two model calls.
    fetchBrief();
  }, [fetchBrief]);

  const connectHref = "/api/google/connect";

  return (
    <section
      className={
        (page
          ? "h-full w-full min-h-0 overflow-y-auto rounded-panel border border-line bg-white shadow-raised "
          : `w-full ${open ? "min-h-0 flex-1" : "shrink-0"} overflow-y-auto rounded-panel border border-line bg-white shadow-raised transition-colors `) +
        (open ? (page ? "p-6 lg:p-8" : "p-5") : "p-3.5 hover:border-accent-200")
      }
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        hidden={page}
        className="group flex w-full items-center gap-3.5 text-left text-ink"
      >
        <span
          aria-hidden
          className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-gradient-to-br from-amber-100 to-orange-100 text-orange-600"
        >
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
            <circle cx="12" cy="12" r="4" />
            <path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M5.6 18.4 7 17M17 7l1.4-1.4" />
          </svg>
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
        <span className="text-[15px] font-semibold tracking-tight">
          {open ? "Hide morning brief" : "Your morning brief"}
        </span>
        <span className="min-w-0 truncate text-[13px] text-ink-ghost">
          {status.kind === "ready"
            ? "What needs you today"
            : status.kind === "loading"
              ? "Loading…"
              : status.kind === "disconnected"
                ? "Not connected"
                : status.kind === "expired"
                  ? "Reconnect Google"
                  : "Unavailable"}
          {generatedAt ? ` · ${formatGeneratedAt(generatedAt)}` : ""}
        </span>
        </span>
        <span
          aria-hidden
          className={`grid h-8 w-8 shrink-0 place-items-center rounded-lg text-ink-ghost transition-all group-hover:bg-surface-muted group-hover:text-ink ${open ? "rotate-180" : ""}`}
        >
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
            <path d="m6 9 6 6 6-6" />
          </svg>
        </span>
      </button>

      {open && (
      <>
      <header
        className={`flex flex-wrap items-center justify-between gap-3 ${
          page ? "" : "mt-5"
        }`}
      >
        <p className="nx-label-lg">Today at a glance</p>
        <div className="flex items-center gap-2">
          {status.kind === "ready" && canSpeak && (
            <button
              type="button"
              onClick={toggleListen}
              aria-pressed={speaking}
              title="Reads the whole brief aloud — priorities, schedule, markets and headlines"
              className="rounded-lg border border-line px-4 py-1.5 text-sm font-medium text-neutral-700 transition-colors hover:bg-surface-soft"
            >
              {speaking ? "Stop" : "Listen"}
            </button>
          )}
          {status.kind === "ready" && (
            <button
              type="button"
              onClick={() => fetchBrief(true)}
              disabled={refreshing}
              title="Writes a new brief from your current mail, calendar and markets"
              className="rounded-lg border border-line px-4 py-1.5 text-sm font-medium text-neutral-700 transition-colors hover:bg-surface-soft disabled:cursor-not-allowed disabled:opacity-60"
            >
              {refreshing ? "Rewriting…" : "Rewrite"}
            </button>
          )}
          {(status.kind === "disconnected" || status.kind === "expired") && (
            <a
              href={connectHref}
              className="rounded-lg bg-indigo-600 px-4 py-1.5 text-sm font-medium text-white transition-colors hover:bg-indigo-700"
            >
              {status.kind === "expired" ? "Reconnect Google" : "Connect Google"}
            </a>
          )}
          {status.kind === "error" && (
            <button
              type="button"
              onClick={() => fetchBrief(true)}
              disabled={refreshing}
              className="rounded-lg border border-line px-4 py-1.5 text-sm font-medium text-neutral-700 transition-colors hover:bg-surface-soft disabled:cursor-not-allowed disabled:opacity-60"
            >
              {refreshing ? "Retrying…" : "Retry"}
            </button>
          )}
        </div>
      </header>

      <div className="mt-4">
        {status.kind === "loading" && <BriefSkeleton />}

        {status.kind === "error" && (
          <p className="rounded-xl bg-red-50 px-3 py-2 text-sm text-red-800">
            {status.message}
          </p>
        )}

        {status.kind === "expired" && (
          <p className="rounded-xl bg-amber-50 px-3 py-2 text-sm text-amber-800">
            Your Google connection expired, so there was nothing to build
            this morning&apos;s brief from. Reconnect and it&apos;ll write
            itself again on the next load.
          </p>
        )}

        {status.kind === "disconnected" && (
          <p className="text-sm text-neutral-500">
            Connect your Google account and your brief will appear here each
            morning.
          </p>
        )}

        {status.kind === "ready" && (
          <>
            <p className="text-[15px] font-semibold tracking-tight text-ink">
              {status.brief.greeting}
            </p>
            <p className="mt-1.5 text-sm leading-relaxed text-neutral-700">
              {status.brief.headline}
            </p>

            {status.brief.calendarUnavailable && (
              <p className="mt-3 rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-800">
                Based on your email only — your calendar wasn&apos;t available
                this morning.
              </p>
            )}

            {!status.brief.mailUnavailable && status.brief.mailboxesUnavailable?.length ? (
              <p className="mt-3 rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-800">
                {status.brief.mailboxesUnavailable.join(" and ")} mail wasn&apos;t available
                this morning, so this brief covers your other inbox only.
              </p>
            ) : null}
            {status.brief.mailUnavailable && (
              <p className="mt-3 rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-800">
                Based on your calendar only — your mail wasn&apos;t available
                this morning. Try reconnecting Google in Settings.
              </p>
            )}

            {status.brief.priorities.length > 0 && (
              <ul className="mt-4 divide-y divide-line-soft border-t border-line-soft">
                {status.brief.priorities.map((priority, i) => (
                  <li key={priority.sourceId ?? i} className="py-3">
                    <div className="flex items-start gap-3">
                      <span
                        aria-hidden
                        className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-indigo-500"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-baseline justify-between gap-3">
                          <p className="text-sm font-medium text-neutral-900">
                            {priority.title}
                          </p>
                          <span className="shrink-0 text-xs text-neutral-400">
                            {SOURCE_LABEL[priority.source]}
                          </span>
                        </div>
                        <p className="mt-0.5 text-sm leading-relaxed text-neutral-600">
                          {priority.reason}
                        </p>
                        <BriefItemActions item={priority} />
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            )}

            <FounderSections brief={status.brief} />

            {status.brief.scheduleNote && (
              <p className="mt-4 border-t border-line-soft pt-3 text-xs text-neutral-500">
                {status.brief.scheduleNote}
              </p>
            )}

            {/* Only ever shown to someone who asked for these, so each
                can be specific about what to do rather than hedging.
                Silence was the original bug: a ticked box and no section
                looks exactly like a setting that didn't save. */}
            {rewriteError && (
              <p className="mt-3 rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-800">
                Couldn&apos;t rewrite the brief just now — {rewriteError}. This
                is the one from earlier.
              </p>
            )}

            {status.brief.marketsUnavailable === "not_configured" && (
              <p className="mt-3 rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-800">
                Market prices need a data key — set{" "}
                <code className="font-mono">TWELVE_DATA_API_KEY</code> in your
                environment and restart. Headlines below are unaffected.
              </p>
            )}

            {status.brief.marketsUnavailable === "fetch_failed" && (
              <p className="mt-3 rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-800">
                Couldn&apos;t reach the market data source. The rest of your
                brief is unaffected.
              </p>
            )}

            {status.brief.newsUnavailable === "fetch_failed" && (
              <p className="mt-3 rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-800">
                Couldn&apos;t reach the news feeds this morning. The rest of
                your brief is unaffected.
              </p>
            )}

            {status.brief.markets && status.brief.markets.quotes.length > 0 && (
              <div className="mt-4 border-t border-line-soft pt-3">
                <div className="flex items-baseline justify-between gap-2">
                  <p className="nx-label">
                    Markets
                  </p>
                  {(() => {
                    // Read the clock once. Called twice, the two calls
                    // could straddle the 20- or 120-minute boundary and
                    // disagree about what they're rendering.
                    const age = snapshotAge(status.brief.markets.fetchedAt);
                    return age ? (
                      <p className="text-[11px] text-neutral-400">{age}</p>
                    ) : null;
                  })()}
                </div>
                {/* Numbers straight from the source — these never pass
                    through the model, so nothing here can be misstated. */}
                <div className="mt-2 flex flex-wrap gap-x-6 gap-y-3">
                  {status.brief.markets.quotes.map((quote) => (
                    <QuoteTile key={quote.symbol} quote={quote} />
                  ))}
                </div>
              </div>
            )}

            {status.brief.situation && (
              <div className="mt-4 border-t border-line-soft pt-3">
                <p className="nx-label">
                  What&apos;s going on
                </p>
                {/* Split on blank lines so the markets paragraph and the
                    world paragraph read as two, which is how they were
                    asked for. A single-paragraph answer still renders
                    correctly as one. */}
                <div className="mt-2 space-y-2">
                  {status.brief.situation
                    .split(/\n\s*\n/)
                    .map((paragraph) => paragraph.trim())
                    .filter(Boolean)
                    .map((paragraph, i) => (
                      <p
                        key={i}
                        className="text-sm leading-relaxed text-neutral-600"
                      >
                        {paragraph}
                      </p>
                    ))}
                </div>
              </div>
            )}

            {status.brief.newsHighlights && status.brief.newsHighlights.length > 0 && (
              <div className="mt-4 border-t border-line-soft pt-3">
                <p className="nx-label">
                  Headlines
                </p>
                <ul className="mt-2 space-y-2">
                  {status.brief.newsHighlights.map((item) => (
                    <li key={item.url} className="flex items-baseline gap-2">
                      <a
                        href={item.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-sm font-medium text-neutral-700 hover:text-indigo-700 hover:underline"
                      >
                        {item.title}
                      </a>
                      <span className="shrink-0 text-xs text-neutral-400">
                        {NEWS_CATEGORY_LABEL[item.category]}, {item.source}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}
      </div>
      </>
      )}
    </section>
  );
}

// How long someone has been waiting, in the words a person would use.
function waitedFor(since: string): string {
  const t = new Date(since).getTime();
  if (Number.isNaN(t)) return "";
  const hours = Math.floor((Date.now() - t) / 3_600_000);
  if (hours < 1) return "just now";
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return days === 1 ? "1 day" : `${days} days`;
}

const MONEY_STYLE: Record<MoneyItem["direction"], { label: string; cls: string }> = {
  in: { label: "In", cls: "bg-emerald-50 text-emerald-700" },
  out: { label: "Owed", cls: "bg-neutral-100 text-neutral-700" },
  issue: { label: "Issue", cls: "bg-amber-50 text-amber-800" },
};

// The three founder lists: who is waiting on you, money moving through
// the inbox, and what you said you'd do. Each renders only when it has
// something in it — an empty heading is noise.
function FounderSections({ brief }: { brief: Brief }) {
  const waiting = brief.waitingOnYou ?? [];
  const money = brief.moneyMoves ?? [];
  const promises = brief.promises ?? [];
  if (!waiting.length && !money.length && !promises.length) return null;

  return (
    <div className="mt-5 grid gap-4 sm:grid-cols-3">
      {waiting.length > 0 && (
        <div className="rounded-xl border border-line-soft p-3">
          <p className="nx-label">Waiting on you</p>
          <ul className="mt-2 space-y-2.5">
            {waiting.map((item) => (
              <li key={item.sourceId}>
                <div className="flex items-baseline justify-between gap-2">
                  <p className="truncate text-sm font-medium text-neutral-900">
                    {item.who}
                  </p>
                  {item.since && (
                    <span className="shrink-0 text-xs text-neutral-400">
                      {waitedFor(item.since)}
                    </span>
                  )}
                </div>
                <p className="text-[13px] leading-snug text-neutral-600">{item.about}</p>
                <ReplyAction messageId={item.sourceId} />
              </li>
            ))}
          </ul>
        </div>
      )}

      {money.length > 0 && (
        <div className="rounded-xl border border-line-soft p-3">
          <p className="nx-label">Money moving</p>
          <ul className="mt-2 space-y-2.5">
            {money.map((item) => (
              <li key={item.sourceId} className="flex items-start gap-2">
                <span
                  className={`mt-0.5 shrink-0 rounded-md px-1.5 py-0.5 text-[11px] font-medium ${MONEY_STYLE[item.direction].cls}`}
                >
                  {MONEY_STYLE[item.direction].label}
                </span>
                <div className="min-w-0">
                  <p className="text-[13px] leading-snug text-neutral-800">{item.what}</p>
                  {item.amount && (
                    <p className="text-sm font-semibold tabular-nums text-neutral-900">
                      {item.amount}
                    </p>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      {promises.length > 0 && (
        <div className="rounded-xl border border-line-soft p-3">
          <p className="nx-label">You said you&apos;d</p>
          <ul className="mt-2 space-y-2.5">
            {promises.map((item, i) => (
              <li key={`${item.sourceId}-${i}`}>
                <p className="text-[13px] leading-snug text-neutral-800">{item.what}</p>
                {item.due && <p className="text-xs text-neutral-400">Due {item.due}</p>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function BriefSkeleton() {
  return (
    <div>
      <div className="h-4 w-2/5 animate-pulse rounded bg-surface-sunken" />
      <div className="mt-2 space-y-2">
        <div className="h-3 w-full animate-pulse rounded bg-surface-sunken" />
        <div className="h-3 w-4/5 animate-pulse rounded bg-surface-sunken" />
      </div>
      <ul className="mt-4 divide-y divide-line-soft border-t border-line-soft">
        {Array.from({ length: 3 }).map((_, i) => (
          <li key={i} className="py-3">
            <div className="flex items-start gap-3">
              <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-neutral-200" />
              <div className="min-w-0 flex-1 space-y-2">
                <div className="h-3 w-1/2 animate-pulse rounded bg-surface-sunken" />
                <div className="h-3 w-3/4 animate-pulse rounded bg-surface-sunken" />
              </div>
            </div>
          </li>
        ))}
      </ul>
      <div className="mt-4 h-3 w-1/3 animate-pulse rounded bg-surface-sunken" />
    </div>
  );
}
