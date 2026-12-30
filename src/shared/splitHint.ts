// "This recording may hold two meetings" — said, never acted on. Pure.
//
// The first Meet is not left, and the user is off talking to the next person in
// the room: the browser keeps the microphone, so the recording goes on, and the
// second meeting has no window that could tell it apart (@shared/backToBack
// needs one). What does tell: for five minutes no Meet window is in sight while
// the browser holds the microphone, the meeting is not heard at all where it
// was before, and exactly one next meeting has begun by the calendar. Tried on
// twelve real recordings (tests/split-hint/recordings.json): each sign alone
// is wrong about one to three of them, both together about none.

import type { CalendarEvent } from './types';

export const HINT_AFTER_MS = 5 * 60_000;
/** No sound at all: what a call that nobody is in sounds like. A quiet one has noise. */
export const NOTHING_DB = -90;
/** Talk, not one chime or a click: this loud, for so many minutes in a row, and the first meeting is on again. */
const TALK_DB = -50;
const BACK_AFTER = 3;
/** Longer than this without a reading, and what went on in between is not known. */
const UNREAD_MS = 150_000;

export interface HintRun {
  /** The meeting was heard in this recording. */
  heard: boolean;
  /** Since when nothing of it is. */
  zeroSince: number | null;
  /** Minutes of talk in a row, up to now. */
  talk: number;
  /** The last reading. */
  at: number | null;
}
export const NO_RUN: HintRun = { heard: false, zeroSince: null, talk: 0, at: null };

export interface HintMinute {
  now: number;
  /** Mean level of system audio over the last minute; null = not known. */
  sysDb: number | null;
  /** yCal knows it did not get the system's sound then. */
  sysMissing: boolean;
  /** Since when no Meet window is in sight; null = one is. */
  lostSince: number | null;
  /** …while a browser holds the microphone. */
  micHeld: boolean;
}

/** Once a minute. `quietAt` = the signs have held long enough, and since when; `back` = the first meeting is plainly still on. */
export function nextHintRun(run: HintRun, m: HintMinute): { run: HintRun; quietAt: number | null; back: boolean } {
  if (m.sysMissing) return { run: { ...run, zeroSince: null, talk: 0 }, quietAt: null, back: false };
  if (m.sysDb === null) return { run, quietAt: null, back: false };
  if (m.sysDb > NOTHING_DB) {
    const talk = m.sysDb > TALK_DB ? run.talk + 1 : 0;
    return { run: { heard: true, zeroSince: null, talk, at: m.now }, quietAt: null, back: m.lostSince === null || talk >= BACK_AFTER };
  }
  const known = run.at !== null && m.now - run.at <= UNREAD_MS;
  const zeroSince = (known ? run.zeroSince : null) ?? m.now - 60_000;
  const held = run.heard && m.lostSince !== null && m.micHeld && m.now - Math.max(zeroSince, m.lostSince) >= HINT_AFTER_MS;
  return { run: { heard: run.heard, zeroSince, talk: 0, at: m.now }, quietAt: held ? zeroSince : null, back: false };
}

/** The one next meeting that has begun: accepted, with other people, not all day. None, or two, = nobody can say. */
export function nextMeeting(events: readonly CalendarEvent[], o: { currentId: string; recordingSince: number; quietAt: number; now: number }): CalendarEvent | null {
  const fit = new Map<string, CalendarEvent>();
  for (const e of events) {
    const start = Date.parse(e.start), end = Date.parse(e.end);
    if (e.allDay || e.id === o.currentId || e.rsvp !== 'accepted') continue;
    if (!(e.attendees ?? []).some((a) => !a.self && !a.resource && a.rsvp !== 'declined')) continue;
    if (start > o.recordingSince && start <= o.now && end > o.quietAt) fit.set(e.id, e);
  }
  return fit.size === 1 ? [...fit.values()][0] : null;
}

/** Windows per second of the levels below (LEVEL_WINDOW_MS = 100). */
const PER_SEC = 10;
/** A pause between two meetings, not between two sentences. */
const PAUSE = 10 * PER_SEC;
const BREATH = PER_SEC;
/** The second meeting's first words are looked for no further on than this. */
const LOOK_ON = 180 * PER_SEC;
const ABOVE_FLOOR_DB = 10;

/**
 * Where to cut, in seconds from the start of `levels` (one reading per 100 ms
 * and channel): the middle of the first real pause in the room after the
 * meeting was last heard before `aroundSec`'s silence; people may still say a
 * word after it. Without one, the longest there is. Null = it can't be told.
 */
export function cutPoint(levels: { mic: readonly number[]; sys: readonly number[] }, aroundSec: number): number | null {
  const { mic, sys } = levels;
  // The minute it fell silent in is known to the minute only.
  const from = Math.max(0, Math.round((aroundSec - 90) * PER_SEC)), to = Math.min(sys.length, Math.round((aroundSec + 90) * PER_SEC));
  let last = -1;
  for (let i = from; i < to; i++) if (sys[i] > NOTHING_DB) last = i;
  if (to <= from) return null;
  const begin = last < 0 ? from : last + 1;
  const around = [...mic.slice(from, Math.min(mic.length, begin + LOOK_ON))].sort((a, b) => a - b);
  const loud = (around[Math.floor(around.length * 0.1)] ?? NOTHING_DB) + ABOVE_FLOOR_DB;
  let best = { from: begin, n: 0 };
  for (let i = begin, n = 0; i <= Math.min(mic.length, begin + LOOK_ON) && best.n < PAUSE; i++) {
    if (i < Math.min(mic.length, begin + LOOK_ON) && mic[i] < loud) { n++; continue; }
    if (n >= BREATH && n > best.n) best = { from: i - n, n };
    n = 0;
  }
  return Math.round(best.from + best.n / 2) / PER_SEC;
}

/** When the microphone last gave any sound, if that is well before the end: the lid was closed, and nobody is on the rest. */
export function micEnds(mic: readonly number[]): number | null {
  let i = mic.length - 1;
  while (i >= 0 && !(mic[i] > NOTHING_DB)) i--;
  return i >= 0 && mic.length - i > 120 * PER_SEC ? Math.ceil((i + 1) / PER_SEC) : null;
}

/** `38:30`, `1:19:30`: as the note page shows and reads times. */
export function clockOf(sec: number): string {
  const s = Math.max(0, Math.round(sec)), two = (n: number): string => String(n).padStart(2, '0');
  return s >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`;
}
export function secondsOf(text: string): number | null {
  const m = /^\s*(?:(\d+):)?(\d+):([0-5]?\d)\s*$/.exec(text);
  return m && !(m[1] && +m[2] > 59) ? (+(m[1] ?? 0)) * 3600 + +m[2] * 60 + +m[3] : null;
}
