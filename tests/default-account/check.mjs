// Which account the note of a meeting with no calendar event goes to
// (`recordingDefaultAccount`, @shared/adHocAccount).
//
//   npm run test:default-account
//
// The ways this is wrong: a personal account gets the note without a word, a
// note already on Drive gets a second copy in another account, a meeting with
// an event goes anywhere but to its owner, or a recording never goes up. Runs
// the REAL meetRecorder.ts, meetingArchive.ts, settings.ts and configKeys.ts in
// a throwaway HOME; Drive is one Map per account, post-meet.sh a stub.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-da-home-'));
const USERDATA = path.join(HOME, 'userData'), REC = path.join(HOME, 'Recordings'), YCAL = path.join(HOME, '.ycal');
for (const d of [USERDATA, REC, YCAL]) fs.mkdirSync(d, { recursive: true });
process.env.HOME = HOME;
process.env.CFFIXED_USER_HOME = HOME;
process.env.YCAL_RECORDING_DIR = REC;
fs.writeFileSync(path.join(USERDATA, 'device.json'), JSON.stringify({ cloudStorage: 'local' }));
fs.writeFileSync(path.join(USERDATA, 'settings.json'), JSON.stringify({ ui: { recordingUploadAudio: false } }));
fs.writeFileSync(path.join(YCAL, 'post-meet.sh'), `#!/bin/sh
base="\${1%.m4a}"
echo 'a new summary' > "$base.summary.md"
echo "$base.summary.md"
`, { mode: 0o755 });
fs.writeFileSync(path.join(YCAL, 'record-meet.sh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

const HOME_ACC = { id: 'home', email: 'me@home.example' }, WORK = { id: 'work', email: 'me@work.example' }, THIRD = { id: 'third', email: 'me@third.example' };
const w = globalThis.__da = { accounts: [], drives: {}, fails: {}, owner: null, asked: 0 };
const stubs = {
  electron: `const noop = () => {};
    export const app = { getPath: () => ${JSON.stringify(USERDATA)}, getVersion: () => '0.0.0-test', isPackaged: false, on: noop, whenReady: () => Promise.resolve(), getName: () => 'yCal' };
    export class Notification { show() {} on() {} close() {} static isSupported() { return true; } }
    export const powerSaveBlocker = { start: () => 1, stop: noop, isStarted: () => false };
    export const powerMonitor = { on: noop, getSystemIdleState: () => 'active', getSystemIdleTime: () => 0 };
    export const shell = { openPath: async () => '', openExternal: async () => {} };
    export class BrowserWindow { static getAllWindows() { return []; } }
    export const safeStorage = { isEncryptionAvailable: () => false };
    export const ipcMain = { handle: noop, on: noop };
    export const dialog = {}; export const globalShortcut = { register: noop }; export const protocol = {};
    export default { app, Notification, powerSaveBlocker, powerMonitor, shell, BrowserWindow, safeStorage, ipcMain };`,
  './auth': 'export const authClientForAccount = (a) => a.id;',
  './tokenStore': 'const w = globalThis.__da; export const listAccounts = () => w.accounts; export const getAccount = (id) => w.accounts.find((a) => a.id === id) ?? null;',
  './calendar': `const w = globalThis.__da; export const findEventAccount = async () => { w.asked++; return w.owner; };
    export const cachedEventSeries = () => null; export const listAccountSummaries = () => w.accounts; export const listAllCalendars = async () => []; export const listEvents = async () => ({ events: [], failures: [] });`,
  './driveAppData': `const w = globalThis.__da; let n = 0; export class DriveAppDataAPI {
    constructor(id) { this.id = id; }
    get d() { if (w.fails[this.id]) throw w.fails[this.id]; return (w.drives[this.id] ??= new Map()); }
    row(name) { const f = this.d.get(name); return { id: name, name, size: String(f.body.length), modifiedTime: f.at }; }
    async list() { return [...this.d.keys()].map((k) => this.row(k)); }
    async file(name) { return this.d.has(name) ? this.row(name) : null; }
    async modifiedTime(id) { return this.d.get(id)?.at; }
    async read(id) { return this.d.get(id).body; }
    async upsert(name, body) { return (await this.write(name, body)).id; }
    async write(name, body) { if (w.full === this.id) throw new Error('storage full'); const at = new Date(Date.now() + ++n).toISOString(); this.d.set(name, { body: Buffer.from(body), at }); return { id: name, modifiedTime: at }; }
    async delete(id) { this.d.delete(id); }
  }`,
};
const built = await esbuild.build({
  stdin: { contents: `export * as MR from './src/main/meetRecorder.ts'; export * as S from './src/main/settings.ts'; export * as K from './src/main/configKeys.ts'; export { accountRefused } from './src/shared/adHocAccount.ts';`, resolveDir: ROOT, loader: 'ts' },
  bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent', alias: { '@shared': path.join(ROOT, 'src/shared') },
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  plugins: [{ name: 'stubs', setup(b) {
    b.onResolve({ filter: /^(electron|\.\/(auth|tokenStore|driveAppData|calendar))$/ }, (x) => (x.path === 'electron' || /(meetingArchive|meetRecorder|mergeSyncDrive)\.ts$/.test(x.importer) ? { path: x.path, namespace: 'stub' } : undefined));
    b.onLoad({ filter: /.*/, namespace: 'stub' }, (x) => ({ contents: stubs[x.path], loader: 'js' }));
  } }],
});
const bundle = path.join(HOME, 'bundle.mjs');
fs.writeFileSync(bundle, built.outputFiles[0].text);
const { MR, S, K, accountRefused } = await import(bundle);
if (os.homedir() !== HOME || MR.recordingsDir() !== REC) { console.error('STOP: HOME not switched'); process.exit(2); }

let pass = 0, fail = 0;
const check = (name, ok, got) => { if (ok) { pass++; console.log(`ok       ${name}`); } else { fail++; console.error(`FAIL     ${name}\n  got ${JSON.stringify(got)}`); } };
const LOG = path.join(HOME, 'Library/Logs/yCal/recorder.log');
// The log is a stream: what was said of a recording can take a moment to be there.
const said = async ({ eventId }, what) => {
  for (let i = 0; i < 200; i++) {
    let lines = '';
    try { lines = fs.readFileSync(LOG, 'utf8').split('\n').filter((l) => l.includes(eventId)).join('\n'); } catch { /* not yet */ }
    if (what.test(lines)) return true;
    await new Promise((ok) => setTimeout(ok, 10));
  }
  return false;
};
const http = (status, error) => Object.assign(new Error(typeof error === 'string' ? error : `status ${status}`), { response: { status, data: { error } } });
const EXPIRED = http(400, 'invalid_grant'), OFFLINE = Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
const set = (value) => { const def = K.lookupKey('recordingDefaultAccount'), snap = S.getSettingsStrict(); S.setUiSettings(def.patch(snap, K.parseValue(def, value)).ui); return def.read(S.getSettingsStrict()); };

let count = 0;
const world = ({ setting = WORK.email, accounts = [HOME_ACC, WORK], fails = {}, owner = null } = {}) => {
  Object.assign(w, { accounts, drives: {}, fails, owner, asked: 0, full: null });
  for (const f of fs.readdirSync(REC)) fs.unlinkSync(path.join(REC, f));
  set(setting);
};
const take = (eventId = `meet-2026-12-18T10-00-0${++count}-000Z`) => {
  const b = path.join(REC, `2026-12-18_1000__Talk__${eventId}`);
  fs.writeFileSync(`${b}.m4a`, 'x'.repeat(1000));
  fs.writeFileSync(`${b}.transcript.txt`, '[00:01] Me: hello\n');
  fs.writeFileSync(`${b}.summary.md`, 'a summary\n');
  fs.writeFileSync(`${b}.upload-pending.json`, JSON.stringify({ eventId, title: 'Talk', accountId: null }));
  return { b, eventId };
};
const where = ({ eventId }) => Object.entries(w.drives).filter(([, d]) => d.has(`meet__${eventId}.transcript.txt`)).map(([id]) => id).sort().join();
const waits = ({ b }) => fs.existsSync(`${b}.upload-pending.json`);
const send = async (t) => { await MR.retryPendingUploads(); return where(t); };

{
  world({ owner: 'home' });
  const t = take('cal1'), at = await send(t);
  check('an event of the personal account: there, whatever the default is', at === 'home' && w.asked === 1 && !waits(t), { at, asked: w.asked });
  world({ owner: null });
  const u = take('cal2'), none = await send(u);
  check('an event nobody can place: kept pending, never sent to the default', none === '' && waits(u), none);
}
{
  world();
  const t = take(), at = await send(t);
  check('no event: the default account, not the first', at === 'work' && !waits(t) && w.asked === 0, at);
  world({ setting: ' ME@Work.Example ' });
  const u = take();
  check('…however the email is typed', await send(u) === 'work', where(u));
}
{
  world({ setting: '' });
  const t = take(), at = await send(t);
  check('no default set: the first account, as before', at === 'home' && !waits(t) && await said(t, /uploading to first account/), at);
  world({ setting: '', fails: { work: OFFLINE } });
  const u = take();
  check('…without asking the others anything', await send(u) === 'home', where(u));
}
for (const [name, over, reason] of [
  ['not signed in here', { accounts: [HOME_ACC, THIRD] }, /can't be used: not signed in on this Mac/],
  ['its sign-in expired', { fails: { work: EXPIRED } }, /can't be used: its sign-in has expired/],
  ['its Drive refused', { fails: { work: http(403, { errors: [{ reason: 'insufficientPermissions' }] }) } }, /can't be used: it does not let yCal use its Drive/],
]) {
  world(over);
  const t = take(), at = await send(t);
  check(`the default account ${name}: the first account gets it, the log says why`, at === 'home' && !waits(t) && await said(t, reason), { at });
}
{
  world({ accounts: [HOME_ACC, THIRD, WORK], fails: { work: EXPIRED, home: EXPIRED } });
  const t = take();
  check('…the first one expired too: the next that works', await send(t) === 'third', where(t));
  world({ fails: { work: EXPIRED, home: EXPIRED } });
  const u = take(), none = await send(u), kept = waits(u);
  w.fails = {};
  check('…none works: kept, and sent to the default once one can be used again', none === '' && kept && await send(u) === 'work' && !waits(u), { none, kept, at: where(u) });
}
for (const [name, error] of [['offline', OFFLINE], ['Google answers 503', http(503)], ['too many requests', http(403, { errors: [{ reason: 'rateLimitExceeded' }] })]]) {
  world({ fails: { work: error } });
  const t = take(), at = await send(t), kept = waits(t);
  w.fails = {};
  check(`the default account does not answer (${name}): kept, not sent to the personal one, sent there later`, at === '' && kept && await send(t) === 'work' && !waits(t), { at, kept, now: where(t) });
}
{
  // On Drive from before the setting; then its summary is made again
  world({ setting: '' });
  const t = take();
  await send(t);
  set(WORK.email);
  await MR.resummarizeRecording(t.eventId, `${t.b}.m4a`, 'Talk');
  const text = String(w.drives.home.get(`meet__${t.eventId}.summary.md`)?.body);
  check('a note already in the personal account, summarized again: updated there, no copy in the default', where(t) === 'home' && text === 'a new summary\n' && !w.drives.work?.size, { at: where(t), text });
  fs.writeFileSync(`${t.b}.upload-pending.json`, JSON.stringify({ eventId: t.eventId, title: 'Talk', accountId: null }));
  w.fails = { home: OFFLINE };
  await send(t);
  w.fails = {};
  check('…while that account does not answer: waits, no copy in the default', !w.drives.work?.size && waits(t), { at: where(t) });
}
{
  world();
  const t = take();
  w.fails = { work: EXPIRED };
  await send(t);
  w.fails = {};
  await MR.resummarizeRecording(t.eventId, `${t.b}.m4a`, 'Talk');
  check('a note that went to the first account meanwhile stays there', where(t) === 'home', where(t));
}
for (const [name, away] of [['its sign-in expired', () => { w.fails = { work: EXPIRED }; }], ['it was signed out', () => { w.accounts = [HOME_ACC]; }]]) {
  world();
  const t = take();
  await send(t);
  away();
  await MR.resummarizeRecording(t.eventId, `${t.b}.m4a`, 'Talk');
  await MR.retryPendingUploads();
  const none = !w.drives.home?.size && waits(t);
  Object.assign(w, { fails: {}, accounts: [HOME_ACC, WORK] });
  await send(t);
  check(`a note in the default account, summarized again after ${name}: no copy in the personal one, updated once it is back`, none && where(t) === 'work' && !waits(t) && String(w.drives.work.get(`meet__${t.eventId}.summary.md`).body) === 'a new summary\n', { none, at: where(t) });
}
{
  world();
  const t = take();
  await send(t);
  set('');
  await MR.resummarizeRecording(t.eventId, `${t.b}.m4a`, 'Talk');
  const text = String(w.drives.work.get(`meet__${t.eventId}.summary.md`)?.body);
  check('the setting cleared, then a note in that account summarized again: updated there, no copy in the first', where(t) === 'work' && text === 'a new summary\n' && !w.drives.home?.size, { at: where(t), text });
  const u = take();
  check('…a new recording goes to the first account', await send(u) === 'home', where(u));
}
{
  world();
  const t = take();
  w.full = 'work';
  const none = await send(t);
  Object.assign(w, { full: null, fails: { work: EXPIRED } });
  check('an upload of which nothing arrived is no note: it still goes to the first account when the default expires', none === '' && await send(t) === 'home' && !waits(t), { none, at: where(t) });
}
{
  world();
  const t = take(), file = path.join(USERDATA, 'settings.json'), body = fs.readFileSync(file);
  fs.writeFileSync(file, '');
  const none = await send(t), kept = waits(t);
  fs.writeFileSync(file, body);
  check('settings.json unreadable for a moment: kept, then sent to the default', none === '' && kept && await send(t) === 'work', { none, kept, at: where(t) });
}
{
  const kept = set(WORK.email);
  S.setUiSettings({ showWeekNums: false });
  const after = S.getUiSettings().recordingDefaultAccount;
  const gone = set('');
  check('the setting: written, kept by another write, cleared', kept === WORK.email && after === WORK.email && gone === undefined && !('recordingDefaultAccount' in JSON.parse(fs.readFileSync(path.join(USERDATA, 'settings.json'), 'utf8')).ui), { kept, after, gone });
  check('what counts as Google\'s no', !!accountRefused(http(401)) && !!accountRefused(EXPIRED) && [http(429), http(500), http(404), OFFLINE, new Error('drive.list timed out after 10000ms')].every((e) => accountRefused(e) === null), null);
}
fs.rmSync(HOME, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
