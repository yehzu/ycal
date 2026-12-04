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
//   START    the room's tab is the SELECTED tab of a browser window here
//            (a synced tab sits unselected in the sidebar), this Mac is in
//            use, and a calendar event carrying that room code is in
//            progress. A room this Mac already recorded (a restart after
//            ffmpeg died) needs neither the selected tab nor the presence.
//   STOP     the tab is gone from every window for ROOM_TAB_GONE_DEBOUNCE_MS,
//            or the event ends — extended while the tab stays open, but only
//            up to ROOM_OVERRUN_MAX_MS, so a forgotten tab costs at most
//            that much.
//   NO LOOP  once a recording of a room has ended here for any reason but
//            a dead ffmpeg, room mode does not start that room again until
//            the tab is closed. Sleep counts as an end: a lid closed under a
//            room session is somebody walking out, and the tab is still
//            there when it opens again at their desk.
//   HANDOVER a recording that started with the mic (the green room holds
//            it) and lost it within ROOM_HANDOVER_MAX_MS, with the tab
//            still open and the event still running, switched to Companion
//            mode: it carries on as a room session instead of stopping.
//            Later than that it is somebody leaving the call, and it stops
//            as it always did.
//   PROMPT   nothing recording a few minutes into an accepted event with
//            other people in it (no Meet tab — a physical room — or a tab
//            the rules above declined): ask once, on the Mac that is in
//            use. Never a silent start.
//
// Pure on purpose, like activeMeetPresence: main samples the probes and the
// calendar, and the verdicts are testable without Electron
// (tests/room-mode/check.mjs).

import type { CalendarEvent, RecorderRoomTab } from './types';
import {
  type PresenceSample, isResumingMeet, judgeActiveMeetPresence,
} from './activeMeetPresence';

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
/** The prompt waits this long after the event starts, so a Meet join can win. */
export const ROOM_PROMPT_GRACE_MS = 3 * 60_000;
/** No prompt this close to the event's end. */
export const ROOM_PROMPT_TAIL_MS = 5 * 60_000;
/** Same ceiling the calendar trigger uses: longer than this is a block, not a meeting. */
export const ROOM_MAX_EVENT_MS = 4 * 60 * 60_000;

/**
 * Stops after which the same room may be started again by room mode: the
 * meeting is still on, the recording just fell over. Every other stop — the
 * event ended, the tab was closed, the user stopped it, the call was left,
 * the Mac went to sleep — closes the room until its tab goes away.
 *
 * 'system-suspend' is deliberately absent. With the mic held, a call that
 * survives a sleep proves itself by holding the mic again. A room session
 * has only its tab, and the common sleep is the lid closing at the end of
 * the meeting with the tab still open and the event not yet over.
 */
export const ROOM_RESTARTABLE_STOP_REASONS: ReadonlySet<string> = new Set(['ffmpeg-exited']);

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
 * Parse the room-tab probe's output: one `active|<url>` line per window
 * whose selected tab is on meet.google.com, one `tab|<url>` line per such
 * tab anywhere. Only meeting pages count.
 */
export function parseRoomTabs(raw: string): { codes: string[]; activeCodes: string[] } {
  const codes = new Set<string>();
  const active = new Set<string>();
  for (const line of raw.split(/\r?\n/)) {
    const bar = line.indexOf('|');
    if (bar < 0) continue;
    const kind = line.slice(0, bar).trim();
    const code = meetingPageCode(line.slice(bar + 1));
    if (!code) continue;
    if (kind === 'active') { active.add(code); codes.add(code); }
    else if (kind === 'tab') codes.add(code);
  }
  return { codes: [...codes], activeCodes: [...active] };
}

export type RoomStartSkip =
  | 'cooldown'
  | 'no-room-code'
  | 'room-already-ended-here'
  | 'locked'
  | 'idle'
  | 'presence-unknown'
  | 'tab-not-selected';

export type RoomStartVerdict =
  | { start: true; codes: string[]; resuming: string[] }
  | { start: false; reason: RoomStartSkip };

