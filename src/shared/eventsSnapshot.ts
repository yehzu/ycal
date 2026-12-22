// The last events and calendars every account was seen to have — what the
// calendar shows while Google can't be reached. Pure; src/main/calendar.ts
// feeds it and keeps it in <userData>/events-cache.json.
//
// Kept per calendar, and a fetch replaces only the time range it asked for:
// the window reads eight months, the menu bar 36 hours and `ycal watch` two
// weeks, and the smallest of them used to overwrite the one copy there was.
import type { CalendarEvent, CalendarSummary, GoogleColors } from './types';

/** A time range read in full from one calendar, and when. Epoch ms, [min, max). */
interface Span { min: number; max: number; at: number }

interface CalendarCopy {
  accountId: string;
  calendarId: string;
  spans: Span[];
  events: CalendarEvent[];
}

export interface EventsSnapshot {
  version: 2;
  /** Account id → its calendars, from the last time they could be listed. */
  lists: Record<string, CalendarSummary[]>;
  cals: Record<string, CalendarCopy>;
  colors: GoogleColors | null;
}

const DAY = 24 * 60 * 60 * 1000;
const MAX_SPANS = 12;
// What the file keeps around today. The window reaches 5 months ahead.
const KEEP_PAST = 400 * DAY;
const KEEP_AHEAD = 400 * DAY;

const keyOf = (accountId: string, calendarId: string): string => `${accountId}|${calendarId}`;

export const emptySnapshot = (): EventsSnapshot => ({ version: 2, lists: {}, cals: {}, colors: null });

/** Same rule as Google's timeMin / timeMax: ends after min, starts before max. */
function inRange(e: CalendarEvent, min: number, max: number): boolean {
  const start = Date.parse(e.start);
  const end = Date.parse(e.end);
  return start < max && (end > min || start >= min);
}

/** Reads the file's content; anything unusable is an empty snapshot. */
export function parseSnapshot(raw: string): EventsSnapshot {
  const out = emptySnapshot();
  let x: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  try { x = JSON.parse(raw); } catch { return out; }
  if (!x || typeof x !== 'object') return out;
  if (x.version === 2) {
    for (const [id, list] of Object.entries(x.lists ?? {})) if (Array.isArray(list)) out.lists[id] = list;
    for (const c of Object.values((x.cals ?? {}) as Record<string, CalendarCopy>)) {
      if (!c || !c.accountId || !c.calendarId || !Array.isArray(c.events) || !Array.isArray(c.spans)) continue;
      out.cals[keyOf(c.accountId, c.calendarId)] = c;
    }
    if (x.colors?.event && x.colors?.calendar) out.colors = x.colors;
    return out;
  }
  // Up to 0.8.75: one range over all calendars.
  if (Array.isArray(x.events)) {
    const span = { min: Date.parse(x.timeMin), max: Date.parse(x.timeMax), at: Number(x.cachedAt) };
    if (!Object.values(span).every(Number.isFinite)) return out;
    for (const e of x.events as CalendarEvent[]) {
      const c = (out.cals[keyOf(e.accountId, e.calendarId)] ??= {
        accountId: e.accountId, calendarId: e.calendarId, spans: [span], events: [],
      });
      c.events.push(e);
    }
  }
  return out;
}

/** The file's content: the snapshot without what lies far from today. */
export function serializeSnapshot(s: EventsSnapshot, now: number): string {
  const min = now - KEEP_PAST;
  const max = now + KEEP_AHEAD;
  const cals: EventsSnapshot['cals'] = {};
  for (const [k, c] of Object.entries(s.cals)) {
    cals[k] = {
      ...c,
      spans: c.spans.filter((x) => x.min < max && x.max > min),
      events: c.events.filter((e) => inRange(e, min, max)),
    };
  }
  return JSON.stringify({ ...s, cals });
}

/** Comparable whatever order the rows came in: overlapping ranges shuffle what is kept. */
const inOrder = (events: readonly CalendarEvent[]): string =>
  JSON.stringify([...events].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)));

/** One calendar was read in full for [min, max). True when its events differ from what was kept. */
export function putEvents(
  s: EventsSnapshot, accountId: string, calendarId: string,
  min: number, max: number, events: CalendarEvent[], now: number,
): boolean {
  const c = (s.cals[keyOf(accountId, calendarId)] ??= { accountId, calendarId, spans: [], events: [] });
  // By id too: an event moved in from outside the range is still in its old place.
  const ids = new Set(events.map((e) => e.id));
  const replaced = c.events.filter((e) => ids.has(e.id) || inRange(e, min, max));
  const gone = new Set(replaced);
  const changed = inOrder(replaced) !== inOrder(events);
  c.events = [...c.events.filter((e) => !gone.has(e)), ...events];
  c.spans = [...c.spans.filter((x) => x.min < min || x.max > max), { min, max, at: now }].slice(-MAX_SPANS);
  return changed;
}

/** An account's calendars were listed; one that is no longer there takes its events along. */
export function putCalendars(s: EventsSnapshot, accountId: string, list: CalendarSummary[]): boolean {
  const changed = JSON.stringify(s.lists[accountId]) !== JSON.stringify(list);
  s.lists[accountId] = list;
  const ids = new Set(list.map((c) => c.id));
  for (const [k, c] of Object.entries(s.cals)) {
    if (c.accountId === accountId && !ids.has(c.calendarId)) delete s.cals[k];
  }
  return changed;
}

export function forgetAccount(s: EventsSnapshot, accountId: string): void {
  delete s.lists[accountId];
  for (const [k, c] of Object.entries(s.cals)) if (c.accountId === accountId) delete s.cals[k];
}

/** What is kept of one calendar in [min, max), and how old the oldest part of it is (null = never read). */
export function keptEvents(
  s: EventsSnapshot, accountId: string, calendarId: string, min: number, max: number,
): { events: CalendarEvent[]; syncedAt: number | null } {
  const c = s.cals[keyOf(accountId, calendarId)];
  if (!c) return { events: [], syncedAt: null };
  const at = c.spans.filter((x) => x.min < max && x.max > min).map((x) => x.at);
  return { events: c.events.filter((e) => inRange(e, min, max)), syncedAt: at.length ? Math.min(...at) : null };
}
