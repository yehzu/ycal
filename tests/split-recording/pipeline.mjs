// The second half of npm run test:split-recording: a split and its undo through
// the REAL recorder (src/main/meetRecorder.ts bundled, in a throwaway HOME, as
// in tests/merge-pipeline) with real ffmpeg, a fake post-meet.sh, and Drive and
// the calendar as stubs. What it shows: each part's note is made from its own
// words and goes to Drive under its own event, and an undo takes the second away.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-sp-home-'));
const USERDATA = path.join(HOME, 'userData'), REC = path.join(HOME, 'Recordings'), YCAL = path.join(HOME, '.ycal'), STUB = path.join(HOME, 'stub');
for (const d of [USERDATA, REC, STUB, path.join(YCAL, 'recordings'), path.join(YCAL, 'bin')]) fs.mkdirSync(d, { recursive: true });
Object.assign(process.env, { HOME, CFFIXED_USER_HOME: HOME, YCAL_RECORDING_DIR: REC });
fs.writeFileSync(path.join(USERDATA, 'device.json'), JSON.stringify({ cloudStorage: 'local' }));
fs.writeFileSync(path.join(USERDATA, 'settings.json'), JSON.stringify({ ui: {} }));
const START = new Date(2026, 0, 5, 10, 0, 0).getTime(), iso = (min) => new Date(START + min * 60_000).toISOString();
fs.writeFileSync(path.join(YCAL, 'post-meet.sh'), `#!/bin/sh
base="\${1%.m4a}"
[ "$YCAL_SUMMARY_ONLY" = 1 ] && [ -e "$HOME/noclaude" ] && { echo "claude: login expired" >&2; exit 1; }
echo "$(basename "$base") only=\${YCAL_SUMMARY_ONLY:-0}" >> '${HOME}/runs'
[ "$YCAL_SUMMARY_ONLY" = 1 ] || printf '[00:03] SPK1: a talk in the room\\n[01:12] SPK2: twelve crates by fridey\\n' > "$base.transcript.txt"
printf '## TL;DR\\nof: %s\\n' "$(tail -1 "$base.transcript.txt")" > "$base.summary.md"
printf '{"summary":["x"],"terms":[{"heard":"falcan"}]}' > "$base.note.json"
echo "$base.summary.md"
`, { mode: 0o755 });
fs.writeFileSync(path.join(YCAL, 'record-meet.sh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
fs.writeFileSync(path.join(STUB, 'electron.mjs'), `const noop = () => {};
export const app = { getPath: () => ${JSON.stringify(USERDATA)}, getVersion: () => '0', isPackaged: false, on: noop, whenReady: () => Promise.resolve(), getName: () => 'yCal' };
export class Notification { show() {} on() {} close() {} static isSupported() { return false; } }
export const powerSaveBlocker = { start: () => 1, stop: noop, isStarted: () => false }; export const powerMonitor = { on: noop, getSystemIdleState: () => 'active', getSystemIdleTime: () => 0 };
export const shell = {}; export class BrowserWindow { static getAllWindows() { return []; } }
export const safeStorage = { isEncryptionAvailable: () => false, encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() };
export const ipcMain = { handle: noop, on: noop }; export const dialog = {}; export const globalShortcut = { register: noop }; export const protocol = {};
export default { app, Notification, powerSaveBlocker, powerMonitor, shell, BrowserWindow, safeStorage, ipcMain };`);
fs.writeFileSync(path.join(STUB, 'meetingArchive.mjs'), `import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
const md5 = (s) => createHash('md5').update(s).digest('hex');
export async function archivedFiles(id) { if (D.offline) throw new Error('offline'); const n = D.notes[id] ?? {}; return [['transcript.txt', n.transcript], ['summary.md', n.summary]].filter(([, b]) => b != null).map(([what, b]) => ({ id: id + '/' + what, name: 'meet__' + id + '.' + what, what, md5: md5(b), read: async () => Buffer.from(b) })); }
export async function archivedNow(id, a) { const files = (await archivedFiles(id)).map((f) => ({ id: f.id, name: f.name })); return files.length ? { accountId: a, files } : null; } export const filesIn = async (id, now) => (now ? archivedFiles(id) : []);
export async function archiveOwner() { return null; } export async function keepCopies() {} export async function removeArchived(id) { delete D.notes[id]; D.onDelete?.(id); return { driveDeleted: 1, changed: false }; }
const D = globalThis.__drive = { notes: {}, ups: [], offline: false, onDelete: null }; const rd = (f) => (f ? fs.readFileSync(f, 'utf8') : null);
export async function uploadMeetingArtifacts(i) { if (D.offline) throw new Error('offline'); D.ups.push({ id: i.eventId, account: i.accountId, force: !!(i.force || i.outranked), bytes: i.audioFile ? fs.statSync(i.audioFile).size : 0, asked: i.asked, owed: i.owed });
  if (i.ledger) { const foreign = (await archivedFiles(i.eventId)).filter((f) => !i.ledger.has(f.md5)).map((f) => f.what); if (foreign.length) return { uploaded: {}, errors: {}, skipped: 'x', foreign }; for (const f of [i.transcriptFile, i.summaryFile]) if (f) i.ledger.add(md5(rd(f))); }
  D.notes[i.eventId] = { transcript: rd(i.transcriptFile) ?? D.notes[i.eventId]?.transcript, summary: rd(i.summaryFile) ?? D.notes[i.eventId]?.summary }; return { uploaded: { transcript: 't', ...(i.summaryFile ? { summary: 's' } : {}) }, errors: {} }; }
export async function uploadMeetingNoteSidecar() { return null; } export async function removeMeetingNoteSidecar() {} export async function removeMeetingSummary() {}
export async function listMeetingArchive(id) { if (D.offline) throw new Error('offline'); const n = D.notes[id]; return n ? { has: { transcript: !!n.transcript, summary: !!n.summary }, meta: {}, modifiedAt: '' } : null; }
export async function fetchMeetingArtifact(id) { const f = '${HOME}/fetched'; fs.writeFileSync(f, D.notes[id].transcript); return f; }
export async function listAllMeetingArchives() { return []; } export async function deleteMeetingArchive(id) { delete D.notes[id]; D.onDelete?.(id); return { driveDeleted: 1 }; }
export async function archiveWrittenSince() { return false; } export async function otherMacsNote() { return null; } export async function otherMacsMergedNote() { return null; }
export class NobodysNote extends Error {} export const archivedTranscriptName = (id) => id; export async function archiveStateAnywhere() { return { exists: false, origin: null, accountId: null }; }`);
fs.writeFileSync(path.join(STUB, 'mergeSyncDrive.mjs'), 'export const syncDrive = { accountIds: () => [], list: async () => [], read: async () => null, put: async () => {}, remove: async () => {} };');
fs.writeFileSync(path.join(STUB, 'calendar.mjs'), `const ev = (id, title, a, b) => ({ id, title, accountId: 'acct', calendarId: 'c', start: a, end: b, allDay: false, attendees: [], location: null, description: null });
export async function listEvents() { return { events: [{ ...ev('ev1', 'Harbor Weekly', ${JSON.stringify(iso(0))}, ${JSON.stringify(iso(3))}), accountId: 'colleague', calendarId: 'shared' }, { ...ev('ev2', 'Ada / Bo', ${JSON.stringify(iso(3))}, ${JSON.stringify(iso(6))}), accountId: 'colleague', calendarId: 'shared' }, ev('ev1', 'Harbor Weekly', ${JSON.stringify(iso(0))}, ${JSON.stringify(iso(3))}), ev('ev2', 'Ada / Bo', ${JSON.stringify(iso(3))}, ${JSON.stringify(iso(6))}), { ...ev('day', 'Fair', '2026-01-05', '2026-01-06'), allDay: true }], failures: [], read: [] }; }
export async function findEventAccount(id) { return globalThis.__noAccount === true || globalThis.__noAccount === id ? null : 'acct'; } export * from ${JSON.stringify(path.join(ROOT, 'src/main/calendar.ts'))};`);
fs.writeFileSync(path.join(STUB, 'voiceprintStore.mjs'), `export * from ${JSON.stringify(path.join(ROOT, 'src/main/voiceprintStore.ts'))}; export const dropMeetingVoices = (id) => { (globalThis.__dropped ??= []).push(id); }; export const hasMeetingVoices = (id) => globalThis.__voices === id;`);
fs.writeFileSync(path.join(STUB, 'tokenStore.mjs'), `export * from ${JSON.stringify(path.join(ROOT, 'src/main/tokenStore.ts'))}; export const listAccounts = () => [{ id: 'acct', email: 'me@example.com' }, { id: 'colleague', email: 'other@example.org' }];`);
const file = path.join(STUB, 'r.mjs');
const entry = path.join(STUB, 'entry.ts');
fs.writeFileSync(entry, `export * from '${ROOT}/src/main/meetRecorder'; export { applyOverlayOps, getNotesOverlayFile } from '${ROOT}/src/main/notesOverlayStore';`);
await esbuild.build({ entryPoints: [entry], bundle: true, format: 'esm', platform: 'node', outfile: file, logLevel: 'error',
  alias: { '@shared': path.join(ROOT, 'src/shared'), electron: path.join(STUB, 'electron.mjs') }, nodePaths: [path.join(ROOT, 'node_modules')],
  plugins: [{ name: 's', setup(b) { for (const m of ['meetingArchive', 'mergeSyncDrive', 'calendar', 'tokenStore', 'voiceprintStore']) b.onResolve({ filter: new RegExp(`^\\./${m}$`) }, (a) => (a.importer.endsWith('meetRecorder.ts') || m === 'meetingArchive' ? { path: path.join(STUB, `${m}.mjs`) } : undefined)); } }],
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" } });
const MR = await import(file);
if (os.homedir() !== HOME || MR.recordingsDir() !== REC) { console.error('STOP: HOME not switched'); process.exit(2); }

let pass = 0, fail = 0;
const check = (what, ok, got) => { if (ok) pass++; else { fail++; console.error(`FAIL     ${what}\n  ${JSON.stringify(got)?.slice(0, 1200)}`); } };
const until = async (f, ms = 20_000) => { const end = Date.now() + ms; while (Date.now() < end) { if (f()) return true; await new Promise((r) => setTimeout(r, 50)); } return !!f(); };
const D = globalThis.__drive, KEY = '2026-01-05_1000__Harbor-Weekly__ev1', b = path.join(REC, KEY);
execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=300', '-ac', '2', '-c:a', 'aac', '-b:a', '64k', `${b}.m4a`]);
const OLD = '[00:05] Me: good morning\n[01:10] SPK1: the falcon plan\n[03:20] SPK1: next door\n[04:10] Me: twelve crates by fridey\n';
fs.writeFileSync(`${b}.transcript.txt`, OLD); fs.writeFileSync(`${b}.summary.md`, '## TL;DR\nboth meetings\n'); fs.writeFileSync(`${b}.note.json`, '{"summary":["both"],"terms":[{"heard":"falcan"}]}');
fs.writeFileSync(`${b}.segment.json`, JSON.stringify({ version: 1, eventId: 'ev1', title: 'Harbor Weekly', meetCode: null, startedAt: START, endedAt: START + 300_000, reason: 'x' }));
D.notes.ev1 = { transcript: OLD, summary: '## TL;DR\nboth meetings\n' };
MR.applyOverlayOps('ev1', [{ field: 'segHtml', key: 'g2', value: 'the Falcon plan' }, { field: 'segHtml', key: 'g4', value: 'twelve crates by Friday' }, { field: 'resolvedTermIds', value: ['t-0'] }]);
const over = (id) => MR.getNotesOverlayFile().notes[id] ?? {};

const go = (o) => MR.splitRecordingCli('ev1', { cutSec: 180, into: 'ev2', dryRun: false, ...o });
D.offline = true; check('offline: refused, since the other meeting may have a note', /can't be asked/.test((await go()).text)); D.offline = false;
D.notes.ev2 = { transcript: 'x' }; check('that meeting has a note already: refused', /has something on Drive already \(transcript/.test((await go()).text)); delete D.notes.ev2;
check('an all-day event, or none: refused', /no meeting/.test((await go({ into: 'day' })).text) && /no meeting/.test((await go({ into: 'nope' })).text));
globalThis.__noAccount = true; check('nobody can say whose event it is: refused', /can't tell which signed-in account/.test((await go()).text)); globalThis.__noAccount = false;
const dry = await go({ dryRun: true });
check('dry run: nothing changed', dry.ok && /DRY RUN/.test(dry.text) && fs.readdirSync(REC).length === 5 && !fs.existsSync(path.join(HOME, 'runs')), dry);

globalThis.__voices = 'ev2'; check('voices are stored for that meeting: refused, the part\'s would replace them', /voices stored/.test((await go()).text)); globalThis.__voices = null;
// The proposal on the note (tests/split-hint says when it is made).
const hint = (o) => fs.writeFileSync(`${b}.split-hint.json`, JSON.stringify({ version: 1, eventId: 'ev2', title: 'Ada / Bo', quietSec: 170, ...o })), shown = () => MR.splitHintOf(`${b}.m4a`);
hint({}); check('proposed: to the minute until the recording was read, then exactly', shown()?.cutSec === 170 && (hint({ cutSec: 180.4, untilSec: 290 }), JSON.stringify(shown()) === '{"eventId":"ev2","title":"Ada / Bo","cutSec":180.4,"untilSec":290}'), shown());
fs.writeFileSync(path.join(REC, '2026-01-05_1100__x__ev2.m4a'), 'x'); check('not while it could not be done: the next meeting has a recording', shown() === null); fs.rmSync(path.join(REC, '2026-01-05_1100__x__ev2.m4a'));
// A quit cut the recording off before its sound was read: its work goes on at the next launch, and so does this.
hint({}); fs.writeFileSync(`${b}.post-pending.json`, JSON.stringify({ eventId: 'ev1', title: 'Harbor Weekly', accountId: 'acct', summaryOnly: false, explicit: false, mergeRun: false }));
const saved = Object.fromEntries(['transcript.txt', 'summary.md', 'note.json'].map((e) => [e, fs.readFileSync(`${b}.${e}`)]));
MR.resumePendingPostProcess(); check('gone on with after a quit: where to cut is read then', await until(() => shown()?.cutSec !== undefined && JSON.parse(fs.readFileSync(`${b}.split-hint.json`, 'utf8')).cutSec !== undefined), shown());
await until(() => !fs.readdirSync(REC).some((f) => /-pending\.json$/.test(f))); await new Promise((r) => setTimeout(r, 300));
for (const [e, body] of Object.entries(saved)) fs.writeFileSync(`${b}.${e}`, body);
for (const f of fs.readdirSync(REC)) if (/\.(segment|note|summary|transcript|m4a|split-hint)/.test(f) === false) fs.rmSync(path.join(REC, f));
fs.rmSync(path.join(HOME, 'runs'), { force: true }); D.ups.length = 0; D.notes = { ev1: { transcript: OLD, summary: '## TL;DR\nboth meetings\n' } }; hint({});
MR.dismissSplitHint('ev1'); check('turned down: not proposed again', shown() === null); hint({});

const [r, two] = await Promise.all([go(), go({ cutSec: 100 })]); check('split', r.ok, r);
check('two at once: the second is refused', !two.ok && /being split/.test(two.text), two);
check('both notes go up', await until(() => /next|plan/.test(D.notes.ev1.summary) && D.notes.ev2?.summary && !fs.readdirSync(REC).some((f) => /-pending\.json$/.test(f))), [D, fs.readdirSync(REC)]);
check('the first meeting\'s: its own words only, and the short sound replaced the long one', D.notes.ev1.transcript === OLD.slice(0, OLD.indexOf('[03:20]')) && /falcon plan/.test(D.notes.ev1.summary) && !/crates|both/.test(D.notes.ev1.summary) && D.ups.some((u) => u.id === 'ev1' && (u.asked || u.owed)), D);
check('the second\'s: transcribed afresh, under its own event', /a talk in the room/.test(D.notes.ev2.transcript) && /crates/.test(D.notes.ev2.summary), D.notes.ev2);
const runs = fs.readFileSync(path.join(HOME, 'runs'), 'utf8').trim().split('\n').sort();
check('the first is only summarized, the second transcribed; once each', runs.length === 2 && runs[0] === `${KEY} only=1` && /__ev2 only=0$/.test(runs[1]), runs);
check('corrections: each on its own meeting\'s line', JSON.stringify(over('ev1').segHtml) === '{"g2":"the Falcon plan"}' && JSON.stringify(over('ev2').segHtml) === '{"g2":"twelve crates by Friday"}' && over('ev1').resolvedTermIds?.join() === 't-0', [over('ev1'), over('ev2')]);
check('the second note goes to the account whose event it is, not to the first that sees it', D.ups.every((u) => u.account === 'acct'), D.ups);
check('…and may not replace a longer one of another Mac', D.ups.filter((u) => u.id === 'ev2').every((u) => !u.force), D.ups);
check('a part is not proposed to be cut', shown() === null);
const again = await go({ cutSec: 70 }); check('not split again', !again.ok, again);

D.offline = true; const off = await MR.unsplitRecordingCli('ev2', { dryRun: false }); D.offline = false;
check('undo while offline: refused, nothing undone', !off.ok && fs.existsSync(path.join(REC, 'split-originals', KEY, `${KEY}.m4a`)), off);
// An edit arrives while the undo is emptying Drive: it stops, and the note goes back up.
const settledDown = () => until(() => !fs.readdirSync(REC).some((f) => /-pending\.json$/.test(f)));
D.onDelete = () => { D.onDelete = null; MR.applyOverlayOps('ev1', [{ field: 'title', value: 'typed just now' }]); };
const late = await MR.unsplitRecordingCli('ev2', { dryRun: false });
check('an edit during the undo: refused, and the second note is on Drive again', !late.ok && late.edited?.join() === 'title' && await until(() => D.notes.ev2?.summary) && await settledDown(), [late, Object.keys(D.notes), fs.readdirSync(REC).filter((f) => /pending/.test(f))]);
MR.applyOverlayOps('ev1', [{ field: 'title', remove: true }]);
// A dictionary word changed the second's transcript here, and its upload failed: Drive's is still this Mac's.
const t2 = path.join(REC, fs.readdirSync(REC).find((f) => /ev2\.transcript\.txt$/.test(f)));
fs.writeFileSync(t2, fs.readFileSync(t2, 'utf8').replace('fridey', 'Friday'));
D.ups.length = 0;
const u = await MR.unsplitRecordingCli('ev2', { dryRun: false }); check('undo', u.ok, u);
check('undo: the voices of the second part go', (globalThis.__dropped ?? []).includes('ev2'), globalThis.__dropped);
check('undo: the whole recording\'s note is back on Drive, the second\'s is gone', await until(() => D.notes.ev1.transcript === OLD && /both meetings/.test(D.notes.ev1.summary) && !fs.readdirSync(REC).some((f) => /-pending\.json$/.test(f))) && !D.notes.ev2 && D.ups.every((x) => x.id === 'ev1'), D);
check('undo: here too, with its edits', fs.readFileSync(`${b}.transcript.txt`, 'utf8') === OLD && Object.keys(over('ev1').segHtml).join() === 'g2,g4' && !over('ev2').segHtml && !fs.readdirSync(REC).some((f) => f.includes('__ev2')), fs.readdirSync(REC));

check('undone: not proposed again', fs.existsSync(`${b}.split-hint.json`) && shown() === null);

// ── an undo that can't go on, and the first event's account not known ──
{
  const F = (await import('node:module')).createRequire(import.meta.url)('node:fs'), mkdir = F.mkdirSync; D.ups.length = 0; globalThis.__noAccount = 'ev1';
  check('split, though nobody can say whose event the first is now', (await go()).ok && await until(() => D.notes.ev2?.summary));
  await until(() => fs.readdirSync(REC).some((f) => /ev1\.upload-pending/.test(f)));
  check('…its part goes to nobody\'s Drive by guess, and stays owed', D.ups.every((x) => x.id !== 'ev1') && fs.existsSync(`${b}.upload-pending.json`), D.ups);
  globalThis.__noAccount = false; await MR.retryPendingUploads(); await settledDown();
  check('…until it is known', D.ups.some((x) => x.id === 'ev1' && x.account === 'acct'), D.ups);
  F.mkdirSync = (p, o) => { if (String(p).includes('undone-')) throw new Error('ENOSPC'); return mkdir(p, o); };
  const half = await MR.unsplitRecordingCli('ev2', { dryRun: false }); F.mkdirSync = mkdir;
  await new Promise((r) => setTimeout(r, 400));
  check('an undo that stops half-way: said, and the second note does not go back up meanwhile', half.ok && /goes on with it by itself/.test(half.text) && !D.notes.ev2, [half, Object.keys(D.notes)]);
  globalThis.__dropped = [];   // a quit in between: the going on has to know by itself
  MR.goOnWithSplits(); await MR.retryPendingUploads(); await settledDown();
  check('…its voices go then, too', globalThis.__dropped?.includes('ev2'), globalThis.__dropped);
  check('…and then it is done, here and on Drive', !D.notes.ev2 && D.notes.ev1.transcript === OLD && !fs.readdirSync(REC).some((f) => f.includes('__ev2')), Object.keys(D.notes));
}

// ── the first summary fails, the notes file is gone at a launch, a part is deleted ──
fs.writeFileSync(path.join(HOME, 'noclaude'), '');
check('split again', (await go()).ok && await until(() => D.notes.ev2?.summary) && await until(() => JSON.parse(fs.readFileSync(`${b}.summary-pending.json`, 'utf8')).attempts === 2));
const owed = JSON.parse(fs.readFileSync(`${b}.summary-pending.json`, 'utf8'));
check('the first summary fails: still owed, and Drive\'s known to be of both meetings', owed.unmerged === true && !fs.existsSync(`${b}.summary.md`), owed);
fs.rmSync(path.join(HOME, 'noclaude'));
const sj = path.join(REC, 'split-originals', KEY, 'split.json'), nf = path.join(USERDATA, 'meeting-notes.json'), rec0 = fs.readFileSync(sj, 'utf8'), nf0 = fs.readFileSync(nf, 'utf8');
fs.writeFileSync(sj, JSON.stringify({ ...JSON.parse(rec0), state: 'undoing', at: new Date().toISOString() })); fs.writeFileSync(nf, '');
fs.writeFileSync(path.join(STUB, 'launch.mjs'), `const MR = await import(${JSON.stringify(file)}); if ((await import('node:os')).homedir() !== ${JSON.stringify(HOME)}) process.exit(2); MR.goOnWithSplits(false); process.exit(0);`);
execFileSync(process.execPath, [path.join(STUB, 'launch.mjs')], { env: process.env, stdio: ['ignore', 'ignore', 'ignore'] });
check('a launch in the middle of an undo with the notes file unreadable: it waits and writes nothing', fs.readFileSync(nf, 'utf8') === '' && JSON.parse(fs.readFileSync(sj, 'utf8')).state === 'undoing');
fs.writeFileSync(sj, rec0); fs.writeFileSync(nf, nf0);
const kept = () => fs.existsSync(path.join(REC, 'split-originals', KEY, `${KEY}.m4a`));
check('one part deleted: the original is kept', await until(() => MR.deleteLocalRecording('ev1').ok) && kept(), fs.readdirSync(REC));
check('both parts deleted: the original goes, too', await until(() => MR.deleteLocalRecording('ev2').ok) && !fs.readdirSync(REC).some((f) => f.endsWith('.m4a')) && !fs.existsSync(path.join(REC, 'split-originals', KEY)), fs.readdirSync(REC));

fs.rmSync(HOME, { recursive: true, force: true });
console.log(`pipeline: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
