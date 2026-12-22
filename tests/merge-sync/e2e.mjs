// A merge on one Mac, seen and undone from another — the real recorder, the
// real archive code and the real Notes list, over an in-memory Drive.
//
//   npm run test:merge-sync
//
// Both Macs run in this one process: the recordings folder is moved away and
// the device id changed to become the other one.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-ms-home-'));
const USERDATA = path.join(HOME, 'userData'), REC = path.join(HOME, 'Recordings'), YCAL = path.join(HOME, '.ycal'), AWAY = path.join(HOME, 'other-mac');
for (const d of [USERDATA, REC, path.join(YCAL, 'recordings'), path.join(YCAL, 'bin')]) fs.mkdirSync(d, { recursive: true });
Object.assign(process.env, { HOME, CFFIXED_USER_HOME: HOME, YCAL_RECORDING_DIR: REC });
fs.writeFileSync(path.join(USERDATA, 'device.json'), JSON.stringify({ cloudStorage: 'local', deviceId: '11111111-1111-4111-8111-111111111111' }));
fs.writeFileSync(path.join(USERDATA, 'settings.json'), JSON.stringify({ ui: { recordingUploadAudio: false } }));
fs.writeFileSync(path.join(YCAL, 'post-meet.sh'), `#!/bin/sh
base="\${1%.m4a}"
printf '## TL;DR\\nsummary of %s\\n' "$(basename "$base")" > "$base.summary.md"
echo "$base.summary.md"
`, { mode: 0o755 });
fs.writeFileSync(path.join(YCAL, 'record-meet.sh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

const drive = globalThis.__ycalSync = new Map();   // name → { body, at }
let clock = Date.now();
drive.put = (n, b) => drive.set(n, { body: Buffer.from(b), at: new Date(clock += 5).toISOString() });
const stubs = {
  electron: `const noop = () => {};
    export const app = { getPath: () => ${JSON.stringify(USERDATA)}, getVersion: () => '0.0.0-test', isPackaged: false, on: noop, whenReady: () => Promise.resolve(), getName: () => 'yCal' };
    export class Notification { show() {} on() {} close() {} static isSupported() { return true; } }
    export const powerSaveBlocker = { start: () => 1, stop: noop, isStarted: () => false };
    export const powerMonitor = { on: noop, getSystemIdleState: () => 'active', getSystemIdleTime: () => 0 };
    export const shell = { openPath: async () => '', openExternal: async () => {} };
    export class BrowserWindow { static getAllWindows() { return []; } }
    export const safeStorage = { isEncryptionAvailable: () => false };
    export const ipcMain = { handle: noop, on: noop }; export const net = {}; export const nativeTheme = { on: noop };
    export const dialog = {}; export const globalShortcut = { register: noop }; export const protocol = {}; export const systemPreferences = {};
    export default { app, Notification, powerSaveBlocker, powerMonitor, shell, BrowserWindow, safeStorage, ipcMain };`,
  './auth': 'export const authClientForAccount = () => ({});',
  './tokenStore': `const a = { id: 'acct', email: 'a@example.com' }; export const listAccounts = () => [a]; export const getAccount = () => a; export const accountsFileReadable = () => true;`,
  './driveAppData': `const d = globalThis.__ycalSync; const f = (n) => ({ id: n, name: n, size: String(d.get(n).body.length), modifiedTime: d.get(n).at });
    export class DriveAppDataAPI {
      async list() { return [...d.keys()].map(f); }
      async file(n) { return d.has(n) ? f(n) : null; }
      async modifiedTime(n) { return d.get(n).at; }
      async read(n) { return d.get(n).body; }
      async upsert(n, b) { return (await this.write(n, b)).id; }
      async write(n, b) { d.put(n, b); return { id: n, modifiedTime: d.get(n).at }; }
      async delete(n) { if (d.stuck?.test(n)) throw new Error('503'); d.delete(n); }
    }`,
};
const built = await esbuild.build({
  stdin: { contents: `export * as MR from './src/main/meetRecorder.ts'; export * as M from './src/main/recordingMerge.ts'; export * as N from './src/main/notesStore.ts';`, resolveDir: ROOT, loader: 'ts' },
  bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent', alias: { '@shared': path.join(ROOT, 'src/shared') },
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  plugins: [{ name: 'stubs', setup(b) {
    b.onResolve({ filter: /^(electron|\.\/(auth|tokenStore|driveAppData))$/ }, (x) => (x.path === 'electron' || /(meetingArchive|meetRecorder|mergeSyncDrive|notesStore)\.ts$/.test(x.importer) ? { path: x.path, namespace: 'stub' } : undefined));
    b.onLoad({ filter: /.*/, namespace: 'stub' }, (x) => ({ contents: stubs[x.path], loader: 'js' }));
  } }],
});
const bundle = path.join(HOME, 'bundle.mjs');
fs.writeFileSync(bundle, built.outputFiles[0].text);
const { MR, M, N } = await import(bundle);
if (os.homedir() !== HOME || MR.recordingsDir() !== REC) { console.error('STOP: HOME not switched'); process.exit(2); }

let pass = 0, fail = 0;
const check = (name, ok, got) => { if (ok) { pass++; console.log(`ok       ${name}`); } else { fail++; console.error(`FAIL     ${name}\n  got ${JSON.stringify(got)}`); } };
const at = (hm) => Date.parse(`2026-12-20T${hm}:00+08:00`);
const take = (hhmm, eventId) => {
  const stem = `2026-12-20_${hhmm}__Club__${eventId}`, b = path.join(REC, stem), hm = `${hhmm.slice(0, 2)}:${hhmm.slice(2)}`;
  fs.writeFileSync(`${b}.m4a`, `audio ${stem}`);
  fs.writeFileSync(`${b}.transcript.txt`, `[00:01] Me: in ${stem}\n`);
  fs.writeFileSync(`${b}.summary.md`, `## TL;DR\nsummary of ${stem}\n`);
  // The recording starts some seconds into the file name's minute.
  M.writeSegmentInfo(`${b}.m4a`, { eventId, title: 'Club', meetCode: null, startedAt: at(hm) + 26_812, endedAt: at(hm) + 20 * 60_000, reason: 'x' });
  fs.writeFileSync(`${b}.upload-pending.json`, JSON.stringify({ eventId, title: 'Club', accountId: 'acct', startedAt: at(hm) }));
  return stem;
};
const device = (id) => { const f = path.join(USERDATA, 'device.json'); fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), deviceId: `${id.repeat(8)}-${id.repeat(4)}-4${id.repeat(3)}-8${id.repeat(3)}-${id.repeat(12)}` })); };
const onOther = async (fn) => { fs.renameSync(REC, AWAY); fs.mkdirSync(REC); device('2'); try { return await fn(); } finally { fs.rmSync(REC, { recursive: true, force: true }); fs.renameSync(AWAY, REC); device('1'); } };
const rows = async () => (await N.listNotesWithRemote()).notes;
const ids = (l) => l.map((n) => n.eventId).sort().join();
const syncFiles = () => [...drive.keys()].filter((n) => /^note-merge\./.test(n)).length;

