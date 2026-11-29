"use client";

import { useEffect, useState } from "react";

// One place that says when a connection needs attention, instead of every
// card failing separately with its own reconnect link.
//
// Google: asks the status route to actually try the grant (?check=1), so
// an expired refresh token shows up here the moment Home loads. Reconnect
// is one click — it goes straight to Google's consent screen and lands
// back on the dashboard.
//
// Apple: only reported when it's missing entirely or has been rejected;
// a slow iCloud is retried on the next load and never shown as a
// credentials problem.
type State =
  | { kind: "loading" }
  | { kind: "ok" }
  | { kind: "google_missing" }
  | { kind: "google_expired" };

export default function ConnectionBanner() {
  const [state, setState] = useState<State>({ kind: "loading" });

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/google/status?check=1", { cache: "no-store" });
        if (!res.ok) throw new Error(String(res.status));
        const body = (await res.json()) as { connected?: boolean; healthy?: boolean | null };
        if (cancelled) return;
        if (!body.connected) setState({ kind: "google_missing" });
        else if (body.healthy === false) setState({ kind: "google_expired" });
        else setState({ kind: "ok" });
      } catch {
        // Can't tell — say nothing rather than raise a false alarm.
        if (!cancelled) setState({ kind: "ok" });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  if (state.kind === "loading" || state.kind === "ok") return null;

  const expired = state.kind === "google_expired";
  return (
    <div
      role="status"
      className="flex flex-col gap-3 rounded-panel border border-amber-200 bg-amber-50 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
    >
      <div className="min-w-0">
        <p className="text-[14px] font-semibold text-amber-900">
          {expired ? "Your Google connection expired" : "Connect your Gmail and Google Calendar"}
        </p>
        <p className="text-[13px] text-amber-800">
          {expired
            ? "One click to reconnect. Your brief, inbox and calendar come back right after."
            : "Nexus needs access to your mail and calendar to build your brief."}
        </p>
      </div>
      <a href="/api/google/connect" className="nx-btn-primary nx-btn-sm shrink-0 self-start sm:self-auto">
        {expired ? "Reconnect Google" : "Connect Google"}
      </a>
    </div>
  );
}
