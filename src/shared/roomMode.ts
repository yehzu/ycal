// Room mode — recording a meeting the browser never holds the mic for.
//
// activeMeet follows the browser's microphone: a Meet tab plus a browser
// capturing the mic is a call, and the release of the mic is its end. That
// is right at a desk and wrong in a meeting room, where the laptop either
// joins in Companion mode (the room hardware owns the mic, the browser
// never opens it) or shows no Meet tab at all. Both used to record nothing.
//
// A tab without the mic is weak evidence on its own — it is also what a
// forgotten tab, a "You left the meeting" page and a tab Arc synced from
// another Mac look like — so every rule here leans on a second signal and
// on the calendar for a bound:
//
//   START    the room's tab is the SELECTED tab of a browser window here,
//            that window has been the frontmost window of the frontmost
//            app at least once since the event began (yesterday's stand-up
//            tab, still selected in a window nobody looks at, must not
//            record today's), this Mac is in use, and a calendar event
//            carrying that room code is in progress. If "frontmost" cannot
//            be determined there is no automatic start; the prompt below
//            is the fallback.
//   STOP     the tab is gone from every window for ROOM_TAB_GONE_DEBOUNCE_MS,
//            or the event ends — extended while the tab stays open, but only
//            up to ROOM_OVERRUN_MAX_MS past the event's real end.
//   NO LOOP  a stop closes its room, and the prompt for its event — by
//            default. Room mode does not start that room again until its
//            tab has been confirmed closed for ROOM_TAB_GONE_DEBOUNCE_MS (a
//            failed probe is "unknown", never "closed") or
//            ROOM_BLOCK_TTL_MS passes. The table is on disk.
//            The exceptions are a short explicit list
//            (ROOM_INCIDENTAL_STOP_REASONS) of ways a recording falls over
//            while the meeting goes on: sleep, a room session's tab
//            vanishing, an end-probe that never answered, a dead ffmpeg,
//            and the mic released minutes into a recording that could not
//            be handed over. Those close nothing — the room may start
//            again when a fresh start passes every check, at most
//            ROOM_AUTO_START_MAX times per event.
//   NEXT ROOM a room session whose event is over, with a DIFFERENT room's
//            tab now the selected one and an event for that room running
//            or about to, for ROOM_HANDOVER_DEBOUNCE_MS: Companion mode
//            straight into the next meeting. That recording ends and the
//            next starts at once (judgeRoomHandOver). Never before the
//            first event's end.
//   HANDOVER a recording that started with the mic (the green room holds
//            it) and lost it within ROOM_HANDOVER_MAX_MS switched to
//            Companion mode — if everything a fresh start needs still
//            holds: the tab selected, this Mac in use, the event running.
//            Otherwise it is somebody leaving the call, and it stops as it
//            always did. A handed-over session is checked once more
//            ROOM_HANDOVER_CHECK_MS later and stops if the tab is no
//            longer selected or the Mac is locked. Not for mere idleness:
//            in a meeting room the owner listens without touching the
//            laptop, so idle is the normal state there.
//   NEVER SILENT  every automatic move into room mode shows a notification
//            with a Stop button.
//   PROMPT   nothing recording a few minutes into an accepted event with
//            other people in it (no Meet tab — a physical room — or a tab
//            the rules above declined): ask once, on the Mac that is in
//            use. Never a silent start.
//
// Pure on purpose, like activeMeetPresence: main samples the probes and the
// calendar, and the verdicts are testable without Electron
// (tests/room-mode/check.mjs).

import type { CalendarEvent, RecorderRoomTab } from './types';
import { type PresenceSample, judgeActiveMeetPresence } from './activeMeetPresence';

/** A room session's event end is extended in steps while its tab stays open, up to this much. */
export const ROOM_OVERRUN_MAX_MS = 30 * 60_000;
/** How long the room's tab must be missing from every window before a room session stops. */
export const ROOM_TAB_GONE_DEBOUNCE_MS = 90_000;
/**
 * A mic released this soon after the recording started is a switch to
 * Companion mode, not somebody leaving. Counted from the recording's start to
 * the detector's mic-released signal, which trails the release by its own
 * 90 s debounce — so this allows roughly five minutes in the green room.
 */
export const ROOM_HANDOVER_MAX_MS = 7 * 60_000;
/** How long an ended room stays closed to room mode when its tab is never closed. */
export const ROOM_BLOCK_TTL_MS = 4 * 60 * 60_000;
/**
 * A room the recorder switched away from (a hand-over, or a grace split) is
 * not switched back to for this long — MEET_SWITCH_BACK_TTL_MS in
 * @shared/backToBack reads it from here, so the in-memory rule and what
 * recorderMemory keeps across a relaunch cannot drift apart.
 */
export const LEFT_ROOM_TTL_MS = 60 * 60_000;
/** The prompt waits this long after the event starts, so a Meet join can win. */
export const ROOM_PROMPT_GRACE_MS = 3 * 60_000;
/** No prompt this close to the event's end. */
export const ROOM_PROMPT_TAIL_MS = 5 * 60_000;
/** Same ceiling the calendar trigger uses: longer than this is a block, not a meeting. */
export const ROOM_MAX_EVENT_MS = 4 * 60 * 60_000;

/** A handed-over session is re-checked this long after the handover. */
export const ROOM_HANDOVER_CHECK_MS = 10 * 60_000;
/** "Still in the meeting?" unanswered this long stops the recording. */
export const ROOM_STILL_THERE_MS = 5 * 60_000;
/** The browser must hold the mic in the session's own room this long before a room session follows the mic. */
export const ROOM_PROMOTE_DEBOUNCE_MS = 60_000;

