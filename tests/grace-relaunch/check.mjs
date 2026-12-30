// The grace split across a relaunch, through the REAL recorder — framework-free.
//
//   npm run test:grace-relaunch
//
// With `recorderContinuous.graceSplit` on, a Meet signal that comes back
// inside the grace as another meeting ends the segment. Which rooms count as
// "this meeting" is the recording's keys — the calendar event's code, plus a
// room adopted later (a start from a title-only signal learns its room once
// the URL shows up). yCal can be relaunched mid-meeting (update, crash), so
// those keys must survive in the recording meta: otherwise, after a relaunch,
// the adopted room is forgotten and the same meeting coming back from a blip
// is cut in two. tests/continuous covers the pure halves and tripwires the
// call sites; this file runs the whole chain in two processes:
//
//   start     — startMeetRecorder; a title-only signal starts the calendar
//               event (its guessed code aaa-bbbb-ccc), then the URL signal for
//               the real room xyz-abcd-efg is adopted. The process then dies
//               with the capture still running — a relaunch.
//   relaunch  — a fresh startMeetRecorder adopts the in-flight recording from
//               its meta; the Meet signal is lost (grace), then comes back.
//
// Scenarios (one throwaway HOME each):
//   A  graceSplit on,  back as the adopted room       → same file continues
//   B  graceSplit on,  back as a third room            → segment ends (control)
//   C  graceSplit off, back as a third room            → same file continues
//   D  graceSplit on, "just left" across a relaunch: in `start` the call
//      moves from the adopted room to a third one (a grace split, so the
//      adopted room is recorded as left); after the relaunch the signal is
//      lost and comes back as the room just left (its tab still open, the
//      browser holding the mic) → the new meeting's file continues, because
//      the left room is read back from recorder-state.json (recorderMemory)
//
// Stubs: `electron`; ./meetDetector (signals are fired by hand, the targeted
// tab probe answers "gone"); ./calendar (one account, one event); and
// ~/.ycal/record-meet.sh, a fake that "captures" with a background `sleep`.
// Nothing here touches the real userData, ~/.ycal, ~/Recordings or a browser.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '../..');
const EVENT_ID = 'evt-weekly';
const GUESSED = 'aaa-bbbb-ccc';   // the calendar event's Meet link
const ADOPTED = 'xyz-abcd-efg';   // the room the call actually ran in
const OTHER = 'qqq-rrrr-sss';     // a different meeting

const [, , phase, scenario] = process.argv;
if (phase === 'start' || phase === 'relaunch') await child(phase, scenario);
else parent();

