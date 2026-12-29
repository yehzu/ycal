// The second half of npm run test:split-hint: when a proposal is made, through
// the REAL recorder (harness as in tests/stop-in-call: one child process and
// throwaway HOME per scenario; signals, clock, levels and the health monitor's
// beats given by hand). Nothing here touches the real userData or a browser.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '../..');
const MIN = 60_000;

// Minutes of one recording: [from, to, window in sight?, system dB]. The next
// meeting begins at minute 30 by the calendar, if there is one.
const RAN_ON = [[1, 36, true, -18], [37, 38, false, -18], [39, 60, false, -91]];
const SCENARIOS = {
  next: { name: 'the first meeting is over, the next goes on in the room: noted beside the recording, which goes on', next: 'one', minutes: RAN_ON, want: 'evt-two' },
  back: { name: 'its window and sound come back: taken back', next: 'one', minutes: [...RAN_ON, [61, 62, true, -18]], want: null },
  alone: { name: 'no next meeting: nothing', next: 'none', minutes: RAN_ON, want: null },
  two: { name: 'two next meetings: nobody can say which', next: 'two', minutes: RAN_ON, want: null },
  seen: { name: 'its window stays in sight: nothing', next: 'one', minutes: [[1, 38, true, -18], [39, 60, true, -91]], want: null },
  talk: { name: 'it is heard again for minutes, its window still out of sight: taken back', next: 'one', minutes: [...RAN_ON, [61, 64, false, -18]], want: null, noted: true },
  unread: { name: 'a calendar did not answer: nobody can say it is the only one', next: 'one', failures: true, minutes: RAN_ON, want: null },
  reauth: { name: 'an account must be signed in to again: nobody can say it is the only one', next: 'one', reauth: true, minutes: RAN_ON, want: null },
  passed: { name: 'another short meeting began and ended after it fell silent: nobody can say which', next: 'one', short: true, minutes: [[1, 38, true, -18], [39, 50, true, -91], [51, 62, false, -91]], want: null },
  late: { name: '…without that one: noted', next: 'one', minutes: [[1, 38, true, -18], [39, 50, true, -91], [51, 62, false, -91]], want: 'evt-two' },
  hang: { name: 'the calendar takes for ever: the levels are looked at all the same, for a silent recording to be stopped', next: 'one', hang: true, minutes: RAN_ON, want: null },
  playing: { name: 'the computer is heard: nothing', next: 'one', minutes: [[1, 36, true, -18], [37, 60, false, -30]], want: null },
};

if (process.argv[2]) await child(process.argv[2]);
else await parent();

