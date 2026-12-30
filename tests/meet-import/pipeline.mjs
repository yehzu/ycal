// Notes from Meet recordings END TO END through the REAL recorder — the half
// of `npm run test:meet-import` that check.mjs cannot show with fakes: that a
// downloaded recording really becomes a take the recorder processes the way
// the feature promises. Runs the real orchestration (src/main/meetImport.ts),
// the real ffmpeg command, and the real src/main/meetRecorder.ts
// (processMeetImport → postProcess → uploadArtifacts) in a throwaway HOME:
//   • `electron` → a stub (userData in the temp dir);
//   • ./meetingArchive → a stub that records every upload and answers the
//     "is there a note already?" question as told (no Google);
//   • ~/.ycal/post-meet.sh → a fake that records its environment and writes
//     a transcript, summary and note;
//   • Drive → a fake claim store and a "download" that copies a video
//     generated here with ffmpeg.
// Skipped (exit 0) without ffmpeg on PATH. Never touches the real folders.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
if (spawnSync('ffmpeg', ['-version']).status !== 0) { console.log('skip ffmpeg not on PATH'); process.exit(0); }

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-mi-home-'));
const USERDATA = path.join(HOME, 'userData');
const REC = path.join(HOME, 'Recordings');
const YCAL = path.join(HOME, '.ycal');
const WORK = path.join(YCAL, 'meet-import');
for (const d of [USERDATA, REC, path.join(YCAL, 'recordings'), path.join(YCAL, 'bin')]) fs.mkdirSync(d, { recursive: true });
process.env.HOME = HOME;
process.env.CFFIXED_USER_HOME = HOME;
process.env.YCAL_RECORDING_DIR = REC;
fs.writeFileSync(path.join(USERDATA, 'device.json'), JSON.stringify({ cloudStorage: 'local' }));
// Audio upload ON for recordings: the import must still upload none.
fs.writeFileSync(path.join(USERDATA, 'settings.json'), JSON.stringify({ ui: { recordingUploadAudio: true } }));

const RUNS = path.join(HOME, 'post-meet.runs');
fs.writeFileSync(path.join(YCAL, 'post-meet.sh'), `#!/bin/sh
audio="$1"; base="\${audio%.m4a}"
ch=$(ffprobe -v error -select_streams a:0 -show_entries stream=channels -of csv=p=0 "$audio")
echo "$(basename "$base") mode=\${YCAL_SPEAKER_MODE:-auto} channels=$ch ctx=\${YCAL_EXTRA_CONTEXT:+yes}" >> '${RUNS}'
printf '[00:01] SPK1: hello\\n' > "$base.transcript.txt"
printf '## TL;DR\\nok\\n' > "$base.summary.md"
printf '{"summary":["ok"]}' > "$base.note.json"
echo "$base.summary.md"
`, { mode: 0o755 });
fs.writeFileSync(path.join(YCAL, 'record-meet.sh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-mi-stub-'));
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
fs.writeFileSync(path.join(stubDir, 'mergeSyncDrive.mjs'), "export const syncDrive = { accountIds: () => [], list: async () => [], read: async () => '', put: async () => {}, remove: async () => {} };");   // no other Mac
fs.writeFileSync(path.join(stubDir, 'meetingArchive.mjs'), `
const uploads = (globalThis.__miUploads ||= []);
export async function archivedFiles() { return []; } export async function archivedNow() { return null; } export async function filesIn() { return []; } export async function archiveOwner() { return null; } export async function keepCopies() {} export async function removeArchived() { return { driveDeleted: 0, changed: false }; }
export async function uploadMeetingArtifacts(i) {
  uploads.push({ eventId: i.eventId, accountId: i.accountId, uploadAudio: i.uploadAudio, origin: i.origin ?? null,
    transcript: !!i.transcriptFile, summary: !!i.summaryFile });
  return { uploaded: { transcript: 'id-t', summary: 'id-s' }, errors: {} };
}
export async function archiveWrittenSince() { return false; }
export async function otherMacsNote() { return null; }
export async function otherMacsMergedNote() { return null; }
export class NobodysNote extends Error {}
export const archivedTranscriptName = (id) => 'meet__' + id + '.transcript.txt';
export async function archiveStateAnywhere() { return globalThis.__miArchive ?? { exists: false, origin: null, accountId: null }; }
export async function uploadMeetingNoteSidecar() { return null; }
export async function listMeetingArchive() { return null; }
export async function removeMeetingNoteSidecar() {}
export async function removeMeetingSummary() {}
export async function fetchMeetingArtifact() { throw new Error("none"); }
export async function listAllMeetingArchives() { return []; }
export async function deleteMeetingArchive() { return { ok: true }; }
`);
const built = await esbuild.build({
  entryPoints: [path.join(ROOT, 'src/main/meetRecorder.ts')],
  bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent',
  alias: { '@shared': path.join(ROOT, 'src/shared'), electron: path.join(stubDir, 'electron.mjs') },
  plugins: [{ name: 'stubs', setup(b) { b.onResolve({ filter: /^\.\/(meetingArchive|mergeSyncDrive)$/ }, (x) => ({ path: path.join(stubDir, `${x.path.slice(2)}.mjs`) })); } }],
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});
const bundleFile = path.join(stubDir, 'meetRecorder.bundle.mjs');
fs.writeFileSync(bundleFile, built.outputFiles[0].text);
const MR = await import(bundleFile);
const load = async (entry) => import('data:text/javascript;base64,' + Buffer.from((await esbuild.build({
  entryPoints: [path.join(ROOT, entry)], bundle: true, format: 'esm', platform: 'node', write: false,
  alias: { '@shared': path.join(ROOT, 'src/shared') },
})).outputFiles[0].text).toString('base64'));
const C = await load('src/main/meetImport.ts');
const R = await load('src/shared/meetImport.ts');

