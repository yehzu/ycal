// Back-to-back meetings: when one recording has to make way for the next.
//
// Two things used to go wrong when meeting B followed meeting A:
//
//   1. A was still being transcribed and summarised, and anything not
//      'done' blocked a new recording — so B started 10-17 minutes late.
//      Only a recording that is actually capturing needs to block: the
//      capture (ffmpeg + the audio tap) and the post-processing (whisper +
//      the summary) share nothing but the CPU. What they must not do is
//      overlap with THEMSELVES — one capture at a time, one post-process at
//      a time (createSerialQueue) — or replace each other's status row,
//      which is keyed by event id (takeStillInPipeline).
//
//   2. Leaving A and joining B without the browser ever letting go of the
//      mic looks, to a detector that follows the mic, like one long call:
//      A's recording swallowed B, and at A's scheduled end it was extended
//      because "the mic is still open". The room code tells them apart
//      (judgeMeetSwitch, judgeOverrunRoom).
//
// A different room code alone is not enough to cut a recording, though: the
// detector reports the first Meet tab it finds, so merely opening the next
// meeting's link while A is still running would cut A short. The switch
// therefore also needs A's room to be off screen and the difference to
// last, and it never goes back to a room it already left — a recording cut
// in the wrong place is still a recording, a flapping one is fragments.
//
// Pure, like activeMeetPresence and roomMode (tests/back-to-back/check.mjs).

import type { CalendarEvent, RecordingStatus } from './types';
import { LEFT_ROOM_TTL_MS, meetCodeOf } from './roomMode';

/** How long a different room must stay detected before the recording is split. */
export const MEET_SWITCH_DEBOUNCE_MS = 60_000;
/** Two looks at a window title further apart than this say nothing about the time between (titleSwitchSince). */
export const TITLE_LOOK_GAP_MAX_MS = 45_000;
/** A room that was switched away from is not switched back to for this long. */
export const MEET_SWITCH_BACK_TTL_MS = LEFT_ROOM_TTL_MS;

/**
 * Does a recording in this state stop a NEW one from starting? Only a live
 * capture does. 'processing' and 'uploading' are the previous meeting's
 * whisper / summary / Drive upload, which run beside the next capture.
 */
export function blocksNewRecording(state: RecordingStatus['state']): boolean {
  return state === 'recording';
}

/**
 * Is an earlier take of the SAME event still in the pipeline? Then a new
 * take of that event must wait: the status row is keyed by event id, and
 * the post-process in flight would write its 'uploading' / 'done' onto the
 * new take's row — leaving a live capture that nothing will ever stop.
 */
export function takeStillInPipeline(state: RecordingStatus['state'] | undefined): boolean {
  return state === 'processing' || state === 'uploading';
}

/**
 * The room codes a recording stands for: its calendar event's, and the one
 * the detector saw when it started (the keys resumeKeys() made then). Both,
 * because an activeMeet start is attributed to the nearest calendar event,
 * whose Meet link need not be the room actually joined.
 */
export function sessionRoomCodes(
  meetCode: string | null | undefined,
  startKeys: readonly string[] = [],
): string[] {
  const codes = new Set<string>();
  if (meetCode) codes.add(meetCode);
  for (const k of startKeys) if (k.startsWith('room:')) codes.add(k.slice('room:'.length));
  return [...codes];
}

/**
 * A recording that started from a title-only signal has no room of its own
 * on record — only its calendar event's, picked by closest start, which may
 * be some other meeting's. The first room code the detector then reports is
 * therefore this recording's own room, NOT a move to another: adopt it.
 *
 * Unless the mic was released and taken again since the recording began
 * (`micHeldSince` is later than its start): then that code may well be the
 * next call, and the ordinary switch rules decide. A recording whose room
 * was already confirmed by URL never adopts.
 */
export function judgeCodeAdoption(input: {
  /** Started title-only and nothing adopted yet. */
  unconfirmed: boolean;
  signalCode: string | null | undefined;
  /** Since when the browser has held the mic without a break; null = unknown. */
  micHeldSince: number | null | undefined;
  startedAt: number;
}): 'adopt' | 'no' {
  if (!input.unconfirmed || !input.signalCode) return 'no';
  if (input.micHeldSince == null || input.micHeldSince > input.startedAt) return 'no';
  return 'adopt';
}

/**
 * The room code of the Meet tab a title-only signal is about: the tab in
 * front of the user if there is exactly one, else the only selected one.
 * Two candidates is no answer — the signal stays title-only.
 */
