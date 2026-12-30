// Two meetings in a row in a browser that names no room, through the REAL
// recorder — framework-free.
//
//   npm run test:title-switch
//
// 2026-12-24, two Meets in Zen, one straight after the other: Zen can't be
// asked for its tabs, so no room code ever showed that the call had moved, and
// both meetings went into the first one's file. The window title, looked up in
// the calendar, now says it (@shared/backToBack#eventForMeetTitle,
// judgeTitleSwitch). The other way to be wrong is one meeting cut in two, or
// stopped: a title gone for a while, a glance at the next meeting, its room
// opened early, a second window. `day` replays that day's signals.
//
// One child process and throwaway HOME per scenario. Stubs: `electron`;
// ./meetDetector (signals, windows and tabs set by hand); ./micUsage;
// ./calendar; a fake record-meet.sh. The clock is moved by hand, and the
// recorder's own once-a-minute look runs only when a step asks for it.
// Nothing here touches the real userData, ~/.ycal or a browser.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '../..');
const MIN = 60_000;
const ROOM = { a: 'aaa-aaaa-aaa', b: 'bbb-bbbb-bbb', c: 'ccc-cccc-ccc' };
const A = 'Meet - Alpha weekly', B = 'Meet - Beta weekly', C = 'Meet - Gamma weekly';
const MOVED = 'a:meet-room-changed', GONE = 'inMeet-false-targetedProbe-confirmed-gone';

// Minutes from the start of the recording. A runs 1.4 → 26.4, B 31.4 → 91.4.
// step: [minute, title | null (signal lost), which recording runs after it, options]
//   windows — the Meet windows on screen (default: the signal's own)
//   code / tabs — what Chrome or Arc says; mic — the browser holds the mic
//   tick — the recorder's own look instead of a detector signal
//   then — the title a moment later, while the old recording is being stopped
//   unanswered — Chrome or Arc timed out
// slow: stopping takes a second, and the transcription after it goes on.
// ev: the calendar, [id, title, from, to], instead of the one above.
// chrome: the first meeting was joined there, so its room code is known.
// first: the title the recording starts from.
// The detector looks every 10 s; every half minute is enough to be "all along".
const hold = (from, to, title, want, opts) =>
  Array.from({ length: Math.round((to - from) * 2) + 1 }, (_, i) => [from + i / 2, title, want, opts]);
