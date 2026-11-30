"use client";

import { useEffect, useState } from "react";
import { useUser } from "@clerk/nextjs";
import BriefSection from "./BriefSection";
import ChatSection from "./ChatSection";
import CalendarSection from "./CalendarSection";
import ConnectionBanner from "./ConnectionBanner";

// Home, laid out for someone running a business:
//
//   greeting + one connection banner (only if something needs fixing)
//   the assistant as a single slim "ask anything" bar
//   the morning brief, open, taking the main column
//   today's calendar and reminders in a rail on the right
//
// The inbox lives on its own Email page and the full conversation on the
// Assistant page — Home is the one screen that says what needs you today,
// not three panels competing for the middle. Below lg it stacks: brief
// first, then the calendar.
export default function Board({
  onOpenPage,
}: {
  onOpenPage: (view: "email" | "calendar" | "assistant") => void;
}) {
  return (
    <div className="flex flex-col gap-5 py-6 lg:py-7">
      <Greeting />
      <ConnectionBanner />
      <ChatSection
        variant="compact"
        onExitFocus={() => onOpenPage("assistant")}
        exitLabel="Open chat"
      />

      <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(0,1.65fr)_minmax(320px,1fr)]">
        <div className="min-w-0">
          <BriefSection variant="page" />
        </div>
        <div className="min-w-0 lg:sticky lg:top-6 lg:h-[calc(100vh-3rem)]">
          <CalendarSection onToggleFocus={() => onOpenPage("calendar")} />
        </div>
      </div>
    </div>
  );
}

// "Good morning, Aidan" plus the date. Computed after mount so the
// server's clock and timezone never leak into the greeting.
function Greeting() {
  const { user } = useUser();
  const [now, setNow] = useState<Date | null>(null);

  useEffect(() => {
    setNow(new Date());
  }, []);

  const hour = now?.getHours() ?? 12;
  const part = hour < 12 ? "morning" : hour < 18 ? "afternoon" : "evening";
  const name = user?.firstName;

  return (
    <div className="flex shrink-0 flex-wrap items-end justify-between gap-x-6 gap-y-1">
      <div className="min-w-0">
        <h1 className="text-[26px] font-semibold leading-tight tracking-tight text-ink sm:text-[28px]">
          {now ? `Good ${part}${name ? `, ${name}` : ""}` : " "}
        </h1>
        <p className="mt-1 text-[15px] text-ink-muted">
          Here&apos;s what needs you today.
        </p>
      </div>
      {now && (
        <p className="text-[15px] font-medium text-ink-ghost">
          {now.toLocaleDateString(undefined, {
            weekday: "long",
            month: "long",
            day: "numeric",
          })}
        </p>
      )}
    </div>
  );
}
