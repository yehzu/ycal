// Back-to-back meetings: when one recording makes way for the next —
// framework-free, like tests/presence and tests/room-mode.
//
//   npm run test:back-to-back
//
// The rules are pure (@shared/backToBack). esbuild only supplies the
// `@shared/*` alias that tsconfig gives the app.
//
// The cases that earn this file: meeting B started 10-17 minutes late
// because meeting A was still being transcribed, and a B joined without the
// browser letting go of the mic was recorded into A's file. The ways of
// being wrong in the other direction are two whispers running at once, a
// post-process writing 'done' onto a live recording of the same event, and
// a recording cut in half because the next meeting's tab was opened early —
// so "same room ⇒ no split" and its relatives are all here.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const built = await esbuild.build({
  entryPoints: [path.join(ROOT, 'src/shared/backToBack.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
  alias: { '@shared': path.join(ROOT, 'src/shared') },
});
const {
  blocksNewRecording, takeStillInPipeline, sessionRoomCodes, judgeMeetSwitch,
  switchWorthProbing, judgeMicOverrun, judgeCodeAdoption, pickSelectedRoomCode,
  endedAheadOfEvent, eventForMeetTitle, eventNamedByTitle, judgeTitleSwitch, meetTitleSubject, titleSwitchSince, TITLE_LOOK_GAP_MAX_MS,
  mayResumeQuitTake, mayStartAfterPick, settleWithin, pickEventForRoom, createSerialQueue,
  MEET_SWITCH_DEBOUNCE_MS, MEET_SWITCH_BACK_TTL_MS,
} = await import(
  'data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].text).toString('base64')
);

const MIN = 60_000;
const NOW = Date.parse('2026-12-08T02:31:00Z');
const iso = (ms) => new Date(ms).toISOString();
const A = 'aaa-aaaa-aaa';
const B = 'bbb-bbbb-bbb';
const C = 'ccc-cccc-ccc';

// judgeMeetSwitch as meetRecorder calls it. The default is the clean
// hand-over: recording A, the detector names B, A's tab is closed, B's is
// the selected tab, and that has been so for the whole debounce.
const sw = (over = {}) => judgeMeetSwitch({
  signalCode: B,
  micInCall: true,
  latched: false,
  startFailed: false,
  sessionCodes: [A],
  manual: false,
  tabs: { codes: [B], activeCodes: [B] },
  differsSince: NOW - MEET_SWITCH_DEBOUNCE_MS,
  leftCodes: new Map(),
  now: NOW,
  ...over,
});

const event = (over = {}) => ({
  id: 'evB', calendarId: 'c', accountId: 'a',
  start: iso(NOW - MIN), end: iso(NOW + 29 * MIN), allDay: false,
  title: 'Meeting B', location: null, description: null, color: '#000', colorId: null,
  htmlLink: null, status: 'confirmed', eventType: 'default', rsvp: 'accepted',
  meetUrl: `meet.google.com/${B}`,
  ...over,
});
// The same walk-over in a browser that can't be asked for its tabs (Zen):
// recording "Meeting A", the window now says "Meet - Meeting B", which the
// calendar knows as room B.
const tsw = (over = {}) => judgeTitleSwitch({
  signalCode: B,
  signalTitle: 'Meet - Meeting B',
  sessionTitles: ['Meet - Meeting A'],
  windowTitles: ['Meet - Meeting B'],
  micInCall: true, latched: false, startFailed: false, sessionCodes: [A], manual: false,
  tabs: null, differsSince: NOW - MEET_SWITCH_DEBOUNCE_MS, leftCodes: new Map(), now: NOW,
  ...over,
});
const RECORDING = { eventId: 'evA', startedAt: NOW - 60 * MIN };
const named = (events, title = 'Meet - Meeting B', now = NOW, current = RECORDING) => eventForMeetTitle(events, title, now, current)?.event.id ?? null;
const startsAs = (events, title = 'Meet - Meeting B') => eventNamedByTitle(events, title, NOW)?.id ?? null;
const pick = (events, code = B) => pickEventForRoom(events, code, NOW)?.id ?? null;

// tick() at a mic-held recording's scheduled end, as wired: the switch
// verdict for the current signal and tabs feeds the overrun decision.
const overrun = (switchOver = {}, { inMeet = true, micInCall = true, underCeiling = true } = {}) =>
  judgeMicOverrun({ inMeet, micInCall, underCeiling, switchVerdict: inMeet && micInCall ? sw(switchOver) : 'keep' });

