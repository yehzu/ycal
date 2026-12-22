// Two recordings of one event, nearly the same size: which one Drive keeps.
//
//   npm run test:late-upload
//
// The way this is wrong: Notes on this Mac shows the bigger recording, and
// Drive, so every other Mac, shows the other one, because that one's summary
// or upload was retried later. The size guard lets a take up to 5% smaller
// through. Runs the REAL meetRecorder.ts and meetingArchive.ts in a
// throwaway HOME; Drive is a Map, post-meet.sh a stub. Run twice: without the
// audio on Drive, and with it (argument `audio`), where the guard reads its size.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-lu-home-'));
const USERDATA = path.join(HOME, 'userData'), REC = path.join(HOME, 'Recordings'), YCAL = path.join(HOME, '.ycal');
for (const d of [USERDATA, REC, path.join(YCAL, 'recordings'), path.join(YCAL, 'bin')]) fs.mkdirSync(d, { recursive: true });
process.env.HOME = HOME;
process.env.CFFIXED_USER_HOME = HOME;
process.env.YCAL_RECORDING_DIR = REC;
fs.writeFileSync(path.join(USERDATA, 'device.json'), JSON.stringify({ cloudStorage: 'local' }));
fs.writeFileSync(path.join(USERDATA, 'settings.json'), JSON.stringify({ ui: { recordingUploadAudio: process.argv[2] === 'audio' } }));
fs.writeFileSync(path.join(YCAL, 'post-meet.sh'), `#!/bin/sh
base="\${1%.m4a}"
printf 'summary of %s\\n' "$(basename "$base")" > "$base.summary.md"
echo "$base.summary.md"
`, { mode: 0o755 });
fs.writeFileSync(path.join(YCAL, 'record-meet.sh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

const drive = globalThis.__ycalLate = new Map();   // name → body; `at` = Drive's times, `stuck` = what it won't delete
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
  './driveAppData': `const d = globalThis.__ycalLate; export class DriveAppDataAPI {
    async list() { return [...d].map(([name, b]) => ({ id: name, name, size: String(b.length), modifiedTime: d.at.get(name) })); }
    async file(name) { return d.has(name) ? { id: name, name, size: String(d.get(name).length), modifiedTime: d.at.get(name) } : null; }
    async modifiedTime(id) { return d.at.get(id); }
    async read(id) { return d.get(id); }
    async upsert(name, body) { return (await this.write(name, body)).id; }
    async write(name, body) { await d.onUpsert?.(name); if (d.down) throw new Error('offline'); d.put(name, body); return { id: name, modifiedTime: d.at.get(name) }; }
    async delete(id) { if (d.stuck?.test(id)) throw new Error('503'); d.delete(id); }
  }`,
};
const built = await esbuild.build({
  stdin: { contents: `export * as MR from './src/main/meetRecorder.ts'; export * as M from './src/main/recordingMerge.ts';`, resolveDir: ROOT, loader: 'ts' },
  bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent', alias: { '@shared': path.join(ROOT, 'src/shared') },
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  plugins: [{ name: 'stubs', setup(b) {
    // Only the archive's own Drive access; the rest of the recorder asks for none here.
    b.onResolve({ filter: /^(electron|\.\/(auth|tokenStore|driveAppData))$/ }, (x) => (x.path === 'electron' || /(meetingArchive|meetRecorder|mergeSyncDrive)\.ts$/.test(x.importer) ? { path: x.path, namespace: 'stub' } : undefined));
    b.onLoad({ filter: /.*/, namespace: 'stub' }, (x) => ({ contents: stubs[x.path], loader: 'js' }));
  } }],
});
const bundle = path.join(HOME, 'bundle.mjs');
fs.writeFileSync(bundle, built.outputFiles[0].text);
const { MR, M } = await import(bundle);
if (os.homedir() !== HOME || MR.recordingsDir() !== REC) { console.error('STOP: HOME not switched'); process.exit(2); }

let pass = 0, fail = 0;
const check = (name, ok, got) => { if (ok) { pass++; console.log(`ok       ${name}`); } else { fail++; console.error(`FAIL     ${name}\n  got ${JSON.stringify(got)}`); } };
const at = (hm) => Date.parse(`2026-12-18T${hm}:00+08:00`);
const EV = 'cal-1';
const take = (hhmm, size, { transcript = true, summary = true } = {}) => {
  const stem = `2026-12-18_${hhmm}__Weekly__${EV}`, b = path.join(REC, stem), hm = `${hhmm.slice(0, 2)}:${hhmm.slice(2)}`;
  fs.writeFileSync(`${b}.m4a`, 'x'.repeat(size));
  if (transcript) fs.writeFileSync(`${b}.transcript.txt`, `[00:01] Me: in ${stem}\n`);
  if (summary) fs.writeFileSync(`${b}.summary.md`, `summary of ${stem}\n`);
  M.writeSegmentInfo(`${b}.m4a`, { eventId: EV, title: 'Weekly', meetCode: null, startedAt: at(hm), endedAt: at(hm) + 60_000, reason: 'x' });
  return b;
};
const owed = (b, more = {}) => fs.writeFileSync(`${b}.upload-pending.json`, JSON.stringify({ eventId: EV, title: 'Weekly', accountId: 'acct', ...more }));
const due = (b) => fs.writeFileSync(`${b}.summary-pending.json`, JSON.stringify({ eventId: EV, title: 'Weekly', accountId: 'acct', attempts: 1, lastAttemptAt: '2026-01-01T00:00:00Z' }));
const onDrive = () => ['transcript.txt', 'summary.md'].map((k) => /2026-12-18_(\d{4})/.exec(String(drive.get(`meet__${EV}.${k}`) ?? ''))?.[1] ?? null).join();
const fresh = () => { drive.clear(); drive.onUpsert = undefined; for (const f of fs.readdirSync(REC)) fs.rmSync(path.join(REC, f), { recursive: true, force: true }); };
const sent = async (b) => { owed(b); await MR.retryPendingUploads(); return onDrive(); };

{
  fresh();
  const a = take('1000', 1000), l = take('1100', 970, { summary: false });
  const first = await sent(a);
  due(l);
  const r = await MR.retryPendingSummaries();
  check('the smaller recording\'s summary is made later: Drive keeps the one Notes shows, the summary stays here',
    first === '1000,1000' && r.retried === 1 && onDrive() === '1000,1000' && fs.existsSync(`${l}.summary.md`) && !fs.existsSync(`${l}.upload-pending.json`), { first, r, now: onDrive() });
  const again = await sent(l);
  check('…nor does its late upload replace it, and it is not tried forever', again === '1000,1000' && !fs.existsSync(`${l}.upload-pending.json`), again);
  owed(l, { force: true }); await MR.retryPendingUploads();
  check('…nor one an unmerge left owing, now that another recording is shown', onDrive() === '1000,1000', onDrive());
  await MR.resummarizeRecording(EV, `${l}.m4a`, 'Weekly', 'acct');
  check('the user re-summarizes the smaller one: it goes up, as asked', onDrive() === '1100,1100', onDrive());
}
for (const since of [false, true]) {
  fresh();
  const a = take('1000', 1000), l = take('1100', 900);
  await sent(a);
  drive.down = true;
  await MR.resummarizeRecording(EV, `${l}.m4a`, 'Weekly', 'acct');
  await MR.retryPendingUploads();   // fails once more
  drive.down = false;
  const waits = fs.existsSync(`${l}.upload-pending.json`) && onDrive() === '1000,1000';
  if (since) { await new Promise((r) => setTimeout(r, 5)); const m = fs.readFileSync(`${l}.upload-pending.json`); fs.rmSync(`${l}.upload-pending.json`); await sent(a); fs.writeFileSync(`${l}.upload-pending.json`, m); }
  await MR.retryPendingUploads();
  check(`the user re-summarizes the smaller one while Drive is away: ${since ? 'the bigger one was uploaded again since, so that one stays' : 'it goes up on a later try'}`,
    waits && onDrive() === (since ? '1000,1000' : '1100,1100') && !fs.existsSync(`${l}.upload-pending.json`), { waits, now: onDrive() });
}
{
  // Drive takes the transcript and the metadata only, twice: the metadata is this very recording's by then
  fresh();
  const a = take('1000', 1000), l = take('1100', 900);
  await sent(a);
  drive.onUpsert = (n) => { if (/summary|audio/.test(n)) throw new Error('503'); };
  await MR.resummarizeRecording(EV, `${l}.m4a`, 'Weekly', 'acct');
  await MR.retryPendingUploads();
  const waits = fs.existsSync(`${l}.upload-pending.json`);
  drive.onUpsert = undefined;
  await MR.retryPendingUploads();
  check('…while only part of it gets through, twice: the rest follows', waits && onDrive() === '1100,1100' && [undefined, 900].includes(drive.get(`meet__${EV}.audio.m4a`)?.length), { waits, now: onDrive() });
}
for (const metaToo of [true, false]) {
  // another Mac's note lands while the upload is still waiting to fail (all of it, or all but the metadata)
  fresh();
  const l = take('1100', 900), name = (k) => `meet__${EV}.${k}`;
  let landed = false;
  drive.onUpsert = async (n) => {
    if (!landed) {
      landed = true;
      await new Promise((r) => setTimeout(r, 5));
      put(name('transcript.txt'), '2026-12-18_0900'); put(name('summary.md'), '2026-12-18_0900');
      put(name('meta.json'), JSON.stringify({ hostname: 'air', audioBytes: 2000, uploadedAt: new Date().toISOString() }));
      await new Promise((r) => setTimeout(r, 5));
    }
    if (metaToo || !/meta/.test(n)) throw new Error('timeout');
  };
  await MR.resummarizeRecording(EV, `${l}.m4a`, 'Weekly', 'acct');
  drive.onUpsert = undefined;
  await MR.retryPendingUploads();
  check(`…while another Mac\'s bigger note lands during the failing upload${metaToo ? '' : ', of which only the metadata could get through'}: that one stays`, landed && onDrive() === '0900,0900', { landed, now: onDrive() });
}
{
  // …between this Mac's transcript and its summary, which then fails: half of each would be left, and the retry would finish ours
  fresh();
  const l = take('1100', 900), name = (k) => `meet__${EV}.${k}`;
  let landed = false;
  drive.onUpsert = async (n) => {
    if (!/summary/.test(n)) return;
    if (!landed) {
      landed = true;
      await new Promise((r) => setTimeout(r, 5));
      put(name('transcript.txt'), '2026-12-18_0900'); put(name('summary.md'), '2026-12-18_0900'); if (drive.has(name('audio.m4a')) || process.argv[2] === 'audio') put(name('audio.m4a'), 'x'.repeat(2000));
      put(name('meta.json'), JSON.stringify({ hostname: 'air', audioBytes: 2000, uploadedAt: new Date().toISOString() }));
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error('timeout');
  };
  await MR.resummarizeRecording(EV, `${l}.m4a`, 'Weekly', 'acct');
  drive.onUpsert = undefined;
  const meta = () => JSON.parse(String(drive.get(name('meta.json')))).hostname;
  const first = [onDrive(), meta(), fs.existsSync(`${l}.upload-pending.json`)].join();
  await MR.retryPendingUploads();
  check('…while another Mac\'s bigger note lands after part of ours got through: that one stays whole, now and after the retry',
    landed && first === '0900,0900,air,true' && onDrive() === '0900,0900' && meta() === 'air', { landed, first, now: onDrive(), meta: meta() });
}
{
  fresh();
  const l = take('1100', 970); await sent(l);
  const a = take('1000', 1000);
  check('the bigger one goes up last: it replaces the smaller', (await sent(a)) === '1000,1000', onDrive());
}
{
  fresh();
  take('1000', 1000); const l = take('1100', 970);
  check('the bigger one never reached Drive: the smaller still goes up, better than nothing', (await sent(l)) === '1100,1100', onDrive());
}
{
  fresh();
  const a = take('1000', 1000); await sent(a);
  fs.writeFileSync(`${a}.m4a`, 'x'.repeat(970));
  fs.writeFileSync(`${a}.summary.md`, 'summary of 2026-12-18_1000 again\n');
  await sent(a);
  check('the only recording, encoded again a little smaller: goes up as before', /again/.test(String(drive.get(`meet__${EV}.summary.md`))), onDrive());
}
{
  fresh();
  const a = take('1000', 1000); await sent(a);
  fs.rmSync(`${a}.transcript.txt`);
  const l = take('1100', 970);
  check('the bigger one has no transcript: it does not hold the other back', (await sent(l)) === '1100,1100', onDrive());
}
{
  // Unmerge: Drive deleted half of the merged note, then another Mac put a summary there and never its metadata
  fresh();
  const ids = [take('1000', 1000), take('1100', 970)].map((b) => path.basename(b)), into = 'cal-club';
  await MR.mergeRecordingsCli(ids, { dryRun: false, force: false, into, title: 'Club', accountId: 'acct', hideSegments: true });
  const rec = path.join(REC, fs.readdirSync(REC).find((n) => n.endsWith(`__${into}.m4a`)));
  const there = () => [...drive.keys()].filter((k) => k.includes(into) && /transcript|summary/.test(k)).length;
  const up = there();
  drive.stuck = /summary|meta/;
  const first = await MR.unmergeRecordingCli(into, { dryRun: false }); drive.stuck = null;
  put(`meet__${into}.summary.md`, 'air');
  const second = await MR.unmergeRecordingCli(into, { dryRun: false });
  const said = !first.ok && !second.ok && /which Mac/.test(second.text) && /half an hour/.test(second.text) && String(drive.get(`meet__${into}.summary.md`)) === 'air';
  await MR.retryPendingUploads();
  const third = await MR.unmergeRecordingCli(into, { dryRun: false });
  check('unmerge refused because nobody says whose the files are: not for good. The merged note goes back up, and then it works',
    up === 2 && said && third.ok && there() === 0 && !fs.existsSync(rec), { up, first, second, third, left: there() });
}

// A merge filed under its own event, where Drive holds that event's note from another Mac.
const name = (k) => `meet__${EV}.${k}`;
const air = (audioBytes = 5000, meta = true) => {
  put(name('transcript.txt'), '2026-12-18_0900'); put(name('summary.md'), '2026-12-18_0900');
  if (meta) put(name('meta.json'), JSON.stringify({ hostname: 'air', audioBytes, uploadedAt: new Date().toISOString() }));
};
const pair = () => [take('1000', 1000), take('1100', 970)];
const merge = (bases, more = {}) => MR.mergeRecordingsCli(bases.map((b) => path.basename(b)), { dryRun: false, force: false, accountId: 'acct', hideSegments: true, ...more });
// No calendar here to find the account in: the upload waits, and goes once it is known.
const unmerge = async (b) => {
  const u = await MR.unmergeRecordingCli(path.basename(b), { dryRun: false }), f = `${b}.upload-pending.json`;
  fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f)), accountId: 'acct' }));
  await MR.retryPendingUploads();
  return u;
};
const mergedUp = () => /merged transcript/.test(String(drive.get(name('transcript.txt'))));
const pendingOf = (b) => fs.existsSync(`${b}.upload-pending.json`);
for (const size of [5000, 10]) {
  fresh();
  const [a, l] = pair(); air(size);
  const dry = await merge([a, l], { dryRun: true }), r = await merge([a, l]);
  check(`merge, and Drive has another Mac's ${size > 1000 ? 'bigger' : 'smaller'} note: refused, the preview too, with the reason; nothing written`,
    !dry.ok && !r.ok && /another Mac \(air/.test(r.refused) && /Re-summarize/.test(r.refused) && r.refused === dry.refused && onDrive() === '0900,0900' && !fs.existsSync(`${a}.merge.json`) && !fs.existsSync(`${l}.merged-into.json`), { dry, r, now: onDrive() });
  await MR.resummarizeRecording(EV, `${a}.m4a`, 'Weekly', 'acct');
  const after = await merge([a, l]);
  check('…and what the reason says to do works: Re-summarize here first, then the merge goes up', after.ok && mergedUp(), { after, now: onDrive() });
}
{
  fresh();
  const [a, l] = pair(); air();
  const r = await merge([a, l], { force: true });
  check('…--force merges on this Mac only: the other note stays on Drive', r.ok && fs.existsSync(`${a}.merge.json`) && onDrive() === '0900,0900' && !pendingOf(a), { r, now: onDrive() });
  await MR.resummarizeRecording(EV, `${a}.m4a`, 'Weekly', 'acct');
  check('…until the user re-summarizes the merged note', mergedUp(), onDrive());
}
for (const [own, theirs] of [[true, 5000], [false, 5000], [true, 10]]) {
  // Merged on this Mac only, then unmerged: what goes back up is not owed to the other Mac's place.
  fresh();
  const b = [take('1000', 1000, { summary: own }), take('1100', 970)]; air(theirs);
  const r = await merge(b, { force: true }), kept = onDrive() === '0900,0900';
  const u = await unmerge(b[0]);
  check(`…and unmerged again${own ? '' : ' (its own summary made first)'}: the other Mac's ${theirs > 1000 ? 'bigger note stays' : 'smaller note gives way, as to any bigger recording'}`,
    r.ok && kept && u.unmerged && onDrive() === (theirs > 1000 ? '0900,0900' : '1000,1000') && !pendingOf(b[0]), { r, u, now: onDrive() });
}
for (const away of [false, true]) {
  // The unmerge still owes its upload, and the user presses Re-summarize (which fails once more, or not).
  fresh();
  const [a, l] = pair(); air();
  await merge([a, l], { force: true });
  await MR.unmergeRecordingCli(path.basename(a), { dryRun: false });
  const owes = JSON.parse(fs.readFileSync(`${a}.upload-pending.json`)).force === true;
  drive.down = away; await MR.resummarizeRecording(EV, `${a}.m4a`, 'Weekly', 'acct'); drive.down = false;
  await MR.retryPendingUploads();
  check(`the user re-summarizes a recording whose unmerge still waits to upload${away ? ', Drive away' : ''}: it replaces the other Mac's note, as asked`, owes && onDrive() === '1000,1000' && !pendingOf(a), { owes, now: onDrive() });
}
{
  fresh();
  const b = pair(); await merge(b);
  const up = mergedUp(), u = await unmerge(b[0]);
  check('a merged note that did go up is replaced by the recording\'s own when unmerged', up && u.unmerged && onDrive() === '1000,1000', { u, now: onDrive() });
}
for (const size of [5000, 10]) {
  // Drive away while merging; the other Mac's note is there when it is back.
  fresh();
  const [a, l] = pair();
  drive.down = true;
  const r = await merge([a, l]);
  drive.down = false;
  const waits = pendingOf(a);
  air(size);
  await MR.retryPendingUploads();
  check(`merged offline, and another Mac's ${size > 1000 ? 'bigger' : 'smaller'} note came first: it stays, not tried forever`, r.ok && waits && onDrive() === '0900,0900' && !pendingOf(a), { r, waits, now: onDrive() });
  due(a);
  await MR.retryPendingSummaries();
  check('…nor does a later summary retry of the merged note replace it', onDrive() === '0900,0900', onDrive());
}
{
  // yCal quit during the merged summary: the resumed run is still the merge's.
  fresh();
  const [a, l] = pair();
  drive.down = true; await merge([a, l]); drive.down = false;
  fs.rmSync(`${a}.upload-pending.json`);
  const unsummarized = () => { const f = `${a}.merge.json`; fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f)), summarized: false })); };
  const resume = async (more) => {
    unsummarized();
    fs.writeFileSync(`${a}.post-pending.json`, JSON.stringify({ eventId: EV, title: 'Weekly', accountId: 'acct', summaryOnly: true, explicit: true, ...more }));
    MR.forgetRecordingStatus(EV);   // as after a relaunch
    MR.resumePendingPostProcess();
    for (let i = 0; i < 400 && MR.isEventInPipeline(EV); i++) await new Promise((r) => setTimeout(r, 25));
  };
  air();
  for (const [what, more] of [['', { mergeRun: true }], [' (its marker is from an older yCal)', {}]]) {
    await resume(more);
    check(`the merged summary, resumed after yCal quit in the middle of it${what}: the other Mac's note stays`, onDrive() === '0900,0900' && !pendingOf(a), onDrive());
  }
  unsummarized();
  await MR.resummarizeRecording(EV, `${a}.m4a`, 'Weekly', 'acct');
  check('the merged summary had failed, and the user presses Re-summarize: it replaces the other note the first time', mergedUp() && !pendingOf(a), onDrive());
}
{
  // The user's own Re-summarize of the merged note, failing first: as asked, on the retry too.
  fresh();
  const [a, l] = pair(); air();
  await merge([a, l], { force: true });
  drive.down = true; await MR.resummarizeRecording(EV, `${a}.m4a`, 'Weekly', 'acct'); drive.down = false;
  await MR.retryPendingUploads();
  check('the user re-summarizes the merged note while Drive is away: it replaces the other Mac\'s later', mergedUp() && !pendingOf(a), onDrive());
}
{
  // Files without metadata: another Mac in the middle of its upload, or one that failed.
  fresh();
  const [a, l] = pair(); air(5000, false);
  const r = await merge([a, l]);
  const kept = !r.ok && /a Mac it does not name/.test(r.refused);
  drive.clear(); drive.down = true; await merge([a, l]); drive.down = false;
  air(5000, false);
  await MR.retryPendingUploads();
  const waits = onDrive() === '0900,0900' && pendingOf(a);
  air();
  await MR.retryPendingUploads();
  check('nothing on Drive says whose the note is: the merged one waits, and stops once it does', kept && waits && onDrive() === '0900,0900' && !pendingOf(a), { r, waits, now: onDrive() });
}
{
  // Our own notes never stand in the way, however little Drive says about them.
  for (const [what, change] of [
    ['as uploaded', () => {}],
    ['from when this Mac had another name', (m) => { m.hostname = 'mac.lan'; }],
    ['from before the metadata named the Mac', (m) => { delete m.hostname; delete m.audioBytes; }],
    ['whose metadata never got through', null],
  ]) {
    fresh();
    const [a, l] = pair(); await sent(a);
    if (change) { const m = JSON.parse(String(drive.get(name('meta.json')))); change(m); put(name('meta.json'), JSON.stringify(m)); } else drive.delete(name('meta.json'));
    const r = await merge([a, l]);
    check(`merge over this Mac's own note, ${what}: it goes up`, r.ok && mergedUp() && !pendingOf(a), { r, now: onDrive() });
  }
  fresh();
  const [a, l] = [take('1000', 900), take('1100', 5000)]; await sent(l);
  drive.onUpsert = () => { throw new Error('503'); };
  const r = await merge([a, l]);
  drive.onUpsert = undefined;
  await MR.retryPendingUploads();
  check('…also on a retry, where the note there is this Mac\'s bigger second recording', r.ok && mergedUp() && !pendingOf(a), { r, now: onDrive() });
}

