// yCal quit in the middle of a recording, through the REAL recorder — framework-free.
//
//   npm run test:quit-resume
//
// Quitting (⌘Q, an update) stops the capture and exits: the .m4a is fine, and
// used to stay without a transcript until somebody pressed Reprocess
// (2026-12-22, an update mid-meeting). The other ways to be wrong are worse:
// the leftover keeps the same meeting from being recorded again after the
// relaunch, or an empty / silent file is transcribed into invented text.
//
// Each scenario runs two processes in its own throwaway HOME:
//   quit      — a Meet signal starts the calendar event, then stopMeetRecorder();
//   relaunch  — a fresh startMeetRecorder; resumeQuitTakes(now) is called by
//               hand with the time it should believe (the app asks every minute).
// Stubs: electron, ./meetDetector, ./calendar (one event, 5 min in, 55 to go),
// ./meetingArchive (records uploads), and fake record-meet.sh / post-meet.sh.
// Nothing here touches the real userData, ~/.ycal, ~/Recordings or a browser.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '../..');
const EVENT_ID = 'evt-weekly';
const ROOM = 'aaa-bbbb-ccc';
const SCENARIOS = ['gone', 'again', 'empty', 'silent', 'hiss', 'quiet', 'stopped'];

const [, , phase, scenario] = process.argv;
if (phase) await child(phase, scenario); else await parent();

