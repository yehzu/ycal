// Several Macs on one Drive, each with its own recordings, device id, name and
// settings, around the REAL recorder, archive and Notes list. `on('A')` makes
// this process Mac A. Drive is a Map with Drive's own times; `drive.hook` runs
// before each call (throw = that call fails), `drive.down` = offline,
// `drive.listing` = what a listing shows; `time.off` moves every clock.
import * as fs from 'node:fs';
import os from 'node:os';
import * as path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-macs-home-'));
export const USERDATA = path.join(HOME, 'userData'), REC = path.join(HOME, 'Recordings'), YCAL = path.join(HOME, '.ycal');
fs.mkdirSync(path.join(YCAL, 'recordings'), { recursive: true }); fs.mkdirSync(path.join(YCAL, 'bin'), { recursive: true });
Object.assign(process.env, { HOME, CFFIXED_USER_HOME: HOME, YCAL_RECORDING_DIR: REC });
fs.writeFileSync(path.join(YCAL, 'post-meet.sh'), `#!/bin/sh
base="\${1%.m4a}"
printf '## TL;DR\\nsummary of %s\\n' "$(basename "$base")" > "$base.summary.md"
echo "$base.summary.md"
`, { mode: 0o755 });
fs.writeFileSync(path.join(YCAL, 'record-meet.sh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
// clock
const realNow = Date.now.bind(Date); export const time = { off: 0 }; Date.now = () => realNow() + time.off;
const RD = Date; globalThis.Date = class extends RD { constructor(...a) { a.length ? super(...a) : super(RD.now()); } static now() { return RD.now(); } };
// macs
const ids = { A: '1', B: '2', C: '3', D: '4' }; let cur = null;
export const names = {}; os.hostname = () => names[cur] ?? `mac-${cur}`; syncBuiltinESMExports();
const uuid = (c) => `${c.repeat(8)}-${c.repeat(4)}-4${c.repeat(3)}-8${c.repeat(3)}-${c.repeat(12)}`;
const put1 = (m) => { for (const [d, n] of [[REC, 'rec'], [USERDATA, 'ud']]) { const p = path.join(HOME, `${m}-${n}`); if (!fs.existsSync(p)) fs.mkdirSync(p); fs.renameSync(p, d); } if (!fs.existsSync(path.join(USERDATA, 'device.json'))) { fs.writeFileSync(path.join(USERDATA, 'device.json'), JSON.stringify({ cloudStorage: 'local', deviceId: uuid(ids[m]) })); fs.writeFileSync(path.join(USERDATA, 'settings.json'), JSON.stringify({ ui: { recordingUploadAudio: false } })); } cur = m; };
export const on = (m) => { if (cur === m) return; if (cur) { fs.renameSync(REC, path.join(HOME, `${cur}-rec`)); fs.renameSync(USERDATA, path.join(HOME, `${cur}-ud`)); } put1(m); };
on('A');
// Which accounts a Mac is signed in to (all: just `acct`). Another account's files are kept as `<account>|<name>`.
export const signed = {};
export const drive = globalThis.__ycalMacs = new Map();
Object.assign(drive, { calls: [], away: new Set(), signedIn: () => signed[cur] ?? ['acct'], key: (n, a) => (a === 'acct' ? n : `${a}|${n}`) });
let clk = 0;
drive.put = (n, b) => { const old = drive.get(n); clk = Math.max(clk + 1, Date.now()); drive.set(n, { body: Buffer.from(b), at: new Date(clk).toISOString(), born: old?.born ?? new Date(clk).toISOString() }); };
const stubs = {
  electron: `const noop = () => {};
    export const app = { getPath: () => ${JSON.stringify(USERDATA)}, getAppPath: () => ${JSON.stringify(USERDATA)}, getVersion: () => '0.0.0-test', isPackaged: false, on: noop, whenReady: () => Promise.resolve(), getName: () => 'yCal' };
    export class Notification { constructor(o) { (globalThis.__ycalMacs.told ??= []).push(o.title); } show() {} on() {} close() {} static isSupported() { return true; } }
    export const powerSaveBlocker = { start: () => 1, stop: noop, isStarted: () => false };
    export const powerMonitor = { on: noop, getSystemIdleState: () => 'active', getSystemIdleTime: () => 0 };
    export const shell = { openPath: async () => '', openExternal: async () => {} };
    export class BrowserWindow { static getAllWindows() { return []; } }
    export const safeStorage = { isEncryptionAvailable: () => false };
    export const ipcMain = { handle: noop, on: noop }; export const net = {}; export const nativeTheme = { on: noop };
    export const dialog = {}; export const globalShortcut = { register: noop }; export const protocol = {}; export const systemPreferences = {};
    export default { app, Notification, powerSaveBlocker, powerMonitor, shell, BrowserWindow, safeStorage, ipcMain };`,
  './auth': 'export const authClientForAccount = (a) => a;',
  './tokenStore': `const d = globalThis.__ycalMacs; const mk = (id) => ({ id, email: id + '@example.com' }); export const listAccounts = () => d.signedIn().map(mk); export const getAccount = (id) => (d.signedIn().includes(id) ? mk(id) : null); export const accountsFileReadable = () => true;`,
  './meetImportDrive': 'export const markMeetImportDeclined = async (id) => { (globalThis.__ycalMacs.declined ??= []).push(id); };',
  './driveAppData': `const d = globalThis.__ycalMacs; const f = (k) => ({ id: k, name: k.split('|').at(-1), size: String(d.get(k).body.length), modifiedTime: d.get(k).at, createdTime: d.get(k).born });
    const h = async (op, n) => { d.calls.push(op + ' ' + n); if (d.down) throw new Error('offline'); await d.hook?.(op, n); };
    export class DriveAppDataAPI {
      constructor(account) { this.a = account.id; }
      k(n) { return d.key(n, this.a); }
      async h(op, n) { if (d.away.has(this.a)) throw new Error('signed out'); await h(op, n); }
      async list() { await this.h('list', ''); const l = [...d.keys()].filter((k) => (k.includes('|') ? k.split('|')[0] : 'acct') === this.a).map(f); return d.listing ? d.listing(l, this.a) : l; }
      async file(n) { await this.h('file', n); return d.has(this.k(n)) ? f(this.k(n)) : null; }
      async modifiedTime(k) { await this.h('mtime', k); return d.get(k).at; }
      async read(k) { await this.h('read', k); return d.get(k).body; }
      async upsert(n, b) { return (await this.write(n, b)).id; }
      async write(n, b) { await this.h('upsert', n); const k = this.k(n); d.put(k, b); const at = d.untimed ? null : d.get(k).at; await d.after?.(n); return { id: k, modifiedTime: at }; }
      async delete(k) { await this.h('delete', k); d.delete(k); }
    }`,
};
const built = await esbuild.build({
  stdin: { contents: `export * as MR from './src/main/meetRecorder.ts'; export * as M from './src/main/recordingMerge.ts'; export * as N from './src/main/notesStore.ts'; export * as AR from './src/main/meetingArchive.ts'; export * as OV from './src/main/notesOverlayStore.ts'; export * as CLI from './src/main/cli.ts';`, resolveDir: ROOT, loader: 'ts' },
  bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent', alias: { '@shared': path.join(ROOT, 'src/shared') },
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  plugins: [{ name: 'stubs', setup(b) {
    b.onResolve({ filter: /^(electron|\.\/(auth|tokenStore|driveAppData))$/ }, (x) => (x.path === 'electron' || /(meetingArchive|meetRecorder|mergeSyncDrive|notesStore|cli)\.ts$/.test(x.importer) ? { path: x.path, namespace: 'stub' } : undefined));
    // Its own Drive client; what matters here is that it was told (drive.declined).
    b.onResolve({ filter: /^\.\/meetImportDrive$/ }, (x) => (/notesStore\.ts$/.test(x.importer) ? { path: x.path, namespace: 'stub' } : undefined));
    b.onLoad({ filter: /.*/, namespace: 'stub' }, (x) => ({ contents: stubs[x.path], loader: 'js' }));
  } }],
});
const bundle = path.join(HOME, 'bundle.mjs');
// `drive.owner` = the account a calendar event belongs to, when a scenario says.
const FIND = 'async function findEventAccount('; if (built.outputFiles[0].text.split(FIND).length !== 2) throw new Error('findEventAccount not found in the bundle');
fs.writeFileSync(bundle, built.outputFiles[0].text.replace(FIND, `async function findEventAccount(id) { const o = globalThis.__ycalMacs.owner; return o ? o(id) : theRealFindEventAccount(id); }
${FIND.replace('findEventAccount', 'theRealFindEventAccount')}`));
export const { MR, M, N, AR, OV, CLI } = await import(bundle);
if (os.homedir() !== HOME || MR.recordingsDir() !== REC) { console.error('STOP: HOME not switched'); process.exit(2); }
export const at = (hm) => RD.parse(`2026-12-20T${hm}:00+08:00`);
export const take = (hhmm, eventId, { size, summary = true, note, pending = true, acct = 'acct' } = {}) => {
  const stem = `2026-12-20_${hhmm}__Club__${eventId}`, b = path.join(REC, stem), hm = `${hhmm.slice(0, 2)}:${hhmm.slice(2)}`;
  fs.writeFileSync(`${b}.m4a`, size ? 'x'.repeat(size) : `audio ${stem}`);
  fs.writeFileSync(`${b}.transcript.txt`, `[00:01] Me: mac-${cur} in ${stem}\n`);
  if (summary) fs.writeFileSync(`${b}.summary.md`, `## TL;DR\nmac-${cur} summary of ${stem}\n`);
  if (note) fs.writeFileSync(`${b}.note.json`, JSON.stringify({ summary: [`note by mac-${cur}`] }));
  M.writeSegmentInfo(`${b}.m4a`, { eventId, title: 'Club', meetCode: null, startedAt: at(hm) + 26_812, endedAt: at(hm) + 20 * 60_000, reason: 'x' });
  if (pending) fs.writeFileSync(`${b}.upload-pending.json`, JSON.stringify({ eventId, title: 'Club', accountId: acct, startedAt: at(hm) }));
  return stem;
};
export const retry = () => MR.retryPendingUploads();
export const mergeInto = (stems, into, accountId = 'acct') => MR.mergeRecordingsCli(stems, { dryRun: false, force: false, into, title: 'Club', accountId, hideSegments: true });
export const mergePlain = (stems, accountId = 'acct') => MR.mergeRecordingsCli(stems, { dryRun: false, force: false, accountId, hideSegments: true });
export const sync = async () => { if (!MR.syncMergeMarks) return; await MR.syncMergeMarks(); await MR.syncMergeMarks(); };
export const own = () => { for (const n of fs.readdirSync(REC)) if (n.endsWith('.upload-pending.json')) { const f = path.join(REC, n), m = JSON.parse(fs.readFileSync(f, 'utf8')); fs.writeFileSync(f, JSON.stringify({ ...m, accountId: m.accountId ?? 'acct' })); } };
export const rows = async () => (await N.listNotesWithRemote()).notes;
export const rowIds = async () => (await rows()).map((n) => n.eventId).sort().join();
export const body = (n) => String(drive.get(n)?.body ?? '(none)');
export const pendings = () => fs.readdirSync(REC).filter((n) => n.endsWith('.upload-pending.json')).map((n) => n.slice(16, -20));
export const reset = () => { drive.clear(); clk = 0; drive.owner = null; drive.hook = drive.listing = drive.after = null; drive.untimed = false; drive.told = []; drive.declined = []; drive.away.clear(); for (const m of Object.keys(signed)) delete signed[m]; for (const m of Object.keys(names)) delete names[m]; drive.down = false; drive.calls.length = 0; time.off = 0; for (const m of ['A', 'B', 'C', 'D']) { on(m); for (const n of fs.readdirSync(REC)) fs.rmSync(path.join(REC, n), { force: true, recursive: true }); fs.rmSync(path.join(USERDATA, 'meeting-cache'), { recursive: true, force: true }); } on('A'); };
export const cleanup = () => fs.rmSync(HOME, { recursive: true, force: true });