const SCENARIOS = {
  day: {
    name: 'the day itself: the title gone for 11 min, then the next meeting, gone again for 7 min, then left — two recordings, each its own event',
    steps: [[5.8, null, 'a'], [7.9, null, 'a'], [9.9, null, 'a'], [15.9, null, 'a'], [16.9, A, 'a'], [30, A, 'a'],
      [32.2, B, 'a'], [32.7, B, 'a'], [33.3, B, 'b'], [40, B, 'b'], [48.7, null, 'b'], [50.8, null, 'b'], [54.8, null, 'b'], [55.8, B, 'b'], [80, B, 'b'],
      [92.3, null, 'b', { mic: false }], [94.4, null, null, { mic: false }]],
    stops: [MOVED, `b:${GONE}`],
  },
  hidden: {
    name: 'the next meeting\'s tab out of sight in between: the split comes a minute after it is back',
    steps: [[32, B, 'a'], [32.4, B, 'a', { windows: [] }], [36, null, 'a'], [40, B, 'a'], [40.6, B, 'a'], [41.2, B, 'b']], stops: [MOVED],
  },
  twoGlances: {
    name: 'two glances at the next meeting, twenty minutes apart: not twenty minutes there',
    steps: [[32, B, 'a'], [32.2, B, 'a', { windows: [] }], [34, null, 'a'], [40, null, 'a'], [52, B, 'a']], stops: [],
  },
  peeks: {
    name: 'three peeks at the next meeting within the minute, another tab in between: not cut; staying there is',
    steps: [[32, B, 'a'], [32.3, B, 'a', { windows: [] }], [32.6, B, 'a'], [32.9, B, 'a', { windows: [] }], [33.2, B, 'a'], [33.8, B, 'a'], [34.3, B, 'b']], stops: [MOVED],
  },
  blindPeeks: {
    name: 'the same with looks that could not see in between',
    steps: [[32, B, 'a'], [32.3, B, 'a', { windows: null }], [32.6, B, 'a'], [32.9, B, 'a', { windows: null }], [33.2, B, 'a']], stops: [], logs: ['the windows of Some App could not be read (-1719)'],
  },
  backMidStop: {
    name: 'back at the first meeting while its recording is being ended: the next one starts all the same, nothing goes unrecorded',
    slow: true, steps: [[32, B, 'a'], [32.6, B, 'a'], [33.2, B, 'b', { tick: true, then: A }], [33.6, A, 'b'], [34, B, 'b']], stops: [MOVED],
  },
  leftEarly: {
    name: 'the meeting left early, its tab in front again during this one: not cut',
    ev: [['a', 'Alpha weekly', 0.5, 60], ['c', 'Gamma weekly', -30, 30]],
    steps: [[1, A, 'a'], ...hold(10, 13, C, 'a'), [14, A, 'a']], stops: [],
  },
  lateStart: {
    name: 'started nearer to the next meeting\'s start than its own: the title says which it is, and the next one still splits',
    ev: [['a', 'Alpha weekly', -20, 10], ['b', 'Beta weekly', 10, 70]],
    steps: [[1, A, 'a'], [9, A, 'a'], [11, B, 'a'], [11.6, B, 'a'], [12.2, B, 'b']], stops: [MOVED],
  },
  overlap: {
    name: 'a third meeting starting nearer to the split: the second recording is still the one on screen',
    ev: [['a', 'Alpha weekly', 1, 26], ['b', 'Beta weekly', 20, 80], ['c', 'Gamma weekly', 35, 60]],
    steps: [[32, B, 'a'], [32.6, B, 'a'], [33.2, B, 'b']], stops: [MOVED],
  },
  overlapTick: {
    name: 'the same, handed over at the scheduled end',
    ev: [['a', 'Alpha weekly', 1, 26], ['b', 'Beta weekly', 20, 80], ['c', 'Gamma weekly', 35, 60]],
    steps: [[32, B, 'a'], [32.6, B, 'a'], [33.2, B, 'b', { tick: true }]], stops: [MOVED],
  },
  tick: {
    name: 'the scheduled end finds the next meeting on screen: handed over to its own event',
    steps: [[32, B, 'a'], [32.6, B, 'a'], [33.2, B, 'b', { tick: true }]], stops: [MOVED],
  },
  tickSame: {
    name: 'the scheduled end in the same meeting: extended',
    steps: [[27, A, 'a'], [27.1, A, 'a', { tick: true }], [45, A, 'a', { tick: true }]], stops: [],
  },
  early: {
    name: 'the next meeting\'s room opened minutes early, then back: nothing is cut',
    steps: [...hold(26, 31, B, 'a'), [31.3, B, 'a'], [31.5, A, 'a'], [35, A, 'a']], stops: [],
  },
  earlyStay: {
    name: 'gone over early for good: split a minute after the next meeting begins',
    steps: [[28, B, 'a'], [30, B, 'a'], [31.5, B, 'a'], [32.2, B, 'a'], [32.6, B, 'b']], stops: [MOVED],
  },
  glance: {
    name: 'a glance at the next meeting, then another tab: the detector repeating the title is not a second look',
    steps: [[32, B, 'a'], [32.5, B, 'a', { windows: [] }], [33.4, B, 'a', { windows: [] }], [34, A, 'a'], [35, B, 'a'], [35.5, A, 'a'], [36.4, B, 'a']], stops: [],
  },
  windows: {
    name: 'both meetings in windows of their own: not cut while this one\'s is there',
    steps: hold(32, 35, B, 'a', { windows: [B, A] }), stops: [],
  },
  codeFirst: {
    name: 'joined under its room code, its name only later: known by both',
    first: 'Meet - aaa-aaaa-aaa', steps: [[3, A, 'a'], ...hold(32, 34, B, 'a', { windows: [B, A] }), [35, B, 'a'], [35.6, B, 'a'], [36.2, B, 'b']], stops: [MOVED],
  },
  blind: {
    name: 'the windows can\'t be listed: not cut, and the log says whose',
    steps: hold(32, 35, B, 'a', { windows: null }), stops: [], logs: ['the windows of Some App could not be read (-1719)'],
  },
  blindLong: {
    name: '…and says so again after five minutes',
    steps: [...hold(32, 33, B, 'a', { windows: null }), [37.5, B, 'a', { windows: null }]], stops: [],
    logs: ['the windows of Some App could not be read (-1719)', 'the windows of Some App could not be read (-1719)'],
  },
  unknown: {
    name: 'a title the calendar doesn\'t have (renamed, presenting): same recording',
    steps: [...hold(32, 34, 'Meet - Something else', 'a'), ...hold(35, 37, 'Meet - aaa-aaaa-aaa', 'a')], stops: [],
  },
  twins: {
    name: 'two events of that name: can\'t tell, not cut',
    twins: true, steps: hold(32, 34, B, 'a'), stops: [],
  },
  back: {
    name: 'back at the first meeting\'s window after the split: not cut again',
    steps: [[32, B, 'a'], [32.6, B, 'a'], [33.2, B, 'b'], ...hold(34, 37, A, 'b')], stops: [MOVED],
  },
  released: {
    name: 'the mic not known to be held: a title alone cuts nothing',
    steps: hold(32, 34, B, 'a', { mic: null }), stops: [],
  },
  chrome: {
    name: 'Chrome / Arc: split by room code as before',
    chrome: true, steps: [[32, B, 'a', { code: 'b', tabs: ['b'] }], [33.2, B, 'b', { code: 'b', tabs: ['b'] }]], stops: [MOVED],
  },
  chromeEarly: {
    name: 'Chrome / Arc: before the next meeting begins too, as before',
    chrome: true, steps: [[28, B, 'a', { code: 'b', tabs: ['b'] }], [29.2, B, 'b', { code: 'b', tabs: ['b'] }]], stops: [MOVED],
  },
  chromeTwo: {
    name: 'Chrome / Arc with both rooms open and no answer which is in front: not cut, as before',
    chrome: true, steps: hold(32, 34, B, 'a', { tabs: ['a', 'b'] }), stops: [],
  },
  chromeTimeout: {
    name: 'Chrome / Arc, the question for its tabs timing out: a title does not decide instead',
    chrome: true, steps: hold(32, 34, B, 'a', { tabs: [], unanswered: true }), stops: [],
  },
  chromeAway: {
    name: 'joined in Chrome, no room open there any more: still not decided by a title',
    chrome: true, steps: hold(32, 34, B, 'a', { tabs: [] }), stops: [],
  },
  otherTimeout: {
    name: 'Zen, with Chrome open and not answering: not cut until it does',
    steps: [...hold(32, 34, B, 'a', { tabs: [], unanswered: true }), [34.5, B, 'a'], [35, B, 'a'], [35.6, B, 'b']], stops: [MOVED], logs: ['Chrome or Arc did not answer'],
  },
  early: {
    name: 'started 21 min early, title exactly the event\'s: recorded as that event; left before it begins, "record?" is still asked once it runs',
    ev: [['a', 'Alpha weekly', 21, 81]], steps: [[2, null, 'a', { mic: false }], [4.2, null, null, { mic: false }], [24, null, null, { mic: false, tick: true }]], stops: [`a:${GONE}`], prompts: 1,
  },
  earlyStayed: {
    name: 'the same, left during the meeting: not asked again',
    ev: [['a', 'Alpha weekly', 21, 81]], steps: [[22, A, 'a'], [30, null, 'a', { mic: false }], [32.2, null, null, { mic: false }], [35, null, null, { mic: false, tick: true }]], stops: [`a:${GONE}`],
  },
  usualEarly: {
    name: 'started 14 min early and left before it begins: not asked, as before',
    ev: [['a', 'Alpha weekly', 14, 74]], steps: [[2, null, 'a', { mic: false }], [4.2, null, null, { mic: false }], [17, null, null, { mic: false, tick: true }]], stops: [`a:${GONE}`],
  },
  earlyTwins: {
    name: 'started 21 min early with two meetings of that name: no event',
    ev: [['a', 'Alpha weekly', 21, 81], ['c', 'Alpha weekly', 25, 85]], steps: [[1, A, 'meet']], stops: [], start: 'meet',
  },
  tooEarly: {
    name: 'started 31 min early: no event',
    ev: [['a', 'Alpha weekly', 31.5, 91]], steps: [[0.2, A, 'meet']], stops: [], start: 'meet',
  },
};

