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
    contents: "export * from '@shared/roomMode'; export { resumeKeys } from '@shared/activeMeetPresence';",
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
  parseRoomTabs, meetingPageCode, meetCodeOf,
  judgeRoomModeStart, findRoomModeEvent, judgeMicReleased, judgeRoomTabGone,
  judgeRoomOverrun, judgeRoomPrompt, roomPromptBlockedNow, resumeKeys,
  ROOM_OVERRUN_MAX_MS, ROOM_TAB_GONE_DEBOUNCE_MS, ROOM_HANDOVER_MAX_MS,
  ROOM_BLOCK_TTL_MS, ROOM_PROMPT_GRACE_MS, ROOM_PROMPT_TAIL_MS,
  ROOM_RESTARTABLE_STOP_REASONS,
} = await import(
  'data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].text).toString('base64')
);

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = Date.parse('2026-12-08T02:10:00Z');   // ten minutes into the 10:00 (UTC+8) meeting
const iso = (ms) => new Date(ms).toISOString();
const ROOM = 'abc-defg-hij';
const OTHER = 'xyz-wxyz-xyz';

const ACTIVE = { idleState: 'active', idleSecs: 4 };
const IDLE = { idleState: 'idle', idleSecs: 1800 };
const LOCKED = { idleState: 'locked', idleSecs: 20 };
const UNKNOWN = { idleState: 'unknown', idleSecs: NaN };

// The room-mode start gate as meetRecorder calls it. `recorded` / `ended`
// are [code, msAgo] lists: rooms this Mac recorded, and rooms whose
// recording ended here.
const start = ({
  codes = [ROOM], activeCodes = [ROOM], presence = ACTIVE,
  recorded = [], ended = [], cooldown = false,
} = {}) => {
  const recentMeets = new Map();
  for (const [code, ago] of recorded) for (const k of resumeKeys(code, null, null)) recentMeets.set(k, NOW - ago);
  const endedCodes = new Map(ended.map(([code, ago]) => [code, NOW - ago]));
  return judgeRoomModeStart({ tab: { codes, activeCodes }, presence, recentMeets, endedCodes, cooldown, now: NOW });
};

// A calendar event; the default is the meeting in progress in ROOM, accepted,
// with one other person, started ten minutes ago and an hour long.
const event = (over = {}) => ({
  id: 'ev1', calendarId: 'c', accountId: 'a',
  start: iso(NOW - 10 * MIN), end: iso(NOW + 50 * MIN), allDay: false,
  title: 'Weekly sync', location: null, description: null, color: '#000', colorId: null,
  htmlLink: null, status: 'confirmed', eventType: 'default', rsvp: 'accepted',
  meetUrl: `meet.google.com/${ROOM}`,
  attendees: [{ email: 'b@example.com', name: 'B', organizer: true, self: false, rsvp: 'accepted', optional: false, resource: false, additionalGuests: 0 }],
  ...over,
});
const found = (events, codes = [ROOM], now = NOW) => {
  const hit = findRoomModeEvent(events, codes, now);
  return hit ? [hit.event.id, hit.code] : null;
};

const released = (over = {}) => judgeMicReleased({
  meetCode: ROOM, tabCodes: [ROOM], hasCalendarEvent: true,
  startedAt: NOW - 2 * MIN, endsAt: NOW + 50 * MIN, now: NOW, ...over,
});

const prompt = (ev = event(), ctx = {}) => {
  const v = judgeRoomPrompt(ev, { now: NOW, recording: false, presence: ACTIVE, inMeet: false, ...ctx });
  return v.prompt ? 'prompt' : v.reason;
};