async function parent() {
  let pass = 0, fail = 0;
  const run = (sc) => new Promise((resolve) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), `ycal-sh-${sc}-`));
    const p = spawn(process.execPath, [SELF, sc], {
      cwd: home, stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, HOME: home, CFFIXED_USER_HOME: home, YCAL_RECORDING_DIR: path.join(home, 'Recordings') },
    });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    const t = setTimeout(() => p.kill(), 50_000);
    p.on('exit', (code) => {
      clearTimeout(t);
      let res = null;
      try { res = JSON.parse(fs.readFileSync(path.join(home, 'result.json'), 'utf8')); } catch { /* reported below */ }
      try { process.kill(parseInt(fs.readFileSync(path.join(home, 'capture.pid'), 'utf8'), 10)); } catch { /* ended */ }
      fs.rmSync(home, { recursive: true, force: true });
      resolve([sc, res, code === 0 ? '' : `exit ${code}: ${err.slice(-1500)}`]);
    });
  });
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  for (const [sc, res, err] of await Promise.all(Object.keys(SCENARIOS).map(run))) {
    const { name, want } = SCENARIOS[sc];
    // Heard for the last time in minute 38.
    const ok = !err && res?.started && res.recording && same(res.hint?.eventId ?? null, want) && (want === null || res.hint.quietSec >= 2220 && res.hint.quietSec <= 2340) && (!(sc === 'back' || SCENARIOS[sc].noted) || res.noted) && res.levels >= 55
      // Asked again every five minutes, not every minute: 17 minutes of signs.
      && (sc !== 'alone' || (res.asked >= 2 && res.asked <= 5));
    if (ok) { pass++; console.log(`ok       ${name}`); }
    else { fail++; console.error(`FAIL     ${name}\n  ${err || JSON.stringify(res)}`); }
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

async function child(sc) {
  const HOME = process.env.HOME, REC = process.env.YCAL_RECORDING_DIR;
  // Never run against the real folders.
  if (!path.basename(HOME).startsWith(`ycal-sh-${sc}-`) || os.homedir() !== HOME) {
    console.error(`STOP: HOME not switched (${HOME})`);
    process.exit(2);
  }
  const { next, minutes, failures, hang, reauth, short } = SCENARIOS[sc];
  const USERDATA = path.join(HOME, 'userData'), STATE = path.join(HOME, '.ycal', 'recordings');
  const BIN = path.join(HOME, 'bin'), STUB = path.join(HOME, 'stub'), PID = path.join(HOME, 'capture.pid');
  for (const d of [USERDATA, REC, STATE, path.join(HOME, '.ycal', 'bin'), BIN, STUB]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(USERDATA, 'device.json'), JSON.stringify({ cloudStorage: 'local' }));
  fs.writeFileSync(path.join(USERDATA, 'settings.json'), JSON.stringify({ ui: {
    autoRecordMeetings: true, recordingTrigger: 'activeMeet', recordingUploadAudio: false, calVisible: { 'acc-1|cal-1': true },
  } }));
  // The fake capture: a live pid and an audio file, as record-meet.sh leaves.
  fs.writeFileSync(path.join(HOME, '.ycal', 'record-meet.sh'), `#!/bin/sh
case "$1" in
  start)
    f='${REC}'/"$(date +%Y-%m-%d_%H%M)__Weekly__$2.m4a"
    printf 'audio' > "$f"
    nohup sleep 100 >/dev/null 2>&1 &
    echo $! > '${PID}'
    cp '${PID}' '${STATE}'/"$2.pid"
    echo "$f" > '${STATE}'/"$2.file"
    echo "$f" ;;
  stop)
    kill "$(cat '${PID}')" 2>/dev/null
    rm -f '${STATE}'/"$2.pid" ;;
esac
exit 0
`, { mode: 0o755 });
  fs.writeFileSync(path.join(HOME, '.ycal', 'post-meet.sh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const level = (db) => fs.writeFileSync(path.join(BIN, 'ffmpeg'), db === null
    ? '#!/bin/sh\nexit 1\n'
    : `#!/bin/sh
echo '[Parsed_volumedetect_2 @ 0x1] mean_volume: -60.0 dB' >&2
echo '[Parsed_volumedetect_4 @ 0x2] mean_volume: ${db}.0 dB' >&2
`, { mode: 0o755 });
  level(null);

  const now = Date.now();
  const iso = (m) => new Date(now + m * MIN).toISOString();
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
export async function probeRoomTabs() { return null; }
export async function probeMeetWindowTitles() { return null; }
globalThis.__fire = (s) => { current = { lastProbedAt: Date.now(), roomCode: null, roomTab: null, ...s }; for (const cb of subs) cb(current); };
`),
    './micUsage': stub('micUsage.mjs', `
export const MIC_USAGE_BIN = '/nonexistent';
export async function listAudioProcesses() { return null; }
export async function probeBrowserMic() { return globalThis.__mic; }
`),
    './calendar': stub('calendar.mjs', `
const ev = {
  id: 'evt-weekly', calendarId: 'cal-1', accountId: 'acc-1', start: '${iso(-5)}', end: '${iso(25)}',
  allDay: false, title: 'Weekly', location: null, description: null, color: '#000', colorId: null, htmlLink: null,
  status: 'confirmed', eventType: 'default', rsvp: 'accepted', meetUrl: 'https://meet.google.com/aaa-bbbb-ccc', attendees: [],
};
export function listAccountSummaries() { return [{ id: 'acc-1', email: 'me@example.test', name: 'Me', picture: null }${reauth ? ", { id: 'acc-2', email: 'work@example.test', name: 'Me', picture: null }" : ''}]; }
export async function listAllCalendars() { return [{ id: 'cal-1', accountId: 'acc-1', summary: 'Me', selected: true, primary: true, color: '#000', accessRole: 'owner' }]; }
const other = (id) => ({ ...ev, id, title: id, meetUrl: null, start: '${iso(30)}', end: '${iso(60)}', attendees: [{ email: 'ada@example.test', name: null, organizer: false, self: false, rsvp: 'accepted', optional: false, resource: false, additionalGuests: 0 }] });
const short = { ...other('evt-short'), start: '${iso(40)}', end: '${iso(45)}' };
export async function listEvents(q) { if (globalThis.__count && /lookForTwoMeetings/.test(new Error().stack)) globalThis.__asked = (globalThis.__asked ?? 0) + 1; ${hang ? 'if (globalThis.__count) return new Promise(() => {});' : ''} return { failures: ${failures ? "[{ accountId: 'acc-2', calendarId: null }]" : '[]'}, events: [ev, ...${JSON.stringify(next === 'none' ? [] : next === 'one' ? ['evt-two'] : ['evt-two', 'evt-three'])}.map(other)${short ? ', short' : ''}].filter((e) => Date.parse(e.end) > Date.parse(q.timeMin)) }; }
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
  // The health monitor's beats (a minute is four) are given by hand.
  const beats = [], every = globalThis.setInterval;
  globalThis.setInterval = (f, ms, ...a) => { if (ms === 15_000) beats.push(f); return every(f, ms === 15_000 ? 1e8 : ms, ...a); };
  const MR = await import(bundle);
  if (MR.recordingsDir() !== REC) { console.error('STOP: recordings folder not switched'); process.exit(2); }

  const LOG = path.join(HOME, 'Library', 'Logs', 'yCal', 'recorder.log');
  const log = () => { try { return fs.readFileSync(LOG, 'utf8').split('\n'); } catch { return []; } };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Bounded waits: a broken build must turn into a FAIL, never a hang.
  const until = async (cond) => { for (let i = 0; i < 300 && !cond(); i++) await sleep(30); return !!cond(); };
  let id = null;

  MR.startMeetRecorder({ isDestroyed: () => true, webContents: { send() {} } });
  globalThis.__mic = true;
  globalThis.__fire({ inMeet: true, title: 'Meet - Weekly', source: 'title', micInCall: true, micHeldSince: now - MIN });
  const started = await until(() => {
    id = MR.listRecordings().find((x) => x.state === 'recording' && x.audioFile)?.eventId ?? null;
    return id;
  });
  const lose = () => globalThis.__fire({ inMeet: false, title: null, source: null, micInCall: null, tabProbe: 'ok' });
  const file = () => MR.listRecordings().find((x) => x.eventId === id)?.audioFile;
  const hint = () => { try { return JSON.parse(fs.readFileSync(file().replace(/\.m4a$/, '.split-hint.json'), 'utf8')); } catch { return null; } };
  const see = () => globalThis.__fire({ inMeet: true, title: 'Meet - Weekly', source: 'title', micInCall: true, micHeldSince: now - MIN });
  const levels = () => log().filter((l) => l.includes(`levels(${id})`)).length;
  let noted = false; globalThis.__count = true;
  for (const [from, to, window, db] of minutes) for (let m = from; m <= to; m++) {
    ahead = (m - 1) * MIN; level(db);
    if (window) see(); else lose();
    await sleep(30);
    const n = levels();
    for (let i = 0; i < 4; i++) { ahead += 15_000; fs.appendFileSync(file(), Buffer.alloc(100_000)); for (const f of beats) f(); }
    await until(() => levels() > n); await sleep(20);
    noted ||= !!hint();
  }
  const recording = MR.listRecordings().find((x) => x.eventId === id)?.state === 'recording';
  fs.writeFileSync(path.join(HOME, 'result.json'), JSON.stringify({ started, recording, noted, levels: levels(), asked: globalThis.__asked ?? 0, hint: hint(), log: log().filter((l) => /split hint|grace\(|stopRec/.test(l)).map((l) => l.slice(0, 200)).slice(-6) }));
  process.exit(0);
}
