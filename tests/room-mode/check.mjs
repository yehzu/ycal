// Room mode: recording a meeting the browser never holds the mic for —
// framework-free, like tests/presence.
//
//   npm run test:room-mode
//
// The rules are pure (@shared/roomMode): main samples the tab probe, the
// presence and the calendar and hands them over. esbuild only supplies the
// `@shared/*` alias that tsconfig gives the app.
//
// The cases that earn this file: in a meeting room the laptop joins in
// Companion mode and the browser never opens the mic, so activeMeet either
// never started or stopped ~100 s in when the green room let go of it. The
// ways of being wrong in the other direction are a tab left open after the
// meeting that records the office all afternoon, and a tab Arc synced onto
// the other Mac that records there too — so every "start" case below has
// its negative twin.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const built = await esbuild.build({
  stdin: {
    contents: "export * from '@shared/roomMode'; export { resumeKeys } from '@shared/activeMeetPresence'; export { MEET_SWITCH_BACK_TTL_MS } from '@shared/backToBack';",
    resolveDir: ROOT,
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
  alias: { '@shared': path.join(ROOT, 'src/shared') },
});
const {
  parseRoomTabs, meetingPageCode, meetCodeOf, probeErrorMeansNoBrowser,
  observeTabs, trackTabAbsence, roomEndBlocks, stopLeaves, roomsClosedByLeaving,
  judgeRoomModeStart, findRoomModeEvent, initialEnds,
  judgeMicReleased, judgeHandoverCheckpoint, judgeRoomPromotion,
  judgeRoomTabGone, judgeRoomOverrun, judgeRoomPrompt, roomPromptBlockedNow,
  roomStopIsDeliberate, recoveredOriginalEndsAt, targetedProbeVerdict, createSingleFlight,
  judgeRoomHandOver, findRoomHandOverEvent, promptOpenFor, mayStartFromPrompt,
  unknownProbeLeftToTick, asksAfterEarlyRelease, promptGoesOnAsCall, roomAutoStartAllowed, settleWithin, ROOM_AUTO_START_MAX,
  ROOM_HANDOVER_DEBOUNCE_MS, ROOM_NEXT_EVENT_LEAD_MS, ROOM_FRONT_EARLY_MS, ROOM_END_PROBE_RETRY_MS,
  emptyRecorderMemory, pruneRecorderMemory, parseRecorderMemory,
  ROOM_OVERRUN_MAX_MS, ROOM_TAB_GONE_DEBOUNCE_MS, ROOM_HANDOVER_MAX_MS,
  ROOM_HANDOVER_CHECK_MS, ROOM_PROMOTE_DEBOUNCE_MS,
  ROOM_BLOCK_TTL_MS, ROOM_PROMPT_GRACE_MS, ROOM_PROMPT_TAIL_MS,
  LEFT_ROOM_TTL_MS, MEET_SWITCH_BACK_TTL_MS,
} = await import(
  'data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].text).toString('base64')
);

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = Date.parse('2026-12-08T02:10:00Z');   // ten minutes into the 10:00 (UTC+8) meeting
const EVENT_START = NOW - 10 * MIN;
const iso = (ms) => new Date(ms).toISOString();
const ROOM = 'abc-defg-hij';
const OTHER = 'xyz-wxyz-xyz';

const ACTIVE = { idleState: 'active', idleSecs: 4 };
const IDLE = { idleState: 'idle', idleSecs: 1800 };
const LOCKED = { idleState: 'locked', idleSecs: 20 };
const UNKNOWN = { idleState: 'unknown', idleSecs: NaN };

// The room-mode start gate as meetRecorder calls it. `ended` is a list of
// [code, msAgo, reason]: how recordings of rooms ended here. `seen` is a
// list of [code, msAgo]: when a room's tab was last in the frontmost
// window of the frontmost app. The default is the clean Companion join.
const endedMap = (ended) => new Map(ended.map(([code, ago, reason = 'tick-endsAt-reached', mic]) => [code, { at: NOW - ago, reason, ...(mic ? { mic: true } : {}) }]));
const seenMap = (seen) => new Map(seen.map(([code, ago]) => [code, NOW - ago]));
const start = ({
  codes = [ROOM], activeCodes = [ROOM], frontCodes = [ROOM], presence = ACTIVE,
  ended = [], seen = [[ROOM, 30_000]], cooldown = false,
} = {}) => judgeRoomModeStart({
  tab: { codes, activeCodes, frontCodes }, presence,
  ended: endedMap(ended), frontSeen: seenMap(seen), cooldown, now: NOW,
});

// A calendar event; the default is the meeting in progress in ROOM, accepted,
// with one other person, started ten minutes ago and an hour long.
const event = (over = {}) => ({
  id: 'ev1', calendarId: 'c', accountId: 'a',
  start: iso(EVENT_START), end: iso(NOW + 50 * MIN), allDay: false,
  title: 'Weekly sync', location: null, description: null, color: '#000', colorId: null,
  htmlLink: null, status: 'confirmed', eventType: 'default', rsvp: 'accepted',
  meetUrl: `meet.google.com/${ROOM}`,
  attendees: [{ email: 'b@example.com', name: 'B', organizer: true, self: false, rsvp: 'accepted', optional: false, resource: false, additionalGuests: 0 }],
  ...over,
});
const found = (events, { codes = [ROOM], seen = [[ROOM, 30_000], [OTHER, 30_000]], now = NOW } = {}) => {
  const hit = findRoomModeEvent(events, codes, seenMap(seen), now);
  return 'skip' in hit ? hit.skip : [hit.event.id, hit.code];
};

// The whole automatic start, both halves, the way considerRoomModeStart
// chains them: gate → calendar. true = a recording would start.
const wouldStart = (gateOpts = {}, events = [event()]) => {
  const gate = start(gateOpts);
  if (!gate.start) return false;
  const hit = findRoomModeEvent(events, gate.codes, seenMap(gateOpts.seen ?? [[ROOM, 30_000]]), NOW);
  return !('skip' in hit);
};

const released = (over = {}) => judgeMicReleased({
  meetCode: ROOM, tab: { codes: [ROOM], activeCodes: [ROOM] }, presence: ACTIVE,
  hasCalendarEvent: true, startedAt: NOW - 2 * MIN, eventEndsAt: NOW + 50 * MIN, now: NOW, ...over,
});

const prompt = (ev = event(), ctx = {}) => {
  const v = judgeRoomPrompt(ev, { now: NOW, recording: false, presence: ACTIVE, inMeet: false, ...ctx });
  return v.prompt ? 'prompt' : v.reason;
};

// Companion mode into the next meeting, as considerRoomHandOver chains it:
// the tab side (judgeRoomHandOver) and then the calendar side. The default
// is the clean walk-over: recording ROOM, whose event ended 2 min ago; OTHER
// has been the selected tab for the whole debounce and its event starts now.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nextEvent = (over = {}) => event({ id: 'evNext', meetUrl: `meet.google.com/${OTHER}`, start: iso(NOW), end: iso(NOW + 30 * MIN), ...over });
const handOver = ({
  eventEndsAt = NOW - 2 * MIN, activeCodes = [OTHER], presence = IDLE, ended = [],
  pending = { code: OTHER, since: NOW - ROOM_HANDOVER_DEBOUNCE_MS }, events = [nextEvent()],
  seen = [[OTHER, 30_000]],
} = {}) => {
  const frontSeen = seenMap(seen);
  const v = judgeRoomHandOver({
    sessionCode: ROOM, eventEndsAt, tab: { activeCodes }, presence, ended: endedMap(ended), frontSeen, pending, now: NOW,
  });
  if (v.verdict !== 'ask-calendar') return v.verdict;
  return findRoomHandOverEvent(events, v.code, frontSeen, NOW) ? `hand over to ${v.code}` : 'no event';
};

// A run of detector signals through the "is every Meet tab closed?" tracker,
// as handleMeetSignal feeds it: [msFromStart, signal] → the times at which
// the ended-rooms table would be cleared.
const NO_TAB = { inMeet: false, roomTab: null, tabProbe: 'ok' };
const PROBE_FAILED = { inMeet: false, roomTab: null, tabProbe: 'unknown' };
const TAB_NO_MIC = { inMeet: false, roomTab: { codes: [ROOM] }, tabProbe: 'ok' };
const IN_CALL = { inMeet: true, tabProbe: 'ok' };
const clearedAt = (signals) => {
  let since = null;
  const cleared = [];
  for (const [t, sig] of signals) {
    const r = trackTabAbsence(since, observeTabs(sig), NOW + t);
    since = r.absentSince;
    if (r.gone) cleared.push(t);
  }
  return cleared;
};