// The wiring, read from source — the same tripwire idea as tests/presence:
// the rules being right is no use if a refactor routes around them.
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
const ASK = bodyOf(REC, 'function askToStart(');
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
  ['the probe lists every room, and separately the ones selected in a window',
    () => parseRoomTabs([
      `active|https://meet.google.com/${ROOM}?authuser=0`,
      `tab|https://meet.google.com/${ROOM}?authuser=0`,
      `tab|https://meet.google.com/${OTHER}`,
      'tab|https://meet.google.com/landing',
      '',
    ].join('\n')),
    { codes: [ROOM, OTHER], activeCodes: [ROOM] }],
  ['a selected landing page is not a selected room',
    () => parseRoomTabs(`active|https://meet.google.com/landing\ntab|https://meet.google.com/${ROOM}\n`),
    { codes: [ROOM], activeCodes: [] }],
  ['empty or garbled probe output → no rooms',
    () => [parseRoomTabs(''), parseRoomTabs('no\nmissing value')],
    [{ codes: [], activeCodes: [] }, { codes: [], activeCodes: [] }]],

  // ── A: starting off a tab without the mic ─────────────────────────────
  ['Companion mode: room tab selected, Mac in use → start',
    () => start(), { start: true, codes: [ROOM], resuming: [] }],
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
  // The other Mac, in use for something else: Arc synced the tab into the
  // sidebar but nobody selected it there.
  ['tab open but not the selected tab of any window, Mac in use → no start',
    () => start({ activeCodes: [] }), { start: false, reason: 'tab-not-selected' }],
  ['another room is the selected tab → only that one is offered',
    () => start({ codes: [ROOM, OTHER], activeCodes: [OTHER] }),
    { start: true, codes: [OTHER], resuming: [] }],
  ['a Meet seen only by title / the PWA (no URL, so no code) → no start',
    () => start({ codes: [], activeCodes: [] }), { start: false, reason: 'no-room-code' }],
  ['inside the cooldown after a stop → no start',
    () => start({ cooldown: true }), { start: false, reason: 'cooldown' }],

  // A tab left open after the meeting must not record again.
  ['a recording of this room already ended here, tab still open → no start',
    () => start({ ended: [[ROOM, 5 * MIN]] }), { start: false, reason: 'room-already-ended-here' }],
  ['…and that holds even for a room this Mac recorded (it is not a restart)',
    () => start({ ended: [[ROOM, 5 * MIN]], recorded: [[ROOM, 5 * MIN]], presence: LOCKED }),
    { start: false, reason: 'room-already-ended-here' }],
  ['an ended room does not close a different room',
    () => start({ codes: [ROOM, OTHER], activeCodes: [OTHER], ended: [[ROOM, 5 * MIN]] }),
    { start: true, codes: [OTHER], resuming: [] }],
  ['the block lapses after its TTL (a tab kept open until the next occurrence)',
    () => [start({ ended: [[ROOM, ROOM_BLOCK_TTL_MS - 1]] }).start, start({ ended: [[ROOM, ROOM_BLOCK_TTL_MS]] }).start],
    [false, true]],

  // Restart after ffmpeg died: the recording fell over, the meeting did
  // not. In a meeting room nobody touches the laptop.
  ['restart of a room this Mac recorded, now idle and tab not selected → start',
    () => start({ recorded: [[ROOM, 20 * MIN]], presence: IDLE, activeCodes: [] }),
    { start: true, codes: [ROOM], resuming: [ROOM] }],
  ['restart of a room this Mac recorded, now locked → start',
    () => start({ recorded: [[ROOM, 20 * MIN]], presence: LOCKED }),
    { start: true, codes: [ROOM], resuming: [ROOM] }],
  ['a room recorded here more than 4 h ago is not a restart → gated as usual',
    () => start({ recorded: [[ROOM, 5 * HOUR]], presence: IDLE }), { start: false, reason: 'idle' }],
  ['the synced Mac recorded nothing, so it never restarts',
    () => start({ recorded: [[OTHER, 20 * MIN]], presence: IDLE }), { start: false, reason: 'idle' }],
  ['a restart is offered ahead of a merely selected tab',
    () => start({ codes: [OTHER, ROOM], activeCodes: [OTHER], recorded: [[ROOM, 20 * MIN]] }).codes,
    [ROOM, OTHER]],

  // The calendar bound: no event in progress for the room → no recording,
  // which is what stops a forgotten tab at the event's end.
  ['an event in progress for the room → found',
    () => found([event()]), ['ev1', ROOM]],
  ['the event has not started yet (tab opened early) → none',
    () => found([event({ start: iso(NOW + 1), end: iso(NOW + HOUR) })]), null],
  ['the event is over (tab left open) → none',
    () => found([event({ start: iso(NOW - HOUR), end: iso(NOW) })]), null],
  ['the event in progress is for another room → none',
    () => found([event({ meetUrl: `meet.google.com/${OTHER}` })]), null],
  ['no Meet link on the event → none',
    () => found([event({ meetUrl: undefined })]), null],
  ['declined → none',
    () => found([event({ rsvp: 'declined' })]), null],
  ['all-day → none',
    () => found([event({ allDay: true, start: '2026-12-08', end: '2026-12-09' })]), null],
  ['a block longer than 4 h → none',
    () => found([event({ start: iso(NOW - HOUR), end: iso(NOW + 4 * HOUR) })]), null],
  ['not yet answered still counts (only a decline rules it out)',
    () => found([event({ rsvp: 'needsAction' })]), ['ev1', ROOM]],
  ['two rooms offered: the first with an event in progress wins',
    () => found([event({ id: 'evB', meetUrl: `meet.google.com/${OTHER}` })], [ROOM, OTHER]), ['evB', OTHER]],
  ['one room, back-to-back events overlapping: the one that began last',
    () => found([
      event({ id: 'early', start: iso(NOW - 40 * MIN), end: iso(NOW + 5 * MIN) }),
      event({ id: 'late', start: iso(NOW - 5 * MIN), end: iso(NOW + 25 * MIN) }),
    ]), ['late', ROOM]],

  // ── A: the green room hands over to Companion mode ────────────────────
  ['mic released 2 min in, tab still open, event running → carry on as a room session',
    () => released(), 'handover'],
  ['exactly at the handover limit still hands over; a second later stops',
    () => [released({ startedAt: NOW - ROOM_HANDOVER_MAX_MS }), released({ startedAt: NOW - ROOM_HANDOVER_MAX_MS - 1000 })],
    ['handover', 'stop']],
  // The home case this must not change: a call attended and then left,
  // "You left the meeting" tab still open, event still on the calendar.
  ['mic released 30 min in → the call was left: stop, as before',
    () => released({ startedAt: NOW - 30 * MIN }), 'stop'],
  ['mic released and the tab is gone too → stop',
    () => released({ tabCodes: [] }), 'stop'],
  ['mic released, a different room is the one still open → stop',
    () => released({ tabCodes: [OTHER] }), 'stop'],
  ['mic released on an ad-hoc Meet with no calendar event → stop (nothing bounds it)',
    () => released({ hasCalendarEvent: false }), 'stop'],
  ['mic released after the event ended → stop',
    () => released({ endsAt: NOW - 1 }), 'stop'],
  ['mic released on a recording with no room code → stop',
    () => released({ meetCode: undefined }), 'stop'],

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
  ['event end reached, probe inconclusive → stop (an unseen tab extends nothing)',
    () => judgeRoomOverrun(0, 15 * MIN, null), 'stop'],
  ['a forgotten tab is extended up to the cap and not past it',
    () => [0, 15 * MIN, 30 * MIN].map((done) => judgeRoomOverrun(done, 15 * MIN, true)),
    ['extend', 'extend', 'stop']],
  ['the cap is 30 minutes',
    () => ROOM_OVERRUN_MAX_MS, 30 * MIN],
  // Sleep is an end here: the lid closes when the meeting does, and the tab
  // is still open when it is lifted again at a desk.
  ['only a dead ffmpeg leaves a room open to a room-mode restart',
    () => ['ffmpeg-exited', 'system-suspend', 'tick-endsAt-reached', 'manual-ipc', 'room-tab-gone',
      'inMeet-false-mic-released', 'autoRecord-toggled-off'].map((r) => ROOM_RESTARTABLE_STOP_REASONS.has(r)),
    [true, false, false, false, false, false, false]],

  // ── B: the prompt for a meeting with no Meet tab ──────────────────────
  ['accepted, other people in it, ten minutes in, Mac in use, nothing recording → prompt',
    () => prompt(), 'prompt'],
  ['no Meet link at all (a physical room) → prompt just the same',
    () => prompt(event({ meetUrl: undefined })), 'prompt'],
  ["the owner's own event (no rsvp record) with other people → prompt",
    () => prompt(event({ rsvp: null })), 'prompt'],
  ['declined → no prompt',
    () => prompt(event({ rsvp: 'declined' })), 'not-accepted'],
  ['not answered / tentative → no prompt (accepted only)',
    () => [prompt(event({ rsvp: 'needsAction' })), prompt(event({ rsvp: 'tentative' }))],
    ['not-accepted', 'not-accepted']],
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

  // ── Wiring tripwires (source-level) ───────────────────────────────────
  ['the detector reports a mic-closed Meet tab instead of dropping it',
    () => /if \(micInCall === false\) \{\s*const roomTab = await probeRoomTab\(tab\);\s*return \{ inMeet: false,[^}]*micInCall, roomTab \};/.test(DET),
    true],
  ['the idle state carries each probe\'s room tab (a room session lives there)',
    () => DET.split('roomTab: next.roomTab ?? null').length - 1, 2],
  ['room mode is considered only on the mic-closed branch, after the stops',
    () => LEFT_MEET.includes('if (roomTab) await considerRoomModeStart(ui, roomTab);')
      && !HANDLE.slice(0, HANDLE.indexOf('} else {')).includes('considerRoomModeStart('),
    true],
  ['the room start judges the cheap gates before it reads the calendar',
    () => before(CONSIDER, 'judgeRoomModeStart(', 'roomCandidates(')
      && /if \(!gate\.start\) \{[\s\S]*?return;/.test(CONSIDER.slice(0, CONSIDER.indexOf('roomCandidates('))),
    true],
  ['the room start needs a calendar event, and marks the session',
    () => /if \(!found\) \{[\s\S]*?return;/.test(CONSIDER)
      && CONSIDER.includes("startRecording(found.event, { activeMeet: true, room: 'tab' })"),
    true],
  ['a mic release stops a recording only through judgeMicReleased, and never a room session',
    () => {
      const guard = LEFT_MEET.indexOf("if (signal.micInCall === false && s.room !== 'tab') {");
      const stop = LEFT_MEET.indexOf("stopRecording(id, 'inMeet-false-mic-released')");
      return guard >= 0 && stop > guard
        && before(LEFT_MEET.slice(guard, stop), 'judgeMicReleased(', "if (verdict === 'handover') {")
        && LEFT_MEET.split("'inMeet-false-mic-released'").length - 1 === 1;
    }, true],
  ['a prompt-started recording is left alone by the detector',
    () => before(LEFT_MEET, "if (s.room === 'prompt') continue;", 'signal.micInCall === false'), true],
  ['a room session stops on a missing tab only after the debounce',
    () => before(LEFT_MEET, 'judgeRoomTabGone(', "stopRecording(id, 'room-tab-gone')"), true],
  ['a stop closes the room to room mode unless the recording merely fell over',
    () => /if \(status\.meetCode && !ROOM_RESTARTABLE_STOP_REASONS\.has\(reason\)\) \{\s*roomModeEndedCodes\.set\(status\.meetCode, Date\.now\(\)\);/.test(STOP),
    true],
  ['activeMeet\'s tick asks about physical meetings and still starts nothing itself',
    () => /if \(ui\.recordingTrigger === 'activeMeet'\) \{\s*await promptForRoomMeetings\(ui\);\s*return;\s*\}/.test(TICK),
    true],
  ['the prompt checks presence before the calendar, and never starts without an answer',
    () => before(PROMPT, 'roomPromptBlockedNow(', 'roomCandidates(')
      && PROMPT.includes('neverAutoStart: true')
      && PROMPT.split('startRecording(').length - 1 === 1
      && before(PROMPT, 'onStart: () => {', 'startRecording('),
    true],
  ['one prompt per event: it is remembered before it is shown',
    () => before(PROMPT, 'if (roomPrompted.has(ev.id)', 'roomPrompted.set(ev.id')
      && before(PROMPT, 'roomPrompted.set(ev.id', 'askToStart(ev'),
    true],
  ['askToStart cannot fall back to recording for a caller that forbids it',
    () => ASK.split('if (opts.neverAutoStart) {').length - 1, 2],
  ['a room session at its event end extends through judgeRoomOverrun only',
    () => before(TICK, "s.room === 'tab'", 'judgeRoomOverrun('), true],
  ['the archive meta names the Mac that wrote it',
    () => /hostname\?: string;/.test(ARCHIVE) && ARCHIVE.includes('hostname: os.hostname(),'), true],
];

let pass = 0, fail = 0;
for (const [name, run, want] of CASES) {
  const got = run();
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) { pass++; console.log(`ok       ${name}`); }
  else {
    fail++;
    console.error(`FAIL     ${name}\n  want ${JSON.stringify(want)}\n  got  ${JSON.stringify(got)}`);
  }
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
