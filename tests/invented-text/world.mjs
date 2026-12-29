// A throwaway HOME with the REAL recorder in it, for tests/invented-text.
// `electron`, ./meetDetector, ./calendar, ./meetingArchive and
// ./mergeSyncDrive are stubbed; ~/.ycal/post-meet.sh is a fake that writes
// down what it was given. Nothing here touches the real userData, ~/.ycal,
// ~/Recordings, a browser or Google.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const EVENT = 'evt-weekly';
export const STEM = `2026-12-18_1000__Weekly__${EVENT}`;
const PREFIX = 'ycal-it-';

export const newHome = () => fs.mkdtempSync(path.join(os.tmpdir(), PREFIX));
export const homeEnv = (home) => ({ ...process.env, HOME: home, CFFIXED_USER_HOME: home, YCAL_RECORDING_DIR: path.join(home, 'Recordings') });

/** Ten minutes of a room, the voice in it loud, far away, or not there. */
export function audio(file, kind) {
  const [noise, voice] = { loud: [0.0039, 0.3], quiet: [0.0039, 0.018], hiss: [0.0039, 0] }[kind];
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `aevalsrc='(2*random(0)-1)*(${noise}+${voice}*lt(mod(t,4),0.5))|0':s=48000:d=600`,
    '-c:a', 'aac', '-b:a', '192k', file], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`ffmpeg: ${r.stderr}`);
}