// The wiring, read from source. The decisions themselves are exercised
// above through the same functions the recorder calls; these only check
// that the recorder still routes through them.
const REC = fs.readFileSync(path.join(ROOT, 'src/main/meetRecorder.ts'), 'utf8');
const DET = fs.readFileSync(path.join(ROOT, 'src/main/meetDetector.ts'), 'utf8');
const ARCHIVE = fs.readFileSync(path.join(ROOT, 'src/main/meetingArchive.ts'), 'utf8');
const bodyOf = (src, signature) => {
  const at = src.indexOf(signature);
  return at < 0 ? '' : src.slice(at, src.indexOf('\n}\n', at));
};
const HANDLE = bodyOf(REC, 'async function handleMeetSignal(');
const LEFT_MEET = HANDLE.slice(HANDLE.indexOf('} else {'));
const CONSIDER = bodyOf(REC, 'async function considerRoomModeStart(');
const PROMPT = bodyOf(REC, 'async function promptForRoomMeetings(');
const TICK = bodyOf(REC, 'async function tick(');
const STOP = bodyOf(REC, 'async function stopRecording(');
const START = bodyOf(REC, 'async function startRecording(');
const before = (body, first, second) => {
  const a = body.indexOf(first);
  const b = body.indexOf(second);
  return a >= 0 && b > a;
};