export interface RoomStartInput {
  tab: Pick<RecorderRoomTab, 'codes' | 'activeCodes'>;
  presence: PresenceSample;
  /** resumeKeys() → ms, the recorder's memory of meetings this Mac recorded. */
  recentMeets: ReadonlyMap<string, number>;
  /** room code → ms a recording of it ended here (see ROOM_RESTARTABLE_STOP_REASONS). */
  endedCodes: ReadonlyMap<string, number>;
  /** Inside the cooldown that follows every stop. */
  cooldown: boolean;
  now: number;
}

/**
 * The cheap half of the room-mode start: everything that can be decided
 * without the calendar, so the Mac that should stay quiet never calls
 * Google. A `start` lists the room codes worth looking up, most likely
 * first; findRoomModeEvent() then needs one of them to be in progress.
 *
 * Presence here is stricter than the mic-held gate: 'unknown' does not
 * start. With the mic held, a failed presence probe must not cost a real
 * meeting; here the tab is all there is, and a tab is what the idle Mac
 * has too.
 */
export function judgeRoomModeStart(input: RoomStartInput): RoomStartVerdict {
  const { tab, presence, recentMeets, endedCodes, cooldown, now } = input;
  if (cooldown) return { start: false, reason: 'cooldown' };
  if (tab.codes.length === 0) return { start: false, reason: 'no-room-code' };
  const open = tab.codes.filter((c) => {
    const at = endedCodes.get(c);
    return at === undefined || now - at >= ROOM_BLOCK_TTL_MS;
  });
  if (open.length === 0) return { start: false, reason: 'room-already-ended-here' };
  const resuming = open.filter((c) => isResumingMeet({ roomCode: c }, recentMeets, now));
  const verdict = judgeActiveMeetPresence(presence);
  const present = verdict.start && verdict.reason === 'active';
  const selected = present ? open.filter((c) => tab.activeCodes.includes(c) && !resuming.includes(c)) : [];
  const codes = [...resuming, ...selected];
  if (codes.length > 0) return { start: true, codes, resuming };
  if (!verdict.start) return { start: false, reason: verdict.reason };
  if (!present) return { start: false, reason: 'presence-unknown' };
  return { start: false, reason: 'tab-not-selected' };
}

/**
 * The calendar half: the event that is in progress right now for one of the
 * room codes (in the order given). Not declined, not all-day, not a
 * multi-hour block. No event → no room-mode start: the event's end is what
 * keeps a forgotten tab from recording for ever.
 */
export function findRoomModeEvent(
  events: readonly CalendarEvent[],
  codes: readonly string[],
  now: number,
): { event: CalendarEvent; code: string } | null {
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
    if (best) return { event: best, code };
  }
  return null;
}

export interface MicReleasedInput {
  /** Room code of the recording (from its calendar event). */
  meetCode?: string | null;
  /** Room codes still open in a browser tab, from the same probe. */
  tabCodes: readonly string[];
  /** The recording belongs to a real calendar event (not an ad-hoc Meet). */
  hasCalendarEvent: boolean;
  startedAt: number;
  endsAt?: number | null;
  now: number;
}

/**
 * The browser released the mic under a recording that started with it.
 * 'handover' = it switched to Companion mode, keep recording as a room
 * session; 'stop' = the call was left, as before.
 */
export function judgeMicReleased(input: MicReleasedInput): 'handover' | 'stop' {
  const { meetCode, tabCodes, hasCalendarEvent, startedAt, endsAt, now } = input;
  if (!meetCode || !tabCodes.includes(meetCode)) return 'stop';
  if (!hasCalendarEvent || endsAt == null || !(now < endsAt)) return 'stop';
  if (now - startedAt > ROOM_HANDOVER_MAX_MS) return 'stop';
  return 'handover';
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
export function judgeRoomOverrun(extendedMs: number, stepMs: number, tabOpen: boolean | null): 'extend' | 'stop' {
  return tabOpen === true && extendedMs + stepMs <= ROOM_OVERRUN_MAX_MS ? 'extend' : 'stop';
}

export type RoomPromptSkip =
  | 'recording'
  | 'not-in-use'
  | 'in-a-call'
  | 'not-accepted'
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
  // rsvp is null on an event the owner created without an attendee record
  // for themselves; with other people in it, that is still their meeting.
  if (ev.rsvp !== 'accepted' && ev.rsvp !== null) return no('not-accepted');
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