export function pickSelectedRoomCode(
  tabs: { activeCodes: readonly string[]; frontCodes: readonly string[] | null } | null,
): string | null {
  if (!tabs) return null;
  if (tabs.frontCodes && tabs.frontCodes.length === 1) return tabs.frontCodes[0];
  return tabs.activeCodes.length === 1 ? tabs.activeCodes[0] : null;
}

export interface MeetSwitchInput {
  /** Room code on the detector's signal; null/undefined for a title-only signal. */
  signalCode: string | null | undefined;
  /** The browser holds the mic (the tab-only fallback can't say a call moved). */
  micInCall: boolean | null | undefined;
  /** A cap / manual stop latched activeMeet: nothing may start until the signal drops. */
  latched: boolean;
  /** The detected room's last start failed. */
  startFailed: boolean;
  /** sessionRoomCodes() of the recording in progress. */
  sessionCodes: readonly string[];
  /** The user started this recording by hand. */
  manual: boolean;
  /**
   * Rooms open in a browser tab, and those that are a window's selected
   * tab — a fresh probe. null when no browser answered.
   */
  tabs: { codes: readonly string[]; activeCodes: readonly string[]; unanswered?: boolean } | null;
  /** When this different room was first seen under this recording; null = just now. */
  differsSince: number | null;
  /** room code → ms it was switched away from. */
  leftCodes: ReadonlyMap<string, number>;
  now: number;
}

/**
 * The mic is held, a recording is running, and the detector names a room.
 * 'keep' = same meeting (or can't tell); 'wait' = it looks like the next
 * meeting, not for long enough yet; 'split' = stop this recording and start
 * one for the room now on screen.
 */
export function judgeMeetSwitch(input: MeetSwitchInput): 'keep' | 'wait' | 'split' {
  const { signalCode, sessionCodes, tabs, differsSince, now } = input;
  if (!switchWorthProbing(input)) return 'keep';
  if (!tabs || !signalCode || !tabs.codes.includes(signalCode)) return 'keep';
  // The recording's own room is still what a window shows: the other tab is
  // just open (the next meeting's link, clicked early).
  if (sessionCodes.some((c) => tabs.activeCodes.includes(c))) return 'keep';
  // Its tab is still open somewhere and no other room is on screen either:
  // the detector merely found the other tab first.
  const sessionOpen = sessionCodes.some((c) => tabs.codes.includes(c));
  const otherSelected = tabs.activeCodes.some((c) => !sessionCodes.includes(c));
  if (sessionOpen && !otherSelected) return 'keep';
  if (differsSince === null || now - differsSince < MEET_SWITCH_DEBOUNCE_MS) return 'wait';
  return 'split';
}

/**
 * The part of judgeMeetSwitch that needs no look at the browser's tabs —
 * checked first, so the tab probe runs only when a switch is possible at
 * all. false = keep, whatever the tabs would say.
 */
export function switchWorthProbing(
  input: Omit<MeetSwitchInput, 'tabs' | 'differsSince'>,
): boolean {
  const { signalCode, micInCall, latched, startFailed, sessionCodes, manual, leftCodes, now } = input;
  // A manual recording is the user's; the detector never ends one.
  if (manual) return false;
  // Ending this recording is only right if the next one can start.
  if (micInCall !== true || latched || startFailed) return false;
  // Title-only signal, or a recording with no room to compare: unknown is
  // not "different".
  if (!signalCode || sessionCodes.length === 0) return false;
  if (sessionCodes.includes(signalCode)) return false;
  // Never back to a room already left: a wrong cut stays one cut.
  if (leftRecently(leftCodes, signalCode, now)) return false;
  return true;
}

/** Was this room left by a hand-over within MEET_SWITCH_BACK_TTL_MS? */
export function leftRecently(leftCodes: ReadonlyMap<string, number>, code: string | null | undefined, now: number): boolean {
  if (!code) return false;
  const leftAt = leftCodes.get(code);
  return leftAt !== undefined && now - leftAt < MEET_SWITCH_BACK_TTL_MS;
}

/**
 * A mic-held recording reached its scheduled end. What the open mic means
 * depends on the SAME verdict that governs a split mid-meeting — the
 * scheduled end is not a licence to cut on a room code alone:
 *   'handover' — judgeMeetSwitch says split: the next meeting is on screen
 *                and has been; end this recording, start that one.
 *   'extend'   — the mic is open and nothing says the call moved (same
 *                room, a title-only signal, this recording's room still on
 *                screen, the other room seen only just now): running over.
 *   'stop'     — the mic is closed, or the ceiling is reached.
 */
export function judgeMicOverrun(input: {
  inMeet: boolean;
  micInCall: boolean;
  underCeiling: boolean;
  switchVerdict: 'keep' | 'wait' | 'split';
}): 'handover' | 'extend' | 'stop' {
  if (!input.inMeet || !input.micInCall) return 'stop';
  if (input.switchVerdict === 'split') return 'handover';
  return input.underCeiling ? 'extend' : 'stop';
}