if (os.homedir() !== HOME || MR.recordingsDir() !== REC) {
  console.error(`STOP: HOME not switched (homedir=${os.homedir()}, recordingsDir=${MR.recordingsDir()})`);
  process.exit(2);
}

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`ok       ${name}`); } else { fail++; console.error(`FAIL     ${name}${detail ? `\n  ${detail}` : ''}`); }
};
const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };

// A 6-second "Meet recording": stereo speech-ish tone + video.
const VIDEO = path.join(HOME, 'recording.mp4');
spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
  '-f', 'lavfi', '-i', 'color=c=black:s=160x120:d=6', '-map', '1:v', '-map', '0:a', '-c:v', 'libx264', '-c:a', 'aac', '-ac', '2',
  '-shortest', VIDEO]);

const now = Date.now();
const EVENT = {
  id: 'evE2E_20261222T020000Z', calendarId: 'primary', accountId: 'acct-work',
  start: new Date(now - 3 * 3600_000).toISOString(), end: new Date(now - 2 * 3600_000).toISOString(), allDay: false,
  title: 'Design Review', location: null, description: 'agenda', color: '#888', colorId: null, htmlLink: null,
  status: 'confirmed', eventType: 'default', rsvp: 'accepted',
  attendees: [{ email: 'a@x.example', name: 'Alice', organizer: true, self: false, rsvp: 'accepted', optional: false, resource: false, additionalGuests: 0 }],
};
const CAND = {
  eventId: EVENT.id, accountId: 'acct-work', accountEmail: 'me@x.example', organizer: 'a@x.example', title: EVENT.title,
  start: Date.parse(EVENT.start), end: Date.parse(EVENT.end), recordings: [{ fileId: 'vid', title: 'Design Review - Recording', mimeType: 'video/mp4' }],
};
const claims = new Map();
let seq = 0;
const store = {
  async listAll(a) { return [...claims.values()].filter((f) => f.a === a).map((f) => ({ fileId: f.id, name: f.name, createdAt: f.c, body: null })); },
  async read(_a, file) { const f = claims.get(file.fileId); return { ...file, body: f ? R.parseClaimBody(f.t) : null }; },
  async write(a, name, body, ex) {
    if (ex && claims.has(ex.fileId)) { claims.get(ex.fileId).t = JSON.stringify(body); return { ...ex, body }; }
    const id = `c${++seq}`; claims.set(id, { id, a, name, c: seq, t: JSON.stringify(body) }); return { fileId: id, name, createdAt: seq, body };
  },
  async remove(_a, id) { claims.delete(id); },
};
let downloads = 0;
const importer = C.createMeetImporter({
  now: () => Date.now(), deviceId: () => 'mac-e2e', host: 'e2e', log: () => {}, enabled: () => true,
  capable: () => ({ ok: true }), since: () => now - 24 * 3600_000,
  accounts: () => [{ id: 'acct-work', email: 'me@x.example' }],
  scopes: async () => [R.DRIVE_READONLY_SCOPE], scopeStateOf: R.scopeState,
  listCandidates: async () => [CAND], getCandidate: async () => CAND,
  archived: async () => ({ exists: false, origin: null }), inPipeline: (id) => MR.isEventInPipeline(id),
  claims: store,
  download: async (_a, _f, dest) => { downloads++; fs.copyFileSync(VIDEO, dest); },
  probe: async () => ({ ok: true }),
  extractAudio: (inputs, out) => new Promise((resolve, reject) => {
    const r = spawnSync('ffmpeg', C.extractAudioArgs(inputs, out), { encoding: 'utf8' });
    if (r.status === 0) resolve(); else reject(new Error(r.stderr));
  }),
  process: ({ audioFile, extraContext }) => MR.processMeetImport(EVENT, audioFile, extraContext),
  workDir: WORK, recordingsDir: REC,
  // As meetImportRunner wires it.
  onTakeDeleted: (id) => MR.forgetRecordingStatus(id),
});