const stems = [take('0958', 'meet-a'), take('1049', 'meet-b'), take('1200', 'meet-c')];
await MR.retryPendingUploads();
const before = ids(await onOther(rows));
const m = await MR.mergeRecordingsCli(stems, { dryRun: false, force: false, into: 'cal-club', title: 'Club', accountId: 'acct', hideSegments: true });
await MR.syncMergeMarks();
const here = ids(await rows()), there = await onOther(rows);
check('merged here: both Macs list one note, the other one says where its recordings are',
  before === 'meet-a,meet-b,meet-c' && m.ok && here === 'cal-club' && ids(there) === 'cal-club' && !!there[0].mergedOn?.hostname, { before, m: m.text, here, there });

const refused = await onOther(async () => ({ on: await MR.mergedOnAnotherMac('cal-club'), r: await MR.unmergeRecordingCli('cal-club', { dryRun: false }) }));
check('unmerge on the other Mac: not possible there, it can say where, and nothing changes', !refused.r.ok && !!refused.on && await MR.mergedOnAnotherMac('cal-club') === null && ids(await onOther(rows)) === 'cal-club' && syncFiles() === 1, refused);

await MR.unmergeRecordingCli('cal-club', { dryRun: false }); await MR.syncMergeMarks();
check('the Mac with the recordings unmerges: both list the three, the merged note is off Drive, no file is left',
  ids(await rows()) === 'meet-a,meet-b,meet-c' && ids(await onOther(rows)) === 'meet-a,meet-b,meet-c' && ![...drive.keys()].some((n) => n.includes('cal-club')) && syncFiles() === 0, { here: ids(await rows()), drive: [...drive.keys()] });