async function parent() {
  let pass = 0, fail = 0;
  const check = (name, ok, detail = '') => {
    if (ok) { pass++; console.log(`ok       ${name}`); }
    else { fail++; console.error(`FAIL     ${name}\n  ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`); }
  };
  const run = async (sc) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), `ycal-qr-${sc}-`));
    const env = { ...process.env, HOME: home, CFFIXED_USER_HOME: home, YCAL_RECORDING_DIR: path.join(home, 'Recordings') };
    const out = {};
    for (const ph of ['quit', 'relaunch']) {
      let err = '';
      const code = await new Promise((res) => {
        const c = spawn(process.execPath, [SELF, ph, sc], { env, cwd: home, timeout: 60_000 });
        c.stderr.on('data', (d) => { err += d; });
        c.on('close', res);
      });
      try { out[ph] = JSON.parse(fs.readFileSync(path.join(home, `${ph}.result.json`), 'utf8')); } catch { /* below */ }
      if (code !== 0 || !out[ph]) { out.error = `${ph} exited ${code}\n${err.slice(-2000)}`; break; }
    }
    // A fake capture still running (a failed scenario) must not outlive the test.
    try {
      for (const f of fs.readdirSync(path.join(home, '.ycal', 'recordings'))) {
        const pid = f.endsWith('.pid') ? parseInt(fs.readFileSync(path.join(home, '.ycal', 'recordings', f), 'utf8'), 10) : 0;
        if (pid > 0) { try { process.kill(pid); } catch { /* gone */ } }
      }
    } catch { /* no state dir */ }
    fs.rmSync(home, { recursive: true, force: true });
    return out;
  };
  const R = Object.fromEntries(await Promise.all(SCENARIOS.map(async (sc) => [sc, await run(sc)])));
  for (const sc of SCENARIOS) check(`${sc}: harness ran both phases`, !R[sc].error, R[sc].error);

  if (!R.gone.error) {
    const { quit: q, relaunch: r } = R.gone;
    check('gone: quitting leaves word that the recording is still to be processed, before anything that may not finish',
      q.started && q.markerAtStop && q.marker?.quit === true && q.marker.accountId === 'acc-1' && q.segment?.reason === 'app-quit', q);
    check('gone: its meeting is not over: it waits, and nothing runs', r.early.waiting === 1 && r.early.runs.length === 0, r.early);
    check('gone: over: transcribed, summarized and uploaded once, not forced over what Drive holds',
      r.late.waiting === 0 && r.files.some((f) => f.endsWith('.transcript.txt')) && r.files.some((f) => f.endsWith('.summary.md'))
      && r.uploads.length === 1 && r.uploads[0].eventId === EVENT_ID && r.uploads[0].accountId === 'acc-1' && !r.uploads[0].force && !r.files.some((f) => /pending/.test(f)), r);
  }
  if (!R.again.error) {
    const r = R.again.relaunch;
    check('again: a Meet open and not captured yet: it waits, whatever the time', r.beforeStart.waiting === 1 && r.beforeStart.runs.length === 0, r.beforeStart);
    check('again: the meeting goes on and is recorded again; the leftover waits', r.startedAgain && r.during.waiting === 1 && r.during.runs.length === 0, r);
    check('again: the second one done, the first follows: both have a transcript, neither is lost',
      r.late.waiting === 0 && r.files.filter((f) => f.endsWith('.transcript.txt')).length === 2 && r.late.runs.length === 2 && !r.files.some((f) => /pending/.test(f)), r);
  }
  if (!R.empty.error) {
    const r = R.empty.relaunch;
    check('empty: a file with no audio is discarded as at a normal stop, never transcribed',
      r.late.runs.length === 0 && r.state === 'failed' && !r.files.some((f) => /\.m4a$|pending|segment/.test(f)), r);
  }
  if (!R.silent.error) {
    const r = R.silent.relaunch;
    check('silent: a silent one is kept, said so, never transcribed, and not tried again',
      r.late.runs.length === 0 && r.state === 'failed' && r.notes.some((n) => /silent/.test(n)) && r.files.some((f) => f.endsWith('.m4a')) && !r.files.some((f) => /pending/.test(f)), r);
  }
  for (const sc of ['silent', 'hiss']) if (!R[sc].error) {
    const r = R[sc].relaunch;
    check(`${sc}: what was set aside is still known when the recorder has forgotten it, and why`,
      r.mark?.ranSec === 600 && r.recent?.noSound?.ranSec === 600 && r.recent.hasTranscript === false, r);
    check(`${sc}: Transcribe anyway gives it a transcript and uploads it`,
      r.byHand.runs.length === 1 && r.byHand.uploads === 1 && r.byHand.recent.hasTranscript === true, r.byHand);
  }
  if (!R.hiss.error) check('hiss: ten minutes of an empty room are not transcribed', R.hiss.relaunch.late.runs.length === 0 && R.hiss.relaunch.state === 'failed', R.hiss.relaunch);
  if (!R.quiet.error) {
    const r = R.quiet.relaunch;
    check('quiet: speech far from the microphone, averaging under the floor, is transcribed and uploaded, and nothing says silent',
      // Two runs: its transcript is read before it is summarized (test:invented-text).
      r.late.runs.length === 2 && r.uploads.length === 1 && r.mark === null && !r.notes.some((n) => /silent/.test(n)), r);
  }
  if (!R.stopped.error) {
    const { quit: q, relaunch: r } = R.stopped;
    check('stopped: a recording that ended before the quit is processed as always, and leaves nothing to do',
      q.marker === null && q.segment && q.segment.reason !== 'app-quit' && q.runs.length === 1 && r.late.waiting === 0 && r.late.runs.length === 1, { q, r });
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

// ── child: one process of yCal's main side ──────────────────────────────
async function child(ph, sc) {
  const HOME = process.env.HOME;
  // Never run against the real folders.
  if (!HOME || !path.basename(HOME).startsWith(`ycal-qr-${sc}-`) || process.env.CFFIXED_USER_HOME !== HOME) {
    console.error(`STOP: HOME not switched (${HOME})`);
    process.exit(2);
  }
  const esbuild = await import('esbuild');
  const USERDATA = path.join(HOME, 'userData'), REC = process.env.YCAL_RECORDING_DIR, YCAL = path.join(HOME, '.ycal');
  const STATE = path.join(YCAL, 'recordings'), RUNS = path.join(HOME, 'post-meet.runs');
  if (ph === 'quit') {
    for (const d of [USERDATA, REC, STATE, path.join(YCAL, 'bin')]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(USERDATA, 'device.json'), JSON.stringify({ cloudStorage: 'local' }));
    fs.writeFileSync(path.join(USERDATA, 'settings.json'), JSON.stringify({ ui: {
      autoRecordMeetings: true, recordingTrigger: 'activeMeet', recordingUploadAudio: false, calVisible: { 'acc-1|cal-1': true },
    } }));
    // `start` leaves a live pid and an audio file, as record-meet.sh does;
    // `stop` ends it, and notes whether the marker was there already.
    fs.writeFileSync(path.join(YCAL, 'record-meet.sh'), `#!/bin/sh
case "$1" in
  start)
    n=$(ls '${REC}' | grep -c 'm4a$')
    f='${REC}'/"2026-12-18_100$n"__weekly__"$2.m4a"
    head -c ${sc === 'empty' ? 500 : 40000} /dev/zero > "$f"
    nohup sleep 300 >/dev/null 2>&1 &
    echo $! > '${STATE}'/"$2.pid"
    echo "$f" > '${STATE}'/"$2.file"
    echo "$f" ;;
  stop)
    ls '${REC}' | grep -q 'post-pending' && touch '${HOME}/marker-at-stop'
    p=$(cat '${STATE}'/"$2.pid" 2>/dev/null); [ -n "$p" ] && kill "$p" 2>/dev/null
    unlink '${STATE}'/"$2.pid" ;;
esac
exit 0
`, { mode: 0o755 });
    fs.writeFileSync(path.join(YCAL, 'post-meet.sh'), `#!/bin/sh
base="\${1%.m4a}"
echo "$(basename "$base")" >> '${RUNS}'
echo '[00:01] Me: hello' > "$base.transcript.txt"
echo '## TL;DR' > "$base.summary.md"
echo "$base.summary.md"
`, { mode: 0o755 });
  }

  const stubDir = path.join(HOME, 'stub', ph);
  fs.mkdirSync(stubDir, { recursive: true });
  fs.writeFileSync(path.join(stubDir, 'electron.mjs'), `
const noop = () => {};
export const app = { getPath: () => ${JSON.stringify(USERDATA)}, getVersion: () => '0.0.0-test', isPackaged: false, on: noop, whenReady: () => Promise.resolve(), getName: () => 'yCal' };
export class Notification { constructor(o) { (globalThis.__notes ||= []).push(o?.title); } show() {} on() {} close() {} static isSupported() { return true; } }
export const powerSaveBlocker = { start: () => 1, stop: noop, isStarted: () => false };
export const powerMonitor = { on: noop, removeListener: noop, getSystemIdleState: () => 'active', getSystemIdleTime: () => 0 };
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
export async function probeMeetCodeOpen() { return false; }
export async function probeRoomTabs() { return null; }
export async function probeMeetWindowTitles() { return null; }
globalThis.__fireSignal = (s) => { current = { lastProbedAt: Date.now(), ...s }; for (const cb of subs) cb(current); };
`);
  const now = Date.now();
  fs.writeFileSync(path.join(stubDir, 'calendar.mjs'), `
const ev = {
  id: ${JSON.stringify(EVENT_ID)}, calendarId: 'cal-1', accountId: 'acc-1',
  start: ${JSON.stringify(new Date(now - 5 * 60_000).toISOString())}, end: ${JSON.stringify(new Date(now + 55 * 60_000).toISOString())},
  allDay: false, title: 'Weekly', location: null, description: null, color: '#000', colorId: null, htmlLink: null,
  status: 'confirmed', eventType: 'default', rsvp: 'accepted', meetUrl: 'https://meet.google.com/${ROOM}', attendees: [],
};
export function listAccountSummaries() { return [{ id: 'acc-1', email: 'me@example.test', name: 'Me', picture: null }]; }
export async function listAllCalendars() { return [{ id: 'cal-1', accountId: 'acc-1', summary: 'Me', selected: true, primary: true, color: '#000', accessRole: 'owner' }]; }
export async function listEvents() { return { events: [ev], failures: [] }; }
export function cachedEventSeries() { return null; }
export function findEventAccount() { return 'acc-1'; }
`);
  fs.writeFileSync(path.join(stubDir, 'mergeSyncDrive.mjs'), "export const syncDrive = { accountIds: () => [], list: async () => [], read: async () => '', put: async () => {}, remove: async () => {} };");   // no other Mac
  fs.writeFileSync(path.join(stubDir, 'meetingArchive.mjs'), `
export async function archivedFiles() { return []; } export async function archivedNow() { return null; } export async function filesIn() { return []; } export async function archiveOwner() { return null; } export async function keepCopies() {} export async function removeArchived() { return { driveDeleted: 0, changed: false }; }
export async function uploadMeetingArtifacts(i) { (globalThis.__uploads ||= []).push({ eventId: i.eventId, accountId: i.accountId, force: i.force === true }); return { uploaded: { transcript: 't', summary: 's' }, errors: {} }; }
export async function uploadMeetingNoteSidecar() { return null; }
export async function removeMeetingNoteSidecar() {}
export async function removeMeetingSummary() {}
export async function listMeetingArchive() { return null; }
export async function fetchMeetingArtifact() { throw new Error('none'); }
export async function listAllMeetingArchives() { return []; }
export async function deleteMeetingArchive() { return { driveDeleted: 0 }; }
export async function archiveWrittenSince() { return false; }
export async function otherMacsNote() { return null; }
export async function otherMacsMergedNote() { return null; }
export class NobodysNote extends Error {}
export const archivedTranscriptName = (id) => 'meet__' + id + '.transcript.txt';
export async function archiveStateAnywhere() { return { exists: false, origin: null, accountId: null }; }
`);
  const built = await esbuild.build({
    entryPoints: [path.join(ROOT, 'src/main/meetRecorder.ts')],
    bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent',
    alias: { '@shared': path.join(ROOT, 'src/shared'), electron: path.join(stubDir, 'electron.mjs') },
    plugins: [{ name: 'stubs', setup(b) {
      b.onResolve({ filter: /^\.\/(meetDetector|calendar|meetingArchive|mergeSyncDrive)$/ }, (a) => ({ path: path.join(stubDir, `${a.path.slice(2)}.mjs`) }));
    } }],
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  });
  const bundleFile = path.join(stubDir, 'meetRecorder.bundle.mjs');
  fs.writeFileSync(bundleFile, built.outputFiles[0].text);
  const MR = await import(bundleFile);
  if (os.homedir() !== HOME || MR.recordingsDir() !== REC) {
    console.error(`STOP: HOME not switched (homedir=${os.homedir()}, recordingsDir=${MR.recordingsDir()})`);
    process.exit(2);
  }
  const fakes = () => ['record-meet.sh', 'post-meet.sh'].map((f) => fs.readFileSync(path.join(YCAL, f), 'utf8')).join('');
  const kept = fakes();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Bounded waits: a broken build must turn into a FAIL, never a hang.
  const waitFor = async (cond, tries = 200) => { for (let i = 0; i < tries; i++) { if (cond()) return true; await sleep(30); } return cond(); };
  const row = () => MR.listRecordings().find((r) => r.eventId === EVENT_ID);
  const runs = () => { try { return fs.readFileSync(RUNS, 'utf8').split('\n').filter(Boolean); } catch { return []; } };
  const files = () => fs.readdirSync(REC).sort();
  const json = (suffix) => { const n = files().find((f) => f.endsWith(suffix)); return n ? JSON.parse(fs.readFileSync(path.join(REC, n), 'utf8')) : null; };
  const settled = () => waitFor(() => !MR.listRecordings().some((r) => r.state === 'processing' || r.state === 'uploading'));
  const recording = () => waitFor(() => row()?.state === 'recording' && !!row()?.audioFile);
  const signal = (on) => globalThis.__fireSignal(on
    ? { inMeet: true, title: `Meet - ${ROOM}`, source: 'chrome', roomCode: ROOM, micInCall: true, micHeldSince: Date.now() - 5_000 }
    : { inMeet: false, title: null, source: null, roomCode: null, micInCall: false, roomTab: null });
  const finish = (res) => {
    const fakesKept = fakes() === kept;   // ensureHelpersInstalled must not have replaced them
    fs.writeFileSync(path.join(HOME, `${ph}.result.json`), JSON.stringify(res));
    process.exit(fakesKept ? 0 : 3);
  };

  MR.startMeetRecorder({ isDestroyed: () => true, webContents: { send() {} } });

  if (ph === 'quit') {
    signal(true);
    const started = await recording();
    if (sc === 'stopped') { await MR.stopRecordingManual(EVENT_ID); await settled(); }
    MR.stopMeetRecorder();   // will-quit: nothing after this is awaited
    if (sc === 'hiss' || sc === 'quiet') {   // the same noise, with and without a voice far away
      const voice = sc === 'quiet' ? '+0.018*lt(mod(t,4),0.5)' : '';
      const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `aevalsrc='(2*random(0)-1)*(0.0039${voice})|0':s=48000:d=600`,
        '-c:a', 'aac', '-b:a', '192k', path.join(REC, files().find((n) => n.endsWith('.m4a')))], { encoding: 'utf8' });
      if (r.status !== 0) { console.error(`ffmpeg: ${r.stderr}`); process.exit(4); }
    }
    if (sc === 'silent' || sc === 'hiss' || sc === 'quiet') {   // ten minutes of it
      const f = path.join(REC, files().find((n) => n.endsWith('.post-pending.json')));
      const m = JSON.parse(fs.readFileSync(f, 'utf8'));
      fs.writeFileSync(f, JSON.stringify({ ...m, startedAt: m.stoppedAt - 600_000 }));
    }
    finish({ started, markerAtStop: fs.existsSync(path.join(HOME, 'marker-at-stop')), marker: json('.post-pending.json'), segment: json('.segment.json'), runs: runs(), files: files() });
  }

  // relaunch
  const look = async (at) => { const waiting = await MR.resumeQuitTakes(at); await settled(); return { waiting, runs: runs() }; };
  const over = now + 56 * 60_000;
  const res = {};
  if (sc === 'gone') res.early = await look(now);
  if (sc === 'again') {
    // The Meet is seen, its recording not started yet (the first moments after launch).
    signal(true);
    res.beforeStart = { waiting: await MR.resumeQuitTakes(over), runs: runs() };
    res.startedAgain = await recording() && files().filter((f) => f.endsWith('.m4a')).length === 2;
    res.during = { waiting: await MR.resumeQuitTakes(over), runs: runs() };
    await MR.stopRecordingManual(EVENT_ID);
    signal(false);
    await settled();
  }
  res.late = await look(over);
  const recent = () => MR.listRecentRecordings()[0] ?? null;
  Object.assign(res, { mark: json('.no-sound.json'), recent: recent() });
  const [state, uploads] = [row()?.state ?? null, [...(globalThis.__uploads ?? [])]];
  if (sc === 'silent' || sc === 'hiss') {
    const before = runs().length;
    await MR.reprocessRecording(EVENT_ID, recent().audioFile, 'Weekly', 'acc-1');
    await settled();
    res.byHand = { runs: runs().slice(before), uploads: (globalThis.__uploads ?? []).length - uploads.length, recent: recent() };
  }
  finish({ ...res, state, files: files(), uploads, notes: globalThis.__notes ?? [] });
}