/** A different room must stay the selected tab this long before a room session hands over to it. */
export const ROOM_HANDOVER_DEBOUNCE_MS = 60_000;
/** A room session hands over to an event that is running, or starts within this. */
export const ROOM_NEXT_EVENT_LEAD_MS = 5 * 60_000;
/** A tab seen in front this long before its event starts still counts (opened early, then presenting from another app). */
export const ROOM_FRONT_EARLY_MS = 10 * 60_000;
/** At the event's end, a probe that cannot say whether the tab is open is asked again for this long before giving up. */
export const ROOM_END_PROBE_RETRY_MS = 5 * 60_000;

/** Automatic room-mode starts allowed per event; after that only the prompt or a manual start. */
export const ROOM_AUTO_START_MAX = 3;

/**
 * The ways a recording FALLS OVER while its meeting may well be going on.
 * Only these leave the room open to room mode and the event open to the
 * prompt. Everything else — every reason not listed here, including any
 * added later — is somebody or the calendar ending the recording, and
 * closes both: a call left by closing its tab must not be followed by
 * "record?" ninety seconds later.
 *
 *   mic-released-early — the mic was released within the handover window
 *   and the session could not be handed over only because the tab wasn't
 *   the selected one, or presence couldn't be confirmed, right then (the
 *   owner was on their slides). That is not a decision to stop.
 */
export const ROOM_INCIDENTAL_STOP_REASONS: ReadonlySet<string> = new Set([
  'system-suspend',
  'room-tab-gone',
  'room-probe-unknown-at-end',
  'ffmpeg-exited',
  'mic-released-early',
]);

/** No Meet for this long, look after look, and the detector says the call is gone. */
export const OFF_DEBOUNCE_MS = 90_000;

/**
 * A recording started from the "record?" question ends with its event. At that
 * moment, is its own call on here, running over? Then it goes on as any call
 * does. Another room is another meeting. In Zen and Firefox only a title says
 * which; a wrong guess there is put right like any call's, once the calendar
 * names the title as the next meeting's (judgeTitleSwitch).
 */
export function promptGoesOnAsCall(input: {
  inMeet: boolean;
  micInCall: boolean | null | undefined;
  source: string | null | undefined;
  signalCode: string | null | undefined;
  sessionCode: string | null | undefined;
}): boolean {
  if (!input.inMeet || input.micInCall !== true || !input.sessionCode) return false;
  return input.signalCode ? input.signalCode === input.sessionCode : input.source === 'title';
}

/**
 * "Still in the meeting?" went unanswered. The room stays closed — coming back
 * to a "You left" page must not record — but the event may be asked about.
 */
export const ROOM_UNANSWERED_STOP = 'room-handover-unanswered';
/**
 * …and this one was answered "Stop": as final for the event as a stop by hand.
 * Its own reason, because a call that is on by then is another meeting, which
 * a stop by hand would keep from being recorded (LATCHING_STOP_REASONS).
 */
export const ROOM_DECLINED_STOP = 'room-handover-declined';

/** The stops that say "the mic was let go and no tab vouches for the call". */
const CALL_LEFT_REASONS: ReadonlySet<string> = new Set([
  'inMeet-false-mic-released',
  'inMeet-false-targetedProbe-confirmed-gone',
  'inMeet-false-no-calendar-window',
  'mic-released-early',
]);

/**
 * A call in a browser that names no room (Zen, Firefox) whose mic was let go
 * in its first minutes, its event still on. In Chrome or Arc the tab would say
 * whether that was Companion mode or leaving; here nothing can, so the
 * recording stops and the event may be asked about — once more, if it already
 * was. Somebody who did leave early is asked once for nothing.
 */
export function asksAfterEarlyRelease(input: {
  reason: string;
  /** Started from a window title no browser had an address for, and none turned up since. */
  nameless: boolean;
  startedAt: number;
  /** When the call was last there. */
  lostAt: number;
  eventStartsAt: number | undefined;
  /** The calendar event's real end; undefined for an ad-hoc Meet. */
  eventEndsAt: number | undefined;
  now: number;
}): boolean {
  if (!input.nameless || !CALL_LEFT_REASONS.has(input.reason)) return false;
  if (input.eventEndsAt === undefined || !(input.now < input.eventEndsAt)) return false;
  // Joined and left well before it: nothing says it is being attended.
  if (input.eventStartsAt === undefined || input.now < input.eventStartsAt - ROOM_NEXT_EVENT_LEAD_MS) return false;
  return input.lostAt - input.startedAt < ROOM_HANDOVER_MAX_MS;
}

export function roomStopIsDeliberate(reason: string): boolean {
  return !ROOM_INCIDENTAL_STOP_REASONS.has(reason);
}

/** May room mode start this event on its own once more? */
export function roomAutoStartAllowed(startsSoFar: number): boolean {
  return startsSoFar < ROOM_AUTO_START_MAX;
}

/**
 * Give up waiting on `work` after `ms`. The work itself is not cancelled —
 * this only stops a caller from being held (and a flag from staying set)
 * by a child process that never exits.
 */