// A recording that started from a window title (its only room on record is
// its calendar event's, X, picked by closest start) meets its first signal
// carrying a room code, Y — evaluateMeetSwitch's order: adopt first, then
// judge the switch against whatever the session's rooms now are.
const X = 'xxx-xxxx-xxx';
const Y = 'yyy-yyyy-yyy';
const STARTED = NOW - 20 * MIN;
const firstUrlSignal = ({ unconfirmed = true, micHeldSince = STARTED - 5000, keys = ['title:Meet - Sync'] } = {}) => {
  const sessionKeys = [...keys];
  const adopted = judgeCodeAdoption({ unconfirmed, signalCode: Y, micHeldSince, startedAt: STARTED }) === 'adopt';
  if (adopted) sessionKeys.push(`room:${Y}`);
  const sessionCodes = sessionRoomCodes(X, sessionKeys);
  const verdict = sessionCodes.includes(Y) ? 'same' : sw({
    signalCode: Y, sessionCodes, tabs: { codes: [Y], activeCodes: [Y] },
  });
  return [adopted ? 'adopt' : 'no', verdict];
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The wiring, read from source (see tests/presence for why).
const REC = fs.readFileSync(path.join(ROOT, 'src/main/meetRecorder.ts'), 'utf8');
const quitTake = (o) => mayResumeQuitTake({ recordings: [], eventId: 'ev', manual: false, endsAt: 100, now: 100, inMeet: false, ...o });
const bodyOf = (signature) => {
  const at = REC.indexOf(signature);
  return at < 0 ? '' : REC.slice(at, REC.indexOf('\n}\n', at));
};
const HANDLE = bodyOf('async function handleMeetSignal(');
const IN_MEET = HANDLE.slice(0, HANDLE.indexOf('} else {'));
const CONSIDER = bodyOf('async function considerRoomModeStart(');
const TICK = bodyOf('async function tick(');
const POST = bodyOf('async function postProcess(');
const DET = fs.readFileSync(path.join(ROOT, 'src/main/meetDetector.ts'), 'utf8');
const before = (body, first, second) => {
  const a = body.indexOf(first);
  const b = body.indexOf(second);
  return a >= 0 && b > a;
};

const CASES = [
  // ── C: what blocks a new recording ────────────────────────────────────
  ['a live capture blocks a new recording',
    () => blocksNewRecording('recording'), true],
  ["the previous meeting's whisper / summary / upload does not",
    () => ['processing', 'uploading', 'done', 'failed'].map(blocksNewRecording),
    [false, false, false, false]],
  // The one case post-processing still holds a start back: the status row
  // is keyed by event id, and the pipeline in flight would mark the new
  // take 'done' while it is still capturing.
  ['an earlier take of the SAME event still in the pipeline holds its next take back',
    () => ['processing', 'uploading'].map(takeStillInPipeline), [true, true]],
  ['a finished, failed or absent earlier take does not',
    () => ['done', 'failed', 'recording', undefined].map(takeStillInPipeline),
    [false, false, false, false]],

  // ── D: which rooms a recording stands for ─────────────────────────────
  ["a recording's rooms: its event's, and the one the detector saw at the start",
    () => [
      sessionRoomCodes(A, [`room:${A}`, 'title:Meet - Weekly']),
      sessionRoomCodes(A, [`room:${C}`]),
      sessionRoomCodes(undefined, ['title:Meet - Weekly']),
      sessionRoomCodes(undefined),
    ], [[A], [A, C], [], []]],

  // ── D: splitting when the room changes under a recording ──────────────
  ["A's tab closed, B on screen with the mic held, for the whole debounce → split",
    () => sw(), 'split'],
  ['same room ⇒ no split',
    () => sw({ signalCode: A, tabs: { codes: [A], activeCodes: [A] } }), 'keep'],
  ['title-only signal (no room code) ⇒ no split, whatever the tabs say',
    () => [sw({ signalCode: null }), sw({ signalCode: undefined })], ['keep', 'keep']],
  ['a different room seen just now → wait, do not split yet',
    () => sw({ differsSince: null }), 'wait'],
  ['one millisecond short of the debounce → still waiting',
    () => sw({ differsSince: NOW - MEET_SWITCH_DEBOUNCE_MS + 1 }), 'wait'],
  // The next meeting's link, clicked while this one is still running.
  ["A is still the selected tab of a window (B merely open) ⇒ no split",
    () => sw({ tabs: { codes: [A, B], activeCodes: [A] } }), 'keep'],
  ['A and B each selected in their own window ⇒ no split',
    () => sw({ tabs: { codes: [A, B], activeCodes: [A, B] } }), 'keep'],
  ["A's tab left open in the background, B on screen → split (the usual walk-over)",
    () => sw({ tabs: { codes: [A, B], activeCodes: [B] } }), 'split'],
  ['both tabs in the background, no room on screen ⇒ no split (the detector just found B first)',
    () => sw({ tabs: { codes: [A, B], activeCodes: [] } }), 'keep'],
  ["A's tab gone and B open but not selected → split (A cannot be the call any more)",
    () => sw({ tabs: { codes: [B], activeCodes: [] } }), 'split'],
  ['the browsers could not be probed ⇒ no split',
    () => sw({ tabs: null }), 'keep'],
  ['the detected room is not actually open in a tab ⇒ no split',
    () => sw({ tabs: { codes: [C], activeCodes: [C] } }), 'keep'],
  ['a manual recording is never split',
    () => sw({ manual: true }), 'keep'],
  ['a recording with no room code has nothing to differ from ⇒ no split',
    () => sw({ sessionCodes: [] }), 'keep'],
  // Attribution goes to the nearest calendar event, whose link may not be
  // the room joined; the room seen at the start is the recording's too.
  ['the detected room is the one this recording started in ⇒ no split',
    () => sw({ sessionCodes: sessionRoomCodes(A, [`room:${B}`]), tabs: { codes: [B], activeCodes: [B] } }), 'keep'],
  // No flapping: one wrong cut must stay one cut.
  ['never split back to a room that was already left',
    () => sw({ leftCodes: new Map([[B, NOW - 10 * MIN]]) }), 'keep'],
  ['…until that memory lapses',
    () => [
      sw({ leftCodes: new Map([[B, NOW - MEET_SWITCH_BACK_TTL_MS + 1]]) }),
      sw({ leftCodes: new Map([[B, NOW - MEET_SWITCH_BACK_TTL_MS]]) }),
    ], ['keep', 'split']],
  ['having left some other room does not stop this split',
    () => sw({ leftCodes: new Map([[C, NOW - MIN]]) }), 'split'],

  // ── D: a browser that names no room — the window title and the calendar ─
  ['a window title\'s meeting name; other titles name none',
    () => ['Meet - Weekly  sync', 'Meet – 週會', 'Meet - a - b', 'Meet', 'Meet - ', 'Weekly - Meet', null].map(meetTitleSubject),
    ['Weekly sync', '週會', 'a - b', null, null, null, null]],
  ['a title that is exactly one running event\'s → that event',
    () => named([event({ id: 'evA', title: 'Meeting A', meetUrl: `meet.google.com/${A}`, start: iso(NOW - 30 * MIN) }), event()]), 'evB'],
  ['a title only close to an event\'s → none',
    () => ['Meet - Meeting', 'Meet - Meeting B2', 'Meet - meeting b', 'Meeting B', null].map((t) => named([event()], t)), [null, null, null, null, null]],
  ['two meetings of that name, or its room used by a nearer event → none',
    () => [named([event(), event({ id: 'twin', meetUrl: `meet.google.com/${C}` })]),
      named([event({ start: iso(NOW - 20 * MIN) }), event({ id: 'near', title: 'Other', start: iso(NOW) })])], [null, null]],
  ['not before the event begins; from its start on',
    () => [named([event({ start: iso(NOW + 1) })]), named([event({ start: iso(NOW) })])], [null, 'evB']],
  ['only a meeting that starts after the one being recorded: an earlier one, or one at the same time, is not moved on to',
    () => [NOW - 2 * MIN, NOW - MIN, NOW].map((start) => named([event(), event({ id: 'evA', title: 'Meeting A', meetUrl: `meet.google.com/${A}`, start: iso(start) })])),
    ['evB', null, null]],
  ['…and with no event for the recording, after it began',
    () => [NOW - 2 * MIN, NOW - MIN].map((startedAt) => named([event()], undefined, NOW, { eventId: 'meet-x', startedAt })), ['evB', null]],
  ['which event a recording starts as: the one its title names, 14, 15, 21 and 30 min before its start too; 31 → none',
    () => [14, 15, 21, 30, 31].map((m) => startsAs([event({ start: iso(NOW + m * MIN) })])), ['evB', 'evB', 'evB', 'evB', null]],
  ['21 min early with two meetings of that name → none',
    () => startsAs([event({ start: iso(NOW + 21 * MIN) }), event({ id: 'twin', start: iso(NOW + 25 * MIN) })]), null],
  ['21 min early with a title only close to the event\'s, or an event declined, all-day or without a Meet link → none',
    () => [{ title: 'Meeting B2' }, { rsvp: 'declined' }, { allDay: true }, { meetUrl: null }].map((o) => startsAs([event({ start: iso(NOW + 21 * MIN), ...o })])), [null, null, null, null]],
  ['within 15 min as before: another of that name 21 min ahead changes nothing, two within it → none',
    () => [startsAs([event({ start: iso(NOW + 5 * MIN) }), event({ id: 'later', start: iso(NOW + 21 * MIN) })]),
      startsAs([event({ start: iso(NOW + 5 * MIN) }), event({ id: 'twin', start: iso(NOW + 10 * MIN) }), event({ id: 'later', start: iso(NOW + 21 * MIN) })])], ['evB', null]],
  ['a room code alone still gets 15 min',
    () => [15, 21].map((m) => pickEventForRoom([event({ start: iso(NOW + m * MIN) })], B, NOW)?.id ?? null), ['evB', null]],
  ['a take that began over 15 min early and ended before its event says nothing about it; any other does',
    () => [endedAheadOfEvent(NOW - 21 * MIN, NOW, NOW - 19 * MIN), endedAheadOfEvent(NOW - 21 * MIN, NOW, NOW), endedAheadOfEvent(NOW - 15 * MIN, NOW, NOW - 10 * MIN), endedAheadOfEvent(NOW, undefined, NOW)],
    [true, false, false, false]],
  ['looks at a title: one wait while they follow each other, a new one after a long time without any',
    () => [TITLE_LOOK_GAP_MAX_MS, TITLE_LOOK_GAP_MAX_MS + 1].map((gap) => titleSwitchSince({ since: NOW - 5 * MIN, lastSeenAt: NOW - gap }, NOW)).concat(titleSwitchSince(null, NOW)),
    [NOW - 5 * MIN, null, null]],
  ['declined, all-day, without a Meet link, or long over → none',
    () => [{ rsvp: 'declined' }, { allDay: true }, { meetUrl: null }, { start: iso(NOW - 120 * MIN), end: iso(NOW - 61 * MIN) }].map((o) => named([event(o)])),
    [null, null, null, null]],
  ['another event\'s title on screen for the debounce → split; seen just now → wait',
    () => [tsw(), tsw({ differsSince: NOW - MEET_SWITCH_DEBOUNCE_MS + 1 }), tsw({ differsSince: null })], ['split', 'wait', 'wait']],
  ['this meeting\'s own window still on screen beside it ⇒ no split',
    () => tsw({ windowTitles: ['Meet - Meeting B', 'Meet - Meeting A'] }), 'keep'],
  ['the new title not on screen right now, or the windows couldn\'t be listed → no evidence either way',
    () => [tsw({ windowTitles: [] }), tsw({ windowTitles: ['Meet - Something else'] }), tsw({ windowTitles: null })], ['unseen', 'unseen', 'unseen']],
  ['a room open in Chrome or Arc ⇒ left to the room codes; those browsers empty → the title decides',
    () => [tsw({ tabs: { codes: [A], activeCodes: [A] } }), tsw({ tabs: { codes: [B], activeCodes: [B] } }), tsw({ tabs: { codes: [], activeCodes: [] } })],
    ['keep', 'keep', 'split']],
  ['Chrome or Arc didn\'t answer → no evidence either way',
    () => tsw({ tabs: { codes: [], activeCodes: [], unanswered: true } }), 'unseen'],
  ['every guard of a split by room code holds for a title too',
    () => [{ signalCode: null }, { signalCode: A }, { micInCall: null }, { micInCall: false }, { latched: true }, { startFailed: true }, { manual: true },
      { sessionCodes: [] }, { leftCodes: new Map([[B, NOW - MIN]]) }].map(tsw), Array(9).fill('keep')],

  // ── R3: the scheduled end goes through the same guard as a split ─────
  ['scheduled end, detector still in the same room → extend as before',
    () => overrun({ signalCode: A, tabs: { codes: [A], activeCodes: [A] } }), 'extend'],
  ['scheduled end, the next meeting on screen and confirmed → hand over',
    () => overrun(), 'handover'],
  // Opening B's link early must not cut A at its scheduled end.
  ["scheduled end, B's code on the signal but A is still on screen ⇒ no hand-over, extend",
    () => overrun({ tabs: { codes: [A, B], activeCodes: [A] } }), 'extend'],
  ['scheduled end, B seen only just now ⇒ no hand-over yet, extend (the split follows if it lasts)',
    () => overrun({ differsSince: null }), 'extend'],
  ['scheduled end, B is a room already left ⇒ no hand-over',
    () => overrun({ leftCodes: new Map([[B, NOW - 5 * MIN]]) }), 'extend'],
  ['scheduled end, activeMeet latched or B\'s start failed ⇒ no hand-over (B could not start)',
    () => [overrun({ latched: true }), overrun({ startFailed: true })], ['extend', 'extend']],
  ['scheduled end, browsers could not be probed ⇒ no hand-over',
    () => overrun({ tabs: null }), 'extend'],
  ['title-only signal at the scheduled end → extend as before',
    () => overrun({ signalCode: null }), 'extend'],
  ['scheduled end with the mic closed, or not in a Meet → stop, whatever the room',
    () => [overrun({}, { micInCall: false }), overrun({}, { inMeet: false })], ['stop', 'stop']],
  ['at the ceiling a recording that would extend stops; a hand-over is still a hand-over',
    () => [overrun({ signalCode: A, tabs: { codes: [A], activeCodes: [A] } }, { underCeiling: false }), overrun({}, { underCeiling: false })],
    ['stop', 'handover']],
  ['the guards that need no tab probe: only a real candidate is worth probing',
    () => {
      const base = { signalCode: B, micInCall: true, latched: false, startFailed: false, sessionCodes: [A], manual: false, leftCodes: new Map(), now: NOW };
      return [
        switchWorthProbing(base),
        switchWorthProbing({ ...base, micInCall: null }),
        switchWorthProbing({ ...base, micInCall: false }),
        switchWorthProbing({ ...base, latched: true }),
        switchWorthProbing({ ...base, startFailed: true }),
        switchWorthProbing({ ...base, manual: true }),
        switchWorthProbing({ ...base, signalCode: A }),
        switchWorthProbing({ ...base, signalCode: undefined }),
      ];
    }, [true, false, false, false, false, false, false, false]],
  ['a split needs the mic held (the tab-only fallback cannot say a call moved)',
    () => [sw({ micInCall: null }), sw({ micInCall: false })], ['keep', 'keep']],
  ['no split while latched or after a failed start of the new room',
    () => [sw({ latched: true }), sw({ startFailed: true })], ['keep', 'keep']],

  // ── R4: a recording started from a window title learns its own room ───
  ['title-only start + first URL code, mic held throughout ⇒ adopt, no split',
    () => firstUrlSignal(), ['adopt', 'same']],
  ['…and from then on that room is the recording\'s: a later, different room does split',
    () => sw({ signalCode: B, sessionCodes: sessionRoomCodes(X, ['title:Meet - Sync', `room:${Y}`]), tabs: { codes: [B], activeCodes: [B] } }),
    'split'],
  // A real switch must still split.
  ['mic released and re-acquired since the start ⇒ not adopted: it is judged as a switch, and splits',
    () => firstUrlSignal({ micHeldSince: STARTED + 10 * MIN }), ['no', 'split']],
  ['mic history unknown ⇒ not adopted',
    () => firstUrlSignal({ micHeldSince: null }), ['no', 'split']],
  ["the recording's room was already confirmed by URL ⇒ never adopts; a different room splits",
    () => firstUrlSignal({ unconfirmed: false, keys: [`room:${X}`] }), ['no', 'split']],
  ['a title-only signal adopts nothing',
    () => judgeCodeAdoption({ unconfirmed: true, signalCode: undefined, micHeldSince: STARTED - 1, startedAt: STARTED }), 'no'],

  // ── R5: which room a window-title signal is about ─────────────────────
  ['the Meet tab in front names the room',
    () => pickSelectedRoomCode({ activeCodes: [A, B], frontCodes: [B] }), B],
  ['nothing known in front, exactly one selected Meet tab → that room',
    () => [pickSelectedRoomCode({ activeCodes: [A], frontCodes: [] }), pickSelectedRoomCode({ activeCodes: [A], frontCodes: null })],
    [A, A]],
  ['two selected Meet tabs and no front one → no answer (stays title-only)',
    () => pickSelectedRoomCode({ activeCodes: [A, B], frontCodes: null }), null],
  ['no selected Meet tab, or no probe → no answer',
    () => [pickSelectedRoomCode({ activeCodes: [], frontCodes: [] }), pickSelectedRoomCode(null)], [null, null]],
  // The main case of requirement D: B's tab frontmost, signal from the title.
  ['B frontmost under a title signal: the resolved room lets the split happen',
    () => {
      const tabs = { codes: [A, B], activeCodes: [B], frontCodes: [B] };
      return sw({ signalCode: pickSelectedRoomCode(tabs), tabs });
    }, 'split'],

  // ── R12: after the awaited calendar lookup ────────────────────────────
  ['nothing capturing and no take of this event → go ahead',
    () => mayStartAfterPick([{ eventId: 'old', state: 'processing' }, { eventId: 'older', state: 'done' }], 'ev'), 'ok'],
  ['something began capturing while the lookup ran → no second start',
    () => mayStartAfterPick([{ eventId: 'other', state: 'recording' }], 'ev'), 'another-recording'],
  ['this event already has a take capturing or in the pipeline → no start',
    () => ['recording', 'processing', 'uploading'].map((state) => mayStartAfterPick([{ eventId: 'ev', state }], 'ev')),
    ['same-event-busy', 'same-event-busy', 'same-event-busy']],
  ['a finished or failed earlier take of this event does not hold it back',
    () => ['done', 'failed'].map((state) => mayStartAfterPick([{ eventId: 'ev', state }], 'ev')), ['ok', 'ok']],

  // ── yCal quit in the middle of a recording: when it may be processed (tests/quit-resume runs it) ─
  ['its meeting is over and nothing else is going on → now',
    () => quitTake({}), true],
  ['before the meeting\'s end it could be recorded again → wait; one started by hand has no such end',
    () => [quitTake({ now: 99 }), quitTake({ now: 99, manual: true }), quitTake({ endsAt: null })], [false, true, true]],
  ['a Meet is open and nothing captures it yet → wait; captured as another event → now',
    () => [quitTake({ inMeet: true }), quitTake({ inMeet: true, recordings: [{ eventId: 'other', state: 'recording' }] })], [false, true]],
  ['another take of the event capturing or in the pipeline → wait; finished or failed → now',
    () => ['recording', 'processing', 'uploading', 'done', 'failed'].map((state) => quitTake({ recordings: [{ eventId: 'ev', state }] })), [false, false, false, true, true]],

  // ── R10: a hand-over does not wait for ever ───────────────────────────
  ['a stop script that finishes in time gives its output',
    async () => settleWithin(sleep(5).then(() => 'file.m4a'), 200), { timedOut: false, value: 'file.m4a' }],
  ['a stop script that never exits releases the caller after the timeout',
    async () => {
      const t0 = Date.now();
      const r = await settleWithin(new Promise(() => {}), 40);
      return [r, Date.now() - t0 < 1000];
    }, [{ timedOut: true }, true]],
  ['a stop script that fails in time still surfaces its error',
    async () => settleWithin(Promise.reject(new Error('exit 1')), 200).then(() => 'resolved', (e) => e.message), 'exit 1'],

  // ── D: which event the next recording belongs to ──────────────────────
  ['the event carrying the new room is picked',
    () => pick([event({ id: 'evA', meetUrl: `meet.google.com/${A}` }), event()]), 'evB'],
  ['no event carries that room → none (an ad-hoc Meet, not the nearest event)',
    () => pick([event({ id: 'evA', meetUrl: `meet.google.com/${A}` })]), null],
  ['declined or all-day events are not picked',
    () => [pick([event({ rsvp: 'declined' })]), pick([event({ allDay: true })])], [null, null]],
  ['up to 15 min before the start and 60 min after the end, no further',
    () => [
      pick([event({ start: iso(NOW + 15 * MIN), end: iso(NOW + 45 * MIN) })]),
      pick([event({ start: iso(NOW + 15 * MIN + 1), end: iso(NOW + 45 * MIN) })]),
      pick([event({ start: iso(NOW - 90 * MIN), end: iso(NOW - 60 * MIN) })]),
      pick([event({ start: iso(NOW - 90 * MIN), end: iso(NOW - 60 * MIN - 1) })]),
    ], ['evB', null, 'evB', null]],
  ['two events in one room: the one starting closest to now',
    () => pick([
      event({ id: 'earlier', start: iso(NOW - 31 * MIN), end: iso(NOW - MIN) }),
      event({ id: 'now', start: iso(NOW - MIN), end: iso(NOW + 29 * MIN) }),
    ]), 'now'],

  // ── C: one post-process at a time ─────────────────────────────────────
  ['two jobs queued together never overlap, and run in order',
    async () => {
      const q = createSerialQueue();
      let running = 0, peak = 0;
      const order = [];
      const job = (name, ms) => async () => {
        running += 1; peak = Math.max(peak, running);
        order.push(`${name}:start`);
        await sleep(ms);
        order.push(`${name}:end`);
        running -= 1;
        return name;
      };
      const results = await Promise.all([q.run(job('a', 30)), q.run(job('b', 5)), q.run(job('c', 1))]);
      return { peak, order, results };
    },
    { peak: 1, order: ['a:start', 'a:end', 'b:start', 'b:end', 'c:start', 'c:end'], results: ['a', 'b', 'c'] }],
  ['a job that fails rejects its own promise and the queue moves on',
    async () => {
      const q = createSerialQueue();
      const failed = q.run(async () => { throw new Error('whisper died'); }).then(() => 'resolved', (e) => e.message);
      const next = q.run(async () => 'next ran');
      return [await failed, await next, q.pending];
    },
    ['whisper died', 'next ran', 0]],
  ['a job that throws synchronously does not strand the queue either',
    async () => {
      const q = createSerialQueue();
      const failed = q.run(() => { throw new Error('bad args'); }).then(() => 'resolved', (e) => e.message);
      return [await failed, await q.run(async () => 'next ran')];
    },
    ['bad args', 'next ran']],
  ['pending counts the running job and the ones waiting',
    async () => {
      const q = createSerialQueue();
      const seen = [q.pending];
      const first = q.run(() => sleep(10));
      const second = q.run(() => sleep(1));
      seen.push(q.pending);
      await first; await sleep(0);
      seen.push(q.pending);
      await second; await sleep(0);
      seen.push(q.pending);
      return seen;
    },
    [0, 2, 1, 0]],

  // ── Wiring (source-level): the recorder still routes through the rules ─
  ['the activeMeet start is blocked through blocksNewRecording, not by post-processing',
    () => IN_MEET.includes('if (!blocksNewRecording(s.state)) continue;')
      && !/state === 'processing'/.test(IN_MEET),
    true],
  ['room mode likewise',
    () => CONSIDER.includes('if (blocksNewRecording(s.state)) return s;')
      && !/state === 'processing'/.test(CONSIDER),
    true],
  ['both starts re-check through mayStartAfterPick after their awaited lookup',
    () => before(IN_MEET, 'await pickEventForActiveMeet(', 'mayStartAfterPick([...recordings.values()], event.id)')
      && before(IN_MEET, 'mayStartAfterPick([...recordings.values()], event.id)', 'activeMeetKeysByEventId.set(event.id')
      && before(CONSIDER, 'mayStartAfterPick([...recordings.values()], found.event.id)', 'startRecording(found.event'),
    true],
  ['one in-flight flag for every kind of start',
    () => [/activeMeetStartInFlight|roomStartInFlight/.test(REC),
      IN_MEET.includes('if (recordingStartInFlight) return;'), CONSIDER.includes('if (recordingStartInFlight) return;')],
    [false, true, true]],
  ['a start held back by an earlier take makes no calendar call while it waits',
    () => before(IN_MEET, 'if (pipelineHold && pipelineHold.meetKey === meetKey', 'await pickEventForActiveMeet('), true],
  ['only the script is queued; the upload runs outside the queue',
    () => {
      const queued = POST.indexOf('await postProcessQueue.run(async () => {');
      const script = POST.indexOf('execScript([POST_SH, audioFile, title]');
      const closed = POST.indexOf('const { stdout, envExtras } = scripted;');
      const upload = POST.indexOf('await uploadArtifacts({');
      // Three callers: postProcess, check-playback (works on a copy, uploads
      // nothing), and the voiceprint backfill — which queues only its
      // diarize.py run (backfillOneMeeting uploads nothing).
      const vb = REC.slice(REC.indexOf('async function backfillOneMeeting'));
      return [REC.split('postProcessQueue.run(').length - 1, queued >= 0 && script > queued && closed > script && upload > closed,
        /postProcessQueue\.run\(\(\) => backfillOneMeeting\(job\)\)/.test(REC) && !/uploadArtifacts|uploadMeetingArtifacts/.test(vb)];
    }, [3, true, true]],
  ['a recording waiting for its turn leaves a marker, and launch picks up what is left',
    () => before(POST, 'fs.writeFileSync(postPendingPath(audioFile)', 'await postProcessQueue.run(')
      && before(bodyOf('export function startMeetRecorder('), 'recoverInFlightRecordings();', 'resumePendingPostProcess();'),
    true],
  ['a recording cut off by quitting: noted before the stop script, asked about every minute, left alone by the ordinary resume',
    () => [
      before(bodyOf('function stopActiveRecordingsSync('), 'noteQuitMidRecording(s);', 'spawnSync('),
      before(bodyOf('export function startMeetRecorder('), 'recoverInFlightRecordings();', 'scheduleQuitResume();'),
      /resumeQuitTakes\(\)\.then\(\(waiting\) => \{ if \(waiting > 0 && pollTimer\) scheduleQuitResume\(\); \}\)/.test(bodyOf('function scheduleQuitResume(')),
      /if \(m\.quit === true\) continue;/.test(bodyOf('function resumePendingPostProcess(')),
    ], [true, true, true, true]],
  ['both callers of the switch rules go through evaluateMeetSwitch — the signal and the scheduled end',
    () => [
      REC.split('judgeMeetSwitch(').length - 1,                       // one call site
      REC.split('judgeTitleSwitch(').length - 1,
      IN_MEET.includes('await evaluateMeetSwitch(s, signal, signalCode, startKeys)'),
      before(TICK, 'await evaluateMeetSwitch(s, sig, sigCode', 'judgeMicOverrun({'),
      before(TICK, "if (overrun === 'handover' && toCode) {", 'await handOverRecording(s, toCode);'),
    ], [1, 1, true, true, true]],
  ['a hand-over waits only for the stop script, bounded, and always clears the flag',
    () => {
      const HAND = bodyOf('async function handOverRecording(');
      const STOP = bodyOf('async function stopRecording(');
      return [
        before(HAND, "await stopRecording(s.eventId, 'meet-room-changed', { handOver: true });", 'lastActiveMeetStopAt = 0;'),
        /\} finally \{[^}]*recordingStartInFlight = false;/.test(HAND),
        STOP.includes('await settleWithin(stopScript, HAND_OVER_STOP_TIMEOUT_MS)'),
        STOP.includes('await nothingRecorded(status, audioFile, elapsedMs, opts.handOver === true)')
          && bodyOf('async function nothingRecorded(').includes('offThread ? await meanVolumeDbAsync(audioFile) : meanVolumeDb(audioFile)'),
        before(STOP, 'if (!opts.handOver) {', 'void (lateStop ?? Promise.resolve()).then(finish)'),
      ];
    }, [true, true, true, true, true]],
  ['the room-mode hand-over uses the same flag, the bounded stop and the same re-check',
    () => {
      const HO = bodyOf('async function considerRoomHandOver(');
      return [
        HO.includes('if (recordingStartInFlight) return false;'),
        /\} finally \{\s*recordingStartInFlight = false;/.test(HO),
        before(HO, 'mayStartAfterPick(', "await stopRecording(s.eventId, 'room-handed-over', { handOver: true });"),
      ];
    }, [true, true, true]],
  // F3: the room a call "left" is the recording's own, never the tab the
  // detector happened to find (which may be the next meeting's, pre-opened).
  ['the detector names no "left" room; the recorder uses the ended recording\'s own rooms',
    () => [/\bleftCode\b/.test(DET + REC),
      REC.includes('endedCallCodes.push(...sessionRoomCodes(s.meetCode, activeMeetKeysByEventId.get(id)));')],
    [false, true]],
  ['a recording\'s own rooms include one adopted for it, and not the next meeting\'s selected tab',
    () => {
      const own = sessionRoomCodes(A, ['title:Meet - Sync', `room:${C}`]);
      return [own, own.includes(B)];
    }, [[A, C], false]],
  ['a hand-over stop does not latch (the next meeting must be able to start)',
    () => (/LATCHING_STOP_REASONS = new Set\(\[([^\]]*)\]\)/.exec(REC)?.[1] ?? "'meet-room-changed'").includes("'meet-room-changed'"),
    false],
  ['a window-title signal is given its room by the detector, and the recorder reads it',
    () => [
      /const roomCode = tab\.source === 'title' \? await selectedRoomCode\(tab\.title\) : null;/.test(DET),
      REC.includes('return extractMeetCode(signal.title) ?? signal.roomCode ?? undefined;'),
      IN_MEET.includes('const signalCode = signalRoomCode(signal);'),
    ], [true, true, true]],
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
