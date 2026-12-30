// npm run test:split-hint
// "This recording may hold two meetings" (@shared/splitHint). Its way of being
// wrong is a line on the note of every meeting that merely ends quietly, or
// none on the one that did run into the next. recordings.json: the minutes of
// twelve real recordings, as levels and times only.
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const HERE = path.dirname(fileURLToPath(import.meta.url)), ROOT = path.resolve(HERE, '../..');
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-hint-'));
let failed = 0, passed = 0;
const same = (what, got, want) => { if (JSON.stringify(got) === JSON.stringify(want)) passed++; else { failed++; console.error(`FAIL     ${what}\n  got  ${JSON.stringify(got)}\n  want ${JSON.stringify(want)}`); } };
fs.writeFileSync(path.join(T, 'e.ts'), `export * from '@shared/splitHint'; export * as files from '${ROOT}/src/main/splitHints';`);
await esbuild.build({ entryPoints: [path.join(T, 'e.ts')], bundle: true, format: 'cjs', platform: 'node', outfile: path.join(T, 'm.cjs'), logLevel: 'error', alias: { '@shared': path.join(ROOT, 'src/shared') } });
const H = createRequire(import.meta.url)(path.join(T, 'm.cjs'));
const MIN = 60_000;

/** Runs the minutes of a recording by; answers when the signs first held, and since when. */
function play(rec, { only } = {}) {
  let run = H.NO_RUN, hit = null;
  for (const [at, sysDb] of rec.levels) {
    const l = rec.lost.find((x) => x.from <= at && (x.to === null || at < x.to));
    const see = only === 'sound' ? { lostSince: 0, micHeld: true } : { lostSince: l ? l.from * MIN : null, micHeld: !!l && l.mic !== null && l.mic <= at };
    const r = H.nextHintRun(run, { now: at * MIN, sysDb: only === 'window' ? (at < 2 ? -20 : -91) : sysDb, sysMissing: false, ...see });
    run = r.run;
    if (r.quietAt !== null && !hit) hit = { at: Math.round(at), since: Math.round(r.quietAt / MIN) };
    if (r.back) hit = null;
  }
  return hit;
}
const recs = JSON.parse(fs.readFileSync(path.join(HERE, 'recordings.json'), 'utf8'));
same('twelve real recordings: only the one that ran into the next meeting', recs.map((r) => !!play(r)), recs.map((r) => r.hit));
same('…five minutes after it was last heard', play(recs.find((r) => r.hit)), { at: 43, since: 38 });
same('the sound alone, or the window alone, would be wrong about some', ['sound', 'window'].map((only) => recs.filter((r) => play(r, { only }) && !r.hit).length > 0), [true, true]);

// ── one minute at a time ──
const min = (n, sysDb, o = {}) => ({ now: n * MIN, sysDb, sysMissing: false, lostSince: 0, micHeld: true, ...o });
const go = (ms) => { let run = H.NO_RUN, last; for (const m of ms) { last = H.nextHintRun(run, m); run = last.run; } return last; };
const zeros = (from, n, o) => Array.from({ length: n }, (_, i) => min(from + i, -91, o));
same('five minutes of nothing, no window, the mic held', go([min(1, -20), ...zeros(2, 5)]).quietAt, MIN);
same('not yet after four', go([min(1, -20), ...zeros(2, 4)]).quietAt, null);
same('never heard at all: no meeting to be over', go(zeros(1, 9)).quietAt, null);
same('its window is still there', go([min(1, -20), ...zeros(2, 9, { lostSince: null })]).quietAt, null);
same('the browser let the microphone go', go([min(1, -20), ...zeros(2, 9, { micHeld: false })]).quietAt, null);
same('yCal itself did not get the sound: nothing follows from hearing none', go([min(1, -20), ...zeros(2, 9, { sysMissing: true })]).quietAt, null);
same('a reading that failed neither counts nor starts over', go([min(1, -20), ...zeros(2, 3), min(5, null), min(6, -91)]).quietAt, MIN);
same('a quiet call is not no call', go([min(1, -20), ...Array.from({ length: 9 }, (_, i) => min(2 + i, -70))]).quietAt, null);
same('heard again with its window in sight: the first meeting is on', [go([min(1, -20), ...zeros(2, 6), min(8, -20, { lostSince: null })]).back, go([min(1, -20), ...zeros(2, 6), min(8, -20)]).back], [true, false]);