/**
 * After the calendar lookup (awaited — signals keep arriving meanwhile), may
 * this start still go ahead? Not if anything began capturing in the
 * meantime, and not if this event already has a take that is capturing or
 * still in the pipeline.
 */
export function mayStartAfterPick(
  recordings: ReadonlyArray<{ eventId: string; state: RecordingStatus['state'] }>,
  eventId: string,
): 'ok' | 'another-recording' | 'same-event-busy' {
  const own = recordings.find((r) => r.eventId === eventId);
  if (own && (blocksNewRecording(own.state) || takeStillInPipeline(own.state))) return 'same-event-busy';
  return recordings.some((r) => blocksNewRecording(r.state)) ? 'another-recording' : 'ok';
}

/**
 * yCal quit (an update, ⌘Q) in the middle of recording this event. After the
 * relaunch, may that recording be processed now? A take in the pipeline keeps
 * its event from being recorded (mayStartAfterPick), so not while the meeting
 * could still start again here: before its end (one started by hand has none
 * that means anything), or while a Meet is open and nothing is capturing it
 * yet. Nor beside another take of the event — they share a status row.
 */
export function mayResumeQuitTake(input: {
  recordings: ReadonlyArray<{ eventId: string; state: RecordingStatus['state'] }>;
  eventId: string; manual: boolean; endsAt: number | null; now: number; inMeet: boolean;
}): boolean {
  if (mayStartAfterPick(input.recordings, input.eventId) === 'same-event-busy') return false;
  if (!input.manual && input.endsAt !== null && input.now < input.endsAt) return false;
  return !input.inMeet || input.recordings.some((r) => blocksNewRecording(r.state));
}

// The bounded wait a hand-over uses lives with the room-mode rules, which
// need it too.
export { settleWithin } from './roomMode';

/**
 * The calendar event for a known room code, with the same window and
 * filters the activeMeet start has always used (15 min early to 60 min
 * late, not declined, not all-day); closest start wins. null when no event
 * carries that room — the caller records it as an ad-hoc Meet rather than
 * pinning it on whichever event happens to be nearest.
 */