// ── 1. the whole way through ─────────────────────────────────────────────
{
  await importer.scan();
  const runs = read(RUNS).split('\n').filter(Boolean);
  check('1: post-meet.sh ran once on the import, forced to room mode, on a stereo take',
    runs.length === 1 && /mode=room channels=2/.test(runs[0]), JSON.stringify(runs));
  const u = globalThis.__miUploads ?? [];
  check('1: uploaded once to the event\'s account, marked as a Meet recording, with NO audio (even with audio upload on)',
    u.length === 1 && u[0].accountId === 'acct-work' && u[0].origin === 'meet-recording' && u[0].uploadAudio === false && u[0].transcript && u[0].summary,
    JSON.stringify(u));
  check('1: nothing left on this Mac — take, siblings, temp video', fs.readdirSync(REC).length === 0 && (!fs.existsSync(WORK) || fs.readdirSync(WORK).length === 0),
    JSON.stringify({ rec: fs.readdirSync(REC), work: fs.existsSync(WORK) ? fs.readdirSync(WORK) : [] }));
  check('1: the status row is gone with the files, the claim is done',
    !MR.listRecordings().some((r) => r.eventId === EVENT.id) && [...claims.values()].map((c) => R.parseClaimBody(c.t).state).join() === 'done');
}

// ── 2. a recorded note reaches the archive before the import uploads ────
{
  fs.rmSync(RUNS, { force: true });
  (globalThis.__miUploads ||= []).length = 0;
  claims.clear();
  globalThis.__miArchive = { exists: true, origin: null, accountId: 'acct-work' };
  await importer.request(EVENT.id, { force: true, reprocess: true, extraContext: 'Alice is the PM' });
  for (let i = 0; i < 200 && !read(RUNS); i++) await new Promise((r) => setTimeout(r, 50));
  for (let i = 0; i < 200 && MR.isEventInPipeline(EVENT.id); i++) await new Promise((r) => setTimeout(r, 50));
  await new Promise((r) => setTimeout(r, 300));
  const runs = read(RUNS).split('\n').filter(Boolean);
  check('2: processed with the note\'s context', runs.length === 1 && /ctx=yes/.test(runs[0]), JSON.stringify(runs));
  check('2: but NOT uploaded over the recorded note', (globalThis.__miUploads ?? []).length === 0, JSON.stringify(globalThis.__miUploads));
  check('2: and still nothing kept here', fs.readdirSync(REC).length === 0, JSON.stringify(fs.readdirSync(REC)));
}

console.log(`\n${pass} passed, ${fail} failed`);
fs.rmSync(HOME, { recursive: true, force: true });
fs.rmSync(stubDir, { recursive: true, force: true });
process.exit(fail === 0 ? 0 : 1);
