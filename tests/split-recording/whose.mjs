// Whose is it? Splitting, undoing and deleting a part, with another Mac's files
// on the same Drive or the user's own files in split-originals, through the REAL
// meetRecorder.ts, meetingArchive.ts and notesStore.ts (Drive is a Map).
//
//   npm run test:split-recording          node tests/split-recording/whose.mjs [case]
//
// The way this is wrong: something this split did not make is deleted or written
// over. Each case is a process of its own, two at a time.
import { execFile, execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import * as esbuild from 'esbuild';

const CASES = ['folder', 'dry', 'flaky', 'window', 'twotakes', 'dup', 'mixed', 'voices', 'driveonly', 'last', 'extra', 'claim', 'unreadable', 'summary', 'undo', 'both', 'undowins', 'undolate', 'voicesgo', 'between', 'empty', 'othercase', 'merged', 'going', 'copied'];
const mode = process.argv[2];
if (!mode) {
  let failed = 0; const todo = [...CASES];
  await Promise.all([0, 1].map(async () => { for (let c; (c = todo.shift());) await new Promise((r) => execFile(process.execPath, [fileURLToPath(import.meta.url), c], { timeout: 180_000 }, (e, out, err) => { if (e) { failed++; console.error(err.split('\n').filter((l) => !/DEP0040|trace-deprecation/.test(l)).join('\n').trim() || `FAIL     ${c}: ${e.message}`); } process.stdout.write(out); r(); })); }));
  console.log(`\n${CASES.length - failed} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
}
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-whose-home-'));
const USERDATA = path.join(HOME, 'userData'), REC = path.join(HOME, 'Recordings'), YCAL = path.join(HOME, '.ycal');
for (const d of [USERDATA, REC, path.join(YCAL, 'recordings'), path.join(YCAL, 'bin')]) fs.mkdirSync(d, { recursive: true });
process.env.HOME = HOME;
process.env.CFFIXED_USER_HOME = HOME;
process.env.YCAL_RECORDING_DIR = REC;
fs.writeFileSync(path.join(USERDATA, 'device.json'), JSON.stringify({ cloudStorage: 'local' }));
fs.writeFileSync(path.join(USERDATA, 'settings.json'), JSON.stringify({ ui: { recordingUploadAudio: true, ...(/^voices/.test(mode) ? { recorderVoiceprint: { enabled: true }, recorderDiarize: { enabled: true } } : {}) } }));
fs.writeFileSync(path.join(YCAL, 'post-meet.sh'), `#!/bin/sh
base="\${1%.m4a}"
[ -e "$HOME/nowhisper" ] && [ "$YCAL_SUMMARY_ONLY" != 1 ] && { echo "whisper failed" >&2; exit 1; }
[ "$YCAL_SUMMARY_ONLY" = 1 ] || printf '[00:03] SPK1: a talk\\n[01:12] SPK2: crates\\n' > "$base.transcript.txt"
case "$base" in *ev2) [ -e "$HOME/noclaude2" ] && { echo login >&2; exit 1; };; esac
echo "$base" >> "$HOME/runs"
[ "$YCAL_SUMMARY_ONLY" = 1 ] && [ -e "$HOME/noclaude" ] && { echo login >&2; exit 1; }
printf 'summary of %s\\n' "$(basename "$base")" > "$base.summary.md"
echo "$base.summary.md"
`, { mode: 0o755 });
fs.writeFileSync(path.join(YCAL, 'record-meet.sh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

const drive = globalThis.__ycalSplit = new Map();   // name → body; `at` = Drive's times, `stuck` = what it won't delete
Object.assign(drive, { at: new Map(), stuck: null, md5: (b) => createHash('md5').update(b).digest('hex') });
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
  './driveAppData': `const d = globalThis.__ycalSplit; const nm = (id) => id.split('#')[0]; export class DriveAppDataAPI {
    async list() { await d.tick?.('list'); await d.onList?.(); if (d.down) throw new Error('offline'); return [...d].map(([id, b]) => ({ id, name: nm(id), size: String(b.length), modifiedTime: d.at.get(id), createdTime: d.at.get(id), md5Checksum: d.md5(b) })); }
    async file(name) { await d.tick?.('file', name); await d.onFile?.(name); if (d.down) throw new Error('offline'); const id = [...d.keys()].find((k) => nm(k) === name); return id ? { id, name, size: String(d.get(id).length), modifiedTime: d.at.get(id) } : null; }
    async modifiedTime(id) { await d.tick?.('mtime', id); return d.at.get(id); }
    async read(id) { await d.tick?.('read', id); await d.onRead?.(id); return d.get(id); }
    async upsert(name, body) { return (await this.write(name, body)).id; }
    async write(name, body) { const f = await this.file(name); await d.tick?.('upsert', name); await d.onUpsert?.(name); const id = f?.id ?? name; (d.log ??= []).push('write ' + id); d.put(id, body); return { id, modifiedTime: d.at.get(id) }; }
    async delete(id) { await d.tick?.('delete', id); await d.onDelete?.(id); (d.log ??= []).push('delete ' + id); d.delete(id); }
` + `  }`,
};
const START = new Date(2026, 0, 5, 10, 0, 0).getTime(), iso = (m) => new Date(START + m * 60000).toISOString();
stubs['./calendar'] = `const ev = (id, title, a, b) => ({ id, title, accountId: 'acct', calendarId: 'c', start: a, end: b, allDay: false, attendees: [], location: null, description: null });
export async function listEvents() { return { events: [ev('ev1', 'Harbor Weekly', '${iso(0)}', '${iso(3)}'), ev('ev2', 'Ada / Bo', '${iso(3)}', '${iso(6)}')], failures: [], read: [] }; }
export async function findEventAccount() { return 'acct'; } export * from ${JSON.stringify(path.join(ROOT, 'src/main/calendar.ts'))};`;
const built = await esbuild.build({
  stdin: { contents: `export * as MR from './src/main/meetRecorder.ts'; export * as M from './src/main/recordingMerge.ts'; export { getNote, deleteNote, listNotes } from './src/main/notesStore.ts'; export * as O from './src/main/notesOverlayStore.ts'; export * as V from './src/main/voiceprintStore.ts';`, resolveDir: ROOT, loader: 'ts' },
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
const { MR, M, getNote, deleteNote, listNotes, O, V } = await import(bundle);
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
const split = () => MR.splitRecordingCli('ev1', { cutSec: 180, into: 'ev2', dryRun: false }), state = () => JSON.stringify([[...drive].map(([k, v]) => [k, drive.md5(v)]), fs.readdirSync(REC, { recursive: true }).sort()]);

const settled = async () => { await until(() => !pend().some((f) => /post-pending|summary-pending/.test(f))); await MR.retryPendingUploads(); await until(() => !pend().length, 4000); await new Promise((r) => setTimeout(r, 300)); };
const theirs = (ev, bytes = 9_000_000) => { put('meet__' + ev + '.transcript.txt', '[00:01] Me: recorded on the other Mac'); put('meet__' + ev + '.summary.md', 'THE OTHER MAC'); put('meet__' + ev + '.audio.m4a', Buffer.alloc(bytes));
  put('meet__' + ev + '.meta.json', JSON.stringify({ eventId: ev, title: 'x', startedAt: START, uploadedAt: new Date().toISOString(), sizes: {}, audioBytes: bytes, hostname: 'other-mac', deviceId: 'other' })); };

const own = (dir) => fs.readdirSync(path.join(REC, 'split-originals', dir), { recursive: true }).sort().join();
const kept = () => fs.existsSync(path.join(REC, 'split-originals')) && fs.readdirSync(path.join(REC, 'split-originals'), { recursive: true }).some((f) => /^2026[^/]*__ev1\/2026[^/]*__ev1\.m4a$/.test(f));
const A = (ev, k) => ({ 'transcript.txt': /recorded on the other Mac/, 'summary.md': /^THE OTHER MAC$/, 'meta.json': /other-mac/ })[k]?.test(String(drive.get(`meet__${ev}.${k}`))) ?? drive.get(`meet__${ev}.${k}`)?.length === 9_000_000;
const ALL = ['transcript.txt', 'summary.md', 'audio.m4a', 'meta.json'], theirsStay = (ev) => ALL.every((k) => A(ev, k));
const refused = async (what, re) => { const was = state(), r = await split(); check(what, !r.ok && re.test(r.text) && state() === was, r); };
const mark = (o) => put('note-merge.ev2.other.json', JSON.stringify({ v: 1, eventId: 'ev2', mergeId: 'm1', deviceId: 'other', hostname: 'other-mac', ready: false, hides: [], ...o }));
const speak = (ev) => { const f = path.join(HOME, 'v.voices.json'); fs.writeFileSync(f, JSON.stringify({ version: 1, mode: 'remote', speakers: { SPK1: { v: Array.from({ length: 256 }, (_, i) => (i === 1 ? 1 : 0)), secs: 60 } } })); V.ingestVoicesSidecar(ev, f, Date.now()); };
const wholeHere = () => fs.existsSync(`${b}.m4a`) && fs.statSync(`${b}.m4a`).size > whole * 0.99;
const cases = {
  // the user's own folders among the originals
  async folder() {
    const mk = (d, files) => { fs.mkdirSync(path.join(REC, 'split-originals', d, 'new'), { recursive: true }); for (const [n, b] of Object.entries(files)) fs.writeFileSync(path.join(REC, 'split-originals', d, n), b); };
    mk('my copies', { 'board meeting.m4a': 'the only copy' }); mk('with new', { 'new/a.m4a': 'mine' }); mk('left bare', {});
    mk('begun', { 'split.json': JSON.stringify({ version: 1, state: 'making', key: 'begun' }), 'new/x.m4a': 'x', 'on-drive.txt': '', 'my notes.txt': 'mine' });
    MR.goOnWithSplits(false);
    check('a launch clears what a split left, by name, and nothing else', own('my copies') === 'board meeting.m4a,new' && own('with new') === 'new,new/a.m4a' && own('begun') === 'my notes.txt' && !fs.existsSync(path.join(REC, 'split-originals', 'left bare')), fs.readdirSync(path.join(REC, 'split-originals'), { recursive: true }));
    const r = await split(); await settled(); check('…and so does a split', r.ok && own('my copies') === 'board meeting.m4a,new' && own('begun') === 'my notes.txt', r);
  },
  async dry() {
    fs.mkdirSync(path.join(REC, 'split-originals', 'begun'), { recursive: true }); fs.writeFileSync(path.join(REC, 'split-originals', 'begun', 'split.json'), '{"version":1,"state":"making","key":"begun"}');
    const was = state(), r = await MR.splitRecordingCli('ev1', { cutSec: 180, into: 'ev2', dryRun: true }); check('a dry run clears nothing', r.ok && state() === was, r);
  },
  // deleting a part for good: the same rules as for any note
  async flaky() {
    await split(); await settled(); for (const k of [...drive.keys()]) if (/ev2/.test(k)) drive.delete(k); theirs('ev2');
    let n = 0; drive.onList = () => { if (++n === 1) throw new Error('timeout'); }; const d = await deleteNote('ev2', null, null); drive.onList = null;
    check('Drive misses its first answer: the other Mac\'s note stays', d.ok && !!d.kept && theirsStay('ev2'), d);
  },
  async window() {
    await split(); await settled(); const snap = path.join(HOME, 'snap'); fs.cpSync(REC, snap, { recursive: true }); const d0 = [...drive], t0 = [...drive.at], lost = []; let tried = 0;
    for (let n = 1; n < 80; n++) {
      for (const f of fs.readdirSync(REC)) fs.rmSync(path.join(REC, f), { recursive: true, force: true }); fs.cpSync(snap, REC, { recursive: true });
      drive.clear(); drive.at.clear(); for (const [k, v] of d0) drive.set(k, v); for (const [k, v] of t0) drive.at.set(k, v);
      let i = 0, at = null; drive.tick = (op) => { if (++i === n) { at = op; if (op !== 'delete') theirs('ev2'); } }; const d = await deleteNote('ev2', 'acct', null); drive.tick = null;
      if (at === null) break; if (at === 'delete') continue; tried++; if (!theirsStay('ev2')) lost.push([n, at, d]);
    }
    check('another Mac uploads before any one request of the delete: its note stays', tried > 10 && !lost.length, { tried, lost });
  },
  async twotakes() {
    await split(); await settled(); for (const k of [...drive.keys()]) if (/ev2/.test(k)) drive.delete(k); theirs('ev2'); const t = path.join(REC, '2026-01-05_1010__Ada-Bo__ev2'); fs.writeFileSync(`${t}.m4a`, Buffer.alloc(8_000_000)); fs.writeFileSync(`${t}.transcript.txt`, '[00:05] Me: the rest of it\n');
    const d = await deleteNote('ev2', 'acct', null); check('the event was recorded here once more: the other Mac\'s note stays all the same', d.ok && d.keptOn === 'other-mac' && theirsStay('ev2') && kept(), d);
  },
  // before anything is cut
  async dup() {
    put('meet__ev1.transcript.txt#2', '[00:01] Me: recorded on the other Mac'); await refused('two files of one name: which is whose can\'t be told', /two files of one name/);
    drive.delete('meet__ev1.transcript.txt#2'); const all = [...drive]; drive.clear(); put('meet__ev1.audio.m4a#2', Buffer.alloc(9)); for (const [k, v] of all) drive.set(k, v); await refused('…whichever is listed first', /two files of one name/);
  },
  async mixed() {
    put('meet__ev1.summary.md', 'THE OTHER MAC'); await refused('another Mac\'s summary beside this recording\'s own transcript', /another Mac's, or can't be told/);
  },
  async voices() {
    speak('ev2'); check('voices are there, for the test', V.hasMeetingVoices('ev2'));
    await refused('voices are stored for the second meeting already', /voices stored/);
  },
  async claim() { mark({ claimedAt: Date.now() }); await refused('another Mac has said it is about to merge that meeting', /merged note of another Mac/); mark({ claimedAt: Date.now() - 40 * 60_000 }); const r = await split(); check('…40 minutes ago, and nothing came of it: cut', r.ok, r); await settled(); },
  async unreadable() { mark({}); drive.onRead = (id) => { if (/note-merge/.test(id)) throw new Error('timeout'); }; await refused('whether it is merged can\'t be read', /can't be asked/); drive.onRead = null; },
  // the whole recording goes only with the last part, and only when that was said
  async driveonly() {
    await split(); await settled(); await deleteNote('ev1', 'acct', null); check('one part deleted: the whole recording stays', kept());
    for (const f of fs.readdirSync(REC)) if (/__ev2\./.test(f)) fs.renameSync(path.join(REC, f), path.join(HOME, f));   // moved away in Finder
    const row = (await listNotes()).find((x) => x.id === 'ev2'); const d = await deleteNote('ev2', 'acct', undefined, false); check('the other\'s files were moved away, its note is deleted: the whole recording stays, for nobody was told it goes', !row?.splitLast && d.ok && kept(), [row, d]);
  },
  async last() {
    await split(); await settled(); await deleteNote('ev1', 'acct', null, false); const d = await deleteNote('ev2', 'acct', null, false), still = kept() && fs.readdirSync(REC).some((f) => /__ev2\.m4a$/.test(f));
    const e = await deleteNote('ev2', 'acct', null, true); check('the window did not know it was the last part: nothing is deleted; told so, all of it is', !d.ok && /Have another look/.test(d.error) && still && e.ok && !kept(), [d, e]);
  },
  async extra() {
    await split(); await settled(); const k = fs.readdirSync(path.join(REC, 'split-originals'))[0]; fs.writeFileSync(path.join(REC, 'split-originals', k, 'my notes.txt'), 'mine');
    await deleteNote('ev1', 'acct', null, false); await deleteNote('ev2', 'acct', null, true); check('both parts deleted: a file the user put beside the whole recording stays', !kept() && own(k) === 'my notes.txt', own(k));
  },
  // what happens on this very Mac while a delete waits for Drive
  async both() {
    await split(); await settled(); let second = null; drive.tick = async (op) => { if (op === 'list' && !second) { second = deleteNote('ev2', 'acct', null, false); await second; } };
    const d = await deleteNote('ev1', 'acct', null, false), e = await second; drive.tick = null;
    check('both parts deleted at once, and neither window said the whole recording goes: it stays, with the part asked for first', e.ok && !d.ok && /Have another look/.test(d.error) && kept() && fs.existsSync(`${b}.m4a`), [d, e]);
  },
  async undowins() {
    await split(); await settled(); let u = null; drive.tick = async (op) => { if (op === 'list' && !u) { u = {}; u = await MR.unsplitRecordingCli('ev2', { dryRun: false }); await until(() => !pend().length, 4000); await new Promise((r) => setTimeout(r, 300)); } };
    const d = await deleteNote('ev1', 'acct', null, false); drive.tick = null; await settled();
    check('the split is undone while a part\'s delete waits: the whole recording stays', u.ok && !d.ok && /changed meanwhile/.test(d.error) && wholeHere(), [u, d]);
  },
  async undolate() {
    O.applyOverlayOps('ev1', [{ field: 'segHtml', key: 'seg-0', value: 'MY EDIT' }]); await split(); await settled(); let u = null; drive.tick = async (op) => { if (op === 'delete' && !u) { u = {}; u = await MR.unsplitRecordingCli('ev2', { dryRun: false }); } };
    const d = await deleteNote('ev1', 'acct', null, false); drive.tick = null; await settled();
    check('…or while its files go from Drive: the whole recording and its edits stay', u.ok && d.ok && !!(d.editsKept || d.kept) && wholeHere() && O.getNotesOverlayFile().notes.ev1?.segHtml?.['seg-0'] === 'MY EDIT', [u, d, O.getNotesOverlayFile().notes.ev1]);
  },
  async voicesgo() {
    speak('ev2'); const t = path.join(REC, '2026-01-05_1004__Ada-Bo__ev2'); fs.writeFileSync(`${t}.m4a`, Buffer.alloc(8000)); fs.writeFileSync(`${t}.transcript.txt`, '[00:05] Me: x\n');
    const had = V.hasMeetingVoices('ev2'), d = await deleteNote('ev2', 'acct', null, false), r = await split(); check('a deleted note takes its voices along, and that meeting can be split into', had && d.ok && !V.hasMeetingVoices('ev2') && r.ok, [had, d, r]); await settled();
  },
  async between() {
    // Owed before the split is asked for; it goes up, all of it, after Drive was looked at.
    fs.writeFileSync(`${b}.upload-pending.json`, JSON.stringify({ eventId: 'ev1', title: 'Harbor Weekly', accountId: 'acct', startedAt: START, force: true })); let lists = 0, gone = false;
    drive.tick = async (op) => { if (op === 'list' && ++lists === 3) { await MR.retryPendingUploads(); gone = !pend().length; } }; const r = await split(); drive.tick = null;
    check('the whole recording went up between the look at Drive and the cut: not cut', gone && !r.ok && wholeHere() && !kept(), [gone, r]);
    const again = await split(); await settled(); const u = await MR.unsplitRecordingCli('ev1', { dryRun: false }); check('…asked again: cut, and it can be undone', again.ok && u.ok, [again, u]);
  },
  async empty() {
    const k = path.join(REC, 'split-originals', path.basename(b)); fs.mkdirSync(path.join(k, 'new'), { recursive: true }); fs.writeFileSync(path.join(k, '.DS_Store'), 'x'); const r = await split(); await settled();
    check('Finder\'s file in what a split left that never began: cut all the same', r.ok && kept(), r);
  },
  async othercase() {
    const o = path.join(REC, 'split-originals'), k = path.basename(b).toLowerCase(); fs.mkdirSync(path.join(o, k), { recursive: true });
    if (fs.existsSync(path.join(o, path.basename(b)))) await refused('an empty folder of that name in other case: the split in it would not be found again', /split before/);
  },
  async merged() {
    const t = path.join(REC, '2026-01-05_1004__Ada-Bo__ev2'); fs.copyFileSync(`${b}.m4a`, `${t}.m4a`); fs.writeFileSync(`${t}.transcript.txt`, '[00:05] Me: the rest of it\n'); let on1 = false;
    drive.tick = (op) => { if (op === 'list' && !on1) { on1 = true; fs.writeFileSync(`${b}.merged-into.json`, '{}'); } }; const d = await deleteNote('ev1', 'acct', null, false); drive.tick = null;
    check('merged into another note while its delete waits: the recording stays', !d.ok && /changed meanwhile/.test(d.error) && wholeHere(), d);
  },
  async going() {
    let p = null; drive.tick = (op) => { if (op === 'list' && !p) { p = MR.reprocessRecording('ev1', `${b}.m4a`, 'Harbor Weekly').catch((e) => e); fs.appendFileSync(`${b}.m4a`, 'x'); } }; const d = await deleteNote('ev1', 'acct', null, false); drive.tick = null;
    check('it is worked on again meanwhile: the delete says to wait, not to try again', !d.ok && /wait for it to finish/.test(d.error) && fs.existsSync(`${b}.m4a`), [d, String(await p)]);
  },
  async copied() {
    await split(); await settled(); const o = path.join(REC, 'split-originals'), k = path.basename(b); fs.cpSync(path.join(o, k), path.join(o, `${k} copy`), { recursive: true });
    const u = await MR.unsplitRecordingCli('ev1', { dryRun: false }); check('the folder of the original was copied in Finder: undone, and the copy stays', u.ok && wholeHere() && fs.existsSync(path.join(o, `${k} copy`, `${k}.m4a`)), u); await settled();
  },
  // the part has no summary of its own yet, so the old one goes from Drive
  async summary() {
    await split(); await settled(); const s = path.join(REC, '2026-01-05_1000__Harbor-Weekly__ev1'), lost = []; let tried = 0; for (const x of ['summary.md', 'note.json']) fs.rmSync(`${s}.${x}`, { force: true });
    const d0 = [...drive], t0 = [...drive.at];
    for (let n = 1; n < 80; n++) {
      drive.clear(); drive.at.clear(); for (const [k, v] of d0) drive.set(k, v); for (const [k, v] of t0) drive.at.set(k, v);
      fs.writeFileSync(`${s}.summary-pending.json`, JSON.stringify({ unmerged: true, eventId: 'ev1', attempts: 1, firstFailedAt: new Date().toISOString(), lastAttemptAt: new Date().toISOString() }));
      fs.writeFileSync(`${s}.upload-pending.json`, JSON.stringify({ eventId: 'ev1', title: 't', accountId: 'acct', startedAt: START, force: true, asked: new Date().toISOString() }));
      let i = 0, at = null; drive.tick = (op) => { if (++i === n) { at = op; if (op !== 'delete' && op !== 'upsert') theirs('ev1'); } }; await MR.retryPendingUploads(); drive.tick = null;
      if (at === null) break; if (at === 'delete' || at === 'upsert') continue; tried++; if (!A('ev1', 'summary.md')) lost.push([n, at]);
    }
    check('another Mac uploads while the old summary is taken off: its summary stays', tried > 10 && !lost.length, { tried, lost });
  },
  async undo() {
    await split(); await settled(); const snap = path.join(HOME, 'snap'); fs.cpSync(REC, snap, { recursive: true }); const d0 = [...drive], t0 = [...drive.at], lost = []; let tried = 0;
    for (let n = 1; n < 80; n++) {
      for (const f of fs.readdirSync(REC)) fs.rmSync(path.join(REC, f), { recursive: true, force: true }); fs.cpSync(snap, REC, { recursive: true });
      drive.clear(); drive.at.clear(); for (const [k, v] of d0) drive.set(k, v); for (const [k, v] of t0) drive.at.set(k, v);
      let i = 0, at = null; drive.tick = (op) => { if (++i === n) { at = op; if (op !== 'delete' && op !== 'upsert') theirs('ev2'); } }; const u = await MR.unsplitRecordingCli('ev1', { dryRun: false }); await until(() => !pend().some((f) => /upload-pending/.test(f)), 400); drive.tick = null; await new Promise((r) => setTimeout(r, 30));
      if (at === null) break; if (at === 'delete' || at === 'upsert') continue; tried++; if (!theirsStay('ev2')) lost.push([n, at, u.text]);
    }
    check('another Mac uploads before any one request of the undo: its note stays', tried > 10 && !lost.length, { tried, lost });
  },
};
await cases[mode]();
fs.rmSync(HOME, { recursive: true, force: true });
if (!bad) console.log(`ok       ${mode}`); process.exit(bad ? 1 : 0);
