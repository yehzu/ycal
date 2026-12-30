// The REAL recorder in a throwaway HOME (run by rest.mjs, one process per
// scenario). `electron`, the detector, the calendar and the archive are
// stubbed; the health monitor's 15 s timer is turned by hand, with the clock.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MIC_ONLY = 'yCal · recording the microphone only';
const STOPPED = 'yCal · recording stopped';
const NO_MIC = 'yCal · your microphone is not being recorded';

export const SCENARIOS = {
  lost: { expect: (r) => [
    ['20 s without system audio: the status says since when, the recording goes on', r.whileLocked, { state: 'recording', since: true, bar: '⚠ mic only · Weekly' }],
    ['the screen locked, then no display: nobody is told yet', r.toldLocked, []],
    ['back at the Mac and still missing: told once, with sound', r.toldUnlocked, [{ title: MIC_ONLY, silent: false }]],
    ['it is back: the menu bar is the ordinary one', r.afterBack, { state: 'recording', since: false, bar: '● Weekly' }],
    ['lost a second time: not told again', r.toldAgain, 1],
    ['-53 dB with a gap: transcribed', r.end, 'done'],
    ['the pipeline gets both stretches', r.marks?.map((l) => l.replace(/^\d+\t\[gap [\d:]+–[\d:]+\]/, '')), [' system audio missing, mic only', ' system audio missing, mic only']],
    ['nothing temporary is left, the gaps are kept beside the audio', r.left, ['system-audio.json']],
    ['Reprocess marks the new transcript again', r.marksAgain, r.marks],
  ] },
  quiet: { expect: (r) => [
    ['"Switch microphones" never touched: the recorder is not asked for it', r.feeder, 'unset'],
    ['-53 dB and nothing missing: not transcribed, as before', [r.end, r.marks, r.left], ['failed', null, []]],
    ['the display is kept on while recording, and let go with the recording', [r.blocker, r.held], [['prevent-display-sleep'], 0]],
  ] },
  micLost: { expect: (r) => [
    ['"Switch microphones" on: the recorder is asked for it', r.feeder, '1'],
    ['a switch of 5 s: nothing in the status, nobody told', r.short, [{ state: 'recording', since: false, mic: false, bar: '● Weekly' }, []]],
    ['no microphone behind a locked screen: in the status, not told yet', r.locked, [{ state: 'recording', since: false, mic: true, bar: '⚠ no mic · Weekly' }, []]],
    ['unlocked: told once, with sound', r.unlocked, [{ title: NO_MIC, silent: false }]],
    ['a microphone is back: the menu bar is the ordinary one', r.back, { state: 'recording', since: false, mic: false, bar: '● Weekly' }],
    ['lost a second time: told again', r.again, 2],
    ['transcribed, with both stretches marked and the switch left out', [r.end, r.marks?.map((l) => l.replace(/^\d+\t\[gap [\d:]+–[\d:]+\]/, ''))], ['done', [' microphone missing, system audio only', ' microphone missing, system audio only']]],
    ['kept beside the audio', r.left, ['system-audio.json']],
  ] },
  stopStarting: { expect: (r) => [
    ['stopped while the recorder was still trying microphones: what there is gets transcribed', r.end, 'done'],
    ['…it is not called a failed start, and the display is let go once', [r.failed, r.held], [[], 0]],
  ] },
  longMicLoss: { expect: (r) => [['an hour without a microphone, the others silent: it still records', [r.state, r.why], ['recording', []]]] },
  noise: { expect: (r) => [['-65 dB with a gap: still not transcribed', [r.end, r.marks], ['failed', null]]] },
  display: { expect: (r) => [['recorderKeepDisplayOn off: the display is left alone', r.blocker, ['prevent-app-suspension']]] },
  exited: { expect: (r) => [
    ['ffmpeg died behind a locked screen: nobody is told yet', r.toldLocked, []],
    ['unlocked: told once, with sound', r.toldUnlocked, [{ title: STOPPED, silent: false }]],
    ['the menu bar says it stopped', r.bar, '✗ Rec stopped · Weekly'],
    ['…an hour-long recording too, once its notes are done, for half an hour', [r.barLater, r.barGone], ['✗ Rec stopped · Weekly', null]],
  ] },
  longLoss: { expect: (r) => [
    ['an hour without system audio, the mic at -53 dB: past the meeting\'s end it still records', [r.state, r.why, r.looks > 62, r.state === 'recording' ? '' : r.log], ['recording', [], true, '']],
  ] },
  longQuiet: { expect: (r) => [['the same with system audio there and silent: ends as before', r.why, ['silence-timeout']]] },
  relaunch: { expect: (r) => [
    ['a relaunch adopts the recording: the display kept on, the menu bar right', [r.blocker, r.look], [['prevent-display-sleep'], { state: 'recording', since: true, bar: '⚠ mic only · Weekly' }]],
    ['told before the relaunch: not told again', r.told, []],
    ['its ffmpeg dies: noticed, and the display let go', [r.after, r.held], [[STOPPED], 0]],
  ] },
};