// ── somebody else's files where our metadata still is, and what a retry may do ──
const AUDIO = process.argv[2] === 'audio';
const tick = () => new Promise((r) => setTimeout(r, 5));
{
  // The user's request failed; on its retry another Mac's note lands between two files.
  fresh();
  const l = take('1100', 900);
  drive.down = true; await MR.resummarizeRecording(EV, `${l}.m4a`, 'Weekly', 'acct'); drive.down = false;
  let landed = false;
  drive.onUpsert = async (n) => { if (!landed && /summary/.test(n)) { landed = true; await tick(); air(2000); await tick(); } };
  await MR.retryPendingUploads(); drive.onUpsert = undefined;
  await MR.retryPendingUploads(); await MR.retryPendingUploads();
  check('…also when it lands during a retry of what the user asked for: that one stays', landed && !pendingOf(l) && /0900/.test(String(drive.get(name('transcript.txt')))) && JSON.parse(String(drive.get(name('meta.json')))).hostname === 'air', { landed, now: onDrive() });
}
if (AUDIO) {
  // Its files got there, its metadata did not: ours, from a half-done try, still says "this Mac".
  fresh();
  const l = take('1100', 900);
  drive.onUpsert = (n) => { if (/audio/.test(n)) throw new Error('503'); };
  await MR.resummarizeRecording(EV, `${l}.m4a`, 'Weekly', 'acct'); drive.onUpsert = undefined;
  const waits = pendingOf(l);
  await tick(); air(2000, false); put(name('audio.m4a'), 'y'.repeat(2000));
  await MR.retryPendingUploads();
  check('another Mac\'s bigger recording is there under this Mac\'s metadata: a retry of what the user asked for leaves it', waits && onDrive() === '0900,0900' && drive.get(name('audio.m4a')).length === 2000, { waits, now: onDrive() });
}
{
  // Asked for, failed, and then something else of yCal's uploads the same recording.
  fresh();
  const a = take('1000', 1000), l = take('1100', 900); await sent(a);
  drive.down = true; await MR.resummarizeRecording(EV, `${l}.m4a`, 'Weekly', 'acct'); drive.down = false;
  fs.rmSync(`${l}.summary.md`); due(l); await MR.retryPendingSummaries();
  check('the user\'s request still waits when a later automatic run uploads the recording: it is done, not dropped', onDrive() === '1100,1100' && !pendingOf(l), onDrive());
}
// ── whose note is it, when the metadata does not settle it ──
{
  fresh();
  const [a, l] = [take('1000', 900), take('1100', 5000)]; await sent(l);
  const m = JSON.parse(String(drive.get(name('meta.json')))); m.hostname = 'mac.lan'; delete m.deviceId; put(name('meta.json'), JSON.stringify(m));
  const r = await merge([a, l]);
  check('this Mac had another name when it uploaded the other of the two recordings: still its own, the merge goes up', r.ok && mergedUp() && !pendingOf(a), { r, now: onDrive() });
}
{
  fresh();
  const [a, l] = pair(); air(); put(name('meta.json'), JSON.stringify({ hostname: 'air', uploadedAt: new Date().toISOString(), origin: 'meet-recording' }));
  const r = await merge([a, l]);
  check('a note made from the Meet recording is nobody\'s: replaced, as by any real recording', r.ok && mergedUp() && !pendingOf(a), { r, now: onDrive() });
}
{
  fresh();
  const [a, l] = pair(); air(); put(name('meta.json'), JSON.stringify({ audioBytes: 5000, uploadedAt: new Date().toISOString() }));
  const r = await merge([a, l]);
  drive.down = true; await merge([a, l]); drive.down = false; await MR.retryPendingUploads();
  check('an old note that names no Mac and matches nothing here: not replaced, and the refusal says why', !r.ok && /a Mac it does not name/.test(r.refused) && onDrive() === '0900,0900' && !pendingOf(a), { r, now: onDrive() });
}
{
  fresh();
  const [a, l] = pair();
  drive.down = true; await merge([a, l]); drive.down = false; air(5000, false);
  globalThis.__told = [];
  for (let i = 0; i < 3; i++) await MR.retryPendingUploads();
  const f = `${a}.upload-pending.json`, m = JSON.parse(fs.readFileSync(f)), quiet = globalThis.__told.length === 0;
  fs.writeFileSync(f, JSON.stringify({ ...m, unclearSince: m.unclearSince - 25 * 3600_000 }));
  for (let i = 0; i < 3; i++) await MR.retryPendingUploads();
  check('files that never say whose they are: tried for a day without a word, then given up and told once', quiet && !pendingOf(a) && onDrive() === '0900,0900' && globalThis.__told.length === 1, { told: globalThis.__told, now: onDrive() });
}
{
  // This Mac's note was there first, metadata and all; then another Mac's files, and not (yet) its metadata.
  fresh();
  const [a, l] = pair(); await sent(a);
  drive.down = true; const r = await merge([a, l]); drive.down = false; await tick(); air(5000, false);
  await MR.retryPendingUploads();
  const waits = pendingOf(a) && onDrive() === '0900,0900';
  await tick(); air(); await MR.retryPendingUploads();
  check('another Mac\'s files newer than this Mac\'s metadata there: the merged note waits, and stays here once theirs arrives', r.ok && waits && onDrive() === '0900,0900' && !pendingOf(a), { r, waits, now: onDrive() });
}
for (const force of [false, true]) {
  // Merged into another event; a note of an older yCal, which knows no marks, came first.
  fresh();
  const ids = pair().map((b) => path.basename(b)), into = 'cal-club', file = `meet__${into}.transcript.txt`;
  const theirs = () => { put(file, '2026-12-18_0900'); put(`meet__${into}.summary.md`, 'air'); put(`meet__${into}.meta.json`, JSON.stringify({ hostname: 'air', audioBytes: 10, uploadedAt: new Date().toISOString() })); };
  if (force) theirs();
  const run = MR.mergeRecordingsCli(ids, { dryRun: false, force, into, title: 'Club', accountId: 'acct', hideSegments: true });
  if (!force) { for (let i = 0; i < 400 && !fs.readdirSync(REC).some((n) => n.endsWith(`__${into}.merge.json`)); i++) await new Promise((r) => setTimeout(r, 1)); theirs(); }
  const r = await run;
  const up = /merged transcript/.test(String(drive.get(file)));
  check(force ? 'merged into an event with --force: the note there is replaced, as it says' : 'merged into another event, whose note from another Mac landed during the summary: it stays', r.ok && up === force, { r, up });
}

fs.rmSync(HOME, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
