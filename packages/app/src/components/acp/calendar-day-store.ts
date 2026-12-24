import { useSyncExternalStore } from 'react';
import { subscribeToReturn } from '@/lib/return-refresh';
import { sameCalendarDay } from '@/lib/time';

let calendarDayNow = Date.now();
let midnightTimer: ReturnType<typeof setTimeout> | undefined;
// precedent #project-scope-as-one-unit app-wide: the calendar day comes from the clock, not from brain data.
let stopReturnChecks: (() => void) | null = null;
const dayListeners = new Set<() => void>();

function msUntilNextLocalMidnight(from: number): number {
  const next = new Date(from);
  next.setHours(24, 0, 0, 0);
  return Math.max(next.getTime() - from, 1_000);
}

function armMidnightTimer(): void {
  clearTimeout(midnightTimer);
  midnightTimer = setTimeout(checkCalendarDay, msUntilNextLocalMidnight(Date.now()));
}

function checkCalendarDay(): void {
  armMidnightTimer();
  for (const listener of dayListeners) listener();
}

function subscribeCalendarDay(listener: () => void): () => void {
  dayListeners.add(listener);
  if (stopReturnChecks === null) {
    calendarDayNow = Date.now();
    armMidnightTimer();
    stopReturnChecks = subscribeToReturn(checkCalendarDay);
  }
  return () => {
    dayListeners.delete(listener);
    if (dayListeners.size > 0 || stopReturnChecks === null) return;
    clearTimeout(midnightTimer);
    stopReturnChecks();
    stopReturnChecks = null;
  };
}

function getCalendarDayNow(): number {
  const now = Date.now();
  if (!sameCalendarDay(calendarDayNow, now)) calendarDayNow = now;
  return calendarDayNow;
}

export function useCalendarDayNow(): number {
  return useSyncExternalStore(subscribeCalendarDay, getCalendarDayNow, getCalendarDayNow);
}
