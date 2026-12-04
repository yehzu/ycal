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
  judgeOverrunRoom, pickEventForRoom, createSerialQueue,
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
const pick = (events, code = B) => pickEventForRoom(events, code, NOW)?.id ?? null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The wiring, read from source (see tests/presence for why).
const REC = fs.readFileSync(path.join(ROOT, 'src/main/meetRecorder.ts'), 'utf8');
const bodyOf = (signature) => {
  const at = REC.indexOf(signature);
  return at < 0 ? '' : REC.slice(at, REC.indexOf('\n}\n', at));
};
const HANDLE = bodyOf('async function handleMeetSignal(');
const IN_MEET = HANDLE.slice(0, HANDLE.indexOf('} else {'));
const CONSIDER = bodyOf('async function considerRoomModeStart(');
const TICK = bodyOf('async function tick(');
const POST = bodyOf('function postProcess(');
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

  // ── D: the overrun extension ──────────────────────────────────────────
  ['scheduled end reached, detector still in the same room → extend as before',
    () => judgeOverrunRoom(A, [A]), 'same'],
  ['scheduled end reached, detector in another room → the next meeting, no extension',
    () => judgeOverrunRoom(B, [A]), 'changed'],
  ['title-only signal at the scheduled end → extend as before',
    () => [judgeOverrunRoom(null, [A]), judgeOverrunRoom(undefined, [A])], ['same', 'same']],
  ['a recording with no room code → extend as before',
    () => judgeOverrunRoom(B, []), 'same'],
  ['the room seen at the start counts as the same room',
    () => judgeOverrunRoom(C, sessionRoomCodes(A, [`room:${C}`])), 'same'],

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

  // ── Wiring tripwires (source-level) ───────────────────────────────────
  ['the activeMeet start is blocked through blocksNewRecording, not by post-processing',
    () => IN_MEET.includes('if (!blocksNewRecording(s.state)) continue;')
      && !/state === 'processing'/.test(IN_MEET),
    true],
  ['room mode likewise',
    () => CONSIDER.includes('if (blocksNewRecording(s.state)) return s;')
      && !/state === 'processing'/.test(CONSIDER),
    true],
  ['a new take never replaces the status row of a take still in the pipeline',
    () => before(IN_MEET, 'await pickEventForActiveMeet(', 'if (takeStillInPipeline(recordings.get(event.id)?.state)) {')
      && before(IN_MEET, 'if (takeStillInPipeline(recordings.get(event.id)?.state)) {', 'activeMeetKeysByEventId.set(event.id')
      && before(CONSIDER, 'if (takeStillInPipeline(recordings.get(found.event.id)?.state)) {', 'startRecording(found.event'),
    true],
  ['every post-process goes through the one queue',
    () => [
      POST.includes('return postProcessQueue.run(() => runPostProcess(...args));'),
      REC.split('runPostProcess(').length - 1,   // the definition + the queued call
    ], [true, 2]],
  ['a split is decided by judgeMeetSwitch, with the mic held',
    () => before(IN_MEET, "signal.micInCall === true && !activeMeetLatched", 'judgeMeetSwitch(')
      && before(IN_MEET, "if (verdict !== 'split') {", "await stopRecording(s.eventId, 'meet-room-changed');"),
    true],
  ['the old recording is fully stopped before the next one starts, with no cooldown in between',
    () => before(IN_MEET, "await stopRecording(s.eventId, 'meet-room-changed');", 'lastActiveMeetStopAt = 0;')
      && before(IN_MEET, 'lastActiveMeetStopAt = 0;', 'await pickEventForActiveMeet(ui, signal, handOffCode)'),
    true],
  ['a hand-over stop does not latch (the next meeting must be able to start)',
    () => (/LATCHING_STOP_REASONS = new Set\(\[([^\]]*)\]\)/.exec(REC)?.[1] ?? "'meet-room-changed'").includes("'meet-room-changed'"),
    false],
  ['the overrun extension asks judgeOverrunRoom before it extends on an open mic',
    () => before(TICK, "judgeOverrunRoom(sigCode, sessionCodes) === 'changed'", 'mic still open — extending'),
    true],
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