if (process.argv[2]) await child(process.argv[2]);
else await parent();

async function parent() {
  let pass = 0, fail = 0;
  const run = (sc) => new Promise((resolve) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), `ycal-ts-${sc}-`));
    const p = spawn(process.execPath, [SELF, sc], {
      cwd: home, stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, HOME: home, CFFIXED_USER_HOME: home, YCAL_RECORDING_DIR: path.join(home, 'Recordings') },
    });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    const t = setTimeout(() => p.kill(), 60_000);
    p.on('exit', (code) => {
      clearTimeout(t);
      let res = null;
      try { res = JSON.parse(fs.readFileSync(path.join(home, 'result.json'), 'utf8')); } catch { /* reported below */ }
      for (const f of fs.readdirSync(home).filter((n) => n.endsWith('.capture'))) {
        try { process.kill(parseInt(fs.readFileSync(path.join(home, f), 'utf8'), 10)); } catch { /* ended */ }
      }
      fs.rmSync(home, { recursive: true, force: true });
      resolve([sc, res, code === 0 ? '' : `exit ${code}: ${err.slice(-1500)}`]);
    });
  });
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  // A few at a time: each one bundles the recorder.
  const todo = Object.keys(SCENARIOS), results = {};
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let sc = todo.shift(); sc; sc = todo.shift()) results[sc] = await run(sc);
  }));
  for (const [sc, res, err] of Object.keys(SCENARIOS).map((k) => results[k])) {
    const { name, steps, stops, logs = [], start = 'a', prompts = 0 } = SCENARIOS[sc];
    const want = { running: [start, ...steps.map((s) => s[2])], stops, starts: stops.includes(MOVED) ? ['a', 'b'] : [start], prompts };
    const ok = !err && res && same({ running: res.running, stops: res.stops, starts: res.starts, prompts: res.prompts }, want)
      && same(res.log.filter((l) => l.includes('not splitting')).map((l) => l.split('not splitting: ')[1]), logs);
    if (ok) { pass++; console.log(`ok       ${name}`); }
    else { fail++; console.error(`FAIL     ${name}\n  want ${JSON.stringify(want)}\n  got  ${err || JSON.stringify(res)}`); }
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

async function child(sc) {
  const HOME = process.env.HOME, REC = process.env.YCAL_RECORDING_DIR;
  // Never run against the real folders.
  if (!path.basename(HOME).startsWith(`ycal-ts-${sc}-`) || os.homedir() !== HOME) {
    console.error(`STOP: HOME not switched (${HOME})`);
    process.exit(2);
  }
  const { steps, twins, chrome, slow, ev, first = A } = SCENARIOS[sc];
  const USERDATA = path.join(HOME, 'userData'), STATE = path.join(HOME, '.ycal', 'recordings');
  const BIN = path.join(HOME, 'bin'), STUB = path.join(HOME, 'stub'), CALLS = path.join(HOME, 'starts');
  for (const d of [USERDATA, REC, STATE, path.join(HOME, '.ycal', 'bin'), BIN, STUB]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(USERDATA, 'device.json'), JSON.stringify({ cloudStorage: 'local' }));
  fs.writeFileSync(path.join(USERDATA, 'settings.json'), JSON.stringify({ ui: {
    autoRecordMeetings: true, recordingTrigger: 'activeMeet', recordingUploadAudio: false, calVisible: { 'acc-1|cal-1': true },
    recorderContinuous: { graceSplit: true },
  } }));
  // The fake capture: a live pid and an audio file, as record-meet.sh leaves.
  fs.writeFileSync(path.join(HOME, '.ycal', 'record-meet.sh'), `#!/bin/sh
case "$1" in
  start)
    f='${REC}'/"$(date +%Y-%m-%d_%H%M)__Meeting__$2.m4a"
    ${slow ? 'head -c 3000000 /dev/zero' : "printf 'audio'"} > "$f"
    echo "$2" >> '${CALLS}'
    nohup sleep 100 >/dev/null 2>&1 &
    echo $! > '${HOME}'/"$2.capture"
    cp '${HOME}'/"$2.capture" '${STATE}'/"$2.pid"
    echo "$f" > '${STATE}'/"$2.file"
    echo "$f" ;;
  stop)
    ${slow ? 'sleep 1' : ':'}
    kill "$(cat '${HOME}'/"$2.capture")" 2>/dev/null
    rm -f '${STATE}'/"$2.pid" ;;
esac
exit 0
`, { mode: 0o755 });
  fs.writeFileSync(path.join(HOME, '.ycal', 'post-meet.sh'), `#!/bin/sh\n${slow ? 'sleep 15' : ''}\nexit 1\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(BIN, 'ffmpeg'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

  const now = Date.now();
  const event = (id, title, from, to, room) => ({
    id, calendarId: 'cal-1', accountId: 'acc-1', start: new Date(now + from * MIN).toISOString(), end: new Date(now + to * MIN).toISOString(),
    allDay: false, title, location: null, description: null, color: '#000', colorId: null, htmlLink: null,
    status: 'confirmed', eventType: 'default', rsvp: 'accepted', meetUrl: `https://meet.google.com/${room}`, attendees: [{ email: 'other@example.test', rsvp: 'accepted' }],
  });
  const events = (ev ?? [['a', 'Alpha weekly', 1.4, 26.4], ['b', 'Beta weekly', 31.4, 91.4]]).map(([id, ...e]) => event(id, ...e, ROOM[id]));
  if (twins) events.push(event('b2', 'Beta weekly', 30, 60, ROOM.c));

  const stub = (name, text) => { const f = path.join(STUB, name); fs.writeFileSync(f, text); return f; };
  const electron = stub('electron.mjs', `
const noop = () => {};
export const app = { getPath: () => ${JSON.stringify(USERDATA)}, getVersion: () => '0.0.0-test', isPackaged: false, on: noop, whenReady: () => Promise.resolve(), getName: () => 'yCal' };
export class Notification { show() {} on() {} close() {} static isSupported() { return true; } }
export const powerSaveBlocker = { start: () => 1, stop: noop, isStarted: () => false };
export const powerMonitor = { on: noop, getSystemIdleState: () => 'active', getSystemIdleTime: () => 0 };
export const shell = { openPath: async () => '', openExternal: async () => {} };
export class BrowserWindow { static getAllWindows() { return []; } }
export const safeStorage = { isEncryptionAvailable: () => false, encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() };
export const ipcMain = { handle: noop, on: noop };
export const dialog = {}; export const globalShortcut = { register: noop }; export const protocol = {};
export default { app, Notification, powerSaveBlocker, powerMonitor, shell, BrowserWindow, safeStorage, ipcMain };
`);
  const stubs = {
    './meetDetector': stub('meetDetector.mjs', `
import { meetCodeOf } from ${JSON.stringify(path.join(ROOT, 'src/shared/roomMode.ts'))};
let current = { inMeet: false, title: null, source: null, lastProbedAt: 0 };
const subs = [];
export function getMeetSignal() { return current; }
export function onMeetChange(cb) { subs.push(cb); return () => {}; }
export function startMeetDetector() {}
export function stopMeetDetector() {}
export async function diagnoseDetection() { return {}; }
export function extractMeetCode(url) { return meetCodeOf(url); }
export async function probeMeetCodeOpen() { return false; }
export async function probeRoomTabs() { return globalThis.__tabs; }
export async function firefoxSaysClosed() { return false; } export async function probeMeetWindowTitles() { return globalThis.__windows ? { titles: globalThis.__windows } : { titles: null, failed: 'the windows of Some App could not be read (-1719)' }; }
globalThis.__set = (s) => { current = { lastProbedAt: Date.now(), roomCode: null, roomTab: null, ...s }; };
globalThis.__fire = (s) => { globalThis.__set(s); for (const cb of subs) cb(current); };
`),
    './micUsage': stub('micUsage.mjs', `
export const MIC_USAGE_BIN = '/nonexistent';
export async function listAudioProcesses() { return null; }
export async function probeBrowserMic() { return globalThis.__mic; }
`),
    './calendar': stub('calendar.mjs', `
export function listAccountSummaries() { return [{ id: 'acc-1', email: 'me@example.test', name: 'Me', picture: null }]; }
export async function listAllCalendars() { return [{ id: 'cal-1', accountId: 'acc-1', summary: 'Me', selected: true, primary: true, color: '#000', accessRole: 'owner' }]; }
export async function listEvents() { return { events: ${JSON.stringify(events)}, errors: [] }; }
export function cachedEventSeries() { return null; }
export function findEventAccount() { return 'acc-1'; }
`),
  };
  const esbuild = await import('esbuild');
  const built = await esbuild.build({
    entryPoints: [path.join(ROOT, 'src/main/meetRecorder.ts')],
    bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent',
    alias: { '@shared': path.join(ROOT, 'src/shared'), electron },
    plugins: [{ name: 'stubs', setup(b) { b.onResolve({ filter: /^\.\/(meetDetector|micUsage|calendar)$/ }, (a) => ({ path: stubs[a.path] })); } }],
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  });
  // The recorder looks for ffmpeg in Homebrew's folders first.
  const bundle = path.join(STUB, 'meetRecorder.bundle.mjs');
  fs.writeFileSync(bundle, built.outputFiles[0].text.replaceAll('/opt/homebrew/bin', BIN).replaceAll('/usr/local/bin', BIN));
  const clock = Date.now;
  let ahead = 0;
  Date.now = () => clock() + ahead;
  // The recorder's repeating looks run when a step says so, not by themselves.
  const timers = [];
  globalThis.setInterval = (fn) => { timers.push(fn); return { unref() {}, ref() {} }; };
  const MR = await import(bundle);
  if (MR.recordingsDir() !== REC) { console.error('STOP: recordings folder not switched'); process.exit(2); }

  const LOG = path.join(HOME, 'Library', 'Logs', 'yCal', 'recorder.log');
  const log = () => { try { return fs.readFileSync(LOG, 'utf8').split('\n'); } catch { return []; } };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const noEvent = (id) => id.replace(/^meet-.*/, 'meet');   // recorded without an event
  const live = () => MR.listRecordings().filter((x) => x.state === 'recording' && x.audioFile).map((x) => noEvent(x.eventId)).join('+') || null;
  // Bounded waits: a broken build must turn into a FAIL, never a hang.
  const until = async (cond, tries = 100) => { for (let i = 0; i < tries && !cond(); i++) await sleep(30); };

  // Its first look 2 s after the start is left out too: on a busy Mac it would
  // land after the clock was moved.
  const later = globalThis.setTimeout;
  globalThis.setTimeout = () => ({ unref() {}, ref() {} });
  MR.startMeetRecorder({ isDestroyed: () => true, webContents: { send() {} } });
  globalThis.setTimeout = later;
  MR.resumePendingPostProcess();   // its look a minute in; no question is put before it
  const ticks = [...timers];
  const send = (title, { windows, code, tabs, unanswered = false, mic = true, tick = false, then } = {}) => {
    globalThis.__mic = mic;
    globalThis.__windows = windows === undefined ? (title ? [title] : []) : windows;
    globalThis.__tabs = tabs ? { codes: tabs.map((t) => ROOM[t]), activeCodes: tabs.map((t) => ROOM[t]), frontCodes: null, unanswered } : null;
    const signal = title
      ? { inMeet: true, title, source: 'title', micInCall: mic, micHeldSince: now - MIN, roomCode: code ? ROOM[code] : null, tabProbe: 'ok' }
      : { inMeet: false, title: null, source: null, micInCall: null, tabProbe: 'ok' };
    if (!tick) return globalThis.__fire(signal);
    globalThis.__set(signal);
    for (const fn of ticks) fn();
    if (then) setTimeout(() => send(then), 400);
  };
  send(first, chrome ? { code: 'a', tabs: ['a'] } : {});
  await until(live, 300);
  const running = [live()];
  for (const [min, title, want, opts] of steps) {
    ahead = min * MIN;
    send(title, opts);
    await until(() => live() === want);
    await sleep(250);   // …and it stays so
    running.push(live());
  }
  const lines = log().filter((l) => /grace\(|stopRecording\(|startRecording\(|overrun\(|Meet room|not recording/.test(l));
  const stops = lines.map((l) => /stopRecording\((\w+), reason=([\w-]+)\)/.exec(l)).filter(Boolean).map((m) => `${m[1]}:${m[2]}`);
  const starts = fs.readFileSync(CALLS, 'utf8').trim().split('\n').map(noEvent);
  const prompts = log().filter((l) => l.includes('room prompt(')).length;
  fs.writeFileSync(path.join(HOME, 'result.json'), JSON.stringify({ prompts, running, stops, starts, log: lines.map((l) => l.slice(25, 260)) }));
  process.exit(0);
}