export function pickEventForRoom(
  events: readonly CalendarEvent[],
  code: string,
  now: number,
): CalendarEvent | null {
  let best: CalendarEvent | null = null;
  let bestDist = Infinity;
  for (const ev of events) {
    if (meetCodeOf(ev.meetUrl) !== code) continue;
    if (ev.rsvp === 'declined' || ev.allDay) continue;
    const start = Date.parse(ev.start);
    const end = Date.parse(ev.end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    if (now < start - 15 * 60_000 || now > end + 60 * 60_000) continue;
    const dist = Math.abs(start - now);
    if (dist < bestDist) { best = ev; bestDist = dist; }
  }
  return best;
}

// ── A browser that names no room (Zen, Firefox) ─────────────────────────
//
// Only Chrome and Arc can be asked for their tabs. In any other browser the
// window title ("Meet - <the event's title>") is all there is, so the rules
// above never see a second room and two meetings became one recording. The
// calendar supplies what the browser can't: a title that is exactly one
// event's stands for that event's room.

/** How long before an event a recording may start and still be that event's. */
const START_EARLY_MS = 15 * 60_000;
/** The same when the window title is exactly the event's name. */
const TITLE_EARLY_MS = 30 * 60_000;

/** What a "Meet - …" window title says the meeting is called; null for any other title. */
export function meetTitleSubject(title: string | null | undefined): string | null {
  const m = /^Meet\s*[-–]\s*(.+)$/s.exec((title ?? '').normalize('NFC').trim());
  return m ? m[1].replace(/\s+/g, ' ').trim() || null : null;
}

/**
 * The one calendar event a window title names, in the window every activeMeet
 * start uses (15 min early to 60 min late). null when nothing on the calendar
 * has that title or two meetings share it.
 *
 * With none of that name in the window, one up to TITLE_EARLY_MS ahead will do:
 * the exact name says more than the clock. Again only if it is the only one.
 */
export function eventNamedByTitle(
  events: readonly CalendarEvent[],
  title: string | null | undefined,
  now: number,
): CalendarEvent | null {
  const subject = meetTitleSubject(title);
  if (!subject) return null;
  const named = (earlyMs: number): CalendarEvent[] => events.filter((ev) => {
    if (ev.rsvp === 'declined' || ev.allDay || !meetCodeOf(ev.meetUrl)) return false;
    if (ev.title.normalize('NFC').replace(/\s+/g, ' ').trim() !== subject) return false;
    return now >= Date.parse(ev.start) - earlyMs && now <= Date.parse(ev.end) + 60 * 60_000;
  });
  let found = named(START_EARLY_MS);
  if (found.length === 0) found = named(TITLE_EARLY_MS);
  return found.length === 1 ? found[0] : null;
}

/**
 * Did this recording begin before its event's ordinary window (only a title
 * gets it that far ahead) and stop before the event did? Then its end says
 * nothing about the meeting: "record?" may still be asked once that begins.
 */
export function endedAheadOfEvent(startedAt: number, eventStart: number | undefined, now: number): boolean {
  return eventStart !== undefined && startedAt < eventStart - START_EARLY_MS && now < eventStart;
}

/**
 * The meeting a window title says the call has moved on to: the event it
 * names, once that has begun. null too when the event's room would be
 * attributed to another event (pickEventForRoom, which is how the next
 * recording finds its event).
 *
 * Not before its start: in these browsers a room opened early to wait in looks
 * exactly like having moved there, while this meeting may still be going on.
 * And only one that starts after the meeting being recorded: an earlier one is
 * the meeting come from, its tab still open.
 */
export function eventForMeetTitle(
  events: readonly CalendarEvent[],
  title: string | null | undefined,
  now: number,
  /** The recording: its calendar event, and when it began (for one with no event). */
  current: { eventId: string; startedAt: number },
): { event: CalendarEvent; code: string } | null {
  const event = eventNamedByTitle(events, title, now);
  if (!event) return null;
  const start = Date.parse(event.start);
  const own = events.find((ev) => ev.id === current.eventId);
  if (now < start || start <= (own ? Date.parse(own.start) : current.startedAt)) return null;
  const code = meetCodeOf(event.meetUrl)!;
  return pickEventForRoom(events, code, now)?.id === event.id ? { event, code } : null;
}

/**
 * Since when every look has seen the new title. A look that didn't ('unseen')
 * ends the wait, so peeks don't add up to a minute; this is for the time with
 * no look at all (the signal lost, a probe hanging). null = from now on.
 */
export function titleSwitchSince(
  pending: { since: number; lastSeenAt: number } | null,
  now: number,
): number | null {
  return pending && now - pending.lastSeenAt <= TITLE_LOOK_GAP_MAX_MS ? pending.since : null;
}

/**
 * judgeMeetSwitch for a signal that is only a window title. `signalCode` is
 * the room of the event that title names (eventForMeetTitle).
 *   'unseen' — the new title is not on screen right now, or the look failed:
 *              its minute starts again. (The detector repeats its last title
 *              for up to 90 s after the window is gone, and another tab in
 *              front hides it.)
 */
export function judgeTitleSwitch(input: MeetSwitchInput & {
  signalTitle: string | null | undefined;
  /** The titles this recording has been seen under. */
  sessionTitles: readonly string[];
  /** Every "Meet - …" window on screen — a fresh probe; null = couldn't look. */
  windowTitles: readonly string[] | null;
}): 'keep' | 'wait' | 'split' | 'unseen' {
  const { signalTitle, sessionTitles, windowTitles, tabs, differsSince, now } = input;
  if (!switchWorthProbing(input)) return 'keep';
  // A room is open in Chrome or Arc: those are judged by room code, and a
  // signal they left without one is not decided here.
  if (tabs && tabs.codes.length > 0) return 'keep';
  // One of them couldn't be asked: there may be a room open in it.
  if (tabs?.unanswered || !windowTitles) return 'unseen';
  const onScreen = windowTitles.map(meetTitleSubject);
  if (sessionTitles.some((t) => onScreen.includes(meetTitleSubject(t)))) return 'keep';
  if (!onScreen.includes(meetTitleSubject(signalTitle))) return 'unseen';
  return differsSince === null || now - differsSince < MEET_SWITCH_DEBOUNCE_MS ? 'wait' : 'split';
}

export interface SerialQueue {
  /** Run `job` after every job queued before it has settled. */
  run<T>(job: () => Promise<T>): Promise<T>;
  /** Jobs queued or running. */
  readonly pending: number;
}

/**
 * One job at a time, in order. A job that throws rejects its own promise
 * and the queue moves on — one failed transcription must not strand the
 * meetings behind it.
 */
export function createSerialQueue(): SerialQueue {
  let tail: Promise<void> = Promise.resolve();
  let pending = 0;
  return {
    get pending() { return pending; },
    run<T>(job: () => Promise<T>): Promise<T> {
      pending += 1;
      const result = tail.then(job);
      tail = result.then(
        () => { pending -= 1; },
        () => { pending -= 1; },
      );
      return result;
    },
  };
}
