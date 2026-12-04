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
//   NO LOOP  once a recording of a room has ended here, room mode does not
//            start that room again until its tab has been confirmed closed
//            for ROOM_TAB_GONE_DEBOUNCE_MS (a failed probe is "unknown",
//            never "closed"). The one exception is a recording that ended
//            because ffmpeg died: that room may start again — through the
//            same checks as any start, never around them. The table is
//            kept on disk, so an app restart does not forget it.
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
/** The prompt waits this long after the event starts, so a Meet join can win. */
export const ROOM_PROMPT_GRACE_MS = 3 * 60_000;
/** No prompt this close to the event's end. */
export const ROOM_PROMPT_TAIL_MS = 5 * 60_000;
/** Same ceiling the calendar trigger uses: longer than this is a block, not a meeting. */
export const ROOM_MAX_EVENT_MS = 4 * 60 * 60_000;

/** A handed-over session is re-checked this long after the handover. */
export const ROOM_HANDOVER_CHECK_MS = 10 * 60_000;
/** The browser must hold the mic in the session's own room this long before a room session follows the mic. */
export const ROOM_PROMOTE_DEBOUNCE_MS = 60_000;

/**
 * The one stop after which room mode may start the same room again: the
 * meeting is still on, the recording just fell over. Every other stop — the
 * event ended, the tab was closed, the user stopped it, the call was left,
 * the Mac went to sleep (the lid closes when the meeting does) — closes the
 * room until its tab goes away.
 */
export const ROOM_RESTARTABLE_STOP_REASON = 'ffmpeg-exited';

/** How a recording of a room last ended on this Mac. */
export interface RoomEnded { at: number; reason: string }

/** Does that ending still keep room mode from starting the room? */
export function roomEndBlocks(ended: RoomEnded | undefined, now: number): boolean {
  if (!ended) return false;
  if (ended.reason === ROOM_RESTARTABLE_STOP_REASON) return false;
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
 * no shortcut: the only thing a restart after a dead ffmpeg is spared is the
 * block that every other ending leaves (roomEndBlocks).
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
 * point since that event began. No event → no room-mode start: the event's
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
    if (seenAt === undefined || seenAt < bestStart) continue;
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
  tab: Pick<RecorderRoomTab, 'codes' | 'activeCodes'> | null;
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
 *   'stop'     — the call was left, as before.
 */
export function judgeMicReleased(input: MicReleasedInput): 'revert' | 'handover' | 'stop' {
  const { origin, meetCode, tab, presence, hasCalendarEvent, startedAt, eventEndsAt, now } = input;
  if (origin) return 'revert';
  if (!meetCode || !tab || !tab.activeCodes.includes(meetCode)) return 'stop';
  if (!inUse(presence)) return 'stop';
  if (!hasCalendarEvent || eventEndsAt == null || !(now < eventEndsAt)) return 'stop';
  if (now - startedAt > ROOM_HANDOVER_MAX_MS) return 'stop';
  return 'handover';
}

/**
 * The second look at a session that moved into room mode on a mic release.
 * The release itself is ambiguous (Companion mode, or a call left with the
 * tab still up), so ROOM_HANDOVER_CHECK_MS later the recording stops if the
 * room's tab is no longer the selected one, or the Mac is locked.
 *
 * Input idleness alone keeps it going — unlike a START, which needs the Mac
 * actively in use. Someone sitting in a meeting does not touch the laptop;
 * stopping on idle would end exactly the recordings room mode is for.
 * 'locked' is what powerMonitor can tell apart from idle (a closed lid
 * suspends the Mac, which stops every recording anyway; a display merely
 * asleep is not distinguishable unless it also locks). 'unknown' keeps
 * recording too. `selected` is null when this signal carried no tab
 * reading; the check then waits for one.
 */
export function judgeHandoverCheckpoint(input: {
  since: number; now: number; selected: boolean | null; presence: PresenceSample;
}): 'pending' | 'confirmed' | 'stop' {
  if (input.now - input.since < ROOM_HANDOVER_CHECK_MS) return 'pending';
  if (input.selected === null) return 'pending';
  return input.selected && input.presence.idleState !== 'locked' ? 'confirmed' : 'stop';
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

/**
 * What a stop leaves behind for room mode: how the room's recording ended
 * (every stop — roomEndBlocks decides which endings block), and whether the
 * owner ended it by hand.
 */
export function stopLeaves(stop: { meetCode?: string | null; reason: string; now: number }): {
  endedRoom: { code: string; ended: RoomEnded } | null;
  manuallyStopped: boolean;
} {
  return {
    endedRoom: stop.meetCode ? { code: stop.meetCode, ended: { at: stop.now, reason: stop.reason } } : null,
    manuallyStopped: stop.reason === 'manual-ipc',
  };
}

/**
 * A call just ended (the detector's mic-released transition) with Meet tabs
 * still open. Which rooms does that close to room mode? All of them, except
 * a room a live room session is recording (a handover just took it) and
 * rooms already closed. This covers the call whose recording died earlier
 * (ffmpeg): nothing was running for a stop to mark, and the room's
 * 'ffmpeg-exited' entry would otherwise let room mode start on the
 * "You left the meeting" tab.
 */
export function roomsClosedByLeaving(input: {
  tabCodes: readonly string[];
  liveRoomCodes: readonly string[];
  ended: ReadonlyMap<string, RoomEnded>;
  now: number;
}): string[] {
  return input.tabCodes.filter((c) => !input.liveRoomCodes.includes(c) && !roomEndBlocks(input.ended.get(c), input.now));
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
  /** event id → that event's end (ms): the "record?" prompt was shown. */
  prompted: Record<string, number>;
  /** event id → when the owner stopped its recording by hand. */
  manuallyStopped: Record<string, number>;
}

export function emptyRecorderMemory(): RecorderMemory {
  return { endedRooms: {}, prompted: {}, manuallyStopped: {} };
}

/** Drop what has lapsed: ended rooms and manual stops after ROOM_BLOCK_TTL_MS, prompts once their event is over. */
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
    if (r && num(r.at) && typeof r.reason === 'string') out.endedRooms[code] = { at: r.at, reason: r.reason };
  }
  for (const [id, end] of entries(p.prompted)) if (num(end)) out.prompted[id] = end;
  for (const [id, at] of entries(p.manuallyStopped)) if (num(at)) out.manuallyStopped[id] = at;
  return pruneRecorderMemory(out, now);
}