const CASES = [
  // ── The tab probe's output ────────────────────────────────────────────
  ['a meeting page is a room; landing, new and lookup pages are not',
    () => [
      meetingPageCode(`https://meet.google.com/${ROOM}`),
      meetingPageCode(`https://meet.google.com/${ROOM}?authuser=0&pli=1`),
      meetingPageCode('https://meet.google.com/landing'),
      meetingPageCode('https://meet.google.com/new'),
      meetingPageCode(`https://meet.google.com/lookup/${ROOM}`),
      meetingPageCode('https://meet.google.com/'),
    ], [ROOM, ROOM, null, null, null, null]],
  ["a calendar event's meetUrl (no protocol) yields its code",
    () => [meetCodeOf(`meet.google.com/${ROOM}`), meetCodeOf(undefined), meetCodeOf('zoom.us/j/123')],
    [ROOM, null, null]],
  ['the probe lists every room, the ones selected in a window, and the front window\'s',
    () => parseRoomTabs([
      `front|https://meet.google.com/${ROOM}?authuser=0`,
      `tab|https://meet.google.com/${ROOM}?authuser=0`,
      `active|https://meet.google.com/${OTHER}`,
      `tab|https://meet.google.com/${OTHER}`,
      'tab|https://meet.google.com/landing',
      '',
    ].join('\n')),
    { codes: [ROOM, OTHER], activeCodes: [ROOM, OTHER], frontCodes: [ROOM] }],
  ['a selected landing page is not a selected room',
    () => parseRoomTabs(`front|https://meet.google.com/landing\ntab|https://meet.google.com/${ROOM}\n`),
    { codes: [ROOM], activeCodes: [], frontCodes: [] }],
  ['empty or garbled probe output → no rooms',
    () => [parseRoomTabs('').codes, parseRoomTabs('no\nmissing value').codes], [[], []]],
  ['a browser that is not installed or not running is an answer; a timeout is not',
    () => [
      probeErrorMeansNoBrowser('syntax error: Expected end of line but found property. (-2741)'),
      probeErrorMeansNoBrowser('execution error: Application isn’t running. (-600)'),
      probeErrorMeansNoBrowser('osascript timed out'),
      probeErrorMeansNoBrowser('execution error: Not authorized to send Apple events to Arc. (-1743)'),
    ], [true, true, false, false]],

  // ── R1: when the ended-rooms table may be forgotten ───────────────────
  ['what a signal says about Meet tabs: seen, confirmed absent, or could not look',
    () => [observeTabs(IN_CALL), observeTabs(TAB_NO_MIC), observeTabs(NO_TAB), observeTabs(PROBE_FAILED),
      observeTabs({ inMeet: false })],
    ['present', 'present', 'absent', 'unknown', 'unknown']],
  ['a single "no tab" signal clears nothing',
    () => clearedAt([[0, TAB_NO_MIC], [20_000, NO_TAB], [40_000, TAB_NO_MIC]]), []],
  ['no tab, confirmed, for the whole debounce → cleared (and not a moment before)',
    () => clearedAt([[0, NO_TAB], [20_000, NO_TAB], [40_000, NO_TAB], [60_000, NO_TAB], [80_000, NO_TAB], [100_000, NO_TAB]]),
    [100_000]],
  ['failed probes never clear it, however long they go on',
    () => clearedAt([0, 20, 40, 60, 80, 100, 120, 600].map((s) => [s * 1000, PROBE_FAILED])), []],
  ['a failed probe in the middle starts the count again',
    () => clearedAt([[0, NO_TAB], [40_000, NO_TAB], [80_000, PROBE_FAILED], [100_000, NO_TAB], [180_000, NO_TAB], [190_000, NO_TAB]]),
    [190_000]],
  ['the tab coming back starts the count again',
    () => clearedAt([[0, NO_TAB], [60_000, NO_TAB], [80_000, TAB_NO_MIC], [100_000, NO_TAB], [150_000, NO_TAB]]), []],

  // ── R1: which endings close a room, and what a restart is allowed ─────
  // F1: a stop is DELIBERATE unless it is on the short incidental list.
  ['a recording ended on purpose closes its room',
    () => ['manual-ipc', 'call-left', 'inMeet-false-mic-released', 'tick-endsAt-reached', 'autoRecord-toggled-off',
      'room-handed-over', 'meet-room-changed', 'start-failed', 'room-handover-unconfirmed']
      .map((reason) => [roomStopIsDeliberate(reason), roomEndBlocks({ at: NOW - MIN, reason }, NOW)]),
    Array(9).fill([true, true])],
  // The regression: at home, closing the Meet tab to leave a call.
  ['a mic call ended by closing its tab is deliberate: room closed, prompt closed',
    () => ['inMeet-false-targetedProbe-confirmed-gone', 'inMeet-false-no-calendar-window'].map((reason) => [
      roomStopIsDeliberate(reason),
      roomEndBlocks({ at: NOW - MIN, reason }, NOW),
      promptOpenFor({ prompted: false, capturing: false, lastStopReason: reason }),
    ]), [[true, true, false], [true, true, false]]],
  ['a reason nobody listed (a new one, a typo, "unspecified") is deliberate',
    () => ['some-new-reason', 'unspecified', ''].map((reason) => [roomStopIsDeliberate(reason), promptOpenFor({ prompted: false, capturing: false, lastStopReason: reason })]),
    Array(3).fill([true, false])],
  ['exactly five ways of falling over leave the room and the prompt open',
    () => ['system-suspend', 'room-tab-gone', 'room-probe-unknown-at-end', 'ffmpeg-exited', 'mic-released-early']
      .map((reason) => [roomStopIsDeliberate(reason), roomEndBlocks({ at: NOW - MIN, reason }, NOW),
        promptOpenFor({ prompted: false, capturing: false, lastStopReason: reason })]),
    Array(5).fill([false, false, true])],
  ['a room with no recorded ending is open; a block lapses after its TTL',
    () => [
      roomEndBlocks(undefined, NOW),
      roomEndBlocks({ at: NOW - ROOM_BLOCK_TTL_MS + 1, reason: 'manual-ipc' }, NOW),
      roomEndBlocks({ at: NOW - ROOM_BLOCK_TTL_MS, reason: 'manual-ipc' }, NOW),
    ], [false, true, false]],
  ['a stop writes down how the room ended, and whether it was by hand',
    () => [
      stopLeaves({ meetCode: ROOM, reason: 'manual-ipc', now: NOW }),
      stopLeaves({ meetCode: ROOM, reason: 'ffmpeg-exited', now: NOW }),
      stopLeaves({ meetCode: undefined, reason: 'tick-endsAt-reached', now: NOW }),
    ], [
      { endedRoom: { code: ROOM, ended: { at: NOW, reason: 'manual-ipc' } }, manuallyStopped: true },
      { endedRoom: { code: ROOM, ended: { at: NOW, reason: 'ffmpeg-exited' } }, manuallyStopped: false },
      { endedRoom: null, manuallyStopped: false },
    ]],
  ['a recording of this room already ended here, tab still open → no start',
    () => start({ ended: [[ROOM, 5 * MIN]] }), { start: false, reason: 'room-already-ended-here' }],
  ['after an incidental stop the room starts again — when every check of a fresh start passes',
    () => ['ffmpeg-exited', 'system-suspend', 'room-tab-gone', 'mic-released-early', 'room-probe-unknown-at-end']
      .map((reason) => wouldStart({ ended: [[ROOM, 5 * MIN, reason]] })),
    [true, true, true, true, true]],
  // F4: a handed-over session that failed its second look stays stopped.
  ['after an unconfirmed handover the room does NOT start again (a click on the leftover tab must not record)',
    () => wouldStart({ ended: [[ROOM, 5 * MIN, 'room-handover-unconfirmed']] }), false],
  ['…and not otherwise: after a lid close, an idle Mac / unselected tab / never-frontmost tab still refuses',
    () => [
      start({ ended: [[ROOM, 5 * MIN, 'system-suspend']], presence: IDLE }).reason,
      start({ ended: [[ROOM, 5 * MIN, 'system-suspend']], activeCodes: [] }).reason,
      start({ ended: [[ROOM, 5 * MIN, 'system-suspend']], frontCodes: [], seen: [] }).reason,
    ], ['idle', 'tab-not-selected', 'tab-never-frontmost']],
  // No way around the checks: the review's "resume without selected tab or
  // presence" must stay shut for every one of them.
  ['a restart after ffmpeg died is refused on an idle Mac',
    () => start({ ended: [[ROOM, 5 * MIN, 'ffmpeg-exited']], presence: IDLE }), { start: false, reason: 'idle' }],
  ['a restart after ffmpeg died is refused on a locked Mac',
    () => start({ ended: [[ROOM, 5 * MIN, 'ffmpeg-exited']], presence: LOCKED }), { start: false, reason: 'locked' }],
  ['a restart after ffmpeg died is refused when the tab is not selected',
    () => start({ ended: [[ROOM, 5 * MIN, 'ffmpeg-exited']], activeCodes: [] }), { start: false, reason: 'tab-not-selected' }],
  ['a restart after ffmpeg died is refused when no event is in progress',
    () => wouldStart({ ended: [[ROOM, 5 * MIN, 'ffmpeg-exited']] }, [event({ start: iso(NOW - HOUR), end: iso(NOW) })]), false],
  ['a room ended on purpose is refused even with everything else in place',
    () => ['manual-ipc', 'tick-endsAt-reached', 'inMeet-false-mic-released', 'call-left']
      .map((reason) => wouldStart({ ended: [[ROOM, 5 * MIN, reason]] })),
    [false, false, false, false]],
  ['an ended room does not close a different room',
    () => start({ codes: [ROOM, OTHER], activeCodes: [OTHER], seen: [[OTHER, 10_000]], ended: [[ROOM, 5 * MIN]] }),
    { start: true, codes: [OTHER] }],
  // The other entry: a mic call whose recording died (ffmpeg), then the
  // user leaves and the "You left" tab stays up, selected, Mac in use.
  // T3 / F3: only rooms KNOWN to be the ended call's are closed.
  ['leaving a call closes that call\'s room, not a tab opened ahead of the next meeting',
    () => roomsClosedByLeaving({ callCodes: [ROOM], tabCodes: [ROOM, OTHER], liveRoomCodes: [], ended: new Map(), now: NOW }),
    [ROOM]],
  ['…so the next meeting\'s pre-opened tab can still start',
    () => {
      const ended = new Map();
      for (const code of roomsClosedByLeaving({ callCodes: [ROOM], tabCodes: [ROOM, OTHER], liveRoomCodes: [], ended, now: NOW })) {
        ended.set(code, { at: NOW, reason: 'call-left' });
      }
      const gate = (code) => judgeRoomModeStart({
        tab: { codes: [code], activeCodes: [code], frontCodes: [code] }, presence: ACTIVE,
        ended, frontSeen: seenMap([[code, 1000]]), cooldown: false, now: NOW,
      });
      return [gate(OTHER), gate(ROOM)];
    }, [{ start: true, codes: [OTHER] }, { start: false, reason: 'room-already-ended-here' }]],
  ['the call\'s room is not among the open tabs → nothing is closed (never "whatever is selected")',
    () => roomsClosedByLeaving({ callCodes: [ROOM], tabCodes: [OTHER], liveRoomCodes: [], ended: new Map(), now: NOW }), []],
  // F6: no recording was running when the call ended.
  ['unknown call: a room whose MIC recording died here recently is that call\'s room → closed',
    () => roomsClosedByLeaving({
      callCodes: [], tabCodes: [ROOM, OTHER], liveRoomCodes: [],
      ended: endedMap([[ROOM, 20 * MIN, 'ffmpeg-exited', true]]), now: NOW,
    }), [ROOM]],
  ['unknown call: a ROOM session\'s incidental record does not make it the call\'s room → not closed',
    () => roomsClosedByLeaving({
      callCodes: [], tabCodes: [ROOM], liveRoomCodes: [],
      ended: endedMap([[ROOM, 20 * MIN, 'room-tab-gone'], [OTHER, 20 * MIN, 'ffmpeg-exited']]), now: NOW,
    }), []],
  ['unknown call: a mic record older than the TTL is ignored',
    () => roomsClosedByLeaving({
      callCodes: [], tabCodes: [ROOM], liveRoomCodes: [],
      ended: endedMap([[ROOM, ROOM_BLOCK_TTL_MS, 'ffmpeg-exited', true]]), now: NOW,
    }), []],
  ['unknown call: a mic recording stopped as mic-released-early stays open (F9)',
    () => roomsClosedByLeaving({
      callCodes: [], tabCodes: [ROOM], liveRoomCodes: [],
      ended: endedMap([[ROOM, MIN, 'mic-released-early', true]]), now: NOW,
    }), []],
  ['unknown call, nothing on record → nothing is closed',
    () => roomsClosedByLeaving({ callCodes: [], tabCodes: [ROOM, OTHER], liveRoomCodes: [], ended: new Map(), now: NOW }), []],
  ['a stop records whether the recording was following the mic',
    () => [stopLeaves({ meetCode: ROOM, reason: 'ffmpeg-exited', now: NOW, micHeld: true }).endedRoom.ended,
      stopLeaves({ meetCode: ROOM, reason: 'room-tab-gone', now: NOW, micHeld: false }).endedRoom.ended],
    [{ at: NOW, reason: 'ffmpeg-exited', mic: true }, { at: NOW, reason: 'room-tab-gone' }]],
  // A mic call whose recording died (ffmpeg), then the user leaves and the
  // "You left" tab stays up, selected, Mac in use.
  ['a call left after its recording died: room closed, no start on the "You left" tab',
    () => {
      const ended = endedMap([[ROOM, 20 * MIN, 'ffmpeg-exited', true]]);
      for (const code of roomsClosedByLeaving({ callCodes: [], tabCodes: [ROOM], liveRoomCodes: [], ended, now: NOW })) {
        ended.set(code, { at: NOW, reason: 'call-left' });
      }
      return judgeRoomModeStart({
        tab: { codes: [ROOM], activeCodes: [ROOM], frontCodes: [ROOM] }, presence: ACTIVE,
        ended, frontSeen: seenMap([[ROOM, 1000]]), cooldown: false, now: NOW,
      });
    }, { start: false, reason: 'room-already-ended-here' }],
  ['a room a handover just took over is not closed by the same release',
    () => roomsClosedByLeaving({ callCodes: [ROOM], tabCodes: [ROOM, OTHER], liveRoomCodes: [ROOM], ended: new Map(), now: NOW }),
    []],

  // ── A / R8: starting off a tab without the mic ────────────────────────
  ['Companion mode: tab selected, seen in front, Mac in use → start',
    () => start(), { start: true, codes: [ROOM] }],
  // The PR #6 case, which the mic used to cover on its own: the Mac that
  // only received the tab through Arc sync.
  ['same tab on an idle Mac → no start',
    () => start({ presence: IDLE }), { start: false, reason: 'idle' }],
  ['same tab on a locked Mac → no start',
    () => start({ presence: LOCKED }), { start: false, reason: 'locked' }],
  // Stricter than the mic-held gate, where 'unknown' starts: a tab is all
  // there is here, and the idle Mac has the tab too.
  ['presence probe failed → no start (a tab alone is not proof)',
    () => start({ presence: UNKNOWN }), { start: false, reason: 'presence-unknown' }],
  ['tab open but not the selected tab of any window, Mac in use → no start',
    () => start({ activeCodes: [] }), { start: false, reason: 'tab-not-selected' }],
  // Yesterday's stand-up tab, still selected in a window on another Space.
  ['selected in some window but never the frontmost window → no start',
    () => start({ frontCodes: [], seen: [] }), { start: false, reason: 'tab-never-frontmost' }],
  ['what is frontmost could not be determined → no automatic start (the prompt is the fallback)',
    () => start({ frontCodes: null, seen: [] }), { start: false, reason: 'frontmost-unknown' }],
  ['in front once earlier in the meeting, in the background now → still starts',
    () => wouldStart({ frontCodes: [], seen: [[ROOM, 5 * MIN]] }), true],
  // T5: opened a couple of minutes early, then presenting from another app.
  ['in front 9 min before the event began (opened early) counts',
    () => wouldStart({ frontCodes: [], seen: [[ROOM, 10 * MIN + 9 * MIN]] }), true],
  ['in front exactly 10 min before the event began still counts',
    () => wouldStart({ frontCodes: [], seen: [[ROOM, 10 * MIN + ROOM_FRONT_EARLY_MS]] }), true],
  ['in front 11 min before the event began does not (left selected from earlier) → no start',
    () => [wouldStart({ frontCodes: [], seen: [[ROOM, 10 * MIN + 11 * MIN]] }),
      found([event()], { seen: [[ROOM, 10 * MIN + 11 * MIN]] })],
    [false, 'tab-not-frontmost-during-event']],
  ['in front yesterday → no start',
    () => wouldStart({ frontCodes: [], seen: [[ROOM, 24 * HOUR]] }), false],
  ['another room is the selected one → only that one is offered',
    () => start({ codes: [ROOM, OTHER], activeCodes: [OTHER], seen: [[OTHER, 1000]] }),
    { start: true, codes: [OTHER] }],
  ['a Meet seen only by title / the PWA (no URL, so no code) → no start',
    () => start({ codes: [], activeCodes: [] }), { start: false, reason: 'no-room-code' }],
  ['inside the cooldown after a stop → no start',
    () => start({ cooldown: true }), { start: false, reason: 'cooldown' }],

  // The calendar bound: no event in progress for the room → no recording,
  // which is what stops a forgotten tab at the event's end.
  ['an event in progress for the room → found',
    () => found([event()]), ['ev1', ROOM]],
  ['the event has not started yet (tab opened early) → none',
    () => found([event({ start: iso(NOW + 1), end: iso(NOW + HOUR) })]), 'no-event-in-progress'],
  ['the event is over (tab left open) → none',
    () => found([event({ start: iso(NOW - HOUR), end: iso(NOW) })]), 'no-event-in-progress'],
  ['the event in progress is for another room → none',
    () => found([event({ meetUrl: `meet.google.com/${OTHER}` })]), 'no-event-in-progress'],
  ['no Meet link on the event → none',
    () => found([event({ meetUrl: undefined })]), 'no-event-in-progress'],
  ['declined → none',
    () => found([event({ rsvp: 'declined' })]), 'no-event-in-progress'],
  ['all-day → none',
    () => found([event({ allDay: true, start: '2026-12-08', end: '2026-12-09' })]), 'no-event-in-progress'],
  ['a block longer than 4 h → none',
    () => found([event({ start: iso(NOW - HOUR), end: iso(NOW + 4 * HOUR) })]), 'no-event-in-progress'],
  ['not yet answered still counts (only a decline rules it out)',
    () => found([event({ rsvp: 'needsAction' })]), ['ev1', ROOM]],
  ['two rooms offered: the first with an event in progress wins',
    () => found([event({ id: 'evB', meetUrl: `meet.google.com/${OTHER}` })], { codes: [ROOM, OTHER] }), ['evB', OTHER]],
  ['one room, back-to-back events overlapping: the one that began last',
    () => found([
      event({ id: 'early', start: iso(NOW - 40 * MIN), end: iso(NOW + 5 * MIN) }),
      event({ id: 'late', start: iso(NOW - 5 * MIN), end: iso(NOW + 25 * MIN) }),
    ]), ['late', ROOM]],

  // ── R7: where a room session's overrun cap is counted from ────────────
  ['a room session started 5 min before the event ends: first look at now+15, cap counted from the EVENT end',
    () => initialEnds({ eventEnd: NOW + 5 * MIN, now: NOW, activeMeet: true, room: true, extendMs: 15 * MIN }),
    { endsAt: NOW + 15 * MIN, originalEndsAt: NOW + 5 * MIN }],
  ['…so a forgotten tab runs at most 30 min past the meeting, not 40',
    () => {
      const { endsAt, originalEndsAt } = initialEnds({ eventEnd: NOW + 5 * MIN, now: NOW, activeMeet: true, room: true, extendMs: 15 * MIN });
      let end = endsAt;
      while (judgeRoomOverrun(end - originalEndsAt, 15 * MIN, true) === 'extend') end += 15 * MIN;
      return (end - (NOW + 5 * MIN)) / MIN;
    }, 25],
  ['a room session with plenty of event left: both are the event end',
    () => initialEnds({ eventEnd: NOW + 50 * MIN, now: NOW, activeMeet: true, room: true, extendMs: 15 * MIN }),
    { endsAt: NOW + 50 * MIN, originalEndsAt: NOW + 50 * MIN }],
  ['a mic-held call near its end keeps the rolled-forward baseline, as before',
    () => initialEnds({ eventEnd: NOW + 5 * MIN, now: NOW, activeMeet: true, room: false, extendMs: 15 * MIN }),
    { endsAt: NOW + 15 * MIN, originalEndsAt: NOW + 15 * MIN }],
  ['a calendar-trigger or manual start is not rolled forward at all',
    () => initialEnds({ eventEnd: NOW + 5 * MIN, now: NOW, activeMeet: false, room: false, extendMs: 15 * MIN }),
    { endsAt: NOW + 5 * MIN, originalEndsAt: NOW + 5 * MIN }],

  // ── R2: the green room hands over to Companion mode ───────────────────
  ['mic released 2 min in; tab selected, Mac in use, event running → carry on as a room session',
    () => released(), 'handover'],
  ['exactly at the handover limit still hands over; a second later stops',
    () => [released({ startedAt: NOW - ROOM_HANDOVER_MAX_MS }), released({ startedAt: NOW - ROOM_HANDOVER_MAX_MS - 1000 })],
    ['handover', 'stop']],
  // Leaving a home call early with the "You left" tab still up.
  // It looks like Companion mode with something else in front: on, and asked.
  ['mic released early, tab open but NOT the selected tab → on, and asked at once',
    () => released({ tab: { codes: [ROOM], activeCodes: [] } }), 'ask'],
  ['mic released early, tab selected, Mac idle → on, and asked at once',
    () => released({ presence: IDLE }), 'ask'],
  ['mic released early, tab selected, Mac locked or presence unknown → on, and asked at once',
    () => [released({ presence: LOCKED }), released({ presence: UNKNOWN })], ['ask', 'ask']],
  ['a stop as mic-released-early (what earlier versions wrote) leaves room and prompt open',
    () => {
      const reason = 'mic-released-early';
      return [reason, wouldStart({ ended: [[ROOM, 3 * MIN, reason, true]] }),
        promptOpenFor({ prompted: false, capturing: false, lastStopReason: reason })];
    }, ['mic-released-early', true, true]],
  ['mic released after the 7-minute window stays a deliberate stop, whatever the tab',
    () => {
      const verdict = released({ startedAt: NOW - ROOM_HANDOVER_MAX_MS - 1000, tab: { codes: [ROOM], activeCodes: [] } });
      return [verdict, wouldStart({ ended: [[ROOM, MIN, 'inMeet-false-mic-released', true]] })];
    }, ['stop', false]],
  ['mic released 30 min in → the call was left: stop, as before',
    () => released({ startedAt: NOW - 30 * MIN }), 'stop'],
  ['mic released and the tab is gone too → stop',
    () => [released({ tab: null }), released({ tab: { codes: [], activeCodes: [] } })], ['stop', 'stop']],
  ['mic released early, a different room is the selected one (own tab still open) → on, and asked at once',
    () => released({ tab: { codes: [ROOM, OTHER], activeCodes: [OTHER] } }), 'ask'],
  ['mic released on an ad-hoc Meet with no calendar event → asked at once, its tab in front or not; later, or its tab gone → stop',
    () => [released({ hasCalendarEvent: false }), released({ hasCalendarEvent: false, tab: { codes: [ROOM], activeCodes: [] } }),
      released({ hasCalendarEvent: false, startedAt: NOW - ROOM_HANDOVER_MAX_MS - 1000 }), released({ hasCalendarEvent: false, tab: { codes: [OTHER], activeCodes: [OTHER] } })], ['ask', 'ask', 'stop', 'stop']],
  ['mic released after the event ended → stop',
    () => [released({ eventEndsAt: NOW - 1 }), released({ eventEndsAt: undefined })], ['stop', 'stop']],
  ['mic released on a recording with no room code → stop',
    () => released({ meetCode: undefined }), 'stop'],

  // The second look, ten minutes after a handover.
  ['before the checkpoint is due → pending',
    () => judgeHandoverCheckpoint({ since: NOW - ROOM_HANDOVER_CHECK_MS + 1, now: NOW, selected: false, presence: IDLE }), 'pending'],
  ['at the checkpoint: tab still selected, Mac in use → confirmed',
    () => judgeHandoverCheckpoint({ since: NOW - ROOM_HANDOVER_CHECK_MS, now: NOW, selected: true, presence: ACTIVE }), 'confirmed'],
  ['at the checkpoint: tab no longer selected → ask, still recording',
    () => judgeHandoverCheckpoint({ since: NOW - ROOM_HANDOVER_CHECK_MS, now: NOW, selected: false, presence: ACTIVE }), 'ask'],
  ['the question up: wait five minutes for an answer, then stop; the tab back in front confirms; nothing to go by does not hold it up; a lock only means no answer',
    () => {
      const up = (ago, selected, presence = ACTIVE) => judgeHandoverCheckpoint({ since: NOW - 16 * MIN, now: NOW, selected, presence, askedAt: NOW - ago });
      return [up(0, false), up(5 * MIN - 1, false), up(5 * MIN, false), up(4 * MIN, true), up(4 * MIN, null), up(5 * MIN, null), up(1 * MIN, true, LOCKED), up(5 * MIN, true, LOCKED)];
    }, ['pending', 'pending', 'stop', 'confirmed', 'pending', 'stop', 'pending', 'stop']],
  // In a meeting room the owner listens without touching the laptop: idle
  // is the normal state, and must not end the recording.
  ['at the checkpoint: idle but unlocked, tab selected ⇒ keep recording',
    () => judgeHandoverCheckpoint({ since: NOW - 11 * MIN, now: NOW, selected: true, presence: IDLE }), 'confirmed'],
  ['at the checkpoint: Mac locked → stop, tab selected or not',
    () => [true, false].map((selected) => judgeHandoverCheckpoint({ since: NOW - 11 * MIN, now: NOW, selected, presence: LOCKED })),
    ['stop', 'stop']],
  ['at the checkpoint: presence unknown, tab selected ⇒ keep recording',
    () => judgeHandoverCheckpoint({ since: NOW - 11 * MIN, now: NOW, selected: true, presence: UNKNOWN }), 'confirmed'],
  ['at the checkpoint: idle and the tab no longer selected → ask (the tab decides, not the idleness)',
    () => judgeHandoverCheckpoint({ since: NOW - 11 * MIN, now: NOW, selected: false, presence: IDLE }), 'ask'],
  ['a question put with the tab already in front: only an answer counts, and it is not held up by the ten minutes',
    () => [1, 5].map((ago) => judgeHandoverCheckpoint({ since: NOW - 5 * MIN, now: NOW, selected: true, presence: ACTIVE, askedAt: NOW - ago * MIN, tabAnswers: false })), ['pending', 'stop']],
  ['at the checkpoint with no tab reading on this signal → wait for one',
    () => judgeHandoverCheckpoint({ since: NOW - 11 * MIN, now: NOW, selected: null, presence: ACTIVE }), 'pending'],

  // ── R6: a room session and the browser's mic ──────────────────────────
  ['mic held in the session\'s own room, first signal → not yet',
    () => judgeRoomPromotion({ sessionCode: ROOM, signalCode: ROOM, micInCall: true, since: null, now: NOW }),
    { since: NOW, promote: false }],
  ['…held for the whole debounce → follows the mic from here',
    () => judgeRoomPromotion({ sessionCode: ROOM, signalCode: ROOM, micInCall: true, since: NOW - ROOM_PROMOTE_DEBOUNCE_MS, now: NOW }),
    { since: NOW - ROOM_PROMOTE_DEBOUNCE_MS, promote: true }],
  // A refresh through the green room: one or two signals, then gone.
  ['a brief mic (shorter than the debounce) changes nothing, and the count restarts',
    () => [
      judgeRoomPromotion({ sessionCode: ROOM, signalCode: ROOM, micInCall: true, since: NOW - 20_000, now: NOW }).promote,
      judgeRoomPromotion({ sessionCode: ROOM, signalCode: ROOM, micInCall: false, since: NOW - 20_000, now: NOW }),
    ], [false, { since: null, promote: false }]],
  ['a title-only signal (some page has the mic) never converts a room session',
    () => [undefined, null].map((signalCode) =>
      judgeRoomPromotion({ sessionCode: ROOM, signalCode, micInCall: true, since: NOW - 10 * MIN, now: NOW }).promote),
    [false, false]],
  ['the mic held in a DIFFERENT room never converts it',
    () => judgeRoomPromotion({ sessionCode: ROOM, signalCode: OTHER, micInCall: true, since: NOW - 10 * MIN, now: NOW }),
    { since: null, promote: false }],
  ['mic released under a session that began in room mode → back to room rules, not a stop',
    () => [
      released({ origin: 'tab', startedAt: NOW - 40 * MIN }),
      released({ origin: 'tab', tab: null, presence: IDLE }),
      released({ origin: 'prompt' }),
    ], ['revert', 'revert', 'revert']],

  // ── A: when a room session ends ───────────────────────────────────────
  ['tab missed for the first time → wait',
    () => judgeRoomTabGone(null, NOW), 'wait'],
  ['tab missing for less than the debounce → wait',
    () => judgeRoomTabGone(NOW - ROOM_TAB_GONE_DEBOUNCE_MS + 1, NOW), 'wait'],
  ['tab missing for the whole debounce → stop',
    () => judgeRoomTabGone(NOW - ROOM_TAB_GONE_DEBOUNCE_MS, NOW), 'stop'],
  ['event end reached, tab confirmed open → extend',
    () => judgeRoomOverrun(0, 15 * MIN, true), 'extend'],
  ['event end reached, tab closed → stop',
    () => judgeRoomOverrun(0, 15 * MIN, false), 'stop'],
  // T2b: one timed-out probe is not "the tab is closed".
  ['event end reached, probe inconclusive → ask again next tick, not stop',
    () => [judgeRoomOverrun(0, 15 * MIN, null, 0), judgeRoomOverrun(0, 15 * MIN, null, 30_000)], ['retry', 'retry']],
  ['…but not for ever: still inconclusive after the retry window → stop',
    () => [judgeRoomOverrun(0, 15 * MIN, null, ROOM_END_PROBE_RETRY_MS - 1), judgeRoomOverrun(0, 15 * MIN, null, ROOM_END_PROBE_RETRY_MS)],
    ['retry', 'stop']],
  ['a forgotten tab is extended up to the cap and not past it — an inconclusive probe cannot push past it either',
    () => [...[0, 15 * MIN, 30 * MIN].map((done) => judgeRoomOverrun(done, 15 * MIN, true)), judgeRoomOverrun(30 * MIN, 15 * MIN, null, 0)],
    ['extend', 'extend', 'stop', 'stop']],
  // F2: while tick() is retrying, the signal path must not stop it.
  ['a room session at its end with an unanswered probe is left to tick() for the retry window',
    () => [
      unknownProbeLeftToTick({ room: 'tab', endsAt: NOW, now: NOW }),
      unknownProbeLeftToTick({ room: 'tab', endsAt: NOW - ROOM_END_PROBE_RETRY_MS + 1, now: NOW }),
      unknownProbeLeftToTick({ room: 'tab', endsAt: NOW - ROOM_END_PROBE_RETRY_MS, now: NOW }),
    ], [true, true, false]],
  ['before its end, and for anything but a room session, the old fallback applies',
    () => [
      unknownProbeLeftToTick({ room: 'tab', endsAt: NOW + MIN, now: NOW }),
      unknownProbeLeftToTick({ room: undefined, endsAt: NOW - MIN, now: NOW }),
      unknownProbeLeftToTick({ room: 'prompt', endsAt: NOW - MIN, now: NOW }),
    ], [false, false, false]],
  // F10
  ['automatic room-mode starts are capped at three per event',
    () => [ROOM_AUTO_START_MAX, ...[0, 1, 2, 3, 4].map(roomAutoStartAllowed)], [3, true, true, true, false, false]],
  // F5
  ['the prompt\'s Start is refused while an earlier take of the same event is processing or uploading',
    () => ['processing', 'uploading'].map((state) => mayStartFromPrompt([{ eventId: 'ev1', state }], 'ev1')),
    ['same-event-busy', 'same-event-busy']],
  ['…and while anything is capturing; another event\'s pipeline, or a finished take, does not hold it',
    () => [
      mayStartFromPrompt([{ eventId: 'other', state: 'recording' }], 'ev1'),
      mayStartFromPrompt([{ eventId: 'other', state: 'processing' }, { eventId: 'ev1', state: 'done' }], 'ev1'),
      mayStartFromPrompt([{ eventId: 'ev1', state: 'failed' }], 'ev1'),
      mayStartFromPrompt([], 'ev1'),
    ], ['recording', 'ok', 'ok', 'ok']],
  // F8: the hand-over's stop is bounded.
  ['a stop that never returns releases the hand-over after the timeout; one that returns in time does not time out',
    async () => [await settleWithin(new Promise(() => {}), 30), await settleWithin(sleep(1).then(() => 'stopped'), 200)],
    [{ timedOut: true }, { timedOut: false, value: 'stopped' }]],
  // T1: after an app restart the cap still counts from the event's end.
  ['a room session adopted after a restart counts its cap from the saved event end, not the extended endsAt',
    () => {
      const eventEnd = NOW - 20 * MIN;                 // event over 20 min ago, endsAt extended to NOW + 10
      const original = recoveredOriginalEndsAt({ room: 'tab', eventEndsAt: eventEnd });
      return [original === eventEnd, judgeRoomOverrun((NOW + 10 * MIN) - original, 15 * MIN, true)];
    }, [true, 'stop']],
  ['a mic-held or prompt-started recording gets no such baseline back; nor a room session with none saved',
    () => [
      recoveredOriginalEndsAt({ room: undefined, eventEndsAt: NOW }),
      recoveredOriginalEndsAt({ room: 'prompt', eventEndsAt: NOW }),
      recoveredOriginalEndsAt({ room: 'tab', eventEndsAt: undefined }),
    ].map((v) => v === undefined), [true, true, true]],
  // T4: a Mac with only one of the two browsers.
  ['targeted probe: found in one browser → open',
    () => [targetedProbeVerdict(['yes']), targetedProbeVerdict(['no', 'yes']), targetedProbeVerdict(['failed', 'yes'])], [true, true, true]],
  ['targeted probe: one browser says no, the other is not installed → closed (not "unknown")',
    () => [targetedProbeVerdict(['no', 'no-browser']), targetedProbeVerdict(['no-browser', 'no']), targetedProbeVerdict(['no', 'no'])],
    [false, false, false]],
  ['targeted probe: a browser timed out → unknown',
    () => [targetedProbeVerdict(['no', 'failed']), targetedProbeVerdict(['failed', 'no-browser'])], [null, null]],

  // ── T6: Companion mode straight into the next meeting ─────────────────
  ['room session past its event end, next room selected for the debounce, its event starting → hand over',
    () => handOver(), `hand over to ${OTHER}`],
  ['an idle Mac hands over too (a running recording and a tab just switched is the evidence)',
    () => [handOver({ presence: IDLE }), handOver({ presence: UNKNOWN }), handOver({ presence: ACTIVE })],
    Array(3).fill(`hand over to ${OTHER}`)],
  ['refused when the Mac is locked',
    () => handOver({ presence: LOCKED }), 'keep'],
  ['refused BEFORE the session\'s own event has ended — a tab change alone never switches',
    () => [handOver({ eventEndsAt: NOW + 1 }), handOver({ eventEndsAt: NOW + 20 * MIN }), handOver({ eventEndsAt: null })],
    ['keep', 'keep', 'keep']],
  ['exactly at the event\'s end it may',
    () => handOver({ eventEndsAt: NOW }), `hand over to ${OTHER}`],
  ['refused when the next room has no event in progress or about to start',
    () => [
      handOver({ events: [] }),
      handOver({ events: [nextEvent({ start: iso(NOW + ROOM_NEXT_EVENT_LEAD_MS + 1), end: iso(NOW + HOUR) })] }),
      handOver({ events: [nextEvent({ start: iso(NOW - HOUR), end: iso(NOW) })] }),
      handOver({ events: [nextEvent({ rsvp: 'declined' })] }),
      handOver({ events: [nextEvent({ meetUrl: `meet.google.com/${ROOM}` })] }),
    ], ['no event', 'no event', 'no event', 'no event', 'no event']],
  ['an event starting within 5 minutes is enough; not yet answered counts',
    () => [
      handOver({ events: [nextEvent({ start: iso(NOW + ROOM_NEXT_EVENT_LEAD_MS), end: iso(NOW + HOUR) })] }),
      handOver({ events: [nextEvent({ rsvp: 'needsAction' })] }),
    ], Array(2).fill(`hand over to ${OTHER}`)],
  ['the other room seen only just now, or for less than the debounce → wait',
    () => [handOver({ pending: null }), handOver({ pending: { code: OTHER, since: NOW - ROOM_HANDOVER_DEBOUNCE_MS + 1 } })],
    ['wait', 'wait']],
  // F8: B's tab must have been in front of the owner, not just selected.
  ['refused when the next room\'s tab was never frontmost',
    () => handOver({ seen: [] }), 'keep'],
  ['refused when it was frontmost only long before its event (left selected from earlier)',
    () => handOver({ seen: [[OTHER, ROOM_FRONT_EARLY_MS + 1000]] }), 'no event'],
  ['the session\'s own tab still selected (in another window) → keep',
    () => handOver({ activeCodes: [ROOM, OTHER] }), 'keep'],
  ['no other room selected → keep',
    () => [handOver({ activeCodes: [] }), handOver({ activeCodes: [ROOM] })], ['keep', 'keep']],
  ['the other room was ended on purpose here → keep (the hand-over does not reopen it)',
    () => handOver({ ended: [[OTHER, 10 * MIN, 'manual-ipc']] }), 'keep'],
  ['the room handed away from is closed (on purpose); the room handed to is not',
    () => [roomEndBlocks({ at: NOW, reason: 'room-handed-over' }, NOW), roomEndBlocks(undefined, NOW)], [true, false]],

  // ── T7: one detector tick at a time ───────────────────────────────────
  ['a tick arriving while the previous one is still probing is skipped, not stacked',
    async () => {
      const flight = createSingleFlight();
      let running = 0, peak = 0, runs = 0;
      const slowTick = async () => { running += 1; peak = Math.max(peak, running); runs += 1; await sleep(30); running -= 1; };
      const first = flight.run(slowTick);
      const second = await flight.run(slowTick);          // interval fires mid-probe
      const third = await flight.run(slowTick);
      await first;
      const after = await flight.run(slowTick);           // next interval, previous done
      return { second, third, after, peak, runs };
    }, { second: false, third: false, after: true, peak: 1, runs: 2 }],
  ['a tick that throws still releases the guard',
    async () => {
      const flight = createSingleFlight();
      const threw = await flight.run(async () => { throw new Error('osascript'); }).then(() => false, () => true);
      return [threw, flight.busy, await flight.run(async () => {})];
    }, [true, false, true]],

  ['the cap is 30 minutes',
    () => ROOM_OVERRUN_MAX_MS, 30 * MIN],

  // ── R9: what survives an app restart ──────────────────────────────────
  ['a room stopped by hand is still closed after a restart',
    () => {
      // Before the restart: the stop is written down and saved.
      const memory = emptyRecorderMemory();
      const left = stopLeaves({ meetCode: ROOM, reason: 'manual-ipc', now: NOW - 5 * MIN });
      memory.endedRooms[left.endedRoom.code] = left.endedRoom.ended;
      if (left.manuallyStopped) memory.manuallyStopped.ev1 = NOW - 5 * MIN;
      memory.prompted.ev2 = NOW + 30 * MIN;
      const onDisk = JSON.stringify(pruneRecorderMemory(memory, NOW - 5 * MIN));
      // After it: everything rebuilt from the file alone.
      const back = parseRecorderMemory(onDisk, NOW);
      const verdict = judgeRoomModeStart({
        tab: { codes: [ROOM], activeCodes: [ROOM], frontCodes: [ROOM] }, presence: ACTIVE,
        ended: new Map(Object.entries(back.endedRooms)), frontSeen: seenMap([[ROOM, 1000]]), cooldown: false, now: NOW,
      });
      return [verdict, Object.keys(back.manuallyStopped), Object.keys(back.prompted)];
    }, [{ start: false, reason: 'room-already-ended-here' }, ['ev1'], ['ev2']]],
  ['what has lapsed is dropped on load: old endings, old manual stops, prompts for events now over',
    () => parseRecorderMemory(JSON.stringify({
      endedRooms: { [ROOM]: { at: NOW - ROOM_BLOCK_TTL_MS, reason: 'manual-ipc' }, [OTHER]: { at: NOW - HOUR, reason: 'room-tab-gone' } },
      prompted: { over: NOW - 1, running: NOW + MIN },
      manuallyStopped: { old: NOW - ROOM_BLOCK_TTL_MS, recent: NOW - HOUR },
    }), NOW),
    { endedRooms: { [OTHER]: { at: NOW - HOUR, reason: 'room-tab-gone' } }, prompted: { running: NOW + MIN }, manuallyStopped: { recent: NOW - HOUR }, leftRooms: {} }],
  ['a room switched away from is still "just left" after a restart, for the switch-back TTL only',
    () => {
      const memory = emptyRecorderMemory();
      memory.leftRooms[ROOM] = NOW - 10 * MIN;
      memory.leftRooms[OTHER] = NOW - LEFT_ROOM_TTL_MS;        // lapsed exactly now
      const back = parseRecorderMemory(JSON.stringify(pruneRecorderMemory(memory, NOW - 10 * MIN)), NOW);
      return [back.leftRooms, LEFT_ROOM_TTL_MS === MEET_SWITCH_BACK_TTL_MS, LEFT_ROOM_TTL_MS];
    }, [{ [ROOM]: NOW - 10 * MIN }, true, HOUR]],
  ['a file from before leftRooms reads as nothing left; the rest of it still loads',
    () => parseRecorderMemory(JSON.stringify({ endedRooms: {}, prompted: { running: NOW + MIN }, manuallyStopped: {} }), NOW),
    { endedRooms: {}, prompted: { running: NOW + MIN }, manuallyStopped: {}, leftRooms: {} }],
  ['a broken leftRooms is dropped entry by entry, never a throw: wrong types, NaN, a time in the future',
    () => [
      parseRecorderMemory(JSON.stringify({ leftRooms: [ROOM] }), NOW).leftRooms,
      parseRecorderMemory(JSON.stringify({ leftRooms: 'x' }), NOW).leftRooms,
      parseRecorderMemory(JSON.stringify({ leftRooms: null }), NOW).leftRooms,
      parseRecorderMemory(JSON.stringify({ leftRooms: { [ROOM]: 'soon', [OTHER]: null, a: { at: NOW } } }), NOW).leftRooms,
      parseRecorderMemory(`{"leftRooms":{"${ROOM}":NaN}}`, NOW).leftRooms,
      parseRecorderMemory(JSON.stringify({ leftRooms: { [ROOM]: NOW + MIN, [OTHER]: NOW - MIN } }), NOW).leftRooms,
      pruneRecorderMemory({ endedRooms: {}, prompted: {}, manuallyStopped: {} }, NOW).leftRooms,
    ],
    [{}, {}, {}, {}, {}, { [OTHER]: NOW - MIN }, {}]],
  ['a missing, empty, corrupt or wrongly-shaped file is an empty memory, not a throw',
    () => [null, '', '{not json', '[]', '"x"', JSON.stringify({ endedRooms: { [ROOM]: 'yes' }, prompted: [1], manuallyStopped: { a: 'b' } })]
      .map((raw) => JSON.stringify(parseRecorderMemory(raw, NOW)) === JSON.stringify(emptyRecorderMemory())),
    [true, true, true, true, true, true]],

  // ── B: the prompt for a meeting with no Meet tab ──────────────────────
  ['accepted, other people in it, ten minutes in, Mac in use, nothing recording → prompt',
    () => prompt(), 'prompt'],
  ['no Meet link at all (a physical room) → prompt just the same',
    () => prompt(event({ meetUrl: undefined })), 'prompt'],
  ["the owner's own event (no rsvp record) with other people → prompt",
    () => prompt(event({ rsvp: null })), 'prompt'],
  ['declined → no prompt',
    () => prompt(event({ rsvp: 'declined' })), 'declined'],
  // T5: only a decline rules a meeting out.
  ['not answered / tentative → prompt too',
    () => [prompt(event({ rsvp: 'needsAction' })), prompt(event({ rsvp: 'tentative' }))],
    ['prompt', 'prompt']],
  // T2: a recording that fell over does not use up the question.
  ['the prompt stays open after an incidental stop, and is closed by a deliberate one',
    () => [
      promptOpenFor({ prompted: false, capturing: false, lastStopReason: undefined }),
      promptOpenFor({ prompted: false, capturing: false, lastStopReason: 'mic-released-early' }),
      promptOpenFor({ prompted: false, capturing: false, lastStopReason: 'system-suspend' }),
      promptOpenFor({ prompted: false, capturing: false, lastStopReason: 'manual-ipc' }),
      promptOpenFor({ prompted: false, capturing: false, lastStopReason: 'tick-endsAt-reached' }),
      promptOpenFor({ prompted: true, capturing: false, lastStopReason: 'system-suspend' }),
      promptOpenFor({ prompted: false, capturing: true, lastStopReason: undefined }),
    ], [true, true, true, false, false, false, false]],
  ['all-day → no prompt',
    () => prompt(event({ allDay: true })), 'all-day'],
  ['working location, out of office, focus time → no prompt',
    () => ['workingLocation', 'outOfOffice', 'focusTime'].map((eventType) => prompt(event({ eventType }))),
    ['not-a-meeting', 'not-a-meeting', 'not-a-meeting']],
  ['nobody else on the event → no prompt',
    () => [prompt(event({ attendees: [] })), prompt(event({ attendees: undefined }))], ['solo', 'solo']],
  ['only a meeting-room resource, or only people who declined → no prompt',
    () => [
      prompt(event({ attendees: [{ ...event().attendees[0], resource: true }] })),
      prompt(event({ attendees: [{ ...event().attendees[0], rsvp: 'declined' }] })),
    ], ['solo', 'solo']],
  ['inside the grace period after the start (a Meet join gets to win) → not yet',
    () => [
      prompt(event({ start: iso(NOW - ROOM_PROMPT_GRACE_MS + 1) })),
      prompt(event({ start: iso(NOW - ROOM_PROMPT_GRACE_MS) })),
    ], ['not-started', 'prompt']],
  ['the event has not started → no prompt',
    () => prompt(event({ start: iso(NOW + 5 * MIN), end: iso(NOW + 35 * MIN) })), 'not-started'],
  ['about to end → no prompt',
    () => [
      prompt(event({ end: iso(NOW + ROOM_PROMPT_TAIL_MS) })),
      prompt(event({ end: iso(NOW + ROOM_PROMPT_TAIL_MS + 1) })),
    ], ['too-late', 'prompt']],
  ['a block longer than 4 h → no prompt',
    () => prompt(event({ start: iso(NOW - HOUR), end: iso(NOW + 4 * HOUR) })), 'too-long'],
  ['idle Mac → no prompt',
    () => prompt(event(), { presence: IDLE }), 'not-in-use'],
  ['locked Mac → no prompt',
    () => prompt(event(), { presence: LOCKED }), 'not-in-use'],
  ['presence unknown → no prompt',
    () => prompt(event(), { presence: UNKNOWN }), 'not-in-use'],
  ['something is recording → no prompt',
    () => prompt(event(), { recording: true }), 'recording'],
  ['a call is on at this Mac → no prompt',
    () => prompt(event(), { inMeet: true }), 'in-a-call'],
  ['the event-free gates agree with the full rule (the idle Mac stops before the calendar)',
    () => [
      roomPromptBlockedNow({ now: NOW, recording: false, presence: ACTIVE, inMeet: false }),
      roomPromptBlockedNow({ now: NOW, recording: false, presence: IDLE, inMeet: false }),
      roomPromptBlockedNow({ now: NOW, recording: true, presence: ACTIVE, inMeet: false }),
    ], [null, 'not-in-use', 'recording']],

  // ── Wiring (source-level): the recorder still routes through the rules ─
  ['the detector reports a mic-closed Meet tab instead of dropping it',
    () => /if \(micInCall === false\) \{\s*[\s\S]*?const roomTab = await probeRoomTab\(tab, firstLook\);[\s\S]*?return \{ inMeet: false,[^}]*micInCall, roomTab, tabProbe: 'ok' \};/.test(DET),
    true],
  ['a probe that could not look says so, and only the off-transition is marked as a call ending',
    () => [DET.includes("tabProbe: looked ? 'ok' : 'unknown'"), DET.split('leftCall: true').length - 1],
    [true, 1]],
  ['the ended-rooms table is cleared in one place, behind the absence tracker',
    () => [
      REC.split('roomModeEndedCodes.delete(').length - 1,
      before(HANDLE, 'trackTabAbsence(meetTabsAbsentSince, observeTabs(signal)', 'if (absence.gone'),
      before(HANDLE, 'if (absence.gone', 'roomModeEndedCodes.delete('),
    ], [1, true, true]],
  ['room mode is considered only on the mic-closed branch, after the stops',
    () => LEFT_MEET.includes('if (roomTab) await considerRoomModeStart(ui, roomTab);')
      && !HANDLE.slice(0, HANDLE.indexOf('} else {')).includes('considerRoomModeStart('),
    true],
  ['the room start judges the cheap gates before it reads the calendar, and has no other way in',
    () => before(CONSIDER, 'judgeRoomModeStart(', 'roomCandidates(')
      && /if \(!gate\.start\) \{[\s\S]*?return;/.test(CONSIDER.slice(0, CONSIDER.indexOf('roomCandidates(')))
      && !CONSIDER.includes('recentMeetsOnThisMac')
      // two ways in, each behind its own rule: a fresh start, and the hand-over to the next room
      && REC.split("room: 'tab' }").length - 1 === 2,
    true],
  ['the room start needs a calendar event seen in front, and marks the session',
    () => /if \('skip' in found\) \{[\s\S]*?return;/.test(CONSIDER)
      && CONSIDER.includes("startRecording(found.event, { activeMeet: true, room: 'tab' })"),
    true],
  ['a mic release stops a recording only through judgeMicReleased, and never a room session',
    () => {
      const guard = LEFT_MEET.indexOf("if ((signal.micInCall === false || roomTab?.hidden) && s.room !== 'tab') {");
      const stop = LEFT_MEET.indexOf("stopRecording(id, 'inMeet-false-mic-released')");
      return guard >= 0 && stop > guard
        && before(LEFT_MEET.slice(guard, stop), 'judgeMicReleased(', "if (verdict === 'revert' || verdict === 'handover') {")
        && LEFT_MEET.split("'inMeet-false-mic-released'").length - 1 === 1;
    }, true],
  ['every automatic move into room mode announces itself with a Stop button',
    () => [
      before(LEFT_MEET, "if (verdict === 'revert' || verdict === 'handover') {", "if (back === 'tab') notifyRoomMode(s);"),
      START.includes("if (opts.room === 'tab') notifyRoomMode(status);"),
      /function notifyRoomMode\([\s\S]*?text: 'Stop',\s*run: \(\) => \{ void stopRecordingManual\(s\.eventId\); \}/.test(REC),
    ], [true, true, true]],
  ['a handed-over session gets its second look, which can stop it',
    () => before(LEFT_MEET, 'judgeHandoverCheckpoint(', "stopRecording(id, askedAt === undefined ? 'room-handover-unconfirmed' : ROOM_UNANSWERED_STOP)"), true],
  ['a room session follows the mic only through judgeRoomPromotion, and the change is persisted',
    () => {
      const inMeet = HANDLE.slice(0, HANDLE.indexOf('} else {'));
      return inMeet.split('s.room = undefined').length - 1 === 1
        && before(inMeet, 'judgeRoomPromotion(', 'if (!promotion.promote) continue;')
        && before(inMeet, 'if (!promotion.promote) continue;', 's.room = undefined')
        && before(inMeet, 's.room = undefined', 'persistRecordingMeta(s)');
    }, true],
  ['a call ending with its tab open closes that call\'s room before room mode is considered',
    () => before(LEFT_MEET, 'callCodes: endedCallCodes', 'if (roomTab) await considerRoomModeStart(')
      && !/\bleftCode\b/.test(DET + REC), true],
  ['an early mic release that nothing can judge goes on and asks, before anything names its room as a left call',
    () => before(LEFT_MEET, "if (verdict === 'ask') {", 'carryOnAsking(')
      && before(LEFT_MEET, 'carryOnAsking(', 'endedCallCodes.push('), true],
  ['the signal path leaves a retrying end-probe to tick()',
    () => before(LEFT_MEET, 'if (unknownProbeLeftToTick({ room: s.room, endsAt: s.endsAt, now })) continue;', 'const calendarStillInWindow'), true],
  ['every automatic room start takes one of the event\'s three, and the prompt\'s Start asks mayStartFromPrompt',
    () => [REC.split('takeRoomAutoStart(').length - 1, PROMPT.includes('mayStartFromPrompt([...recordings.values()], ev.id)')],
    [3, true]],
  ['the room hand-over runs its tab rule, then the calendar, then stops before it starts — with no cooldown',
    () => {
      const HO = bodyOf(REC, 'async function considerRoomHandOver(');
      return before(HO, 'judgeRoomHandOver({', 'findRoomHandOverEvent(')
        && before(HO, 'findRoomHandOverEvent(', "stopRecording(s.eventId, 'room-handed-over'")
        && before(HO, "stopRecording(s.eventId, 'room-handed-over'", 'lastActiveMeetStopAt = 0;')
        && before(HO, 'lastActiveMeetStopAt = 0;', "await startRecording(next, { activeMeet: true, room: 'tab' })")
        && before(LEFT_MEET, 'considerRoomHandOver(ui, roomTab)', 'considerRoomModeStart(ui, roomTab)');
    }, true],
  ['the detector runs one tick at a time, and the targeted probe counts a missing browser as an answer',
    () => [DET.includes('await tickFlight.run(runTick);'), DET.includes('return targetedProbeVerdict(answers);')], [true, true]],
  ['an adopted room session gets its overrun baseline back; an inconclusive end-probe is retried',
    () => [REC.includes('originalEndsAt: recoveredOriginalEndsAt({ room, eventEndsAt: roomSessions.get(eventId)?.eventEndsAt })'),
      before(TICK, "if (roomOverrun === 'retry') {", "if (roomOverrun === 'extend') {")], [true, true]],
  ['the prompt asks promptOpenFor, not the skipped set',
    () => PROMPT.includes('promptOpenFor({') && !PROMPT.includes('skipped.has(ev.id)'), true],
  ['a prompt-started recording is left alone by the detector',
    () => before(LEFT_MEET, "if (s.room === 'prompt') continue;", 'signal.micInCall === false'), true],
  ['a room session stops on a missing tab only after the debounce',
    () => before(LEFT_MEET, 'judgeRoomTabGone(', "stopRecording(id, 'room-tab-gone')"), true],
  ['a stop writes its ending through stopLeaves and saves it',
    () => before(STOP, 'stopLeaves({', 'rememberOnDisk();') && STOP.includes('micHeld: status.room === undefined && !status.manual,'), true],
  ['the memory is read back before recordings are adopted at launch',
    () => before(bodyOf(REC, 'export function startMeetRecorder('), 'recallFromDisk();', 'recoverInFlightRecordings();'), true],
  ['a start takes its ends from initialEnds',
    () => START.includes("room: opts.room === 'tab', extendMs: OVERRUN_EXTEND_MS,") && START.includes('originalEndsAt,'), true],
  ['activeMeet\'s tick asks about physical meetings and still starts nothing itself',
    () => /if \(ui\.recordingTrigger === 'activeMeet'\) \{\s*await promptForRoomMeetings\(ui\);\s*return;\s*\}/.test(TICK),
    true],
  ['the prompt checks presence before the calendar, and never starts without an answer',
    () => before(PROMPT, 'roomPromptBlockedNow(', 'roomCandidates(')
      && PROMPT.includes('neverAutoStart: true')
      && PROMPT.split('startRecording(').length - 1 === 1
      && before(PROMPT, 'onStart: () => {', 'startRecording('),
    true],
  ['one prompt per event: it is remembered before it is shown (on disk once answered: test:ask-panel)',
    () => before(PROMPT, 'prompted: roomPrompted.has(ev.id)', 'roomPrompted.set(ev.id')
      && before(PROMPT, 'roomPrompted.set(ev.id', 'askToStart(ev')
      && /roomPrompted\.set\(ev\.id, end\);\s*roomUnanswered\.add\(ev\.id\);\s*rememberOnDisk\(\);/.test(PROMPT),
    true],
  ['a browser that would not say which rooms are open: unknown, so not a call left',
    () => [released({ tab: { codes: [], activeCodes: [], unanswered: true } }), released({ tab: { codes: [], activeCodes: [] } }),
      released({ tab: { codes: [], activeCodes: [], unanswered: true }, startedAt: NOW - 20 * MIN })].join(), 'ask,stop,stop'],
  ['askToStart cannot fall back to recording for a caller that forbids it',
    () => bodyOf(REC, 'function askByNotification(').split('if (neverAutoStart) {').length - 1, 2],
  ['the mic let go within minutes in a browser that names no room: may be asked about; a named room, an ad-hoc Meet, a later release, another reason or an event that is over may not',
    () => {
      const ask = (over) => asksAfterEarlyRelease({ reason: 'inMeet-false-mic-released', nameless: true, startedAt: NOW - 4.5 * MIN, lostAt: NOW - 1.5 * MIN, eventStartsAt: NOW - 10 * MIN, eventEndsAt: NOW + 30 * MIN, now: NOW, ...over });
      return [ask({}), ask({ startedAt: NOW - 8.4 * MIN }), ask({ startedAt: NOW - 8.5 * MIN }), ask({ nameless: false }), ask({ eventEndsAt: undefined }), ask({ eventEndsAt: NOW }), ask({ reason: 'manual-ipc' }), ask({ reason: 'meet-room-changed' }), ask({ eventStartsAt: NOW + 5 * MIN }), ask({ eventStartsAt: NOW + 6 * MIN })];
    }, [true, true, false, false, false, false, false, false, true, false]],
  ['started from the question, at its event\'s end: goes on only as its own call with the mic held',
    () => {
      const on = (over) => promptGoesOnAsCall({ inMeet: true, micInCall: true, source: 'title', signalCode: null, sessionCode: ROOM, ...over });
      return [on({}), on({ source: 'chrome', signalCode: ROOM }), on({ source: 'chrome', signalCode: OTHER }), on({ source: 'proc' }), on({ micInCall: false }), on({ micInCall: null }), on({ inMeet: false }), on({ sessionCode: undefined })];
    }, [true, true, false, false, false, false, false, false]],
  ['a room session at its event end extends through judgeRoomOverrun only, re-checking what it is after the probe',
    () => before(TICK, "s.room === 'tab'", "if (s.state !== 'recording' || s.room !== 'tab') continue;")
      && before(TICK, "if (s.state !== 'recording' || s.room !== 'tab') continue;", 'judgeRoomOverrun('),
    true],
  ['the archive meta names the Mac that wrote it',
    () => /hostname\?: string;/.test(ARCHIVE) && ARCHIVE.includes('hostname: os.hostname(),'), true],
];

let pass = 0, fail = 0;
for (const [name, run, want] of CASES) {
  const got = await run();
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) { pass++; console.log(`ok       ${name}`); }
  else {
    fail++;
    console.error(`FAIL     ${name}\n  want ${JSON.stringify(want)}\n  got  ${JSON.stringify(got)}`);
  }
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