export async function child(sc) {
  const HOME = process.env.HOME, REC = process.env.YCAL_RECORDING_DIR;
  if (!path.basename(HOME).startsWith(`ycal-sa-${sc}-`) || os.homedir() !== HOME) { console.error(`STOP: HOME not switched (${HOME})`); process.exit(2); }
  const USERDATA = path.join(HOME, 'userData'), STATE = path.join(HOME, '.ycal/recordings'), BIN = path.join(HOME, 'bin'), STUB = path.join(HOME, 'stub');
  for (const d of [USERDATA, REC, STATE, path.join(HOME, '.ycal/bin'), BIN, STUB]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(USERDATA, 'device.json'), JSON.stringify({ cloudStorage: 'local', ...(['micLost', 'stopStarting'].includes(sc) ? { micSwitch: true } : {}) }));
  fs.writeFileSync(path.join(USERDATA, 'settings.json'), JSON.stringify({ ui: {
    autoRecordMeetings: sc.startsWith('long'), recordingTrigger: 'activeMeet', recordingUploadAudio: false, ...(sc === 'display' ? { recorderKeepDisplayOn: { enabled: false } } : {}),
  } }));
  const PID = path.join(HOME, 'capture.pid'), MARKS = path.join(HOME, 'marks.txt');
  const exe = (f, b) => fs.writeFileSync(f, b, { mode: 0o755 });
  exe(path.join(HOME, '.ycal/record-meet.sh'), `#!/bin/sh
case "$1" in
  start)
    f='${REC}'/"2026-12-23_1104__Weekly__$2.m4a"
    head -c 3000000 /dev/zero > "$f"
    echo "\${YCAL_MIC_FEEDER-unset}" > '${HOME}/feeder'
    ${sc === 'stopStarting' ? `echo "$f" > '${HOME}/file'; echo $$ > '${PID}'; exec sleep 30` : ''}
    nohup sleep 100 >/dev/null 2>&1 &
    echo $! > '${PID}'; cp '${PID}' '${STATE}'/"$2.pid"; echo "$f" > '${STATE}'/"$2.file"; echo "$f" ;;
  stop) kill "$(cat '${PID}')" 2>/dev/null; unlink '${STATE}'/"$2.pid"; ${sc === 'stopStarting' ? `cat '${HOME}/file'` : ''} ;;
esac
exit 0
`);
  exe(path.join(HOME, '.ycal/post-meet.sh'), `#!/bin/sh
base="\${1%.m4a}"
[ -n "$YCAL_SYSTEM_AUDIO_GAPS" ] && cp "$YCAL_SYSTEM_AUDIO_GAPS" '${MARKS}'
echo '[00:01] Me: hello' > "$base.transcript.txt"; echo '## TL;DR' > "$base.summary.md"; echo "$base.summary.md"
`);
  const db = sc === 'noise' ? -65 : ['micLost', 'stopStarting'].includes(sc) ? -30 : -53;
  exe(path.join(BIN, 'ffmpeg'), `#!/bin/sh
echo '[Parsed_volumedetect_1 @ 0x1] mean_volume: ${db}.0 dB' >&2
echo '[Parsed_volumedetect_2 @ 0x2] mean_volume: ${db}.0 dB' >&2
`);
  const stub = (n, t) => { const f = path.join(STUB, `${n}.mjs`); fs.writeFileSync(f, t); return f; };
  const g = globalThis; g.__notes = []; g.__idle = 'active'; g.__power = {}; g.__blocker = [];
  const electron = stub('electron', `
const noop = () => {}; const g = globalThis;
export const app = { getPath: () => ${JSON.stringify(USERDATA)}, getVersion: () => '0.0.0-test', isPackaged: false, on: noop, whenReady: () => Promise.resolve(), getName: () => 'yCal' };
export class Notification { constructor(o) { this.o = o; } show() { g.__notes.push({ title: this.o.title, silent: this.o.silent }); } on() {} close() {} static isSupported() { return true; } }
export const powerSaveBlocker = { start: (t) => { g.__blocker.push(t); g.__held = (g.__held ?? 0) + 1; return 1; }, stop: () => { g.__held--; }, isStarted: () => false };
export const powerMonitor = { on: noop, once: (e, f) => { (g.__power[e] ||= []).push(f); }, removeListener: noop, getSystemIdleState: () => g.__idle, getSystemIdleTime: () => 0 };
export const shell = { openPath: async () => '', openExternal: async () => {} };
export class BrowserWindow { static getAllWindows() { return []; } }
export const safeStorage = { isEncryptionAvailable: () => false, encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() };
export const ipcMain = { handle: noop, on: noop };
export const dialog = {}; export const globalShortcut = { register: noop }; export const protocol = {};
export default { app, Notification, powerSaveBlocker, powerMonitor, shell, BrowserWindow, safeStorage, ipcMain };
`);
  const stubs = {
    './meetDetector': stub('meetDetector', `
export function getMeetSignal() { return { inMeet: false, title: null, source: null, lastProbedAt: 0 }; }
export function onMeetChange() { return () => {}; } export function startMeetDetector() {} export function stopMeetDetector() {}
export async function diagnoseDetection() { return {}; } export function extractMeetCode() { return null; }
export async function probeMeetCodeOpen() { return false; } export async function probeRoomTabs() { return null; } export async function probeMeetWindowTitles() { return null; }
`),
    './calendar': stub('calendar', `
export function listAccountSummaries() { return [{ id: 'acc-1', email: 'me@example.test', name: 'Me', picture: null }]; }
export async function listAllCalendars() { return []; } export async function listEvents() { return { events: [], failures: [] }; }
export function cachedEventSeries() { return null; } export function findEventAccount() { return 'acc-1'; }
`),
    './mergeSyncDrive': stub('mergeSyncDrive', "export const syncDrive = { accountIds: () => [], list: async () => [], read: async () => '', put: async () => {}, remove: async () => {} };"),
    './meetingArchive': stub('meetingArchive', `
export async function archivedFiles() { return []; } export async function archivedNow() { return null; } export async function filesIn() { return []; } export async function archiveOwner() { return null; } export async function keepCopies() {} export async function removeArchived() { return { driveDeleted: 0, changed: false }; }
export async function uploadMeetingArtifacts() { return { uploaded: { transcript: 't', summary: 's' }, errors: {} }; }
export async function uploadMeetingNoteSidecar() { return null; } export async function removeMeetingNoteSidecar() {} export async function removeMeetingSummary() {}
export async function listMeetingArchive() { return null; } export async function fetchMeetingArtifact() { throw new Error('none'); }
export async function listAllMeetingArchives() { return []; } export async function deleteMeetingArchive() { return { driveDeleted: 0 }; }
export async function archiveWrittenSince() { return false; } export async function otherMacsNote() { return null; } export async function otherMacsMergedNote() { return null; }
export class NobodysNote extends Error {} export const archivedTranscriptName = (id) => id;
export async function archiveStateAnywhere() { return { exists: false, origin: null, accountId: null }; }
`),
  };
  const esbuild = await import('esbuild');
  const banner = { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" };
  const built = await esbuild.build({
    stdin: { contents: "export * from './src/main/meetRecorder.ts'; export { menuBarRecording } from './src/shared/systemAudioGap.ts';", resolveDir: ROOT, loader: 'ts' },
    bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent', banner,
    alias: { '@shared': path.join(ROOT, 'src/shared'), electron },
    plugins: [{ name: 'stubs', setup(b) { b.onResolve({ filter: /^\.\/(meetDetector|calendar|meetingArchive|mergeSyncDrive)$/ }, (a) => ({ path: stubs[a.path] })); } }],
  });
  const bundle = path.join(STUB, 'bundle.mjs');
  fs.writeFileSync(bundle, built.outputFiles[0].text.replaceAll('/opt/homebrew/bin', BIN).replaceAll('/usr/local/bin', BIN));

  const clock = Date.now; let ahead = 0; Date.now = () => clock() + ahead;
  const real = globalThis.setInterval; const beats = new Set();
  globalThis.setInterval = (fn, ms, ...a) => { if (ms !== 15_000) return real(fn, ms, ...a); beats.add(fn); return { unref() {}, fn }; };
  const clear = globalThis.clearInterval; globalThis.clearInterval = (t) => { if (t?.fn) beats.delete(t.fn); else clear(t); };
  const beat = (n = 1) => { for (let i = 0; i < n; i++) { ahead += 15_000; for (const f of [...beats]) f(); } };

  const MR = await import(bundle);
  if (MR.recordingsDir() !== REC) { console.error('STOP: recordings folder not switched'); process.exit(2); }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (c) => { for (let i = 0; i < 400 && !c(); i++) await sleep(25); return !!c(); };
  const ID = sc.startsWith('long') ? 'meet-2026-12-23T11-04-00-000Z' : 'evt-weekly';
  const row = () => MR.listRecordings().find((x) => x.eventId === ID);
  const now0 = Date.now();
  if (sc === 'relaunch') {
    const f = path.join(REC, `2026-12-23_1104__Weekly__${ID}.m4a`);
    fs.writeFileSync(f, Buffer.alloc(3_000_000));
    const { spawn } = await import('node:child_process');
    const cap = spawn('sleep', ['100'], { stdio: 'ignore' });
    fs.writeFileSync(PID, String(cap.pid)); fs.writeFileSync(path.join(STATE, `${ID}.pid`), String(cap.pid));
    fs.writeFileSync(path.join(STATE, `${ID}.file`), f);
    fs.writeFileSync(path.join(STATE, `${ID}.meta.json`), JSON.stringify({ title: 'Weekly', startedAt: now0 - 600_000, endsAt: now0 + 3_600_000, manual: true }));
    fs.writeFileSync(path.join(STATE, `${ID}.system-audio.log`), `lost ${Math.floor(now0 / 1000) - 300}\ntold\n`);
    MR.startMeetRecorder({ isDestroyed: () => true, webContents: { send() {} } });
    await until(() => row());
  } else if (sc.startsWith('long')) {
    // Not manual (those are never stopped by silence): the calendar's own start.
    const f = path.join(REC, `2026-12-23_1104__Weekly__${ID}.m4a`);
    fs.writeFileSync(f, Buffer.alloc(3_000_000));
    const { spawn } = await import('node:child_process');
    const cap = spawn('sleep', ['100'], { stdio: 'ignore' });
    fs.writeFileSync(PID, String(cap.pid)); fs.writeFileSync(path.join(STATE, `${ID}.pid`), String(cap.pid));
    fs.writeFileSync(path.join(STATE, `${ID}.file`), f);
    // An ad-hoc Meet: silence may end it at any time.
    fs.writeFileSync(path.join(STATE, `${ID}.meta.json`), JSON.stringify({ title: 'Weekly', startedAt: now0 - 600_000, endsAt: now0 + 8 * 3_600_000 }));
    MR.startMeetRecorder({ isDestroyed: () => true, webContents: { send() {} } });
    await until(() => row());
  } else void MR.startRecordingManual({ id: ID, calendarId: 'cal-1', accountId: 'acc-1', title: 'Weekly', start: new Date(now0 - 60_000).toISOString(), end: new Date(now0 + 3_600_000).toISOString(),
    allDay: false, location: null, description: null, color: '#000', colorId: null, htmlLink: null, status: 'confirmed', eventType: 'default', rsvp: 'accepted', meetUrl: null, attendees: [] });
  if (sc === 'stopStarting') await until(() => fs.existsSync(PID) && fs.statSync(PID).size > 0);
  else await until(() => row()?.audioFile);
  const sys = path.join(STATE, `${ID}.system-audio.log`), tap = path.join(STATE, `${ID}.tap.log`);
  const secs = (ms) => Math.floor(ms / 1000);
  const micGap = path.join(STATE, `${ID}.mic-gap.log`);
  const told = () => g.__notes.filter((n) => [MIC_ONLY, STOPPED, NO_MIC].includes(n.title));
  const bar = () => { const b = MR.menuBarRecording(MR.listRecordings(), 0, Date.now()); return b && `${b.mark} ${b.title}`; };
  const look = () => ({ state: row().state, since: row().systemAudioLostSince !== undefined, bar: bar() });
  const out = { blocker: g.__blocker };
  try { out.feeder = fs.readFileSync(path.join(HOME, 'feeder'), 'utf8').trim(); } catch { /* adopted, not started */ }
  const finish = async () => {
    ahead += 120_000;
    await MR.stopRecordingManual(ID);
    await until(() => ['done', 'failed'].includes(row()?.state));
    out.end = row()?.state; out.held = g.__held;
    out.marks = fs.existsSync(MARKS) ? fs.readFileSync(MARKS, 'utf8').trim().split('\n') : null;
    out.left = fs.readdirSync(REC).filter((f) => f.includes('system-audio')).map((f) => f.split('evt-weekly.')[1]);
  };
  let from = Date.now();
  const lose = () => { from = Date.now(); fs.appendFileSync(sys, `lost ${secs(from)}\n`); };
  const regain = () => fs.appendFileSync(sys, `gap ${secs(from)} ${secs(Date.now())}\n`);
  if (sc === 'lost') {
    g.__idle = 'locked'; fs.writeFileSync(tap, 'coreaudio-tap: no display available\n');
    lose(); beat(4);
    out.whileLocked = look();
    g.__idle = 'active'; beat(2);           // unlocked, the display not there yet
    out.toldLocked = told();
    fs.writeFileSync(tap, 'coreaudio-tap: startCapture failed: timed out after 8s\n'); beat(5);
    out.toldUnlocked = told();
    regain(); beat(1); out.afterBack = look();
    beat(4); lose(); beat(5); out.toldAgain = told().length;
    await finish();
    fs.unlinkSync(MARKS);
    await MR.reprocessRecording(ID, row().audioFile, 'Weekly', 'acc-1');
    out.marksAgain = fs.existsSync(MARKS) ? fs.readFileSync(MARKS, 'utf8').trim().split('\n') : null;
  } else if (sc === 'micLost') {
    const micLook = () => ({ state: row().state, since: row().systemAudioLostSince !== undefined, mic: row().micLostSince !== undefined, bar: bar() });
    const loseMic = () => { from = Date.now(); fs.appendFileSync(micGap, `lost ${secs(from)}\n`); };
    const regainMic = (after) => fs.appendFileSync(micGap, `gap ${secs(from)} ${secs(from + after)}\n`);
    loseMic(); regainMic(5000); beat(2);
    out.short = [micLook(), told()];
    g.__idle = 'locked'; loseMic(); beat(3); out.locked = [micLook(), told()];
    g.__idle = 'active'; beat(4); out.unlocked = told();
    regainMic(Date.now() - from); beat(1); out.back = micLook();
    beat(2); loseMic(); beat(3); out.again = told().length;
    await finish();
  } else if (sc === 'relaunch') {
    beat(6); out.look = look(); out.told = told();
    process.kill(+fs.readFileSync(PID, 'utf8')); await sleep(200);
    beat(12); await until(() => row()?.state !== 'recording');
    out.after = told().map((n) => n.title); out.held = g.__held;
  } else if (sc.startsWith('long')) {
    if (sc === 'longLoss') lose();
    if (sc === 'longMicLoss') fs.appendFileSync(micGap, `lost ${secs(Date.now())}\n`);
    // One look at the levels a minute; each is waited for, however busy this Mac is.
    const looks = () => (fs.readFileSync(path.join(HOME, 'Library/Logs/yCal/recorder.log'), 'utf8').match(/ levels\([^)]+\) micDb/g) ?? []).length;
    for (let i = 0; i < 70 && row()?.state === 'recording'; i++) { const n = i === 0 ? 0 : looks(); beat(4); if (i > 0 && sc !== 'longMicLoss') await until(() => looks() > n || row()?.state !== 'recording'); else await sleep(200); }
    out.looks = looks();
    out.state = row()?.state;
    out.why = (fs.readFileSync(path.join(HOME, 'Library/Logs/yCal/recorder.log'), 'utf8').match(/stopRecording\([^,]+, reason=[\w-]+/g) ?? []).map((l) => l.split('=')[1]);
    out.log = fs.readFileSync(path.join(HOME, 'Library/Logs/yCal/recorder.log'), 'utf8').split('\n').filter((l) => /levels|stop/.test(l)).slice(-6);
  } else if (sc === 'noise') { lose(); beat(4); await finish(); }
  else if (sc === 'stopStarting') { await finish(); out.failed = g.__notes.map((n) => n.title).filter((t) => /fail|missing/.test(t)); }
  else if (sc === 'quiet') { beat(2); await finish(); }
  else if (sc === 'exited') {
    g.__idle = 'locked';
    process.kill(+fs.readFileSync(PID, 'utf8')); await sleep(200);
    beat(12); await until(() => row()?.state !== 'recording');
    out.toldLocked = told();
    g.__idle = 'active'; for (const f of g.__power['unlock-screen'] ?? []) f();
    out.toldUnlocked = told(); out.bar = bar();
    await until(() => ['done', 'failed'].includes(row()?.state));
    row().startedAt -= 3_600_000;
    MR.startMeetRecorder({ isDestroyed: () => true, webContents: { send() {} } });   // its tick prunes
    await sleep(2_600); out.barLater = bar();
    ahead += 31 * 60_000; out.barGone = bar();
  }
  fs.writeFileSync(path.join(HOME, 'result.json'), JSON.stringify(out));
  process.exit(0);
}
