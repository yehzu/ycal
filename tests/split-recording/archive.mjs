// The third part of npm run test:split-recording: what Drive and Notes hold
// after a split, through the REAL meetRecorder.ts, meetingArchive.ts and
// notesStore.ts (Drive is a Map, post-meet.sh and the calendar are stubs).
//   fail    the first part's summary can't be made: the old one, of both meetings, must not stay
//   nowhisper  the second part can't be transcribed, then the split is undone: its sound must not stay
//   again   the second meeting is recorded once more after the split, then it is undone: that note stays
//   other   another Mac uploads its own, longer note of the second meeting meanwhile: it stays
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-sa-home-'));
const USERDATA = path.join(HOME, 'userData'), REC = path.join(HOME, 'Recordings'), YCAL = path.join(HOME, '.ycal');
for (const d of [USERDATA, REC, path.join(YCAL, 'recordings'), path.join(YCAL, 'bin')]) fs.mkdirSync(d, { recursive: true });
process.env.HOME = HOME;
process.env.CFFIXED_USER_HOME = HOME;
process.env.YCAL_RECORDING_DIR = REC;
fs.writeFileSync(path.join(USERDATA, 'device.json'), JSON.stringify({ cloudStorage: 'local' }));
fs.writeFileSync(path.join(USERDATA, 'settings.json'), JSON.stringify({ ui: { recordingUploadAudio: true } }));
fs.writeFileSync(path.join(YCAL, 'post-meet.sh'), `#!/bin/sh
base="\${1%.m4a}"
[ -e "$HOME/nowhisper" ] && [ "$YCAL_SUMMARY_ONLY" != 1 ] && { echo "whisper failed" >&2; exit 1; }
[ "$YCAL_SUMMARY_ONLY" = 1 ] || printf '[00:03] SPK1: a talk\\n[01:12] SPK2: crates\\n' > "$base.transcript.txt"
[ "$YCAL_SUMMARY_ONLY" = 1 ] && [ -e "$HOME/noclaude" ] && { echo login >&2; exit 1; }
printf 'summary of %s\\n' "$(basename "$base")" > "$base.summary.md"
echo "$base.summary.md"
`, { mode: 0o755 });
fs.writeFileSync(path.join(YCAL, 'record-meet.sh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

const drive = globalThis.__ycalSplit = new Map();   // name → body; `at` = Drive's times, `stuck` = what it won't delete
Object.assign(drive, { at: new Map(), stuck: null });
const put = (name, body) => { drive.set(name, Buffer.from(body)); drive.at.set(name, new Date(Math.max(Date.now(), ...[...drive.at.values()].map((t) => Date.parse(t) + 1))).toISOString()); };
drive.put = put;
const stubs = {
  electron: `const noop = () => {};
    export const app = { getPath: () => ${JSON.stringify(USERDATA)}, getVersion: () => '0.0.0-test', isPackaged: false, on: noop, whenReady: () => Promise.resolve(), getName: () => 'yCal' };
    export class Notification { constructor(o) { (globalThis.__told ??= []).push(o.title); } show() {} on() {} close() {} static isSupported() { return true; } }
    export const powerSaveBlocker = { start: () => 1, stop: noop, isStarted: () => false };
    export const powerMonitor = { on: noop, getSystemIdleState: () => 'active', getSystemIdleTime: () => 0 };
    export const shell = { openPath: async () => '', openExternal: async () => {} };
    export class BrowserWindow { static getAllWindows() { return []; } }
    export const safeStorage = { isEncryptionAvailable: () => false };
    export const ipcMain = { handle: noop, on: noop };
    export const dialog = {}; export const globalShortcut = { register: noop }; export const protocol = {};
    export default { app, Notification, powerSaveBlocker, powerMonitor, shell, BrowserWindow, safeStorage, ipcMain };`,
  './auth': 'export const authClientForAccount = () => ({});',
  './tokenStore': `const a = { id: 'acct', email: 'a@example.com' }; export const listAccounts = () => [a]; export const getAccount = () => a;`,
  './driveAppData': `const d = globalThis.__ycalSplit; export class DriveAppDataAPI {
    async list() { return [...d].map(([name, b]) => ({ id: name, name, size: String(b.length), modifiedTime: d.at.get(name) })); }
    async file(name) { return d.has(name) ? { id: name, name, size: String(d.get(name).length), modifiedTime: d.at.get(name) } : null; }
    async modifiedTime(id) { return d.at.get(id); }
    async read(id) { return d.get(id); }
    async upsert(name, body) { return (await this.write(name, body)).id; }
    async write(name, body) { await d.onUpsert?.(name); if (d.down) throw new Error('offline'); d.put(name, body); return { id: name, modifiedTime: d.at.get(name) }; }
    async delete(id) { if (d.stuck?.test(id)) throw new Error('503'); d.delete(id); }
  }`,
};
const START = new Date(2026, 0, 5, 10, 0, 0).getTime(), iso = (m) => new Date(START + m * 60000).toISOString();
stubs['./calendar'] = `const ev = (id, title, a, b) => ({ id, title, accountId: 'acct', calendarId: 'c', start: a, end: b, allDay: false, attendees: [], location: null, description: null });
export async function listEvents() { return { events: [ev('ev1', 'Harbor Weekly', '${iso(0)}', '${iso(3)}'), ev('ev2', 'Ada / Bo', '${iso(3)}', '${iso(6)}')], failures: [], read: [] }; }
export async function findEventAccount() { return 'acct'; } export * from ${JSON.stringify(path.join(ROOT, 'src/main/calendar.ts'))};`;
const built = await esbuild.build({
  stdin: { contents: `export * as MR from './src/main/meetRecorder.ts'; export * as M from './src/main/recordingMerge.ts'; export { getNote } from './src/main/notesStore.ts';`, resolveDir: ROOT, loader: 'ts' },
  bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent', alias: { '@shared': path.join(ROOT, 'src/shared') },
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  plugins: [{ name: 'stubs', setup(b) {
    // Only the archive's own Drive access; the rest of the recorder asks for none here.
    b.onResolve({ filter: /^(electron|\.\/(auth|tokenStore|driveAppData|calendar))$/ }, (x) => (x.path === 'electron' || /(meetingArchive|meetRecorder|mergeSyncDrive)\.ts$/.test(x.importer) ? { path: x.path, namespace: 'stub' } : undefined));
    b.onLoad({ filter: /.*/, namespace: 'stub' }, (x) => ({ contents: stubs[x.path], loader: 'js', resolveDir: ROOT }));
  } }],
});
const bundle = path.join(HOME, 'bundle.mjs');
fs.writeFileSync(bundle, built.outputFiles[0].text);
const { MR, M, getNote } = await import(bundle);
import { execFileSync } from 'node:child_process';
const mode = process.argv[2];
let bad = 0; const check = (what, ok, got) => { if (!ok) { bad++; console.error(`FAIL     ${mode}: ${what}\n  ${JSON.stringify(got)?.slice(0, 1200)}`); } };
const until = async (f, ms = 15_000) => { const end = Date.now() + ms; while (Date.now() < end) { if (f()) return true; await new Promise((r) => setTimeout(r, 50)); } return !!f(); };
const pend = () => fs.readdirSync(REC).filter((f) => /-pending\.json$/.test(f)), on = (id, what) => { const k = [...drive.keys()].find((n) => n.includes(id) && n.includes(what)); return k ? drive.get(k) : undefined; };
const b = path.join(REC, '2026-01-05_1000__Harbor-Weekly__ev1');
execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'anoisesrc=d=300:a=0.2', '-ac', '2', '-c:a', 'aac', '-b:a', '128k', `${b}.m4a`]);
fs.writeFileSync(`${b}.transcript.txt`, '[00:05] Me: good morning\n[01:10] SPK1: the falcon plan\n[03:20] SPK1: next door\n[04:10] Me: twelve crates\n');
fs.writeFileSync(`${b}.summary.md`, 'OF BOTH MEETINGS'); fs.writeFileSync(`${b}.note.json`, '{"summary":["OF BOTH MEETINGS"],"terms":[]}');
fs.writeFileSync(`${b}.segment.json`, JSON.stringify({ version: 1, eventId: 'ev1', title: 'Harbor Weekly', meetCode: null, startedAt: START, endedAt: START + 300_000, reason: 'x' }));
fs.writeFileSync(`${b}.upload-pending.json`, JSON.stringify({ eventId: 'ev1', title: 'Harbor Weekly', accountId: 'acct', startedAt: START })); await MR.retryPendingUploads();
const whole = on('ev1', 'audio')?.length;
check('before: the one note is on Drive', /BOTH/.test(String(on('ev1', 'summary'))) && whole > 1e6, [...drive.keys()]);
if (mode === 'fail') fs.writeFileSync(path.join(HOME, 'noclaude'), '');
if (mode === 'nowhisper') fs.writeFileSync(path.join(HOME, 'nowhisper'), '');
const r = await MR.splitRecordingCli('ev1', { cutSec: 180, into: 'ev2', dryRun: false }); check('split', r.ok, r);
if (mode === 'other') {
  put('meet__ev2.transcript.txt', '[00:01] Me: recorded on the other Mac'); put('meet__ev2.summary.md', 'THE OTHER MAC'); put('meet__ev2.audio.m4a', Buffer.alloc(9_000_000));
  put('meet__ev2.meta.json', JSON.stringify({ eventId: 'ev2', title: 'x', startedAt: START, uploadedAt: new Date().toISOString(), sizes: {}, audioBytes: 9_000_000, hostname: 'other-mac', deviceId: 'other' }));
}
await until(() => !pend().some((f) => /post-pending/.test(f)) && (mode === 'fail' ? /"attempts": 2/.test(fs.readFileSync(`${b}.summary-pending.json`, 'utf8')) : !pend().length));
await until(() => (mode === 'fail' ? on('ev2', 'summary') : true)); await MR.retryPendingUploads(); await until(() => !pend().some((f) => /upload-pending/.test(f)));
check('the short sound and transcript of the first are on Drive', on('ev1', 'audio').length < whole * 0.7 && !/next door/.test(String(on('ev1', 'transcript'))), on('ev1', 'audio')?.length);
if (mode === 'nowhisper' || mode === 'again') {
  const of2 = () => [...drive.keys()].filter((k) => k.includes('ev2'));
  if (mode === 'again') {
    const t = path.join(REC, '2026-01-05_1010__Ada-Bo__ev2');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'anoisesrc=d=400:a=0.2', '-ac', '2', '-c:a', 'aac', '-b:a', '128k', `${t}.m4a`]);
    fs.writeFileSync(`${t}.transcript.txt`, '[00:05] Me: the rest of it\n'); fs.writeFileSync(`${t}.summary.md`, 'THE LONGER TAKE');
    fs.writeFileSync(`${t}.segment.json`, JSON.stringify({ version: 1, eventId: 'ev2', title: 'Ada / Bo', meetCode: null, startedAt: START + 600_000, endedAt: START + 1_000_000, reason: 'x' }));
    fs.writeFileSync(`${t}.upload-pending.json`, JSON.stringify({ eventId: 'ev2', title: 'Ada / Bo', accountId: 'acct', startedAt: START + 600_000 })); await MR.retryPendingUploads();
  } else check('its sound alone is on Drive', of2().some((k) => /audio/.test(k)) && !on('ev2', 'transcript'), of2());
  const u = await MR.unsplitRecordingCli('ev1', { dryRun: false }); await until(() => !pend().length); await MR.retryPendingUploads();
  check('undo', u.ok && /BOTH/.test(String(on('ev1', 'summary'))), u);
  if (mode === 'again') check('the later recording\'s note stays, and it says so', String(on('ev2', 'summary')) === 'THE LONGER TAKE' && /left as it is/.test(u.text) && !/goes/.test(u.text), [of2(), u.text]);
  else check('nothing of the second is left', of2().length === 0, of2());
  fs.rmSync(HOME, { recursive: true, force: true }); console.log(`archive (${mode}): ${bad ? `${bad} FAILED` : 'ok'}`); process.exit(bad ? 1 : 0);
}
const n = await getNote('ev1', 'acct', { markdown: true });
if (mode === 'fail') {
  check('no summary of both meetings is left, on Drive or in Notes', !/BOTH/.test([...drive.values()].map(String).join()) && !/BOTH/.test(JSON.stringify([n.summary, n.markdown ?? null])), [[...drive.keys()], n.summary]);
  check('the first summary is still owed', pend().some((f) => /ev1\.summary-pending/.test(f)), pend());
} else {
  check('the other Mac\'s longer note stays', String(on('ev2', 'summary')) === 'THE OTHER MAC' && on('ev2', 'audio').length === 9_000_000, [String(on('ev2', 'summary')), on('ev2', 'audio')?.length]);
  check('the first has its own summary', /summary of .*__ev1/.test(String(on('ev1', 'summary'))), String(on('ev1', 'summary')));
}
fs.rmSync(HOME, { recursive: true, force: true });
console.log(`archive (${mode}): ${bad ? `${bad} FAILED` : 'ok'}`); process.exit(bad ? 1 : 0);