/** The recorder of this process. HOME must be a throwaway one (newHome). */
export async function world() {
  const HOME = process.env.HOME;
  if (!HOME || !path.basename(HOME).startsWith(PREFIX) || process.env.CFFIXED_USER_HOME !== HOME) { console.error(`STOP: HOME not switched (${HOME})`); process.exit(2); }
  const USERDATA = path.join(HOME, 'userData'), REC = process.env.YCAL_RECORDING_DIR, YCAL = path.join(HOME, '.ycal'), stub = path.join(HOME, `stub-${process.pid}`);
  const RUNS = path.join(HOME, 'runs'), SAY = path.join(HOME, 'say.txt'), LOG = path.join(HOME, 'say.log'), MODE = path.join(HOME, 'say.json'), CTL = path.join(HOME, 'ctl'), UPLOADS = path.join(HOME, 'uploads');
  for (const d of [USERDATA, REC, stub, path.join(YCAL, 'recordings'), path.join(YCAL, 'bin')]) fs.mkdirSync(d, { recursive: true });
  if (!fs.existsSync(path.join(USERDATA, 'device.json'))) {
    fs.writeFileSync(path.join(USERDATA, 'device.json'), JSON.stringify({ cloudStorage: 'local' }));
    fs.writeFileSync(path.join(USERDATA, 'settings.json'), JSON.stringify({ ui: { recordingUploadAudio: false } }));
    // A word list, so that its files are part of what the script is given.
    fs.writeFileSync(path.join(USERDATA, 'glossary.json'), JSON.stringify({ version: 1, updatedAt: 1, entries: [{ id: 'g', canonical: 'Shawn', aliases: ['Sean'], category: 'person', addedAt: 1, source: 'manual' }] }));
    fs.writeFileSync(path.join(YCAL, 'record-meet.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    // One line per run: its arguments, every YCAL_ variable but the helpers'
    // paths, and checksums of the word list and extra context. Then what the real one does, in its order: transcript,
    // YCAL_TRANSCRIPT_ONLY, summary.
    fs.writeFileSync(path.join(YCAL, 'post-meet.sh'), `#!/bin/sh
base="\${1%.m4a}"; ctl="$(cat '${CTL}' 2>/dev/null)"
{ printf '%s' "$(basename "$1")|$2|$#|"; env | grep '^YCAL_' | grep -v '^YCAL_COREAUDIO_TAP=\\|^YCAL_VPIO_BIN=\\|^YCAL_RECORDER_FFMPEG=\\|^YCAL_RECORDING_DIR=' | sort | tr '\\n' ' '; for f in "$YCAL_TRANSCRIPT_FILTER" "$YCAL_WHISPER_PROMPT" "$YCAL_EXTRA_CONTEXT"; do [ -n "$f" ] && printf ' %s' "$(cksum < "$f")"; done; echo; } >> '${RUNS}'
if [ "$YCAL_SUMMARY_ONLY" != "1" ]; then
  [ "$ctl" = "fail-first" ] && { echo "whisper: no model" >&2; exit 2; }
  if [ -f '${SAY}' ]; then cat '${SAY}' > "$base.transcript.txt"; else echo '[00:01] Me: hello' > "$base.transcript.txt"; fi
  [ -f '${LOG}' ] && cat '${LOG}' > "$base.speakers.log"
  [ -f '${MODE}' ] && cat '${MODE}' > "$base.speakers.json"
  [ "$ctl" = "hang" ] && { touch '${HOME}/hanging'; exec sleep 60; }
  [ "$ctl" = "fail-late" ] && { echo "killed" >&2; exit 9; }
fi
[ "$YCAL_TRANSCRIPT_ONLY" = "1" ] && { echo "$base.transcript.txt"; exit 0; }
[ "$ctl" = "fail-summary" ] && { echo "claude: API Error 529 overloaded" >&2; exit 4; }
echo "## TL;DR" > "$base.summary.md"
echo "$base.summary.md"
`, { mode: 0o755 });
  }
  fs.writeFileSync(path.join(stub, 'electron.mjs'), `
const noop = () => {};
export const app = { getPath: () => ${JSON.stringify(USERDATA)}, getVersion: () => '0.0.0-test', isPackaged: false, on: noop, whenReady: () => Promise.resolve(), getName: () => 'yCal' };
export class Notification { constructor(o) { (globalThis.__notes ||= []).push(o?.title); } show() {} on() {} close() {} static isSupported() { return true; } }
export const powerSaveBlocker = { start: () => 1, stop: noop, isStarted: () => false };
export const powerMonitor = { on: noop, once: noop, removeListener: noop, getSystemIdleState: () => 'active', getSystemIdleTime: () => 0 };
export const shell = { openPath: async () => '', openExternal: async () => {} };
export class BrowserWindow { static getAllWindows() { return []; } }
export const safeStorage = { isEncryptionAvailable: () => false, encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() };
export const ipcMain = { handle: noop, on: noop };
export const dialog = {}; export const globalShortcut = { register: noop }; export const protocol = {};
export default { app, Notification, powerSaveBlocker, powerMonitor, shell, BrowserWindow, safeStorage, ipcMain };
`);
  fs.writeFileSync(path.join(stub, 'meetDetector.mjs'), `
import { meetCodeOf } from ${JSON.stringify(path.join(ROOT, 'src/shared/roomMode.ts'))};
export const getMeetSignal = () => ({ inMeet: false, title: null, source: null, lastProbedAt: 0 });
export const onMeetChange = () => () => {}; export const startMeetDetector = () => {}; export const stopMeetDetector = () => {};
export const diagnoseDetection = async () => ({}); export const extractMeetCode = (u) => meetCodeOf(u);
export const probeMeetCodeOpen = async () => false; export const probeRoomTabs = async () => null; export const probeMeetWindowTitles = async () => null;
`);
  fs.writeFileSync(path.join(stub, 'calendar.mjs'), `
export const listAccountSummaries = () => [{ id: 'acc-1', email: 'me@example.test', name: 'Me', picture: null }];
export const listAllCalendars = async () => []; export const listEvents = async () => ({ events: [], failures: [] });
export const cachedEventSeries = () => null; export const findEventAccount = async () => 'acc-1';
`);
  fs.writeFileSync(path.join(stub, 'mergeSyncDrive.mjs'), "export const syncDrive = { accountIds: () => [], list: async () => [], read: async () => '', put: async () => {}, remove: async () => {} };");
  // Uploads go to a file: they are counted over every process of a scenario.
  fs.writeFileSync(path.join(stub, 'meetingArchive.mjs'), `
import * as fs from 'node:fs';
export async function archivedFiles() { return []; } export async function archivedNow() { return null; } export async function filesIn() { return []; } export async function archiveOwner() { return null; } export async function keepCopies() {} export async function removeArchived() { return { driveDeleted: 0, changed: false }; }
export async function uploadMeetingArtifacts(i) { fs.appendFileSync(${JSON.stringify(UPLOADS)}, JSON.stringify({ eventId: i.eventId, accountId: i.accountId, force: i.force === true, transcript: !!i.transcriptFile, summary: !!i.summaryFile }) + '\\n'); return { uploaded: { ...(i.transcriptFile ? { transcript: 't' } : {}), ...(i.summaryFile ? { summary: 's' } : {}) }, errors: {} }; }
export async function uploadMeetingNoteSidecar() { return null; } export async function removeMeetingNoteSidecar() {} export async function removeMeetingSummary() {}
export async function listMeetingArchive() { return null; } export async function fetchMeetingArtifact() { throw new Error('none'); }
export async function listAllMeetingArchives() { return []; } export async function deleteMeetingArchive() { return { driveDeleted: 0 }; }
export async function archiveWrittenSince() { return false; } export async function otherMacsNote() { return null; } export async function otherMacsMergedNote() { return null; }
export class NobodysNote extends Error {}
export const archivedTranscriptName = (id) => 'meet__' + id + '.transcript.txt';
export async function archiveStateAnywhere() { return { exists: false, origin: null, accountId: null }; }
`);
  const built = await esbuild.build({
    entryPoints: [path.join(ROOT, 'src/main/meetRecorder.ts')], bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent',
    alias: { '@shared': path.join(ROOT, 'src/shared'), electron: path.join(stub, 'electron.mjs') },
    plugins: [{ name: 'stubs', setup(b) { b.onResolve({ filter: /^\.\/(meetDetector|calendar|meetingArchive|mergeSyncDrive)$/ }, (a) => ({ path: path.join(stub, `${a.path.slice(2)}.mjs`) })); } }],
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  });
  const file = path.join(stub, 'recorder.mjs');
  fs.writeFileSync(file, built.outputFiles[0].text);
  const MR = await import(file);
  if (os.homedir() !== HOME || MR.recordingsDir() !== REC) { console.error('STOP: HOME not switched'); process.exit(2); }
  const base = path.join(REC, STEM), m4a = `${base}.m4a`;
  const text = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Bounded: a broken build must turn into a FAIL, never a hang.
  const until = async (cond, ms = 25_000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (cond()) return true; await sleep(40); } return cond(); };
  const settled = async () => { await sleep(60); return until(() => !MR.listRecordings().some((r) => r.state === 'processing' || r.state === 'uploading')); };
  const now = Date.now();
  return {
    MR, HOME, base, m4a, text, until, settled, now,
    say: (t) => fs.writeFileSync(SAY, t), sayLog: (t) => fs.writeFileSync(LOG, t), sayMode: (m) => fs.writeFileSync(MODE, JSON.stringify(m)), ctl: (c) => fs.writeFileSync(CTL, c),
    put: (ext, body) => fs.writeFileSync(`${base}.${ext}`, body),
    log: () => text(path.join(HOME, 'Library/Logs/yCal/recorder.log')),
    /** A recording yCal quit in the middle of: the way into the checks of a normal stop. */
    stopped: () => fs.writeFileSync(`${base}.post-pending.json`, JSON.stringify({ eventId: EVENT, title: 'Weekly', accountId: 'acc-1', summaryOnly: false, explicit: false, quit: true, startedAt: now - 600_000, endsAt: now - 1000, stoppedAt: now, manual: false })),
    row: () => MR.listRecordings().find((r) => r.eventId === EVENT) ?? null,
    seen: () => ({
      runs: text(RUNS).split('\n').filter(Boolean).map((l) => l.replaceAll(HOME, '~').replace(/glossary-runtime\/[\d-]+/g, 'glossary-runtime/N').trim()),
      uploads: text(UPLOADS).split('\n').filter(Boolean).map((l) => JSON.parse(l)),
      files: fs.readdirSync(REC).map((f) => f.replace(STEM, '')).sort(),
      state: MR.listRecordings().find((r) => r.eventId === EVENT)?.state ?? null,
      notes: globalThis.__notes ?? [],
    }),
  };
}
