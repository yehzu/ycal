// A call whose tab yCal can't see keeps recording, through the REAL recorder — framework-free.
//
//   npm run test:stop-in-call
//
// 2026-12-22, a Meet in Zen: Zen can't be asked for its tabs, so the window
// title was the only trace of the call. Another tab in front for 3½ minutes
// read as "tab confirmed gone" and the recording ended mid-meeting. Before
// either stop on a lost signal the recorder now asks whether the call is on
// (@shared/continuousRecording#callStillOn). The other way to be wrong is a
// recording that never ends: leaving the call, the 4 h cap and the 30 min cap
// on sound alone are checked too.
//
// One child process and throwaway HOME per scenario. Stubs: `electron`;
// ./meetDetector (signals fired by hand; the targeted probe answers "gone");
// ./micUsage (the scenario's answer); ./calendar; a fake record-meet.sh, and a
// fake ffmpeg that reports the scenario's system-audio level. The clock is
// moved by hand. Nothing here touches the real userData, ~/.ycal or a browser.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '../..');
const MIN = 60_000;
const GONE = 'inMeet-false-targetedProbe-confirmed-gone';
const NO_WINDOW = 'inMeet-false-no-calendar-window';

// steps: [minutes since the signal was lost, mic, system dB, still recording?]
const SCENARIOS = {
  zen: {
    name: 'a calendar meeting, its tab out of sight, the browser holding the mic: goes on, past its end too, until the call is left',
    event: true, reason: GONE, steps: [[3, true, -91, true], [6, true, -91, true], [90, true, -91, true], [93, false, -20, false]],
  },
  adhoc: {
    name: 'the same without a calendar event',
    event: false, reason: NO_WINDOW, steps: [[3, true, -91, true], [6, true, -91, true], [9, false, -20, false]],
  },
  left: {
    name: 'the mic released: stops when the grace runs out, whatever is playing',
    event: true, reason: GONE, steps: [[1, false, -10, true], [3, false, -10, false]],
  },
  sound: {
    name: 'the mic can\'t be asked, people are talking: goes on, for half an hour at most',
    event: true, reason: GONE, steps: [[3, null, -17, true], [20, null, -17, true], [31, null, -17, false]],
  },
  quiet: {
    name: 'the mic can\'t be asked and it is silent: stops as before',
    event: true, reason: GONE, steps: [[3, null, -70, false]],
  },
  missing: {
    name: 'the mic can\'t be asked and system audio is missing: its silence is not the call\'s — goes on, for half an hour at most',
    event: true, reason: GONE, missing: true, steps: [[3, null, -91, true], [20, null, -91, true], [31, null, -91, false]],
  },
  missingAdhoc: {
    name: 'the same without a calendar event; it stops once the mic says the call was left',
    event: false, reason: NO_WINDOW, missing: true, steps: [[3, null, -91, true], [6, false, -91, false]],
  },
  regained: {
    name: 'system audio back for over a minute and silent: that is the call\'s silence, stops',
    event: true, reason: GONE, missing: 'back', steps: [[3, null, -91, false]],
  },
  unmeasured: {
    name: 'neither can be asked: stops as before',
    event: false, reason: NO_WINDOW, steps: [[3, null, null, false]],
  },
  cap: {
    name: 'the browser never lets go of the mic: 4 h from the start is the end',
    event: true, reason: GONE, steps: [[230, true, -17, true], [241, true, -17, false]],
  },
};

if (process.argv[2]) await child(process.argv[2]);
else await parent();

async function parent() {
  let pass = 0, fail = 0;
  const run = (sc) => new Promise((resolve) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), `ycal-sc-${sc}-`));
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
      try { process.kill(parseInt(fs.readFileSync(path.join(home, 'capture.pid'), 'utf8'), 10)); } catch { /* ended */ }
      fs.rmSync(home, { recursive: true, force: true });
      resolve([sc, res, code === 0 ? '' : `exit ${code}: ${err.slice(-1500)}`]);
    });
  });
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  for (const [sc, res, err] of await Promise.all(Object.keys(SCENARIOS).map(run))) {
    const { name, steps, reason } = SCENARIOS[sc];
    const ok = !err && res?.started && res.entered && same(res.recording, steps.map((s) => s[3])) && same(res.reasons, [reason]);
    if (ok) { pass++; console.log(`ok       ${name}`); }
    else { fail++; console.error(`FAIL     ${name}\n  ${err || JSON.stringify(res)}`); }
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

async function child(sc) {
  const HOME = process.env.HOME, REC = process.env.YCAL_RECORDING_DIR;
  // Never run against the real folders.
  if (!path.basename(HOME).startsWith(`ycal-sc-${sc}-`) || os.homedir() !== HOME) {
    console.error(`STOP: HOME not switched (${HOME})`);
    process.exit(2);
  }
  const { event, steps, missing } = SCENARIOS[sc];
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
export async function firefoxSaysClosed() { return false; } export async function probeMeetWindowTitles() { return null; }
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
export function listAccountSummaries() { return [{ id: 'acc-1', email: 'me@example.test', name: 'Me', picture: null }]; }
export async function listAllCalendars() { return [{ id: 'cal-1', accountId: 'acc-1', summary: 'Me', selected: true, primary: true, color: '#000', accessRole: 'owner' }]; }
export async function listEvents() { return { events: ${event ? '[ev]' : '[]'}, errors: [] }; }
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
  lose();
  if (missing) {   // as record-meet.sh's watcher writes it
    const at = Math.floor(clock() / 1000);
    fs.writeFileSync(path.join(STATE, `${id}.system-audio.log`), `lost ${at}\n${missing === 'back' ? `gap ${at} ${at + 60}\n` : ''}`);
  }
  const entered = await until(() => log().some((l) => l.includes(`grace(${id}) enter`)));
  const recording = [];
  for (const [min, mic, db] of steps) {
    ahead = min * MIN;
    globalThis.__mic = mic;
    level(db);
    const said = log().length;
    lose();   // the detector's next look
    // Past the grace (2 min) it says what it decided; inside it there is nothing to wait for.
    if (min > 2) await until(() => log().slice(said).some((l) => /extended|expired/.test(l)));
    await sleep(200);
    recording.push(MR.listRecordings().find((x) => x.eventId === id)?.state === 'recording');
  }
  const lines = log().filter((l) => /grace\(|stopRecording\(/.test(l));
  const reasons = lines.map((l) => new RegExp(`stopRecording\\(${id}, reason=([\\w-]+)\\)`).exec(l)?.[1]).filter(Boolean);
  fs.writeFileSync(path.join(HOME, 'result.json'), JSON.stringify({ started, entered, recording, reasons, log: lines.map((l) => l.slice(0, 220)) }));
  process.exit(0);
}
