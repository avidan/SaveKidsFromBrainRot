// Pure week/weekend schedule math, shared by the backend (authoritative mode
// for criteria + verdict-cache keying) and the extension (which recomputes the
// mode on-device so the daily time cap can't be driven by a stale cached
// policy — a laptop that last synced on the weekend must not keep enforcing the
// weekend cap into the week). One implementation so the two never diverge.

import type { CriteriaMode, Settings } from './types';

const DAY_INDEX: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export function parseHHMM(time: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(time ?? '');
  if (!m) return 0;
  return Math.min(23, Number(m[1])) * 60 + Math.min(59, Number(m[2]));
}

/** Minutes since the week started (Sunday 00:00) in the given timezone. */
export function weekMinutesIn(timezone: string, at: number): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(at));
  let day = 0;
  let hour = 0;
  let minute = 0;
  for (const p of parts) {
    if (p.type === 'weekday') day = DAY_INDEX[p.value] ?? 0;
    if (p.type === 'hour') hour = Number(p.value);
    if (p.type === 'minute') minute = Number(p.value);
  }
  return day * 24 * 60 + hour * 60 + minute;
}

/** Which criteria/limit mode is in force now, evaluated in the family timezone. */
export function activeMode(settings: Settings, at: number = Date.now()): CriteriaMode {
  const s = settings.schedule;
  if (!s?.enabled) return 'week';
  let nowW: number;
  try {
    nowW = weekMinutesIn(s.timezone, at);
  } catch {
    return 'week'; // invalid timezone — fail to the stricter default
  }
  const start = (s.weekendStartDay % 7) * 24 * 60 + parseHHMM(s.weekendStartTime);
  const end = (s.weekendEndDay % 7) * 24 * 60 + parseHHMM(s.weekendEndTime);
  if (start === end) return 'week';
  const inWindow =
    start < end ? nowW >= start && nowW < end : nowW >= start || nowW < end; // window wraps the week
  return inWindow ? 'weekend' : 'week';
}

/**
 * Today's calendar date (YYYY-MM-DD) in the given timezone — the day the screen-
 * time counter and the "more time" bonus belong to. Invalid timezone → UTC.
 */
export function localDate(timezone: string, at: number = Date.now()): string {
  try {
    // en-CA formats as YYYY-MM-DD directly.
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(at);
  } catch {
    return new Date(at).toISOString().slice(0, 10);
  }
}