same('talk again for three minutes, its window still not in sight: on, too', go([min(1, -20), ...zeros(2, 6), min(8, -20), min(9, -20), min(10, -20)]).back, true);
same('…not for a chime a minute, nor for the noise of a quiet line', [go([min(1, -20), ...zeros(2, 6), min(8, -20), min(9, -91), min(10, -20), min(11, -91), min(12, -20)]).back, go([min(1, -20), ...zeros(2, 6), ...Array.from({ length: 6 }, (_, i) => min(8 + i, -70))]).back], [false, false]);
same('minutes nobody measured (the Mac slept) are not minutes of silence', [go([min(1, -20), min(2, -91), min(30, -91)]).quietAt, go([min(1, -20), min(2, -91), ...zeros(30, 6)]).quietAt], [null, 29 * MIN]);

// ── which meeting is next ──
const T0 = Date.UTC(2026, 0, 5, 2, 0), iso = (m) => new Date(T0 + m * MIN).toISOString();
const ev = (id, from, to, o = {}) => ({ id, title: id, start: iso(from), end: iso(to), allDay: false, rsvp: 'accepted', attendees: [{ email: 'a@example.com', self: false, resource: false, rsvp: 'accepted' }], ...o });
const next = (events) => H.nextMeeting(events, { currentId: 'one', recordingSince: T0 + 3 * MIN, quietAt: T0 + 41 * MIN, now: T0 + 46 * MIN })?.id ?? null;
const one = ev('one', 0, 25), two = ev('two', 30, 60);
same('the one that has begun', next([one, two, ev('later', 60, 90), ev('earlier', -30, 0)]), 'two');
same('two at once: nobody can say', next([one, two, ev('three', 45, 60)]), null);
same('the same meeting in two calendars is one', next([one, two, { ...two, calendarId: 'x' }]), 'two');
same('not one that is over, declined, unanswered, all day, or with nobody else', [ev('x', 30, 40), ev('x', 30, 60, { rsvp: 'declined' }), ev('x', 30, 60, { rsvp: 'needsAction' }), ev('x', 30, 60, { allDay: true }), ev('x', 30, 60, { attendees: [] }), ev('x', 30, 60, { attendees: [{ resource: true, rsvp: 'accepted' }, { self: true, rsvp: 'accepted' }] }), ev('x', 30, 60, { attendees: [{ rsvp: 'declined' }] })].map((x) => next([one, x])), Array(7).fill(null));

// ── where to cut ──
const lv = (...parts) => parts.flatMap(([sec, db]) => Array(Math.round(sec * 10)).fill(db));
same('the middle of the first real pause after the meeting was last heard, past the last words in the room', H.cutPoint({ sys: lv([100, -20], [200, -120]), mic: lv([105, -60], [10, -30], [40, -60], [30, -30], [60, -60], [55, -30]) }, 80), 135);
same('no real pause: the longest there is', H.cutPoint({ sys: lv([100, -20], [200, -120]), mic: lv([95, -60], [12, -30], [2, -60], [20, -30], [4, -60], [167, -30]) }, 80), 131);
same('talk without a pause: right after it was last heard', H.cutPoint({ sys: lv([100, -20], [200, -120]), mic: lv([95, -60], [205, -30]) }, 90), 100);
same('where the microphone ended, if well before the recording', [H.micEnds(lv([100, -50], [200, -120])), H.micEnds(lv([100, -50], [60, -120])), H.micEnds(lv([100, -120]))], [100, null, null]);
same('times as they are shown and typed', [[2310, 4770, 5].map(H.clockOf), ['38:30', '1:19:30', ' 0:05 ', '90:00', '1:70:00', 'x', '12'].map(H.secondsOf)], [['38:30', '1:19:30', '0:05'], [2310, 4770, 5, 5400, null, null, null]]);

// ── the file beside a real recording ──
const f = path.join(T, 'r.m4a');
execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', "aevalsrc='0.001*random(0)+0.3*sin(600*t)*(lt(t,30)+gt(t,60))|0.3*sin(900*t)*lt(t,30)':d=260:s=16000", '-c:a', 'aac', '-b:a', '64k', f]);
H.files.writeHint(f, { version: 1, eventId: 'two', title: 'Ada / Bo', quietSec: 60 });
const r = await H.files.refineHint(f, process.env);
same('the finished recording: cut in the pause after the last sound of the meeting', Math.abs(r.cutSec - 45) < 0.3, true);
H.files.dismissHint(f); same('turned down: stays turned down, also when looked at again', [H.files.readHint(f).dismissed, (await H.files.refineHint(f, process.env)).dismissed], [true, true]);
fs.rmSync(T, { recursive: true, force: true });
console.log(`split-hint: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