// ── parent: one HOME per scenario, two child processes each ─────────────
function parent() {
  let pass = 0, fail = 0;
  const check = (name, ok, detail = '') => {
    if (ok) { pass++; console.log(`ok       ${name}`); }
    else { fail++; console.error(`FAIL     ${name}${detail ? `\n  ${detail}` : ''}`); }
  };
  const run = (sc) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), `ycal-gr-${sc}-`));
    const env = { ...process.env, HOME: home, CFFIXED_USER_HOME: home, YCAL_RECORDING_DIR: path.join(home, 'Recordings') };
    const out = {};
    for (const ph of ['start', 'relaunch']) {
      const r = spawnSync(process.execPath, [SELF, ph, sc], { env, cwd: home, encoding: 'utf8', timeout: 60_000 });
      const resFile = path.join(home, `${ph}.result.json`);
      out[ph] = fs.existsSync(resFile) ? JSON.parse(fs.readFileSync(resFile, 'utf8')) : null;
      if (r.status !== 0 || !out[ph]) {
        out.error = `${ph} exited ${r.status}${r.signal ? ` (${r.signal})` : ''}\n${(r.stderr || '').slice(-2000)}`;
        break;
      }
    }
    // The fake capture outlives the "crashed" first process by design.
    try {
      for (const f of fs.readdirSync(path.join(home, '.ycal', 'recordings'))) {
        if (!f.endsWith('.pid')) continue;
        const pid = parseInt(fs.readFileSync(path.join(home, '.ycal', 'recordings', f), 'utf8'), 10);
        if (pid > 0) { try { process.kill(pid); } catch { /* gone */ } }
      }
    } catch { /* no state dir */ }
    return out;
  };

  const A = run('A');
  check('A: harness ran both phases', !A.error, A.error);
  if (!A.error) {
    check('A: before the relaunch the adopted room is in the meta', A.start.metaKeys.includes(`room:${ADOPTED}`) && A.start.metaRoomUnconfirmed === false,
      JSON.stringify(A.start));
    check('A: after the relaunch the recording is adopted with the event code', A.relaunch.recovered && A.relaunch.recoveredMeetCode === GUESSED,
      JSON.stringify(A.relaunch));
    check('A: the lost signal entered the grace', A.relaunch.graceEntered, JSON.stringify(A.relaunch.log.slice(-5)));
    check('A: back as the adopted room → same file continues (no stop, still recording)',
      A.relaunch.recovered2 && !A.relaunch.splitLogged && A.relaunch.state === 'recording' && !A.relaunch.scriptCalls.some((c) => c.startsWith('stop ')),
      JSON.stringify({ state: A.relaunch.state, calls: A.relaunch.scriptCalls, log: A.relaunch.log.slice(-6) }));
  }

  const B = run('B');
  check('B: harness ran both phases', !B.error, B.error);
  if (!B.error) {
    check('B (control): back as a third room → the segment ends as grace-meet-changed',
      B.relaunch.splitLogged && B.relaunch.state !== 'recording' && B.relaunch.stopReasons.includes('grace-meet-changed'),
      JSON.stringify({ state: B.relaunch.state, reasons: B.relaunch.stopReasons, log: B.relaunch.log.slice(-6) }));
  }

  if (!B.error) {
    const next = B.relaunch.rows.find((r) => r.eventId !== EVENT_ID && r.state === 'recording');
    const calls = B.relaunch.scriptCalls;
    check('B (control): …and the next meeting starts at once, in its own file',
      !!next && calls.indexOf(`stop ${EVENT_ID}`) >= 0 && calls.indexOf(`start ${next.eventId}`) > calls.indexOf(`stop ${EVENT_ID}`),
      JSON.stringify({ rows: B.relaunch.rows, calls }));
  }

  const C = run('C');
  check('C: harness ran both phases', !C.error, C.error);
  if (!C.error) {
    check('C: graceSplit off (the default) → a third room still continues the same file',
      C.relaunch.recovered2 && !C.relaunch.splitLogged && C.relaunch.state === 'recording' && !C.relaunch.scriptCalls.some((c) => c.startsWith('stop ')),
      JSON.stringify({ state: C.relaunch.state, calls: C.relaunch.scriptCalls, log: C.relaunch.log.slice(-6) }));
  }

  const D = run('D');
  check('D: harness ran both phases', !D.error, D.error);
  if (!D.error) {
    check('D: before the relaunch the call moved to the third room and the left rooms are on disk',
      D.start.movedTo === OTHER && D.start.leftOnDisk.includes(ADOPTED) && D.start.leftOnDisk.includes(GUESSED),
      JSON.stringify(D.start));
    check('D: after the relaunch the third room\'s recording is adopted and the lost signal enters the grace',
      D.relaunch.recovered && D.relaunch.recoveredMeetCode === OTHER && D.relaunch.graceEntered,
      JSON.stringify({ recovered: D.relaunch.recovered, code: D.relaunch.recoveredMeetCode, log: D.relaunch.log.slice(-5) }));
    check('D: back as the room just left → no split, the same file continues',
      D.relaunch.recovered2 && !D.relaunch.splitLogged && D.relaunch.state === 'recording' && !D.relaunch.scriptCalls.slice(D.start.callCount).some((c) => c.startsWith('stop ')),
      JSON.stringify({ state: D.relaunch.state, calls: D.relaunch.scriptCalls, log: D.relaunch.log.slice(-6) }));
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

// ── child: one process of yCal's main side ──────────────────────────────
async function child(ph, sc) {
  const HOME = process.env.HOME;
  // Never run against the real folders.
  if (!HOME || !path.basename(HOME).startsWith(`ycal-gr-${sc}-`) || process.env.CFFIXED_USER_HOME !== HOME) {
    console.error(`STOP: HOME not switched (${HOME})`);
    process.exit(2);
  }
  const esbuild = await import('esbuild');
  const USERDATA = path.join(HOME, 'userData');
  const REC = process.env.YCAL_RECORDING_DIR;
  const YCAL = path.join(HOME, '.ycal');
  const STATE = path.join(YCAL, 'recordings');
  const CALLS = path.join(HOME, 'record-meet.calls');
  const LOG = path.join(HOME, 'Library', 'Logs', 'yCal', 'recorder.log');
  if (ph === 'start') {
    for (const d of [USERDATA, REC, STATE, path.join(YCAL, 'bin')]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(USERDATA, 'device.json'), JSON.stringify({ cloudStorage: 'local' }));
    fs.writeFileSync(path.join(USERDATA, 'settings.json'), JSON.stringify({ ui: {
      autoRecordMeetings: true, recordingTrigger: 'activeMeet', recordingUploadAudio: false,
      calVisible: { 'acc-1|cal-1': true },
      recorderContinuous: { graceSplit: sc !== 'C' },
    } }));
    // The fake capture: `start` leaves a live pid and an audio file, as
    // record-meet.sh does; `stop` ends it. Every call is recorded.
    fs.writeFileSync(path.join(YCAL, 'record-meet.sh'), `#!/bin/sh
echo "$1 $2" >> '${CALLS}'
case "$1" in
  start)
    f='${REC}'/"$(date +%Y%m%d-%H%M%S)__weekly__$2.m4a"
    printf 'audio' > "$f"
    nohup sleep 300 >/dev/null 2>&1 &
    echo $! > '${STATE}'/"$2.pid"
    echo "$f" > '${STATE}'/"$2.file"
    echo "$f" ;;
  stop)
    p=$(cat '${STATE}'/"$2.pid" 2>/dev/null); [ -n "$p" ] && kill "$p" 2>/dev/null
    rm -f '${STATE}'/"$2.pid" ;;
esac
exit 0
`, { mode: 0o755 });
    fs.writeFileSync(path.join(YCAL, 'post-meet.sh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  }

  const stubDir = path.join(HOME, 'stub', ph);
  fs.mkdirSync(stubDir, { recursive: true });
  fs.writeFileSync(path.join(stubDir, 'electron.mjs'), `
const noop = () => {};
export const app = { getPath: () => ${JSON.stringify(USERDATA)}, getVersion: () => '0.0.0-test', isPackaged: false, on: noop, whenReady: () => Promise.resolve(), getName: () => 'yCal' };
export class Notification { constructor() {} show() {} on() {} close() {} static isSupported() { return true; } }
export const powerSaveBlocker = { start: () => 1, stop: noop, isStarted: () => false };
export const powerMonitor = { on: noop, getSystemIdleState: () => 'active', getSystemIdleTime: () => 0 };
export const shell = { openPath: async () => '', openExternal: async () => {} };
export class BrowserWindow { static getAllWindows() { return []; } }
export const safeStorage = { isEncryptionAvailable: () => false, encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() };
export const ipcMain = { handle: noop, on: noop };
export const dialog = {}; export const globalShortcut = { register: noop }; export const protocol = {};
export default { app, Notification, powerSaveBlocker, powerMonitor, shell, BrowserWindow, safeStorage, ipcMain };
`);
  fs.writeFileSync(path.join(stubDir, 'meetDetector.mjs'), `
import { meetCodeOf } from ${JSON.stringify(path.join(ROOT, 'src/shared/roomMode.ts'))};
let current = { inMeet: false, title: null, source: null, lastProbedAt: 0 };
const subs = [];
export function getMeetSignal() { return current; }
export function onMeetChange(cb) { subs.push(cb); return () => {}; }
export function startMeetDetector() {}
export function stopMeetDetector() {}
export async function diagnoseDetection() { return {}; }
export function extractMeetCode(url) { return meetCodeOf(url); }
// The tab for the event's code is not open (the call ran in another room).
export async function probeMeetCodeOpen() { return false; }
export async function probeRoomTabs() { return null; }
export async function firefoxSaysClosed() { return false; } export async function probeMeetWindowTitles() { return null; }
globalThis.__fireSignal = (s) => { current = { lastProbedAt: Date.now(), ...s }; for (const cb of subs) cb(current); };
`);
  const now = Date.now();
  fs.writeFileSync(path.join(stubDir, 'calendar.mjs'), `
const ev = {
  id: ${JSON.stringify(EVENT_ID)}, calendarId: 'cal-1', accountId: 'acc-1',
  start: ${JSON.stringify(new Date(now - 5 * 60_000).toISOString())}, end: ${JSON.stringify(new Date(now + 55 * 60_000).toISOString())},
  allDay: false, title: 'Weekly', location: null, description: null, color: '#000', colorId: null, htmlLink: null,
  status: 'confirmed', eventType: 'default', rsvp: 'accepted', meetUrl: 'https://meet.google.com/${GUESSED}', attendees: [],
};
export function listAccountSummaries() { return [{ id: 'acc-1', email: 'me@example.test', name: 'Me', picture: null }]; }
export async function listAllCalendars() { return [{ id: 'cal-1', accountId: 'acc-1', summary: 'Me', selected: true, primary: true, color: '#000', accessRole: 'owner' }]; }
export async function listEvents() { return { events: [ev], errors: [] }; }
export function cachedEventSeries() { return null; }
export function findEventAccount() { return 'acc-1'; }
`);
  const stubs = {
    name: 'stubs',
    setup(b) {
      b.onResolve({ filter: /^\.\/meetDetector$/ }, () => ({ path: path.join(stubDir, 'meetDetector.mjs') }));
      b.onResolve({ filter: /^\.\/calendar$/ }, () => ({ path: path.join(stubDir, 'calendar.mjs') }));
    },
  };
  const built = await esbuild.build({
    entryPoints: [path.join(ROOT, 'src/main/meetRecorder.ts')],
    bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent',
    alias: { '@shared': path.join(ROOT, 'src/shared'), electron: path.join(stubDir, 'electron.mjs') },
    plugins: [stubs],
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  });
  const bundleFile = path.join(stubDir, 'meetRecorder.bundle.mjs');
  fs.writeFileSync(bundleFile, built.outputFiles[0].text);
  const MR = await import(bundleFile);
  if (os.homedir() !== HOME || MR.recordingsDir() !== REC) {
    console.error(`STOP: HOME not switched (homedir=${os.homedir()}, recordingsDir=${MR.recordingsDir()})`);
    process.exit(2);
  }
  const fakeScript = fs.readFileSync(path.join(YCAL, 'record-meet.sh'), 'utf8');

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Bounded waits: a broken build must turn into a FAIL, never a hang.
  const waitFor = async (cond, tries = 100) => { for (let i = 0; i < tries; i++) { if (cond()) return true; await sleep(30); } return cond(); };
  // The recording under test: EVENT_ID, except in D after the move, where it
  // is the third room's (a synthesized ad-hoc id).
  let watchId = EVENT_ID;
  const row = () => MR.listRecordings().find((r) => r.eventId === watchId);
  const logLines = () => { try { return fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean); } catch { return []; } };
  const readMeta = () => { try { return JSON.parse(fs.readFileSync(path.join(STATE, `${EVENT_ID}.meta.json`), 'utf8')); } catch { return null; } };
  const finish = (res) => {
    // ensureHelpersInstalled must not have replaced the fake capture.
    res.fakeScriptKept = fs.readFileSync(path.join(YCAL, 'record-meet.sh'), 'utf8') === fakeScript;
    fs.writeFileSync(path.join(HOME, `${ph}.result.json`), JSON.stringify(res));
    process.exit(res.fakeScriptKept ? 0 : 3);
  };

  MR.startMeetRecorder({ isDestroyed: () => true, webContents: { send() {} } });

  if (ph === 'start') {
    // 1. A title-only signal (no room code): the calendar event is picked,
    //    its code is only a guess (roomUnconfirmed).
    globalThis.__fireSignal({ inMeet: true, title: 'Meet - Weekly', source: 'title', roomCode: null, micInCall: true, micHeldSince: now - 60_000 });
    const started = await waitFor(() => row()?.state === 'recording' && !!row()?.audioFile);
    // 2. The URL shows up with the mic held since before the start: that
    //    room is this recording's own (judgeCodeAdoption) — and is persisted.
    globalThis.__fireSignal({ inMeet: true, title: `Meet - ${ADOPTED}`, source: 'chrome', roomCode: ADOPTED, micInCall: true, micHeldSince: now - 60_000 });
    await waitFor(() => logLines().some((l) => l.includes(`room ${ADOPTED} is now known to be its room`)));
    await sleep(50);
    const meta = readMeta();
    const res = { started, metaKeys: meta?.meetKeys ?? [], metaRoomUnconfirmed: meta?.roomUnconfirmed ?? null, metaMeetCode: meta?.meetCode ?? null };
    if (sc === 'D') {
      // 2b. The call moves on: signal lost, then back as a third room with the
      //     mic held → a grace split; the rooms left are remembered.
      globalThis.__fireSignal({ inMeet: false, title: null, source: null, roomCode: null, micInCall: null, roomTab: null });
      await waitFor(() => logLines().some((l) => l.includes(`grace(${EVENT_ID}) enter`)));
      globalThis.__fireSignal({ inMeet: true, title: `Meet - ${OTHER}`, source: 'chrome', roomCode: OTHER, micInCall: true, micHeldSince: Date.now() - 5_000 });
      await waitFor(() => MR.listRecordings().some((r) => r.eventId !== EVENT_ID && r.state === 'recording' && !!r.audioFile));
      await sleep(50);
      const next = MR.listRecordings().find((r) => r.eventId !== EVENT_ID && r.state === 'recording');
      res.movedTo = next?.meetCode ?? null;
      res.nextId = next?.eventId ?? null;
      let mem = null;
      try { mem = JSON.parse(fs.readFileSync(path.join(USERDATA, 'recorder-state.json'), 'utf8')); } catch { /* none */ }
      res.leftOnDisk = Object.keys(mem?.leftRooms ?? {});
      res.callCount = (() => { try { return fs.readFileSync(CALLS, 'utf8').split('\n').filter(Boolean).length; } catch { return 0; } })();
    }
    finish(res);
  }

  // relaunch
  if (sc === 'D') watchId = JSON.parse(fs.readFileSync(path.join(HOME, 'start.result.json'), 'utf8')).nextId ?? '';
  const recovered = row()?.state === 'recording';
  const recoveredMeetCode = row()?.meetCode ?? null;
  // 3. The Meet signal drops; the targeted probe for the event's code says
  //    gone → the grace starts instead of a stop.
  globalThis.__fireSignal({ inMeet: false, title: null, source: null, roomCode: null, micInCall: null, roomTab: null });
  const graceEntered = await waitFor(() => logLines().some((l) => l.includes(`grace(${watchId}) enter`)));
  // 4. It comes back inside the grace.
  const back = sc === 'A' || sc === 'D' ? ADOPTED : OTHER;
  globalThis.__fireSignal({ inMeet: true, title: `Meet - ${back}`, source: 'chrome', roomCode: back, micInCall: true, micHeldSince: Date.now() - 5_000 });
  await waitFor(() => logLines().some((l) => l.includes(`grace(${watchId}) recovered`) || l.includes(`grace(${watchId}) ended`)));
  await sleep(100);
  const log = logLines();
  finish({
    recovered, recoveredMeetCode, graceEntered,
    recovered2: log.some((l) => l.includes(`grace(${watchId}) recovered`)),
    splitLogged: log.some((l) => l.includes(`grace(${watchId}) ended`)),
    stopReasons: log.map((l) => l.startsWith(`stopRecording(${watchId}, reason=`) || l.includes(` stopRecording(${watchId}, reason=`) ? /reason=([\w-]+)/.exec(l)?.[1] : null).filter(Boolean),
    state: row()?.state ?? null,
    rows: MR.listRecordings().map((r) => ({ eventId: r.eventId, state: r.state, meetCode: r.meetCode ?? null })),
    scriptCalls: (() => { try { return fs.readFileSync(CALLS, 'utf8').split('\n').filter(Boolean); } catch { return []; } })(),
    log: log.map((l) => l.slice(0, 220)),
  });
}
