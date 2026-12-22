// The last events and calendars every account was seen to have — what the
// calendar shows while Google can't be reached. Pure; src/main/calendar.ts
// feeds it and keeps it in <userData>/events-cache.json.
//
// Kept per calendar, and a fetch replaces only the time range it asked for:
// the window reads eight months, the menu bar 36 hours and `ycal watch` two
// weeks, and the smallest of them used to overwrite the one copy there was.
import type { CalendarEvent, CalendarRead, CalendarSummary, GoogleColors, ReadSpan } from './types';

interface CalendarCopy {
  accountId: string;
  calendarId: string;
  // Which time ranges were read, and when: in order, never overlapping. A
  // time in none of them was never read — no events there means nothing.
  spans: ReadSpan[];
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
const MAX_SPANS = 40;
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
      // Cut like the events, or the days left out would read as free ones.
      spans: c.spans.filter((x) => x.min < max && x.max > min)
        .map((x) => ({ ...x, min: Math.max(x.min, min), max: Math.min(x.max, max) })),
      events: c.events.filter((e) => inRange(e, min, max)),
    };
  }
  return JSON.stringify({ ...s, cals });
}

/**
 * Lay a newly read range over the ones before it: each time keeps the moment
 * it was last read. The recorder and the menu bar ask for a range that slides
 * along with the clock, which leaves a sliver behind each time; past the
 * limit, the two touching ranges closest in age become one, as old as the
 * older of them — never newer than it is.
 */
function layOver(spans: readonly ReadSpan[], next: ReadSpan): ReadSpan[] {
  const out: ReadSpan[] = [next];
  for (const s of spans) {
    if (s.min < next.min) out.push({ ...s, max: Math.min(s.max, next.min) });
    if (s.max > next.max) out.push({ ...s, min: Math.max(s.min, next.max) });
  }
  out.sort((a, b) => a.min - b.min);
  while (out.length > MAX_SPANS) {
    let k = -1;
    for (let i = 1; i < out.length; i++) {
      if (out[i - 1].max !== out[i].min) continue;
      if (k < 0 || Math.abs(out[i].at - out[i - 1].at) < Math.abs(out[k].at - out[k - 1].at)) k = i;
    }
    if (k < 0) { out.splice(out.findIndex((s) => s.at === Math.min(...out.map((x) => x.at))), 1); continue; }
    out.splice(k - 1, 2, { min: out[k - 1].min, max: out[k].max, at: Math.min(out[k - 1].at, out[k].at) });
  }
  return out;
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
  c.spans = layOver(c.spans, { min, max, at: now });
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

/** What is kept of one calendar in [min, max), and what of it was ever read. */
export function keptEvents(
  s: EventsSnapshot, accountId: string, calendarId: string, min: number, max: number,
): { events: CalendarEvent[]; read: CalendarRead } {
  const c = s.cals[keyOf(accountId, calendarId)];
  return {
    events: c ? c.events.filter((e) => inRange(e, min, max)) : [],
    read: { accountId, calendarId, spans: c?.spans ?? [] },
  };
}

export interface Coverage {
  /** When the oldest of it was read; null = none of it ever was. */
  syncedAt: number | null;
  /** The parts at least one calendar was not read for, in order. */
  missing: Array<{ min: number; max: number }>;
  /** Calendars this Mac never read anything of. */
  never: CalendarRead[];
}

/**
 * How far the events on screen can be trusted, for the time range on screen.
 * A calendar never read at all would leave every day open for as long as it
 * keeps failing; it is named instead (`never`, and the failure banner), and
 * only counts when there is nothing else.
 */
export function coverageOf(read: readonly CalendarRead[], min: number, max: number): Coverage {
  const known = read.filter((r) => r.spans.length > 0);
  const never = read.filter((r) => r.spans.length === 0);
  if (known.length === 0) return { syncedAt: null, missing: [{ min, max }], never };
  let syncedAt: number | null = null;
  const gaps: Coverage['missing'] = [];
  for (const r of known) {
    let from = min;
    for (const s of [...r.spans].sort((a, b) => a.min - b.min)) {
      if (s.max <= min || s.min >= max) continue;
      if (s.min > from) gaps.push({ min: from, max: s.min });
      from = Math.max(from, s.max);
      syncedAt = syncedAt === null ? s.at : Math.min(syncedAt, s.at);
    }
    if (from < max) gaps.push({ min: from, max });
  }
  gaps.sort((a, b) => a.min - b.min);
  const missing: Coverage['missing'] = [];
  for (const g of gaps) {
    const last = missing[missing.length - 1];
    if (last && g.min <= last.max) last.max = Math.max(last.max, g.max);
    else missing.push({ ...g });
  }
  return { syncedAt, missing, never };
}