export function settleWithin<T>(work: Promise<T>, ms: number): Promise<{ timedOut: false; value: T } | { timedOut: true }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve({ timedOut: true }), ms);
    work.then(
      (value) => { clearTimeout(timer); resolve({ timedOut: false, value }); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

/** How a recording of a room last ended on this Mac. */
export interface RoomEnded {
  at: number;
  reason: string;
  /** The recording was following the browser's mic (an ordinary call) when it stopped. */
  mic?: boolean;
}

/** Does that ending still keep room mode from starting the room? */
export function roomEndBlocks(ended: RoomEnded | undefined, now: number): boolean {
  if (!ended) return false;
  if (!roomStopIsDeliberate(ended.reason)) return false;
  return now - ended.at < ROOM_BLOCK_TTL_MS;
}

function inUse(presence: PresenceSample): boolean {
  const v = judgeActiveMeetPresence(presence);
  return v.start && v.reason === 'active';
}

const CODE = '[a-z]{3,4}-[a-z]{3,4}-[a-z]{3,4}';

/**
 * The Meet room code in a URL (with or without protocol), or null. Tolerates
 * one path segment before the code (`/lookup/abc-defg-hij`), query strings
 * and fragments.
 */
export function meetCodeOf(url: string | null | undefined): string | null {
  if (!url) return null;
  const m = new RegExp(`meet\\.google\\.com/(?:[a-z]+/)?(${CODE})`, 'i').exec(url);
  return m ? m[1].toLowerCase() : null;
}

/**
 * The room code of a URL that IS a meeting page: the code must be the first
 * path segment, so /landing, /new and /lookup/… are not rooms.
 */
export function meetingPageCode(url: string): string | null {
  const m = new RegExp(`meet\\.google\\.com/(${CODE})(?:[/?#]|$)`, 'i').exec(url.trim());
  return m ? m[1].toLowerCase() : null;
}

/**
 * Parse the room-tab probe's output for ONE browser: `tab|<url>` per
 * meet.google.com tab anywhere, `active|<url>` per window whose selected
 * tab is one, and `front|<url>` when that is the browser's front window.
 * Only meeting pages count. Whether `frontCodes` is "in front of the user"
 * depends on that browser being the frontmost app — the caller knows.
 */
export function parseRoomTabs(raw: string): { codes: string[]; activeCodes: string[]; frontCodes: string[] } {
  const codes = new Set<string>();
  const active = new Set<string>();
  const front = new Set<string>();
  for (const line of raw.split(/\r?\n/)) {
    const bar = line.indexOf('|');
    if (bar < 0) continue;
    const kind = line.slice(0, bar).trim();
    const code = meetingPageCode(line.slice(bar + 1));
    if (!code) continue;
    if (kind === 'front') { front.add(code); active.add(code); codes.add(code); }
    else if (kind === 'active') { active.add(code); codes.add(code); }
    else if (kind === 'tab') codes.add(code);
  }
  return { codes: [...codes], activeCodes: [...active], frontCodes: [...front] };
}

/**
 * An osascript failure that means "this browser isn't here" (not installed:
 * the script doesn't compile; not running) rather than "couldn't look". Only
 * the first kind may count as "no Meet tab in that browser".
 */
export function probeErrorMeansNoBrowser(message: string): boolean {
  return /can.?t get|found property|expected end of line|is.?n.?t running|-2741|-1728|-600/i.test(message);
}

/** What one detector signal says about Meet tabs on this Mac. */
export type TabObservation = 'present' | 'absent' | 'unknown';

export function observeTabs(signal: {
  inMeet: boolean; roomTab?: unknown | null; tabProbe?: 'ok' | 'unknown';
}): TabObservation {
  if (signal.inMeet || signal.roomTab) return 'present';
  return signal.tabProbe === 'ok' ? 'absent' : 'unknown';
}

/**
 * "Every Meet tab is closed" ends a Meet session: the ended-rooms table is
 * dropped and a room may be recorded afresh. One signal is not enough — a
 * timed-out probe looks exactly like no tab — so the tabs must be CONFIRMED
 * absent for ROOM_TAB_GONE_DEBOUNCE_MS without a break. A tab seen, or a
 * probe that couldn't look, starts the count again.
 */
export function trackTabAbsence(
  absentSince: number | null,
  observation: TabObservation,
  now: number,
): { absentSince: number | null; gone: boolean } {
  if (observation !== 'absent') return { absentSince: null, gone: false };
  const since = absentSince ?? now;
  return { absentSince: since, gone: now - since >= ROOM_TAB_GONE_DEBOUNCE_MS };
}

export type RoomStartSkip =
  | 'cooldown'
  | 'no-room-code'
  | 'room-already-ended-here'
  | 'locked'
  | 'idle'
  | 'presence-unknown'
  | 'tab-not-selected'
  | 'frontmost-unknown'
  | 'tab-never-frontmost';

export type RoomStartVerdict =
  | { start: true; codes: string[] }
  | { start: false; reason: RoomStartSkip };

export interface RoomStartInput {
  tab: Pick<RecorderRoomTab, 'codes' | 'activeCodes' | 'frontCodes'>;
  presence: PresenceSample;
  /** room code → how its last recording here ended. */
  ended: ReadonlyMap<string, RoomEnded>;
  /** room code → ms its tab was last seen in the frontmost window of the frontmost app. */
  frontSeen: ReadonlyMap<string, number>;
  /** Inside the cooldown that follows every stop. */
  cooldown: boolean;
  now: number;
}

/**
 * The cheap half of the room-mode start: everything that can be decided
 * without the calendar, so the Mac that should stay quiet never calls
 * Google. A `start` lists the room codes worth looking up;
 * findRoomModeEvent() then needs one of them to be in progress AND to have
 * been in front since that event began.
 *
 * There is no way around these checks. A room this Mac recorded before gets
 * no shortcut: a recording that fell over (see ROOM_DELIBERATE_STOP_REASONS)
 * merely leaves no block behind, and starts again only through all of this.
 *
 * Presence here is stricter than the mic-held gate: 'unknown' does not
 * start. With the mic held, a failed presence probe must not cost a real
 * meeting; here the tab is all there is, and a tab is what the idle Mac
 * has too.
 */
export function judgeRoomModeStart(input: RoomStartInput): RoomStartVerdict {
  const { tab, presence, ended, frontSeen, cooldown, now } = input;
  if (cooldown) return { start: false, reason: 'cooldown' };
  if (tab.codes.length === 0) return { start: false, reason: 'no-room-code' };
  const open = tab.codes.filter((c) => !roomEndBlocks(ended.get(c), now));
  if (open.length === 0) return { start: false, reason: 'room-already-ended-here' };
  const verdict = judgeActiveMeetPresence(presence);
  if (!verdict.start) return { start: false, reason: verdict.reason };
  if (verdict.reason !== 'active') return { start: false, reason: 'presence-unknown' };
  const selected = open.filter((c) => tab.activeCodes.includes(c));
  if (selected.length === 0) return { start: false, reason: 'tab-not-selected' };
  const seen = selected.filter((c) => frontSeen.has(c));
  if (seen.length === 0) {
    // Never seen in front AND this probe could not tell what is in front:
    // say so, it is a different thing to fix than a tab in the background.
    return { start: false, reason: tab.frontCodes === null ? 'frontmost-unknown' : 'tab-never-frontmost' };
  }
  return { start: true, codes: seen };
}

/**
 * The calendar half: the event that is in progress right now for one of the
 * room codes (in the order given). Not declined, not all-day, not a
 * multi-hour block — and the room's tab must have been in front at some
 * point since ROOM_FRONT_EARLY_MS before that event began (a Companion tab
 * opened a couple of minutes early, then left behind another app while
 * presenting, is still the tab somebody opened for this meeting; one left
 * selected since yesterday is not). No event → no room-mode start: the event's
 * end is what keeps a forgotten tab from recording for ever.
 */
export function findRoomModeEvent(
  events: readonly CalendarEvent[],
  codes: readonly string[],
  frontSeen: ReadonlyMap<string, number>,
  now: number,
): { event: CalendarEvent; code: string } | { skip: 'no-event-in-progress' | 'tab-not-frontmost-during-event' } {
  let sawEvent = false;
  for (const code of codes) {
    let best: CalendarEvent | null = null;
    let bestStart = -Infinity;
    for (const ev of events) {
      if (meetCodeOf(ev.meetUrl) !== code) continue;
      if (ev.rsvp === 'declined' || ev.allDay) continue;
      const start = Date.parse(ev.start);
      const end = Date.parse(ev.end);
      if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
      if (now < start || now >= end) continue;
      if (end - start > ROOM_MAX_EVENT_MS) continue;
      // Two events sharing a room and overlapping: the one that began last.
      if (start > bestStart) { best = ev; bestStart = start; }
    }
    if (!best) continue;
    sawEvent = true;
    const seenAt = frontSeen.get(code);
    if (seenAt === undefined || seenAt < bestStart - ROOM_FRONT_EARLY_MS) continue;
    return { event: best, code };
  }
  return { skip: sawEvent ? 'tab-not-frontmost-during-event' : 'no-event-in-progress' };
}

/**
 * When a recording starts: `endsAt` is where tick() next looks at it,
 * `originalEndsAt` what overrun caps are counted from. An activeMeet start
 * near (or past) the event's end gets a first window from now, so tick()
 * doesn't stop it on the next pass. For a mic-held call that window is also
 * its baseline, as it always was; a ROOM session keeps the event's real end
 * as the baseline, or "at most ROOM_OVERRUN_MAX_MS past the meeting" would
 * quietly become that plus the window.
 */
export function initialEnds(input: {
  eventEnd: number; now: number; activeMeet: boolean; room: boolean; extendMs: number;
}): { endsAt: number; originalEndsAt: number | undefined } {
  const { eventEnd, now, activeMeet, room, extendMs } = input;
  let endsAt = eventEnd;
  if (activeMeet && (!Number.isFinite(endsAt) || endsAt < now + extendMs)) endsAt = now + extendMs;
  const baseline = room && Number.isFinite(eventEnd) ? eventEnd : endsAt;
  return { endsAt, originalEndsAt: Number.isFinite(baseline) ? baseline : undefined };
}

export interface MicReleasedInput {
  /**
   * What the session was when it started, if it started in room mode and
   * has been following the mic since (judgeRoomPromotion).
   */
  origin?: 'tab' | 'prompt';
  /** Room code of the recording (from its calendar event). */
  meetCode?: string | null;
  /** The room tabs seen by the probe that reported the release; null = none seen. */
  tab: Pick<RecorderRoomTab, 'codes' | 'activeCodes' | 'unanswered'> | null;
  presence: PresenceSample;
  /** The recording belongs to a real calendar event (not an ad-hoc Meet). */
  hasCalendarEvent: boolean;
  startedAt: number;
  /** The calendar event's real end (not a rolled-forward endsAt). */
  eventEndsAt?: number | null;
  now: number;
}

/**
 * The browser released the mic under a recording that was following it.
 *   'revert'   — it began as a room session: back to those rules.
 *   'handover' — it began with the mic and switched to Companion mode:
 *                carry on as a room session. Needs all a fresh room start
 *                needs — the room's tab SELECTED in a window, this Mac in
 *                use, its event in progress — and to be early in the
 *                recording. A "You left the meeting" tab that someone has
 *                clicked away from, or walked away from, fails here.
 *   'ask'      — it would have been a handover but for the tab not being
 *                selected, the Mac not being in use, or there being no
 *                calendar event: carry on as a room session, and ask at once.
 *                It stops if nobody answers (judgeHandoverCheckpoint).
 *   'stop'     — the call was left, as before.
 */
export function judgeMicReleased(input: MicReleasedInput): 'revert' | 'handover' | 'ask' | 'stop' {
  const { origin, meetCode, tab, presence, hasCalendarEvent, startedAt, eventEndsAt, now } = input;
  if (origin) return 'revert';
  // Everything but "selected" and "in use": the room's tab is still open,
  // its event still running, and the recording is only minutes old.
  // (Or a browser would not say: unknown, not closed.)
  if (!meetCode || !tab || !(tab.codes.includes(meetCode) || tab.unanswered)) return 'stop';
  if (now - startedAt > ROOM_HANDOVER_MAX_MS) return 'stop';
  // No calendar to say that a meeting is on: only its owner can.
  if (!hasCalendarEvent) return 'ask';
  if (eventEndsAt == null || !(now < eventEndsAt)) return 'stop';
  if (tab.activeCodes.includes(meetCode) && inUse(presence)) return 'handover';
  // Green room → Companion mode while looking at something else, or leaving
  // early with the tab open: they look the same.
  return 'ask';
}

/**
 * The second look at a session that moved into room mode on a mic release.
 * The release itself is ambiguous (Companion mode, or a call left with the
 * tab still up), so ROOM_HANDOVER_CHECK_MS later the room's tab has to be the
 * selected one. If it is not — somebody left, or is taking notes in front of
 * it — the recording goes on and its owner is asked ('ask'); it stops when
 * nobody has answered for ROOM_STILL_THERE_MS. The tab coming back to the
 * front in that time is an answer too.
 *
 * A locked Mac stops it at once: nobody is there to be asked. Once the
 * question is up, a lock only means nobody answers. Input idleness alone
 * keeps it going — unlike a START, which needs the Mac actively in use:
 * someone sitting in a meeting does not touch the laptop. (A closed lid
 * suspends the Mac, which stops every recording anyway; a display merely
 * asleep is not distinguishable unless it also locks.) 'unknown' keeps
 * recording too. `selected` is null when nothing could say, or the tab is
 * gone (judgeRoomTabGone decides that): the check then waits, but a question
 * already up still runs out.
 */
export function judgeHandoverCheckpoint(input: {
  since: number; now: number; selected: boolean | null; presence: PresenceSample;
  /** When the question was put, if it is up. */
  askedAt?: number;
  /** Does the tab coming to the front answer it? Not if it was there when it was put. */
  tabAnswers?: boolean;
}): 'pending' | 'confirmed' | 'ask' | 'stop' {
  const { since, now, selected, presence, askedAt, tabAnswers = true } = input;
  const locked = presence.idleState === 'locked';
  // The window says when it stops, so it does, whatever the tabs say by then.
  if (askedAt !== undefined) {
    if (selected && !locked && tabAnswers) return 'confirmed';
    return now - askedAt >= ROOM_STILL_THERE_MS ? 'stop' : 'pending';
  }
  if (now - since < ROOM_HANDOVER_CHECK_MS || selected === null) return 'pending';
  return locked ? 'stop' : selected ? 'confirmed' : 'ask';
}

/**
 * A room session (or a prompt-started one) and a signal that says the
 * browser holds the mic. It becomes an ordinary call — extended while the
 * mic is held, see judgeMicReleased for the way back — only when the signal
 * names the session's OWN room and has done so for ROOM_PROMOTE_DEBOUNCE_MS.
 * A refresh passing through the green room, or some other page using the
 * mic under a title-only signal, changes nothing. `since` is when the
 * current unbroken run of matching signals began.
 */
export function judgeRoomPromotion(input: {
  sessionCode: string | null | undefined;
  signalCode: string | null | undefined;
  micInCall: boolean | null | undefined;
  since: number | null;
  now: number;
}): { since: number | null; promote: boolean } {
  const { sessionCode, signalCode, micInCall, since, now } = input;
  if (micInCall !== true || !sessionCode || signalCode !== sessionCode) return { since: null, promote: false };
  const started = since ?? now;
  return { since: started, promote: now - started >= ROOM_PROMOTE_DEBOUNCE_MS };
}

/**
 * A room session whose tab the probes no longer find. `goneSince` is when it
 * was first missed (null = this is the first miss).
 */
export function judgeRoomTabGone(goneSince: number | null, now: number): 'wait' | 'stop' {
  return goneSince !== null && now - goneSince >= ROOM_TAB_GONE_DEBOUNCE_MS ? 'stop' : 'wait';
}

/**
 * A room session reached its event's end. `tabOpen` is the targeted probe
 * for its room code: only a confirmed-open tab extends, and only while the
 * total extension stays under ROOM_OVERRUN_MAX_MS.
 */
export function judgeRoomOverrun(
  extendedMs: number,
  stepMs: number,
  tabOpen: boolean | null,
  /** How long ago the (possibly extended) end was reached. */
  overdueMs = 0,
): 'extend' | 'stop' | 'retry' {
  // The cap is the cap, whatever the tab says.
  if (extendedMs + stepMs > ROOM_OVERRUN_MAX_MS) return 'stop';
  if (tabOpen === true) return 'extend';
  if (tabOpen === false) return 'stop';
  // The probe couldn't say (a timeout): that is not "the tab is closed".
  // Ask again on the next tick — but not for ever.
  return overdueMs < ROOM_END_PROBE_RETRY_MS ? 'retry' : 'stop';
}

/**
 * What a recording adopted after an app restart counts its overrun cap
 * from: for a room session, the event's real end saved with it — not the
 * endsAt it had been extended to, or every restart would hand it a fresh
 * ROOM_OVERRUN_MAX_MS.
 */
export function recoveredOriginalEndsAt(input: {
  room: 'tab' | 'prompt' | undefined; eventEndsAt: number | undefined;
}): number | undefined {
  return input.room === 'tab' && input.eventEndsAt !== undefined && Number.isFinite(input.eventEndsAt)
    ? input.eventEndsAt : undefined;
}

/**
 * The targeted "is this room still open?" probe, from each browser's
 * answer. A browser that isn't installed or isn't running has no tab — that
 * is a 'no', or a Mac with only one of the two browsers could never confirm
 * a tab closed. Only a browser that could not be asked makes it unknown.
 */
export function targetedProbeVerdict(
  answers: ReadonlyArray<'yes' | 'no' | 'no-browser' | 'failed'>,
): boolean | null {
  if (answers.includes('yes')) return true;
  return answers.includes('failed') ? null : false;
}

/**
 * Run one thing at a time, skipping (not queueing) a call that arrives
 * while the previous one is still going. The detector's probes can outlast
 * its poll interval; overlapping ticks would interleave their state
 * updates and double the osascript load exactly when a browser is slow.
 */
export function createSingleFlight(): { run(job: () => Promise<void>): Promise<boolean>; readonly busy: boolean } {
  let busy = false;
  return {
    get busy() { return busy; },
    async run(job) {
      if (busy) return false;
      busy = true;
      try { await job(); } finally { busy = false; }
      return true;
    },
  };
}

export interface RoomHandOverInput {
  /** The room session's own room. */
  sessionCode: string | null | undefined;
  /** Its calendar event's real end. */
  eventEndsAt: number | null | undefined;
  tab: Pick<RecorderRoomTab, 'activeCodes'> | null;
  presence: PresenceSample;
  ended: ReadonlyMap<string, RoomEnded>;
  /** room code → ms its tab was last in the frontmost window of the frontmost app. */
  frontSeen: ReadonlyMap<string, number>;
  /** The other room this session has been seen behind, and since when. */
  pending: { code: string; since: number } | null;
  now: number;
}

/**
 * Companion mode straight from one meeting into the next, in a meeting
 * room: no mic was ever held, so nothing a mic-following rule can see.
 *   'keep' — nothing to do.
 *   'wait' — `code` looks like the next meeting; not for long enough yet.
 *   'ask-calendar' — the tab side holds; findRoomHandOverEvent decides.
 *
 * Never before the session's own event has ended: until then a tab change
 * is just a tab change. After it: another room's tab is the selected one
 * and this session's is not, for ROOM_HANDOVER_DEBOUNCE_MS, and that room is
 * not one that was deliberately ended here. Presence need not be 'active' —
 * a recording running on this Mac, and a tab just switched, is the evidence
 * somebody is here — but a locked Mac hands nothing over.
 */
export function judgeRoomHandOver(input: RoomHandOverInput):
  { verdict: 'keep' } | { verdict: 'wait' | 'ask-calendar'; code: string } {
  const { sessionCode, eventEndsAt, tab, presence, ended, frontSeen, pending, now } = input;
  const keep = { verdict: 'keep' as const };
  if (!sessionCode || !tab) return keep;
  if (eventEndsAt == null || !Number.isFinite(eventEndsAt) || now < eventEndsAt) return keep;
  if (presence.idleState === 'locked') return keep;
  if (tab.activeCodes.includes(sessionCode)) return keep;
  // …and the other room's tab must have been in front of the owner, not
  // merely selected in some window.
  const others = tab.activeCodes.filter((c) => c !== sessionCode && frontSeen.has(c) && !roomEndBlocks(ended.get(c), now));
  if (others.length === 0) return keep;
  // Stay with the room already being watched, if it is still a candidate.
  const code = pending && others.includes(pending.code) ? pending.code : others[0];
  const since = pending && pending.code === code ? pending.since : null;
  if (since === null || now - since < ROOM_HANDOVER_DEBOUNCE_MS) return { verdict: 'wait', code };
  return { verdict: 'ask-calendar', code };
}

/**
 * The calendar side of judgeRoomHandOver: a non-declined event carrying the
 * new room's code that is in progress, or starts within
 * ROOM_NEXT_EVENT_LEAD_MS. Without one, the other tab is just another tab.
 */
export function findRoomHandOverEvent(
  events: readonly CalendarEvent[],
  code: string,
  frontSeen: ReadonlyMap<string, number>,
  now: number,
): CalendarEvent | null {
  const seenAt = frontSeen.get(code);
  if (seenAt === undefined) return null;
  let best: CalendarEvent | null = null;
  let bestStart = -Infinity;
  for (const ev of events) {
    if (meetCodeOf(ev.meetUrl) !== code) continue;
    if (ev.rsvp === 'declined' || ev.allDay) continue;
    const start = Date.parse(ev.start);
    const end = Date.parse(ev.end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    if (now < start - ROOM_NEXT_EVENT_LEAD_MS || now >= end) continue;
    if (end - start > ROOM_MAX_EVENT_MS) continue;
    // Same frontmost window as a fresh start.
    if (seenAt < start - ROOM_FRONT_EARLY_MS) continue;
    if (start > bestStart) { best = ev; bestStart = start; }
  }
  return best;
}

export type RoomPromptSkip =
  | 'recording'
  | 'not-in-use'
  | 'in-a-call'
  | 'declined'
  | 'all-day'
  | 'not-a-meeting'
  | 'solo'
  | 'not-started'
  | 'too-late'
  | 'too-long';

export interface RoomPromptContext {
  now: number;
  /** Something is being recorded right now. */
  recording: boolean;
  presence: PresenceSample;
  /** The detector reports a call (Meet tab + browser mic) on this Mac. */
  inMeet: boolean;
}

/**
 * The half of the prompt rule that needs no event — checked first, so the
 * Mac nobody is at never reads the calendar for it. null = go on.
 */
export function roomPromptBlockedNow(ctx: RoomPromptContext): RoomPromptSkip | null {
  if (ctx.recording) return 'recording';
  // Stricter than the mic-held gate, like room mode: 'unknown' is not "in
  // use". A question on the wrong Mac is only noise, but nobody is there
  // to answer it either.
  const presence = judgeActiveMeetPresence(ctx.presence);
  if (!(presence.start && presence.reason === 'active')) return 'not-in-use';
  // A call is on here and something else decided not to record it (latch,
  // cooldown, a failed start) — a second question about it is noise.
  if (ctx.inMeet) return 'in-a-call';
  return null;
}

/**
 * Should this event get the "record?" prompt? The caller makes it one
 * prompt per event and skips events it already recorded; this decides
 * whether it is a meeting the owner said yes to, with other people in it,
 * far enough in that a Meet join would have started a recording by now.
 *
 * Deliberately NOT limited to events without a Meet link: nearly every
 * company meeting carries one, whether or not anyone in the room opens it.
 * And not withheld when its Meet tab is open either — a tab room mode
 * declined (not selected, not in Chrome / Arc) leaves the meeting just as
 * unrecorded, and this question is the net under those refusals.
 */
export function judgeRoomPrompt(
  ev: CalendarEvent,
  ctx: RoomPromptContext,
): { prompt: true } | { prompt: false; reason: RoomPromptSkip } {
  const no = (reason: RoomPromptSkip) => ({ prompt: false as const, reason });
  const blocked = roomPromptBlockedNow(ctx);
  if (blocked) return no(blocked);
  if (ev.allDay) return no('all-day');
  // Working location, out of office, focus time, birthdays, Gmail imports.
  if (ev.eventType != null && ev.eventType !== 'default') return no('not-a-meeting');
  // Only a decline rules a meeting out. Not yet answered, or "maybe", is
  // still a meeting the owner may well be sitting in — and this is a
  // question, not a recording.
  if (ev.rsvp === 'declined') return no('declined');
  const others = (ev.attendees ?? []).filter((a) => !a.self && !a.resource && a.rsvp !== 'declined');
  if (others.length === 0) return no('solo');
  const start = Date.parse(ev.start);
  const end = Date.parse(ev.end);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return no('not-started');
  if (end - start > ROOM_MAX_EVENT_MS) return no('too-long');
  if (ctx.now < start + ROOM_PROMPT_GRACE_MS) return no('not-started');
  if (ctx.now >= end - ROOM_PROMPT_TAIL_MS) return no('too-late');
  return { prompt: true };
}

/**
 * What a stop leaves behind for room mode: how the room's recording ended
 * (every stop — roomEndBlocks decides which endings block), and whether the
 * owner ended it by hand.
 */
export function stopLeaves(stop: {
  meetCode?: string | null; reason: string; now: number;
  /** The recording was following the mic: not a room session, not manual. */
  micHeld?: boolean;
}): {
  endedRoom: { code: string; ended: RoomEnded } | null;
  manuallyStopped: boolean;
} {
  const ended: RoomEnded = { at: stop.now, reason: stop.reason, ...(stop.micHeld ? { mic: true } : {}) };
  return {
    endedRoom: stop.meetCode ? { code: stop.meetCode, ended } : null,
    manuallyStopped: stop.reason === 'manual-ipc' || stop.reason === ROOM_DECLINED_STOP,
  };
}

/**
 * A call just ended (the detector's mic-released transition) with Meet tabs
 * still open. Which rooms does that close to room mode? ONLY rooms known to
 * be that call's — never "whatever tab is selected", which is as likely the
 * tab opened ahead of the next meeting.
 *
 * `callCodes` are the rooms of the mic-held recording that this very signal
 * ended on purpose. When there was none — the recording had died earlier —
 * the call's room is recognised by its record: a MIC recording of it ended
 * here within the TTL (that is the case this exists for: ffmpeg died, then
 * the call was left, and room mode would start on the "You left the
 * meeting" tab). A room session's incidental record does not qualify, and
 * neither does 'mic-released-early', which is deliberately left open. A
 * room a live room session is recording, and rooms already closed, are
 * left alone.
 */
export function roomsClosedByLeaving(input: {
  callCodes: readonly string[];
  tabCodes: readonly string[];
  liveRoomCodes: readonly string[];
  ended: ReadonlyMap<string, RoomEnded>;
  now: number;
}): string[] {
  const { callCodes, tabCodes, liveRoomCodes, ended, now } = input;
  const candidates = callCodes.length > 0
    ? tabCodes.filter((c) => callCodes.includes(c))
    : tabCodes.filter((c) => {
      const e = ended.get(c);
      return e !== undefined && e.mic === true && e.reason !== 'mic-released-early' && now - e.at < ROOM_BLOCK_TTL_MS;
    });
  return candidates.filter((c) => !liveRoomCodes.includes(c) && !roomEndBlocks(ended.get(c), now));
}

/**
 * The prompt's Start button. Not while anything is capturing; and not while
 * an earlier take of the SAME event is still being transcribed or uploaded —
 * the status row is keyed by event id, and that pipeline would mark the new,
 * live take 'done'.
 */
export function mayStartFromPrompt(
  rows: ReadonlyArray<{ eventId: string; state: string }>,
  eventId: string,
): 'ok' | 'recording' | 'same-event-busy' {
  if (rows.some((r) => r.state === 'recording')) return 'recording';
  const own = rows.find((r) => r.eventId === eventId);
  return own && (own.state === 'processing' || own.state === 'uploading') ? 'same-event-busy' : 'ok';
}

/**
 * A room session whose targeted tab probe could not answer, on a detector
 * signal. Before its end the calendar window keeps it, as for any
 * recording. AT its end tick() is retrying that same probe
 * (judgeRoomOverrun → 'retry'); the signal path must leave the decision
 * there instead of stopping it for "no calendar window".
 */
export function unknownProbeLeftToTick(input: {
  room: 'tab' | 'prompt' | undefined; endsAt: number | undefined; now: number;
}): boolean {
  if (input.room !== 'tab' || input.endsAt === undefined) return false;
  return input.now >= input.endsAt && input.now - input.endsAt < ROOM_END_PROBE_RETRY_MS;
}

/**
 * May the "record?" prompt still be shown for an event, given what already
 * happened to it? Once per event; not while a take of it is capturing; and
 * not after its recording was ended on purpose. A recording that merely
 * fell over does not use up the question.
 */
export function promptOpenFor(input: {
  prompted: boolean;
  capturing: boolean;
  lastStopReason: string | undefined;
}): boolean {
  if (input.prompted || input.capturing) return false;
  return input.lastStopReason === undefined || input.lastStopReason === ROOM_UNANSWERED_STOP || !roomStopIsDeliberate(input.lastStopReason);
}

// ── What must survive an app restart ────────────────────────────────────

/**
 * The recorder's memory of what it must not do again, kept in a per-device
 * file: without it a relaunch (an update, a crash) restarts a room recording
 * the owner stopped by hand, and asks about a meeting it already asked
 * about.
 */
export interface RecorderMemory {
  /** room code → how its last recording here ended. */
  endedRooms: Record<string, RoomEnded>;
  /** event id → that event's end (ms): the "record?" prompt was answered, or withdrawn by a recording. */
  prompted: Record<string, number>;
  /** event id → when the owner stopped its recording by hand. */
  manuallyStopped: Record<string, number>;
  /**
   * room code → when the recorder switched away from it (a hand-over or a
   * grace split). Without it a relaunch forgot "just left": the still-open
   * tab of the previous meeting could take the recording back.
   */
  leftRooms: Record<string, number>;
}

export function emptyRecorderMemory(): RecorderMemory {
  return { endedRooms: {}, prompted: {}, manuallyStopped: {}, leftRooms: {} };
}

/**
 * Drop what has lapsed: ended rooms and manual stops after ROOM_BLOCK_TTL_MS,
 * prompts once their event is over, left rooms after LEFT_ROOM_TTL_MS (and a
 * time in the future, which would otherwise never lapse).
 */
export function pruneRecorderMemory(memory: RecorderMemory, now: number): RecorderMemory {
  const out = emptyRecorderMemory();
  for (const [code, e] of Object.entries(memory.endedRooms)) {
    if (now - e.at < ROOM_BLOCK_TTL_MS) out.endedRooms[code] = e;
  }
  for (const [id, end] of Object.entries(memory.prompted)) {
    if (now < end) out.prompted[id] = end;
  }
  for (const [id, at] of Object.entries(memory.manuallyStopped)) {
    if (now - at < ROOM_BLOCK_TTL_MS) out.manuallyStopped[id] = at;
  }
  for (const [code, at] of Object.entries(memory.leftRooms ?? {})) {
    if (at <= now && now - at < LEFT_ROOM_TTL_MS) out.leftRooms[code] = at;
  }
  return out;
}

/** Read the file's text back. Anything unreadable is an empty memory, never a throw. */
export function parseRecorderMemory(raw: string | null | undefined, now: number): RecorderMemory {
  const out = emptyRecorderMemory();
  if (!raw) return out;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return out; }
  if (!parsed || typeof parsed !== 'object') return out;
  const p = parsed as Record<string, unknown>;
  const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
  const entries = (v: unknown): Array<[string, unknown]> =>
    (v && typeof v === 'object' && !Array.isArray(v) ? Object.entries(v as Record<string, unknown>) : []);
  for (const [code, e] of entries(p.endedRooms)) {
    const r = e as { at?: unknown; reason?: unknown } | null;
    const r2 = e as { mic?: unknown } | null;
    if (r && num(r.at) && typeof r.reason === 'string') {
      out.endedRooms[code] = { at: r.at, reason: r.reason, ...(r2?.mic === true ? { mic: true } : {}) };
    }
  }
  for (const [id, end] of entries(p.prompted)) if (num(end)) out.prompted[id] = end;
  for (const [id, at] of entries(p.manuallyStopped)) if (num(at)) out.manuallyStopped[id] = at;
  // Older files have no leftRooms: nothing was left, as before.
  for (const [code, at] of entries(p.leftRooms)) if (code && num(at)) out.leftRooms[code] = at;
  return pruneRecorderMemory(out, now);
}
