// The third part of npm run test:split-recording: what Drive and Notes hold
// after a split, through the REAL meetRecorder.ts, meetingArchive.ts and
// notesStore.ts (Drive is a Map, post-meet.sh and the calendar are stubs).
//   fail    the first part's summary can't be made: the old one, of both meetings, must not stay
//   nowhisper  the second part can't be transcribed, then the split is undone: its sound must not stay
//   again   the second meeting is recorded once more after the split: no undo, and that note stays
//   other   another Mac uploads its own, longer note of the second meeting meanwhile: it stays, also through an undo, which is refused
//   smaller the same with a shorter one, which the size guard alone would let go
//   stuck   an undo that can't go on, with a summary still owed: none is made meanwhile, and nothing goes up
//   deleted the first part's note is deleted, then the split undone: every edit is back
//   there   the second meeting has anything at all on Drive, or Drive can't be asked: nothing is cut
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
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
  './driveAppData': `const d = globalThis.__ycalSplit; export class DriveAppDataAPI {
    async list() { if (d.down) throw new Error('offline'); return [...d].map(([name, b]) => ({ id: name, name, size: String(b.length), modifiedTime: d.at.get(name), md5Checksum: d.md5(b) })); }
    async md5(id) { await d.onAsk?.(id); return d.has(id) ? d.md5(d.get(id)) : null; }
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
  stdin: { contents: `export * as MR from './src/main/meetRecorder.ts'; export * as M from './src/main/recordingMerge.ts'; export { getNote, deleteNote } from './src/main/notesStore.ts'; export * as O from './src/main/notesOverlayStore.ts';`, resolveDir: ROOT, loader: 'ts' },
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
const { MR, M, getNote, deleteNote, O } = await import(bundle);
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
const split = () => MR.splitRecordingCli('ev1', { cutSec: 180, into: 'ev2', dryRun: false }), state = () => JSON.stringify([[...drive].map(([k, v]) => [k, drive.md5(v)]), fs.readdirSync(REC, { recursive: true }).sort()]);
if (mode === 'there') {
  const refused = async (what, re) => { const was = state(), x = await split(); check(what, !x.ok && re.test(x.text) && state() === was, x); };
  for (const bytes of [9_000_000, 90_000]) { put('meet__ev2.audio.m4a', Buffer.alloc(bytes)); await refused(`sound alone, ${bytes} B`, /something on Drive already \(audio/); drive.delete('meet__ev2.audio.m4a'); }
  for (const f of ['meta.json', 'origin.json', 'note.json', 'summary.md']) { put(`meet__ev2.${f}`, '{}'); await refused(`only ${f}`, /something on Drive already/); drive.delete(`meet__ev2.${f}`); }
  drive.down = true; await refused('Drive can\'t be asked', /can't be asked/); drive.down = false;
  fs.writeFileSync(path.join(REC, '2026-01-05_1003__x__ev2.transcript.txt'), 'left'); await refused('what a recording of it left here', /something left of one/); fs.rmSync(path.join(REC, '2026-01-05_1003__x__ev2.transcript.txt'));
  const mine = [...drive]; put('meet__ev1.audio.m4a', Buffer.alloc(100)); await refused('the first meeting\'s sound there is another', /other sound/);
  put('meet__ev1.audio.m4a', mine.find(([k]) => /ev1.audio/.test(k))[1]); put('meet__ev1.transcript.txt', '[00:01] Me: another take'); await refused('…its transcript is another', /another transcript/);
  put('meet__ev1.transcript.txt', mine.find(([k]) => /ev1.transcript/.test(k))[1]); put('meet__ev2.glossary.json', '{}');   // the user's, for the event
  const x = await split(); check('with nothing there: cut', x.ok, x); await until(() => !pend().length); await MR.retryPendingUploads(); await until(() => !pend().length);
  // Somebody writes over one of the files between the undo's look and its delete.
  drive.onAsk = () => { drive.onAsk = null; put('meet__ev2.summary.md', 'SOMEBODY ELSE\'S'); };
  const y = await MR.unsplitRecordingCli('ev1', { dryRun: false }); check('written over at the last moment: it stays', !y.ok && String(drive.get('meet__ev2.summary.md')) === 'SOMEBODY ELSE\'S', [y, [...drive.keys()]]);
  drive.delete('meet__ev2.summary.md'); await MR.retryPendingUploads(); await until(() => !pend().length);
  const texts = ['transcript.txt', 'summary.md'].map((e) => String(drive.get(`meet__ev2.${e}`)));
  const z = await MR.unsplitRecordingCli('ev1', { dryRun: false }); await until(() => !pend().length); await MR.retryPendingUploads(); await until(() => !pend().length);
  check('undo: only the glossary is left of the second, and what was taken off Drive is kept here', z.ok && [...drive.keys()].filter((k) => /ev2/.test(k)).join() === 'meet__ev2.glossary.json'
    && texts.every((t) => fs.readdirSync(path.join(REC, 'split-originals'), { recursive: true }).some((f) => /from-drive-\d+\/meet__ev2/.test(f) && fs.readFileSync(path.join(REC, 'split-originals', f), 'utf8') === t)), [z, [...drive.keys()]]);
  check('…and the whole one is up again', on('ev1', 'audio').length === whole && /BOTH/.test(String(on('ev1', 'summary'))));
  fs.rmSync(HOME, { recursive: true, force: true }); console.log(`archive (${mode}): ${bad ? `${bad} FAILED` : 'ok'}`); process.exit(bad ? 1 : 0);
}
if (mode === 'deleted') O.applyOverlayOps('ev1', [{ field: 'segHtml', key: 'g2', value: 'the Falcon plan' }, { field: 'segHtml', key: 'g4', value: 'twelve crates by Friday' }, { field: 'speakerNames', key: 'sp-spk1', value: 'Ada' }]);
if (mode === 'stuck') fs.writeFileSync(path.join(HOME, 'noclaude2'), '');
const r = await split(); check('split', r.ok, r);
if (mode === 'deleted' || mode === 'stuck') {
  const idle = async () => { await until(() => !pend().some((f) => /post-pending/.test(f))); await MR.retryPendingUploads(); await until(() => !pend().some((f) => /upload-pending/.test(f))); };
  const none2 = () => ![...drive.keys()].some((k) => /ev2/.test(k));
  if (mode === 'deleted') {
    await until(() => !pend().length); await idle();
    check('its recording goes', MR.deleteLocalRecording('ev1').ok); O.deleteNoteOverlay('ev1');   // as notesStore.deleteNote
    const u = await MR.unsplitRecordingCli('ev1', { dryRun: false, force: true }); await idle(); const e = O.getNotesOverlayFile().notes.ev1 ?? {};
    check('undo: every edit is back', u.ok && Object.keys(e.segHtml ?? {}).sort().join() === 'g2,g4' && e.speakerNames?.['sp-spk1'] === 'Ada', [u, e]);
  } else {
    const two = path.join(REC, fs.readdirSync(REC).find((f) => /ev2\.m4a$/.test(f)).slice(0, -4)), owed = `${two}.summary-pending.json`;
    await until(() => fs.existsSync(owed)); await idle(); check('the second\'s summary is owed', fs.existsSync(owed), pend());
    fs.rmSync(path.join(HOME, 'noclaude2')); fs.writeFileSync(owed, JSON.stringify({ ...JSON.parse(fs.readFileSync(owed, 'utf8')), lastAttemptAt: '2000-01-01T00:00:00.000Z' }));
    const F = (await import('node:module')).createRequire(import.meta.url)('node:fs'), mkdir = F.mkdirSync;
    F.mkdirSync = (p, o) => { if (String(p).includes('undone-')) throw new Error('ENOSPC'); return mkdir(p, o); };
    const u = await MR.unsplitRecordingCli('ev1', { dryRun: false }); F.mkdirSync = mkdir; check('undo begun, and stuck', u.ok && /goes on with it by itself/.test(u.text) && none2(), u);
    const runs = () => fs.readFileSync(path.join(HOME, 'runs'), 'utf8'), was = runs();
    await MR.retryPendingSummaries(); await MR.retryPendingUploads(); check('no summary is made of it meanwhile, and nothing goes up', runs() === was && none2(), [...drive.keys()]);
    for (const again of [MR.resummarizeRecording, MR.reprocessRecording]) check('…nor when asked for by hand', /being undone/.test(await again('ev2', `${two}.m4a`, 'Ada / Bo', 'acct').then(() => '', (e) => e.message)));
    const x = MR.deleteLocalRecording('ev2'); check('…nor is it deleted', !x.ok && /undoing/.test(x.error) && fs.existsSync(`${two}.m4a`), x);
    MR.goOnWithSplits(); await idle();
    check('done later: one recording again, here and on Drive', none2() && /BOTH/.test(fs.readFileSync(`${b}.summary.md`, 'utf8')) && /BOTH/.test(String(on('ev1', 'summary'))), [...drive.keys()]);
  }
  fs.rmSync(HOME, { recursive: true, force: true }); console.log(`archive (${mode}): ${bad ? `${bad} FAILED` : 'ok'}`); process.exit(bad ? 1 : 0);
}
const theirs = mode === 'smaller' ? 90_000 : 9_000_000;
if (mode === 'other' || mode === 'smaller') {
  put('meet__ev2.transcript.txt', '[00:01] Me: recorded on the other Mac'); put('meet__ev2.summary.md', 'THE OTHER MAC'); put('meet__ev2.audio.m4a', Buffer.alloc(theirs));
  put('meet__ev2.meta.json', JSON.stringify({ eventId: 'ev2', title: 'x', startedAt: START, uploadedAt: new Date().toISOString(), sizes: {}, audioBytes: theirs, hostname: 'other-mac', deviceId: 'other' }));
}
const heldBack = () => { try { return /held: not over/.test(fs.readFileSync(path.join(REC, fs.readdirSync(REC).find((f) => /ev2.upload-pending/.test(f))), 'utf8')); } catch { return false; } };
const theirsThere = () => mode === 'other' || mode === 'smaller';
await until(() => !pend().some((f) => /post-pending/.test(f)) && (mode === 'fail' ? /"attempts": 2/.test(fs.readFileSync(`${b}.summary-pending.json`, 'utf8')) : !pend().length || (theirsThere() && heldBack())));
await until(() => (mode === 'fail' ? on('ev2', 'summary') : true)); await MR.retryPendingUploads(); await until(() => !pend().some((f) => /upload-pending/.test(f)) || (theirsThere() && heldBack()));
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
  if (mode === 'again') {
    check('the later recording\'s note is not put over the part\'s, nor the other way round', !!on('ev2', 'summary'), of2());
    MR; const was = state();
    for (const force of [false, true]) { const u = await MR.unsplitRecordingCli('ev1', { dryRun: false, force }); check(`undo${force ? ', by force too' : ''}: refused, and it says where things are`, !u.ok && /another recording of one of the two/.test(u.text) && u.text.includes('split-originals') && state() === was, u); }
  } else {
    const u = await MR.unsplitRecordingCli('ev1', { dryRun: false }); await until(() => !pend().length); await MR.retryPendingUploads();
    check('undo', u.ok && /BOTH/.test(String(on('ev1', 'summary'))), u);
    check('nothing of the second is left', of2().length === 0, of2());
  }
  fs.rmSync(HOME, { recursive: true, force: true }); console.log(`archive (${mode}): ${bad ? `${bad} FAILED` : 'ok'}`); process.exit(bad ? 1 : 0);
}
const n = await getNote('ev1', 'acct', { markdown: true });
if (mode === 'fail') {
  check('no summary of both meetings is left, on Drive or in Notes', !/BOTH/.test([...drive.values()].map(String).join()) && !/BOTH/.test(JSON.stringify([n.summary, n.markdown ?? null])), [[...drive.keys()], n.summary]);
  check('the first summary is still owed', pend().some((f) => /ev1\.summary-pending/.test(f)), pend());
} else {
  const stays = () => String(on('ev2', 'summary')) === 'THE OTHER MAC' && on('ev2', 'audio').length === theirs;
  check('the other Mac\'s note stays, and it is said once', stays() && heldBack() && (globalThis.__told ?? []).filter((x) => /kept on this Mac/.test(x)).length === 1, [String(on('ev2', 'summary')), on('ev2', 'audio')?.length, globalThis.__told]);
  await MR.retryPendingUploads(); check('…tried again: still', stays());
  const was = state(), u = await MR.unsplitRecordingCli('ev2', { dryRun: false, force: true });
  check('undo: refused, nothing is taken anywhere', !u.ok && /did not put there/.test(u.text) && state() === was, u);
  const d = await deleteNote('ev2', 'acct'); check('the part deleted for good: only here, the other Mac\'s note stays', d.ok && stays() && !fs.readdirSync(REC).some((f) => /__ev2\./.test(f)), d);
  check('the first has its own summary', /summary of .*__ev1/.test(String(on('ev1', 'summary'))), String(on('ev1', 'summary')));
}
fs.rmSync(HOME, { recursive: true, force: true });
console.log(`archive (${mode}): ${bad ? `${bad} FAILED` : 'ok'}`); process.exit(bad ? 1 : 0);