// ── a recording of the same event on the other Mac ───────────────────────
const noteOf = (ev) => /in (2026\S+|\S+)/.exec(String(drive.get(`meet__${ev}.transcript.txt`)?.body ?? ''))?.[1] ?? null;
const again = async () => { drive.clear(); fs.rmSync(REC, { recursive: true, force: true }); fs.mkdirSync(REC); const s = [take('0958', 'meet-a'), take('1049', 'meet-b')]; await MR.retryPendingUploads(); await MR.mergeRecordingsCli(s, { dryRun: false, force: false, into: 'cal-club', title: 'Club', accountId: 'acct', hideSegments: true }); await MR.syncMergeMarks(); };
{
  await again();
  const mergedNote = String(drive.get('meet__cal-club.transcript.txt').body);
  const MINI = path.join(HOME, 'mini-rec');
  const onMini = async (fn) => { fs.renameSync(REC, AWAY); fs.existsSync(MINI) ? fs.renameSync(MINI, REC) : fs.mkdirSync(REC); device('2'); try { return await fn(); } finally { fs.renameSync(REC, MINI); fs.renameSync(AWAY, REC); device('1'); } };
  const held = await onMini(async () => { const own = take('1000', 'cal-club'); await MR.retryPendingUploads(); await MR.retryPendingUploads(); return fs.existsSync(path.join(REC, `${own}.upload-pending.json`)); });
  const kept = String(drive.get('meet__cal-club.transcript.txt').body) === mergedNote;
  await MR.unmergeRecordingCli('cal-club', { dryRun: false }); await MR.syncMergeMarks();
  const gone = noteOf('cal-club') === null;
  const left = await onMini(async () => { await MR.retryPendingUploads(); return fs.readdirSync(REC).some((n) => n.endsWith('.upload-pending.json')); });
  check('another Mac recorded the event too: its recording waits while the merged note is there, and goes up by itself after the unmerge',
    held && kept && gone && !left && noteOf('cal-club') === '2026-12-20_1000__Club__cal-club', { held, kept, gone, left, note: noteOf('cal-club') });
}
{
  // an older yCal there does not know to wait: its whole note lands after an unmerge that Drive cut short
  await again();
  drive.stuck = /summary/;
  const first = await MR.unmergeRecordingCli('cal-club', { dryRun: false }); drive.stuck = null;
  const ready = () => JSON.parse(String([...drive].find(([n]) => n.startsWith('note-merge.'))?.[1].body ?? '{}')).ready;
  for (let i = 0; i < 40 && ready() !== false; i++) await new Promise((r) => setTimeout(r, 25));   // by itself
  drive.put('meet__cal-club.transcript.txt', '[00:01] Me: in air'); drive.put('meet__cal-club.summary.md', 'air'); drive.put('meet__cal-club.meta.json', JSON.stringify({ hostname: 'air', audioBytes: 20, uploadedAt: new Date(clock).toISOString() }));
  await MR.retryPendingUploads();
  const stays = noteOf('cal-club') === 'air';
  const list = ids(await onOther(rows));
  const second = await MR.unmergeRecordingCli('cal-club', { dryRun: false });
  check('…whose yCal is older and did not wait: the merged note is not put back over it, nothing is hidden behind it, and unmerging leaves it',
    !first.ok && stays && list === 'cal-club,meet-a,meet-b' && second.ok && noteOf('cal-club') === 'air', { first, stays, list, second, note: noteOf('cal-club') });
}

fs.rmSync(HOME, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
