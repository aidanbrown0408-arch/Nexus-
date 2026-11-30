"use client";

import { useEffect, useRef } from "react";

// "Something on the calendar just changed" — said by whichever panel
// changed it, heard by the calendar panel.
//
// Panels don't share state, so a prep list built from the brief, or an
// event the assistant created, used to reach the calendar panel only on
// its next five-minute poll or when the tab regained focus. Now the
// change is announced and the panel refetches straight away. (The
// server already clears its own cache on every write — see logAction —
// so the refetch sees the change.)

const CALENDAR_CHANGED = "nexus:calendar-changed";

export function announceCalendarChange(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(CALENDAR_CHANGED));
}

export function useCalendarChanges(onChange: () => void): void {
  // The latest callback, without re-subscribing every render.
  const latest = useRef(onChange);
  useEffect(() => {
    latest.current = onChange;
  }, [onChange]);

  useEffect(() => {
    const handler = () => latest.current();
    window.addEventListener(CALENDAR_CHANGED, handler);
    return () => window.removeEventListener(CALENDAR_CHANGED, handler);
  }, []);
}
