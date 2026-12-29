// The merge follow-ups through the REAL recorder — framework-free.
//
//   npm run test:merge-pipeline
//
// tests/continuous checks the merge rules on their own (recordingMerge.ts)
// and that meetRecorder calls them (source tripwires). What a tripwire
// cannot show is that the recorder, end to end, uploads what it should,
// when it should, with the account it should. This file bundles the real
// src/main/meetRecorder.ts and drives reprocessRecording /
// retryPendingSummaries in a throwaway HOME:
//   • `electron` → a stub (userData in the temp dir; notifications recorded);
//   • ./meetingArchive → a stub that records every upload (no Google);
//   • ~/.ycal/post-meet.sh → a fake that writes a transcript and a summary,
//     or fails the summary step when told to (a control file).
// Nothing here touches the real userData, ~/.ycal or ~/Recordings.
import * as fs from 'node:fs';
import fsd from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// ── the throwaway world (before anything reads HOME) ────────────────────
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-mp-home-'));
const USERDATA = path.join(HOME, 'userData');
const REC = path.join(HOME, 'Recordings');
const YCAL = path.join(HOME, '.ycal');
for (const d of [USERDATA, REC, path.join(YCAL, 'recordings'), path.join(YCAL, 'bin')]) fs.mkdirSync(d, { recursive: true });
process.env.HOME = HOME;
process.env.CFFIXED_USER_HOME = HOME;
process.env.YCAL_RECORDING_DIR = REC;
fs.writeFileSync(path.join(USERDATA, 'device.json'), JSON.stringify({ cloudStorage: 'local' }));
fs.writeFileSync(path.join(USERDATA, 'settings.json'), JSON.stringify({ ui: { recordingUploadAudio: false } }));

// The fake post-meet.sh. CTL holds one word: "fail-summary" makes the summary
// step fail (after a full run has written the transcript), anything else is a
// clean run. A summary-only run (YCAL_SUMMARY_ONLY=1) leaves the transcript as
// it is and summarizes whatever is there, saying which transcript it read.
const CTL = path.join(HOME, 'post-meet.ctl');
const RUNS = path.join(HOME, 'post-meet.runs');
fs.writeFileSync(path.join(YCAL, 'post-meet.sh'), `#!/bin/sh
audio="$1"; base="\${audio%.m4a}"
echo "room=\${YCAL_ROOM_SPEAKERS:-unset} voices=\${YCAL_VOICEPRINT:-unset} playback=\${YCAL_RELABEL_PLAYBACK:-unset} online=\${YCAL_OWNER_ONLINE:-unset}" > '${HOME}/read-room'
echo "$(basename "$base") summaryOnly=\${YCAL_SUMMARY_ONLY:-0}" >> '${RUNS}'
if [ "$YCAL_SUMMARY_ONLY" != "1" ]; then
  printf '[00:01] Me: re-transcribed %s\\n' "$(basename "$base")" > "$base.transcript.txt"
fi
if [ -n "$YCAL_SUMMARY_TRANSCRIPT" ]; then cp "$YCAL_SUMMARY_TRANSCRIPT" '${HOME}/read-transcript'; cp "$YCAL_MERGE_CONTEXT" '${HOME}/read-context'; fi
[ -n "$YCAL_EXTRA_CONTEXT" ] && cp "$YCAL_EXTRA_CONTEXT" '${HOME}/read-extra'
ctl="$(cat '${CTL}' 2>/dev/null)"
if [ "$ctl" = "fail-summary" ] || { [ "$ctl" = "fail-full-summary" ] && [ "$YCAL_SUMMARY_ONLY" != "1" ]; }; then
  echo "claude: API Error 529 overloaded" >&2; exit 1
fi
first=$(head -1 "$base.transcript.txt")
printf '## TL;DR\\nsummary of: %s\\n' "$first" > "$base.summary.md"
printf '{"summary":["summary of: %s"]}' "$first" > "$base.note.json"
echo "$base.summary.md"
`, { mode: 0o755 });
fs.writeFileSync(path.join(YCAL, 'record-meet.sh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-mp-stub-'));
fs.writeFileSync(path.join(stubDir, 'electron.mjs'), `
const noop = () => {};
export const app = { getPath: () => ${JSON.stringify(USERDATA)}, getVersion: () => '0.0.0-test', isPackaged: false, on: noop, whenReady: () => Promise.resolve(), getName: () => 'yCal' };
export class Notification {
  constructor(o) { (globalThis.__ycalNotes ||= []).push({ title: o?.title, body: o?.body }); }
  show() {} on() {} close() {}
  static isSupported() { return true; }
}
export const powerSaveBlocker = { start: () => 1, stop: noop, isStarted: () => false };
export const powerMonitor = { on: noop, getSystemIdleState: () => 'active', getSystemIdleTime: () => 0 };
export const shell = { openPath: async () => '', openExternal: async () => {} };
export class BrowserWindow { static getAllWindows() { return []; } }
export const safeStorage = { isEncryptionAvailable: () => !!globalThis.__ycalDrive, encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() };
export const ipcMain = { handle: noop, on: noop };
export const dialog = {}; export const globalShortcut = { register: noop }; export const protocol = {};
export default { app, Notification, powerSaveBlocker, powerMonitor, shell, BrowserWindow, safeStorage, ipcMain };
`);
fs.writeFileSync(path.join(stubDir, 'meetingArchive.mjs'), `
const uploads = (globalThis.__ycalUploads ||= []);
const read = (f) => { try { return f ? (await_fs().readFileSync(f, 'utf8')) : null; } catch { return null; } };
import * as fsMod from 'node:fs';
function await_fs() { return fsMod; }
export async function uploadMeetingArtifacts(i) {
  await globalThis.__ycalOnUpload?.(i);
  uploads.push({ eventId: i.eventId, accountId: i.accountId, transcript: read(i.transcriptFile), summary: read(i.summaryFile), force: i.force });
  return { uploaded: { transcript: 'id-t', ...(i.summaryFile ? { summary: 'id-s' } : {}) }, errors: {} };
}
export async function uploadMeetingNoteSidecar() { return null; }
export async function removeMeetingNoteSidecar(id) { (globalThis.__ycalSidecars ||= []).push(id); }
export async function removeMeetingSummary(id) { (globalThis.__ycalNoSummary ||= []).push(id); if (globalThis.__ycalDrive?.failRemove) throw new Error('offline'); }
export async function listMeetingArchive(id, acct) { const d = globalThis.__ycalDrive; if (!d) return null; if (d.offline) throw new Error('offline'); return d.archive ? { has: { transcript: d.archive.transcript !== undefined, summary: true }, meta: { hostname: d.archive.hostname }, modifiedAt: d.archive.at ?? '2026-12-20T00:00:00.000Z' } : null; }
export async function fetchMeetingArtifact() { globalThis.__ycalDrive.whileAsked?.(); const f = '${HOME}/archived-transcript'; fsMod.writeFileSync(f, globalThis.__ycalDrive.archive.transcript); return f; }
export async function listAllMeetingArchives() { return []; }
export async function deleteMeetingArchive() { if (globalThis.__ycalDrive?.half) { delete globalThis.__ycalDrive.archive.transcript; return { driveDeleted: 1, failed: 1 }; } if (globalThis.__ycalDrive) { globalThis.__ycalDrive.archive = null; globalThis.__ycalDrive.onDeleted?.(); } return { driveDeleted: 1 }; }
export async function archiveWrittenSince() { return false; }
export async function otherMacsNote() { return null; }
export async function otherMacsMergedNote() { return null; }
export class NobodysNote extends Error {}
export const archivedTranscriptName = (id) => 'meet__' + id + '.transcript.txt';
export async function archiveStateAnywhere() { return { exists: false, origin: null, accountId: null }; }
`);

fs.writeFileSync(path.join(stubDir, 'mergeSyncDrive.mjs'), `const d = new Map(), at = new Date().toISOString();
export const syncDrive = { accountIds: () => ['acct'], list: async () => [...d.keys()].map((n) => ({ id: n, name: n, createdTime: at, modifiedTime: at })),
  read: async (_a, n) => d.get(n), put: async (_a, n, b) => { d.set(n, b); }, remove: async (_a, n) => { d.delete(n); } };
`);
fs.writeFileSync(path.join(stubDir, 'calendar.mjs'), `
export async function findEventAccount(id) { (globalThis.__ycalAsked ||= []).push(id); return globalThis.__ycalOwner ?? null; }
export * from ${JSON.stringify(path.join(ROOT, 'src/main/calendar.ts'))};
`);

const archiveStub = {
  name: 'stubs',
  setup(b) {
    b.onResolve({ filter: /^\.\/meetingArchive$/ }, () => ({ path: path.join(stubDir, 'meetingArchive.mjs') }));
    // What the other Macs hear of a merge: tests/merge-sync. Here nobody else is on that Drive.
    b.onResolve({ filter: /^\.\/mergeSyncDrive$/ }, () => ({ path: path.join(stubDir, 'mergeSyncDrive.mjs') }));
    // Whose event it is: answered here, the rest of the calendar as it is (asked for nothing below).
    b.onResolve({ filter: /^\.\/calendar$/ }, (a) => (a.importer.endsWith('meetRecorder.ts') ? { path: path.join(stubDir, 'calendar.mjs') } : undefined));
  },
};
const built = await esbuild.build({
  entryPoints: [path.join(ROOT, 'src/main/meetRecorder.ts')],
  bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent',
  alias: { '@shared': path.join(ROOT, 'src/shared'), electron: path.join(stubDir, 'electron.mjs') },
  plugins: [archiveStub],
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});
const bundleFile = path.join(stubDir, 'meetRecorder.bundle.mjs');
fs.writeFileSync(bundleFile, built.outputFiles[0].text);
const MR = await import(bundleFile);
const M = await import('data:text/javascript;base64,' + Buffer.from((await esbuild.build({
  entryPoints: [path.join(ROOT, 'src/main/recordingMerge.ts')], bundle: true, format: 'esm', platform: 'node', write: false,
  alias: { '@shared': path.join(ROOT, 'src/shared') },
})).outputFiles[0].text).toString('base64'));

// Never run against the real folders: everything below writes under HOME.
if (os.homedir() !== HOME || MR.recordingsDir() !== REC) {
  console.error(`STOP: HOME not switched (homedir=${os.homedir()}, recordingsDir=${MR.recordingsDir()})`);
  process.exit(2);
}

let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`ok       ${name}`); }
  else { fail++; console.error(`FAIL     ${name}${detail ? `\n  ${detail}` : ''}`); }
}
const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const uploads = () => (globalThis.__ycalUploads ||= []);
const notes = () => (globalThis.__ycalNotes ||= []);
const reset = () => { uploads().length = 0; notes().length = 0; fs.rmSync(CTL, { force: true }); fs.rmSync(RUNS, { force: true }); };
const runs = () => read(RUNS).split('\n').filter(Boolean);
const TZ = -new Date().getTimezoneOffset();
const at = (hm) => Date.parse(`2026-12-18T${hm}:00+08:00`);
// A finished take on disk: audio, own transcript and summary, segment info.
const take = (stem, eventId, from, to) => {
  const b = path.join(REC, stem);
  fs.writeFileSync(`${b}.m4a`, `audio ${stem}`);
  fs.writeFileSync(`${b}.transcript.txt`, `[00:01] Me: in ${stem}\n`);
  fs.writeFileSync(`${b}.summary.md`, `## TL;DR\nown summary of ${stem}\n`);
  M.writeSegmentInfo(`${b}.m4a`, { eventId, title: 'Weekly', meetCode: null, startedAt: at(from), endedAt: at(to), reason: 'x' });
  return b;
};
const info = (b) => { try { return JSON.parse(read(`${b}.merge.json`)); } catch { return null; } };
// The merged summary runs detached (void summarizeMerge): wait for it.
async function until(cond, ms = 20_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return true; await new Promise((r) => setTimeout(r, 50)); }
  return cond();
}
const clean = () => { for (const f of fs.readdirSync(REC)) fs.rmSync(path.join(REC, f), { recursive: true, force: true }); };

// ── 1. the primary re-processed: one upload, merged, with its own account ─
{
  reset(); clean();
  const p = take('2026-12-18_1000__Weekly__cal-1', 'cal-1', '10:00', '10:30');
  take('2026-12-18_1032__Weekly__cal-1', 'cal-1', '10:32', '10:57');
  M.mergeSegmentsFor({ dir: REC, eventIds: ['2026-12-18_1000__Weekly__cal-1', '2026-12-18_1032__Weekly__cal-1'], gapMinutes: 1e9, overlayNotes: {}, tzOffsetMin: TZ });
  M.markMergeSummarized(p);
  await MR.reprocessRecording('cal-1', `${p}.m4a`, 'Weekly', 'acct-owner');
  const done = await until(() => info(p)?.summarized === true && uploads().length >= 1);
  await new Promise((r) => setTimeout(r, 300));          // anything late would land here
  const u = uploads();
  check('1: the primary re-processed → exactly one upload, after the merged summary, with the account the run knew',
    done && u.length === 1 && u[0].eventId === 'cal-1' && u[0].accountId === 'acct-owner', JSON.stringify(u.map((x) => ({ ...x, transcript: x.transcript?.slice(0, 40) }))));
  check('1: that upload carries the merged transcript and a summary of it (never the one-segment summary)',
    u.length === 1 && u[0].transcript?.startsWith('[merged transcript of ') && /summary of: \[merged transcript of /.test(u[0].summary ?? ''),
    JSON.stringify({ t: u[0]?.transcript?.slice(0, 60), s: u[0]?.summary }));
  check('1: the merge is marked summarized; post-meet.sh ran twice — the full re-process, then the merged summary-only run',
    info(p)?.summarized === true && eq(runs(), ['2026-12-18_1000__Weekly__cal-1 summaryOnly=0', '2026-12-18_1000__Weekly__cal-1 summaryOnly=1'])
    && !fs.existsSync(`${p}.summary-pending.json`) && !fs.existsSync(`${p}.post-pending.json`), JSON.stringify(runs()));
}

// ── 2. the merged summary fails, a retry succeeds → uploaded and summarized ─
{
  reset(); clean();
  const p = take('2026-12-18_1100__Weekly__cal-2', 'cal-2', '11:00', '11:30');
  take('2026-12-18_1132__Weekly__cal-2', 'cal-2', '11:32', '11:50');
  M.mergeSegmentsFor({ dir: REC, eventIds: ['2026-12-18_1100__Weekly__cal-2', '2026-12-18_1132__Weekly__cal-2'], gapMinutes: 1e9, overlayNotes: {}, tzOffsetMin: TZ });
  M.markMergeSummarized(p);
  fs.writeFileSync(CTL, 'fail-summary');
  await MR.reprocessRecording('cal-2', `${p}.m4a`, 'Weekly', 'acct-two').catch(() => {});
  const marker = `${p}.summary-pending.json`;
  const failed = await until(() => fs.existsSync(marker) && info(p)?.summarized === false && !MR.listRecordings().some((r) => r.state === 'processing' || r.state === 'uploading'));
  await new Promise((r) => setTimeout(r, 300));
  const before = uploads().length;
  check('2: the merged summary failed → merge left summarized:false, a summary-pending marker, nothing merged went to Drive',
    failed && !uploads().some((x) => /summary of: \[merged transcript of /.test(x.summary ?? '')), JSON.stringify({ failed, marker: read(marker).slice(0, 200), uploads: uploads().length }));
  // The retry is due: back-date the last attempt, let the summary work.
  const m = JSON.parse(read(marker));
  fs.writeFileSync(marker, JSON.stringify({ ...m, lastAttemptAt: new Date(Date.now() - 24 * 3600_000).toISOString() }));
  fs.rmSync(CTL, { force: true });
  const sweep = await MR.retryPendingSummaries();
  await until(() => info(p)?.summarized === true);
  const after = uploads().slice(before);
  check('2: retry success → uploaded (merged transcript + merged summary, the account from the marker) and the merge marked summarized',
    sweep.retried === 1 && info(p)?.summarized === true && after.length === 1 && after[0].eventId === 'cal-2' && after[0].accountId === 'acct-two'
    && after[0].transcript?.startsWith('[merged transcript of ') && /summary of: \[merged transcript of /.test(after[0].summary ?? '') && !fs.existsSync(marker),
    JSON.stringify({ sweep, summarized: info(p)?.summarized, after: after.map((x) => ({ e: x.eventId, a: x.accountId, s: x.summary })) }));
}

// ── 3. an ordinary recording: uploaded in the run, nothing deferred ───────
{
  reset(); clean();
  const b = take('2026-12-18_1300__Standup__cal-3', 'cal-3', '13:00', '13:20');
  await MR.reprocessRecording('cal-3', `${b}.m4a`, 'Standup', 'acct-three');
  const u = uploads();
  check('3: an ordinary recording re-processed → uploaded once by the run itself (before it returns), its own transcript and summary',
    u.length === 1 && u[0].eventId === 'cal-3' && u[0].accountId === 'acct-three' && u[0].transcript?.startsWith('[00:01] Me: re-transcribed') && /summary of: \[00:01\] Me: re-transcribed/.test(u[0].summary ?? '')
    && !fs.existsSync(`${b}.merge.json`), JSON.stringify(u));
}

// ── 4. ⑥ a same-event take re-processed under per-line edits: not uploaded ─
{
  reset(); clean();
  const p = take('2026-12-18_1400__Weekly__cal-4', 'cal-4', '14:00', '14:30');
  const t2 = take('2026-12-18_1432__Weekly__cal-4', 'cal-4', '14:32', '14:50');
  M.mergeSegmentsFor({ dir: REC, eventIds: ['2026-12-18_1400__Weekly__cal-4', '2026-12-18_1432__Weekly__cal-4'], gapMinutes: 1e9, overlayNotes: {}, tzOffsetMin: TZ });
  M.markMergeSummarized(p);
  const merged0 = read(`${p}.transcript.txt`);
  // A per-line edit on the merged note, in the synced notes overlay.
  fs.writeFileSync(path.join(USERDATA, 'meeting-notes.json'), JSON.stringify({ version: 1, updatedAt: 1, notes: { 'cal-4': { segHtml: { g2: '<b>fixed</b>' } } } }));
  await MR.reprocessRecording('cal-4', `${t2}.m4a`, 'Weekly', 'acct-four');
  await new Promise((r) => setTimeout(r, 300));
  check('4: the hidden take re-processed while the merged note has per-line edits → nothing uploaded, the merged note kept, the user told',
    uploads().length === 0 && read(`${p}.transcript.txt`) === merged0 && notes().some((n) => n.title === 'yCal · merged note kept'),
    JSON.stringify({ uploads: uploads().map((x) => x.eventId), notes: notes() }));
  fs.rmSync(path.join(USERDATA, 'meeting-notes.json'), { force: true });
}

// ── 5. ⑦ the merged summary's last retry fails → a merged-summary notice ──
{
  reset(); clean();
  const p = take('2026-12-18_1500__Weekly__cal-5', 'cal-5', '15:00', '15:30');
  take('2026-12-18_1532__Weekly__cal-5', 'cal-5', '15:32', '15:50');
  M.mergeSegmentsFor({ dir: REC, eventIds: ['2026-12-18_1500__Weekly__cal-5', '2026-12-18_1532__Weekly__cal-5'], gapMinutes: 1e9, overlayNotes: {}, tzOffsetMin: TZ });
  const marker = `${p}.summary-pending.json`;
  const old = new Date(Date.now() - 48 * 3600_000).toISOString();
  fs.writeFileSync(marker, JSON.stringify({ eventId: 'cal-5', title: 'Weekly', accountId: 'acct-five', attempts: 5, firstFailedAt: old, lastAttemptAt: old, error: 'x' }));
  fs.writeFileSync(CTL, 'fail-summary');
  await MR.retryPendingSummaries();
  const n = notes();
  check('5: the last automatic attempt of a merged summary fails → one notice, and it names the merged summary',
    n.length === 1 && n[0].title === 'yCal · merged summary failed' && /no summary yet/.test(n[0].body ?? '') && JSON.parse(read(marker)).gaveUp === true,
    JSON.stringify({ n, marker: read(marker).slice(0, 200) }));
  fs.rmSync(CTL, { force: true });
}

// ── 6. the re-process's own summary step fails: the merged summary still runs ─
{
  reset(); clean();
  const p = take('2026-12-18_1600__Weekly__cal-6', 'cal-6', '16:00', '16:30');
  take('2026-12-18_1632__Weekly__cal-6', 'cal-6', '16:32', '16:50');
  M.mergeSegmentsFor({ dir: REC, eventIds: ['2026-12-18_1600__Weekly__cal-6', '2026-12-18_1632__Weekly__cal-6'], gapMinutes: 1e9, overlayNotes: {}, tzOffsetMin: TZ });
  M.markMergeSummarized(p);
  fs.writeFileSync(CTL, 'fail-full-summary');
  await MR.reprocessRecording('cal-6', `${p}.m4a`, 'Weekly', 'acct-six').catch(() => {});
  const done = await until(() => info(p)?.summarized === true);
  await new Promise((r) => setTimeout(r, 300));
  const merged = uploads().filter((x) => /summary of: \[merged transcript of /.test(x.summary ?? ''));
  check('6: the re-process\'s own summary failed → the merged summary still ran, landed (summarized, uploaded with the account) and cleared the pending marker',
    done && merged.length === 1 && merged[0].accountId === 'acct-six' && !fs.existsSync(`${p}.summary-pending.json`),
    JSON.stringify({ done, uploads: uploads().map((x) => ({ a: x.accountId, s: x.summary })), marker: fs.existsSync(`${p}.summary-pending.json`) }));
}

// ── 7. hand edits through the real recorder: merge, failed summary, retry, unmerge ─
{
  reset(); clean();
  const p = take('2026-12-18_1700__Weekly__meet-7a', 'meet-7a', '17:00', '17:30');
  const q = take('2026-12-18_1732__Weekly__meet-7b', 'meet-7b', '17:32', '17:50');
  const overlayFile = path.join(USERDATA, 'meeting-notes.json');
  const own = { 'meet-7a': { summary: ['first, corrected'], segHtml: { g1: 'first line <mark class="nt-hl">fixed</mark>' }, reprocessContext: 'about Dune' },
    'meet-7b': { speakerNames: { 'sp-me': 'Bella' }, segHtml: { g1: 'second line fixed' } } };
  fs.writeFileSync(overlayFile, JSON.stringify({ version: 1, updatedAt: Date.now(), notes: own }));
  const entry = (id) => { const { clocks, updatedAt, ...r } = JSON.parse(read(overlayFile)).notes[id] ?? {}; return r; };
  const same = (x, y) => eq(Object.entries(x).sort(), Object.entries(y).sort());
  const before = { p: read(`${p}.transcript.txt`), s: read(`${p}.summary.md`) };
  fs.writeFileSync(CTL, 'fail-summary');
  const r = await MR.mergeRecordingsCli(['meet-7a', 'meet-7b'], { dryRun: false, force: false, hideSegments: true });
  const input = () => ({ t: read(path.join(HOME, 'read-transcript')), c: read(path.join(HOME, 'read-context')), x: read(path.join(HOME, 'read-extra')) });
  const first = input();
  check('7: merged without --force; the summary was given the corrected lines, the names and the corrected first note',
    !r.ok && /summary failed/.test(r.text) && first.t.includes('S1·Me: first line fixed') && first.t.includes('S2·Me: second line fixed') && first.c.includes('- first, corrected') && first.c.includes('[S2·Me] — Bella') && first.x === 'about Dune', JSON.stringify({ r: r.text, first }));
  check('7: the merged note carries the edits, on their own lines and speakers',
    eq([entry('meet-7a').segHtml, entry('meet-7a').speakerNames], [{ g1: own['meet-7a'].segHtml.g1, g2: 'second line fixed' }, { 'sp-s2-me': 'Bella' }]) && same(entry('meet-7b'), own['meet-7b']), JSON.stringify(entry('meet-7a')));
  for (const f of ['read-transcript', 'read-context']) fs.rmSync(path.join(HOME, f), { force: true });
  const marker = `${p}.summary-pending.json`;
  fs.writeFileSync(marker, JSON.stringify({ ...JSON.parse(read(marker)), lastAttemptAt: new Date(Date.now() - 24 * 3600_000).toISOString() }));
  fs.rmSync(CTL, { force: true });
  await MR.retryPendingSummaries();
  await until(() => info(p)?.summarized === true);
  const second = input();
  check('7: the automatic retry reads the same corrected input, and leaves no temporary file behind',
    info(p)?.summarized === true && second.t === first.t && second.c === first.c && !fs.readdirSync(REC).some((n) => /corrected-transcript|merge-context/.test(n)));
  uploads().length = 0;
  const u = await MR.unmergeRecordingCli('meet-7a', { dryRun: false });
  check('7: unmerge → both recordings\' files and edits as before, the restored note queued for upload (no account signed in here)',
    u.ok && read(`${p}.transcript.txt`) === before.p && read(`${p}.summary.md`) === before.s && same(entry('meet-7a'), own['meet-7a']) && same(entry('meet-7b'), own['meet-7b'])
    && !fs.existsSync(`${q}.merged-into.json`) && !fs.existsSync(`${p}.merge-edits.json`) && fs.existsSync(`${p}.upload-pending.json`), JSON.stringify({ u: u.text, e: entry('meet-7a') }));
}

// ── 8. into an event, with Drive: what unmerge may take off it, and when it must not start ─
{
  reset(); clean();
  // `meet-into`: an id no calendar is asked about, so nothing here reaches Google.
  fs.writeFileSync(path.join(USERDATA, 'accounts.json'), JSON.stringify({ version: 1, accounts: [{ id: 'acct', email: 'a@example.com', name: 'A', refreshToken_enc: Buffer.from('x').toString('base64') }] }));
  const p = take('2026-12-18_1900__Weekly__meet-8a', 'meet-8a', '19:00', '19:30');
  take('2026-12-18_1932__Weekly__meet-8b', 'meet-8b', '19:32', '19:50');
  const drive = globalThis.__ycalDrive = { archive: null, offline: false };
  const start = Object.fromEntries(fs.readdirSync(REC).map((n) => [n, read(path.join(REC, n))]));
  const rec = () => path.join(REC, (fs.readdirSync(REC).find((n) => n.endsWith('__meet-into.merge.json')) ?? 'none').replace('.merge.json', ''));
  const mergeInto = async () => {
    const r = await MR.mergeRecordingsCli(['meet-8a', 'meet-8b'], { dryRun: false, force: false, into: 'meet-into', title: 'Club', accountId: 'acct', hideSegments: true, background: true });
    await until(() => info(rec())?.summarized === true && uploads().some((u) => u.eventId === 'meet-into') && !fs.existsSync(`${rec()}.summary-pending.json`));
    await until(() => MR.listRecordings().every((x) => x.state === 'done' || x.state === 'failed'));
    return r;
  };
  const m = await mergeInto();
  drive.archive = { transcript: uploads().find((u) => u.eventId === 'meet-into')?.transcript, hostname: 'x' };
  const re = await MR.reprocessRecording('meet-8a', `${p}.m4a`, 'Weekly').then(() => 'ran', (e) => e.message);
  check('8: a recording of such a merge can\'t be re-processed: said at once, nothing run', m.ok && /part of a merged note/.test(re) && read(`${p}.transcript.txt`) === start['2026-12-18_1900__Weekly__meet-8a.transcript.txt'], JSON.stringify({ m: m.text, re }));
  drive.offline = true;
  const all = () => JSON.stringify(fs.readdirSync(REC).sort().map((n) => [n, read(path.join(REC, n))]));
  const merged = all();
  const off = await MR.unmergeRecordingCli('meet-into', { dryRun: false });
  check('8: Drive can\'t be asked → unmerge refuses, nothing changed here', !off.ok && /nothing was unmerged/.test(off.text) && all() === merged, off.text);
  drive.offline = false;
  const ok = await MR.unmergeRecordingCli('meet-into', { dryRun: false });
  check('8: …then it works: the merged note is off Drive, the recordings\' files are what they were', ok.ok && drive.archive === null && all() === JSON.stringify(Object.entries(start).sort(([a], [b]) => (a < b ? -1 : 1))), ok.text);

  uploads().length = 0;
  await mergeInto();
  drive.archive = { transcript: '[00:01] Me: the real one\n', hostname: os.hostname() };
  take('2026-12-18_2000__Club__meet-into', 'meet-into', '20:00', '20:30');
  uploads().length = 0;
  const real = await MR.unmergeRecordingCli('meet-into', { dryRun: false });
  check('8: the event was recorded here since: that note stays on Drive and is uploaded, not lost with the merge',
    real.ok && drive.archive?.transcript.includes('the real one') && uploads().some((u) => u.eventId === 'meet-into' && /in 2026-12-18_2000/.test(u.transcript)) && fs.existsSync(path.join(REC, '2026-12-18_2000__Club__meet-into.m4a')), JSON.stringify({ t: real.text, u: uploads() }));
}

// ── 9. unmerging a first recording with no summary of its own; a same-event part's late retry ─
{
  reset(); clean();
  globalThis.__ycalDrive = { archive: null, offline: false };
  const a = take('2026-12-18_2100__Weekly__meet-9', 'meet-9', '21:00', '21:20');
  const b = take('2026-12-18_2125__Weekly__meet-9', 'meet-9', '21:25', '21:50');
  fs.rmSync(`${a}.summary.md`); fs.rmSync(`${b}.summary.md`);
  const keys = [a, b].map((x) => path.basename(x));
  await MR.mergeRecordingsCli(keys, { dryRun: false, force: false, hideSegments: true });
  uploads().length = 0;
  fs.writeFileSync(`${b}.summary-pending.json`, JSON.stringify({ eventId: 'meet-9', title: 'Weekly', accountId: 'acct', attempts: 1, firstFailedAt: new Date(0).toISOString(), lastAttemptAt: new Date(0).toISOString() }));
  await MR.retryPendingSummaries();
  await until(() => !fs.existsSync(`${b}.summary-pending.json`));
  await new Promise((r) => setTimeout(r, 300));
  check('9: the second take\'s own late summary never replaces the merged note on Drive', /summary of/.test(read(`${b}.summary.md`)) && uploads().length === 0, JSON.stringify(uploads()));
  // The one Notes shows: the larger, else the first.
  const NOTE9 = fs.statSync(`${b}.m4a`).size > fs.statSync(`${a}.m4a`).size ? b : a;
  (globalThis.__ycalNoSummary ||= []).length = 0;
  fs.writeFileSync(CTL, 'fail-summary');
  const u = await MR.unmergeRecordingCli(keys[0], { dryRun: false });
  check('9: unmerged, its own summary fails: said so, and the merged one is not left as its own', u.unmerged === true && u.notes.length === 1 && /tried again later/.test(u.notes[0]) && !fs.existsSync(`${a}.summary.md`) && fs.existsSync(`${NOTE9}.summary-pending.json`), JSON.stringify(u));
  // Drive still held the merged summary for this event.
  const last = uploads().at(-1);
  check('9: …the recording Notes shows is what went to Drive, and the merged summary was taken off it', last?.eventId === 'meet-9' && last.transcript === read(`${NOTE9}.transcript.txt`) && last.summary === null && eq(globalThis.__ycalNoSummary, ['meet-9']), JSON.stringify({ last, gone: globalThis.__ycalNoSummary }));
  check('9: …the retry knows it is the first of its own', JSON.parse(read(`${NOTE9}.summary-pending.json`)).unmerged === true && JSON.parse(read(`${NOTE9}.summary-pending.json`)).attempts === 1);
  fs.rmSync(CTL, { force: true });
}

// ── 20. from the CLI into an event no caller named the account of ─────────
{
  reset(); clean();
  globalThis.__ycalDrive = { archive: null, offline: false };
  const ev = '364a0000000000000000000000000001';
  take('2026-12-18_0900__room__meet-20a', 'meet-20a', '09:00', '09:20'); take('2026-12-18_0925__room__meet-20b', 'meet-20b', '09:25', '09:50');
  const all = () => JSON.stringify(fs.readdirSync(REC).sort().map((n) => [n, read(path.join(REC, n))]));
  const before = all(), go = (o) => MR.mergeRecordingsCli(['meet-20a', 'meet-20b'], { dryRun: false, force: false, into: ev, title: '金叔讀書會', background: true, ...o });
  globalThis.__ycalOwner = null;
  const no = await go({}), dryNo = await go({ dryRun: true });
  check('20: nobody can tell whose event it is → refused before anything is written, the dry run too', !no.ok && !dryNo.ok && /which signed-in account/.test(no.refused) && /--account/.test(no.text) && all() === before, no.text);
  globalThis.__ycalOwner = 'acct';
  const dry = await go({ dryRun: true });
  check('20: the dry run names the account', dry.ok && /^account  a@example\.com$/m.test(dry.text) && all() === before, dry.text);
  const r = await go({});
  check('20: the answer says what was merged, so the CLI can say it is done and not to run it again', r.plan?.written === true && r.eventId === ev && /if \(res\.ok && res\.plan\?\.written\) \{\s*io\.out\.write\(`\\nMerged\./.test(read(path.join(ROOT, 'src/main/cli.ts'))));
  const again = await go({});   // "did not answer in time" used to suggest exactly this
  check('20: run again while its summary is being written: nothing to do, nothing changed', r.ok && again.ok && again.plan.upToDate === true && !again.plan.written, again.text);
  const rec = path.join(REC, fs.readdirSync(REC).find((n) => n.endsWith(`__${ev}.merge.json`)).replace('.merge.json', ''));
  await until(() => uploads().some((u) => u.eventId === ev));
  check('20: the merged note goes to that account, once', uploads().length === 1 && uploads()[0].accountId === 'acct' && uploads()[0].transcript.startsWith('[merged transcript of 2 ') && !fs.existsSync(`${rec}.upload-pending.json`) && JSON.parse(read(`${rec}.context.json`)).title === '金叔讀書會', JSON.stringify(uploads()));
  globalThis.__ycalAsked.length = 0; await until(() => MR.listRecordings().every((x) => x.state === 'done' || x.state === 'failed'));

  // The state 0.8.69 left on the Mac that merged: pending, no account known. The next retry finds it.
  fs.writeFileSync(`${rec}.upload-pending.json`, JSON.stringify({ eventId: ev, title: '金叔讀書會', accountId: null, startedAt: at('09:00'), endsAt: null, error: 'owning account not found' }));
  uploads().length = 0;
  await MR.retryPendingUploads();
  check('20: a merged note 0.8.69 left pending without an account goes up by itself', uploads().length === 1 && uploads()[0].accountId === 'acct' && !fs.existsSync(`${rec}.upload-pending.json`), JSON.stringify(uploads()));
}

// ── 10. two takes of one event, unmerged: Drive gets the one Notes shows ──
{
  reset(); clean();
  globalThis.__ycalDrive = { archive: null, offline: false };
  const a = take('2026-12-18_2200__Weekly__meet-10', 'meet-10', '22:00', '22:05');
  const b = take('2026-12-18_2210__Weekly__meet-10', 'meet-10', '22:10', '22:50');
  fs.writeFileSync(`${b}.m4a`, 'x'.repeat(5000));
  await MR.mergeRecordingsCli([a, b].map((x) => path.basename(x)), { dryRun: false, force: false, hideSegments: true });
  uploads().length = 0; fs.rmSync(RUNS, { force: true });
  const u = await MR.unmergeRecordingCli('meet-10', { dryRun: false });
  check('10: unmerged, the longer take\'s own note replaces the merged one on Drive, not the first take\'s, with no summary run',
    u.ok && uploads().length === 1 && uploads()[0].force === true && uploads()[0].transcript === read(`${b}.transcript.txt`) && uploads()[0].summary === read(`${b}.summary.md`) && runs().length === 0, JSON.stringify({ t: u.text, u: uploads() }));
}

// ── 11. an unmerge stopped after Drive was asked: what it must not send there ─
{
  for (const removed of [false, true]) {
    reset(); clean();
    const ev = `meet-11${removed}`;
    take('2026-12-18_2300__Weekly__meet-11a', 'meet-11a', '23:00', '23:20');
    take('2026-12-18_2325__Weekly__meet-11b', 'meet-11b', '23:25', '23:50');
    const drive = globalThis.__ycalDrive = { archive: null, offline: false };
    await MR.mergeRecordingsCli(['meet-11a', 'meet-11b'], { dryRun: false, force: false, into: ev, title: 'Club', accountId: 'acct', hideSegments: true });
    const rec = path.join(REC, fs.readdirSync(REC).find((n) => n.endsWith(`__${ev}.m4a`)).replace('.m4a', ''));
    // Another Mac's recording of the event is there now — or still our merged note.
    drive.archive = removed ? { transcript: read(`${rec}.transcript.txt`), hostname: os.hostname() } : { transcript: '[00:01] Me: the other Mac\n', hostname: 'air' };
    const f = path.join(USERDATA, 'meeting-notes.json');
    drive.whileAsked = () => {   // an edit from another Mac syncs in meanwhile
      const o = fs.existsSync(f) ? JSON.parse(read(f)) : { version: 1, notes: {} };
      o.updatedAt = Date.now() + 5; o.notes[ev] = { ...o.notes[ev], title: 'Renamed', clocks: { ...o.notes[ev]?.clocks, title: Date.now() + 5 } };
      fs.writeFileSync(f, JSON.stringify(o));
    };
    const r = await MR.unmergeRecordingCli(ev, { dryRun: false });
    drive.whileAsked = undefined;
    check(removed ? '11: …had it been taken off Drive, it is queued to go back' : '11: edits arrive while Drive is asked: refused, and the merged note is not queued over the other Mac\'s recording',
      !r.ok && eq(r.edited, ['title']) && fs.existsSync(`${rec}.merge.json`) && fs.existsSync(`${rec}.upload-pending.json`) === removed, JSON.stringify({ r, files: fs.readdirSync(REC) }));
  }
}

// ── 12. the event recorded again after the merge ─────────────────────────
{
  reset(); clean();
  fs.rmSync(path.join(USERDATA, 'meeting-notes.json'), { force: true });
  const ev = 'meet-12', drive = globalThis.__ycalDrive = { archive: null, offline: false };
  const start = () => Object.fromEntries(fs.readdirSync(REC).sort().map((n) => [n, read(path.join(REC, n))]));
  take('2026-12-18_0900__Weekly__meet-12a', 'meet-12a', '09:00', '09:20');
  take('2026-12-18_0925__Weekly__meet-12b', 'meet-12b', '09:25', '09:50');
  await MR.mergeRecordingsCli(['meet-12a', 'meet-12b'], { dryRun: false, force: false, into: ev, title: 'Club', accountId: 'acct', hideSegments: true });
  const rec = path.join(REC, fs.readdirSync(REC).find((n) => n.endsWith(`__${ev}.m4a`)).replace('.m4a', ''));
  drive.archive = { transcript: read(`${rec}.transcript.txt`), hostname: os.hostname() };
  uploads().length = 0; notes().length = 0;
  const late = take('2026-12-18_1000__Club__meet-12', ev, '10:00', '10:30');
  // Its pipeline, as after a stop (the full run, then the upload).
  await MR.reprocessRecording(ev, `${late}.m4a`, 'Club', 'acct');
  check('12: recorded after the merge: transcribed, kept off Drive (even forced), waiting, and the user told where it is',
    read(`${late}.transcript.txt`).includes('re-transcribed') && uploads().length === 0 && fs.existsSync(`${late}.upload-pending.json`) && notes().some((n) => /not in the merged note yet/.test(n.title) && /Add to this note/.test(n.body)), JSON.stringify({ u: uploads(), n: notes() }));
  await MR.retryPendingUploads();
  check('12: …the retry of pending uploads leaves it waiting', uploads().length === 0 && fs.existsSync(`${late}.upload-pending.json`));
  const before = start();
  const dry = await MR.addToMergedNote(ev, path.basename(late), { dryRun: true });
  check('12: a dry run of adding it changes nothing', dry.ok && eq(start(), before));
  // a retry of the note's own upload is under way: it read the note as it was
  fs.writeFileSync(`${rec}.upload-pending.json`, JSON.stringify({ eventId: ev, title: 'Club', accountId: 'acct' }));
  const during = start();
  let go; globalThis.__ycalOnUpload = () => new Promise((res) => { go = res; });
  const up = MR.retryPendingUploads();
  await until(() => !!go);
  const early = await MR.addToMergedNote(ev, path.basename(late), { dryRun: false });
  const untouched = eq(start(), during);
  globalThis.__ycalOnUpload = undefined; go(); await up;
  check('12: the merged note is on its way to Drive: adding waits its turn, nothing changed', !early.ok && /being uploaded/.test(early.refused) && untouched, JSON.stringify(early));
  uploads().length = 0;
  const add = await MR.addToMergedNote(ev, path.basename(late), { dryRun: false, wait: true });
  await until(() => info(rec)?.summarized === true);
  const u = uploads();
  check('12: added: one summary of the longer transcript, and that is what goes to Drive',
    add.ok && u.length === 1 && u[0].eventId === ev && u[0].transcript.startsWith('[merged transcript of 3 ') && u[0].transcript.includes('S3·Me: re-transcribed') && /merged transcript of 3 /.test(u[0].summary), JSON.stringify(u));
  await MR.retryPendingUploads();
  check('12: …the recording itself never does', uploads().length === 1 && !fs.existsSync(`${late}.upload-pending.json`));
  drive.archive = { transcript: read(`${rec}.transcript.txt`), hostname: os.hostname() };
  uploads().length = 0;
  const un = await MR.unmergeRecordingCli(ev, { dryRun: false });
  check('12: unmerged: the merged note leaves Drive and the recording takes its place', un.ok && drive.archive === null && uploads().length === 1 && uploads()[0].transcript === read(`${late}.transcript.txt`) && !fs.existsSync(`${rec}.m4a`), JSON.stringify({ un, u: uploads() }));

  // The merged note's files deleted by hand while one is waiting: it goes up by itself.
  await MR.mergeRecordingsCli(['meet-12a', 'meet-12b'], { dryRun: false, force: true, into: 'meet-12z', title: 'Club', accountId: 'acct', hideSegments: true });
  const z = take('2026-12-18_1100__Club__meet-12z', 'meet-12z', '11:00', '11:30');
  await MR.reprocessRecording('meet-12z', `${z}.m4a`, 'Club', 'acct');
  uploads().length = 0;
  for (const n of fs.readdirSync(REC)) if (n.endsWith('.m4a') && n.includes('__meet-12z') && !n.startsWith('2026-12-18_1100')) fs.rmSync(path.join(REC, n));
  await MR.retryPendingUploads();
  check('12: the merged note gone: what waited beside it is uploaded by the next retry', uploads().filter((x) => x.eventId === 'meet-12z').length === 1 && !fs.existsSync(`${z}.upload-pending.json`), JSON.stringify(uploads()));
}

// ── 13. a recording that has nothing to do with a merge uploads as it always did ─
{
  const one = async () => {
    uploads().length = 0; notes().length = 0;
    const b = take('2026-12-18_1300__Standup__cal-13', 'cal-13', '13:00', '13:20');
    await MR.reprocessRecording('cal-13', `${b}.m4a`, 'Standup', 'acct');
    return JSON.stringify([uploads(), notes(), fs.readdirSync(REC).filter((n) => n.includes('cal-13')).sort()]);
  };
  reset(); clean();
  const alone = await one();
  clean();
  take('2026-12-18_0900__Weekly__meet-13a', 'meet-13a', '09:00', '09:20'); take('2026-12-18_0925__Weekly__meet-13b', 'meet-13b', '09:25', '09:50');
  await MR.mergeRecordingsCli(['meet-13a', 'meet-13b'], { dryRun: false, force: false, into: 'meet-13', title: 'Club', accountId: 'acct', hideSegments: true });
  check('13: the same upload, notice and files with and without a merge on this Mac', (await one()) === alone && JSON.parse(alone)[0].length === 1, alone);
  // The question itself breaks: uploaded, not lost.
  const real = fsd.readdirSync;
  fsd.readdirSync = (d, ...a) => { const r = real(d, ...a); if (path.resolve(String(d)) !== REC) return r; return Object.assign([...r], { some: () => true, [Symbol.iterator]: () => { throw new Error('disk trouble'); } }); };
  uploads().length = 0;
  let threw = null;
  const b = path.join(REC, '2026-12-18_1300__Standup__cal-13');
  try { M.besideMerge(`${b}.m4a`); } catch (e) { threw = e.message; }
  await MR.resummarizeRecording('cal-13', `${b}.m4a`, 'Standup', 'acct').finally(() => { fsd.readdirSync = real; });
  check('13: whether it must wait can\'t be told → it is uploaded as always', threw === 'disk trouble' && uploads().length === 1 && uploads()[0].eventId === 'cal-13', JSON.stringify({ threw, u: uploads() }));
}

// ── 14. an unmerge that yCal, or the network, does not see through ───────
{
  const pendings = () => fs.readdirSync(REC).filter((n) => /(upload|post)-pending/.test(n));
  const settled = () => until(() => MR.listRecordings().every((x) => x.state === 'done' || x.state === 'failed'));
  const two = (ev, late) => {
    reset(); clean(); globalThis.__ycalDrive = { archive: null, offline: false }; globalThis.__ycalOwner = 'acct';
    const a = take(`2026-12-18_1000__W__${ev}`, ev, '10:00', '10:30'), b = take(`2026-12-18_1040__W__meet-${ev}`, `meet-${ev}`, '10:40', '10:50');
    fs.writeFileSync(`${a}.m4a`, 'x'.repeat(1000));
    return { a, b, ids: [a, b].map((x) => path.basename(x)) };
  };

  // a recording held beside the note, nearly as long as the one Notes shows
  let { a, ids } = two('cal-14a');
  await MR.mergeRecordingsCli(ids, { dryRun: false, force: false, hideSegments: true });
  const l = take('2026-12-18_1100__W__cal-14a', 'cal-14a', '11:00', '11:29'); fs.writeFileSync(`${l}.m4a`, 'x'.repeat(970));
  await MR.reprocessRecording('cal-14a', `${l}.m4a`, 'W', 'acct-known');
  uploads().length = 0; globalThis.__ycalAsked.length = 0;
  const held = await MR.unmergeRecordingCli('cal-14a', { dryRun: false });
  await MR.retryPendingUploads();
  check('14: unmerged with another recording waiting: only the one Notes shows goes up, in the account that one knew', held.ok && uploads().length === 1 && uploads()[0].transcript === read(`${a}.transcript.txt`) && uploads()[0].accountId === 'acct-known' && uploads()[0].force === true && globalThis.__ycalAsked.length === 0 && pendings().length === 0, JSON.stringify({ u: uploads(), p: pendings() }));

  // yCal quits while the restored note is on its way
  ({ a, ids } = two('cal-14b'));
  await MR.mergeRecordingsCli(ids, { dryRun: false, force: false, hideSegments: true });
  uploads().length = 0;
  globalThis.__ycalOnUpload = () => { throw new Error('offline'); };
  await MR.unmergeRecordingCli('cal-14b', { dryRun: false });
  await MR.retryPendingUploads();
  const stillForced = JSON.parse(read(`${a}.upload-pending.json`)).force;
  globalThis.__ycalOnUpload = undefined;
  await MR.retryPendingUploads();
  check('14: the restored note can\'t go up, twice: the next retry still puts it over the merged one', stillForced === true && uploads().length === 1 && uploads()[0].force === true && uploads()[0].transcript === read(`${a}.transcript.txt`) && pendings().length === 0, JSON.stringify(uploads()));

  // …and by the time it can, the event was recorded again: longer (Notes shows that one), or shorter
  for (const [ev, size, forced] of [['cal-14h', 5000, false], ['cal-14i', 200, true]]) {
    ({ a, ids } = two(ev));
    await MR.mergeRecordingsCli(ids, { dryRun: false, force: false, hideSegments: true });
    globalThis.__ycalOnUpload = () => { throw new Error('offline'); };
    await MR.unmergeRecordingCli(ev, { dryRun: false });
    const l2 = take(`2026-12-18_1100__W__${ev}`, ev, '11:00', '12:29'); fs.writeFileSync(`${l2}.m4a`, 'x'.repeat(size));
    await MR.retryPendingUploads();   // fails once more with the other one there: what it is owed is not forgotten
    const kept = JSON.parse(read(`${a}.upload-pending.json`)).force === true;
    globalThis.__ycalOnUpload = undefined; uploads().length = 0;
    await MR.retryPendingUploads();
    check(`14: recorded again, ${forced ? 'shorter' : 'longer'}, before the restored note could go up: it ${forced ? 'still replaces what is on Drive' : 'no longer replaces a longer recording there'}`,
      kept && uploads().length === 1 && uploads()[0].transcript === read(`${a}.transcript.txt`) && !!uploads()[0].force === forced && pendings().length === 0, JSON.stringify({ kept, u: uploads(), p: pendings() }));
  }

  // cut short before the merge was gone: nothing goes up until it is finished
  ({ a, ids } = two('cal-14c'));
  await MR.mergeRecordingsCli(ids, { dryRun: false, force: false, hideSegments: true });
  uploads().length = 0;
  const rm = fsd.rmSync;
  fsd.rmSync = (f, ...o) => { if (String(f) === `${a}.merge.json`) throw new Error('quit'); return rm(f, ...o); };
  let quit = false; try { await MR.unmergeRecordingCli('cal-14c', { dryRun: false }); } catch { quit = true; } finally { fsd.rmSync = rm; }
  const r1 = await MR.retryPendingUploads(), none = uploads().length;
  const again = await MR.unmergeRecordingCli('cal-14c', { dryRun: false });
  check('14: cut short just before the merge record went: nothing goes up until unmerge is run again, then once', quit && r1.retried === 0 && r1.stillPending === 1 && none === 0 && again.ok && uploads().length === 1 && pendings().length === 0, JSON.stringify({ quit, r1, none, u: uploads() }));

  // the note's upload is on its way while unmerge is asked for
  ({ a, ids } = two('cal-14d'));
  await MR.mergeRecordingsCli(ids, { dryRun: false, force: false, hideSegments: true });
  fs.writeFileSync(`${a}.upload-pending.json`, JSON.stringify({ eventId: 'cal-14d', title: 'W', accountId: 'acct' }));
  let go; globalThis.__ycalOnUpload = () => new Promise((res) => { go = res; });
  const up = MR.retryPendingUploads();
  await until(() => !!go);
  const no = await MR.unmergeRecordingCli('cal-14d', { dryRun: false });
  globalThis.__ycalOnUpload = undefined; go(); await up;
  check('14: the merged note is on its way to Drive: unmerge waits its turn, nothing undone', !no.ok && /being uploaded/.test(no.text) && !!info(a));

  // the network goes right after the merged note was deleted
  ({ a, ids } = two('cal-14e'));
  const ev = 'cal-14z', drive = globalThis.__ycalDrive;
  await MR.mergeRecordingsCli(ids, { dryRun: false, force: false, into: ev, title: 'Club', accountId: 'acct', hideSegments: true });
  const rec = path.join(REC, fs.readdirSync(REC).find((n) => n.endsWith(`__${ev}.m4a`)).replace('.m4a', ''));
  drive.archive = { transcript: read(`${rec}.transcript.txt`), hostname: os.hostname() };
  drive.onDeleted = () => { drive.offline = true; };
  uploads().length = 0;
  const cut = await MR.unmergeRecordingCli(ev, { dryRun: false });
  drive.offline = false; drive.onDeleted = undefined;
  const was = !!info(rec);
  await MR.retryPendingUploads();
  check('14: Drive goes away after the delete: still merged, said so, and the merged note goes back up', !cut.ok && /goes back up/.test(cut.text) && was && uploads().length === 1 && uploads()[0].transcript.startsWith('[merged transcript of 2 ') && pendings().length === 0, JSON.stringify({ cut, u: uploads() }));

  // …and an event recorded here too, that recording without a summary
  const own = take(`2026-12-18_1200__Club__${ev}`, ev, '12:00', '12:30'); fs.rmSync(`${own}.summary.md`);
  drive.archive = null; uploads().length = 0; (globalThis.__ycalNoSummary ||= []).length = 0;
  const un = await MR.unmergeRecordingCli(ev, { dryRun: false });
  check('14: the recording taking the merged note\'s place has no summary: the merged one is taken off Drive, its own is due', un.ok && uploads().length === 1 && uploads()[0].summary === null && eq(globalThis.__ycalNoSummary, [ev]) && JSON.parse(read(`${own}.summary-pending.json`)).unmerged === true, JSON.stringify({ un, u: uploads() }));

  // the same, cut short between the merged note's audio and its record: nothing is left to unmerge again
  ({ a, ids } = two('cal-14g'));
  const evg = 'cal-14y';
  await MR.mergeRecordingsCli(ids, { dryRun: false, force: false, into: evg, title: 'Club', accountId: 'acct', hideSegments: true });
  const recg = path.join(REC, fs.readdirSync(REC).find((n) => n.endsWith(`__${evg}.m4a`)).replace('.m4a', ''));
  const og = take(`2026-12-18_1200__Club__${evg}`, evg, '12:00', '12:30'); fs.rmSync(`${og}.summary.md`);
  uploads().length = 0;
  const rm2 = fsd.rmSync;
  fsd.rmSync = (f, ...o) => { if (String(f) === `${recg}.merge.json`) throw new Error('quit'); return rm2(f, ...o); };
  let quit2 = false; try { await MR.unmergeRecordingCli(evg, { dryRun: false }); } catch { quit2 = true; } finally { fsd.rmSync = rm2; }
  const stuck = fs.existsSync(`${recg}.merge.json`) && !fs.existsSync(`${recg}.m4a`) && fs.existsSync(`${og}.upload-pending.json`);
  await MR.retryPendingUploads();
  const went = uploads()[0]?.transcript === read(`${og}.transcript.txt`) && !fs.existsSync(`${og}.upload-pending.json`);
  const sp = `${og}.summary-pending.json`; fs.writeFileSync(sp, JSON.stringify({ ...JSON.parse(read(sp)), lastAttemptAt: '2026-01-01T00:00:00Z' }));
  const sr = await MR.retryPendingSummaries();
  check('14: cut short with only the merge record left: the recording taking its place still goes up, and gets its summary', quit2 && stuck && went && sr.retried === 1 && fs.existsSync(`${og}.summary.md`) && !fs.existsSync(sp), JSON.stringify({ quit2, stuck, went, sr, u: uploads() }));

  // Drive deletes the transcript but not the summary; unmerged again at once, before any upload retry
  for (const other of [false, true]) {
    ({ a, ids } = two(other ? 'cal-14k' : 'cal-14j'));
    const evj = other ? 'cal-14x' : 'cal-14w', d = globalThis.__ycalDrive;
    await MR.mergeRecordingsCli(ids, { dryRun: false, force: false, into: evj, title: 'Club', accountId: 'acct', hideSegments: true });
    const recj = path.join(REC, fs.readdirSync(REC).find((n) => n.endsWith(`__${evj}.m4a`)).replace('.m4a', ''));
    d.archive = { transcript: read(`${recj}.transcript.txt`), hostname: os.hostname() }; d.half = true;
    const first = await MR.unmergeRecordingCli(evj, { dryRun: false });
    const still = !!info(recj); d.half = false;
    if (other) d.archive = { hostname: 'air', at: '2026-12-21T00:00:00.000Z' };   // meanwhile another Mac's own note, not transcribed yet
    const second = await MR.unmergeRecordingCli(evj, { dryRun: false });
    check(`14: only half of the merged note could be deleted, unmerged again at once: ${other ? 'another Mac\'s note put there since stays' : 'the rest goes too'}`,
      !first.ok && /could not be deleted/.test(first.text) && still && second.ok && !info(recj) && (d.archive === null) === !other, JSON.stringify({ first, second, left: d.archive }));
  }

  // cut short once the edits went back: nothing may write to them until it is finished
  ({ a, ids } = two('cal-14m'));
  await MR.mergeRecordingsCli(ids, { dryRun: false, force: false, hideSegments: true });
  const lm = take('2026-12-18_1100__W__cal-14m', 'cal-14m', '11:00', '11:29');
  const rm3 = fsd.rmSync;
  fsd.rmSync = (f, ...o) => { if (/\.merged-into\.json$/.test(String(f))) throw new Error('quit'); return rm3(f, ...o); };
  try { await MR.unmergeRecordingCli('cal-14m', { dryRun: false }); } catch { /* quit */ } finally { fsd.rmSync = rm3; }
  const cutFiles = JSON.stringify(fs.readdirSync(REC).sort().map((n) => [n, read(path.join(REC, n))]));
  const said = [];
  for (const f of [() => MR.resummarizeRecording('cal-14m', `${a}.m4a`, 'W'), () => MR.reprocessRecording('cal-14m', `${a}.m4a`, 'W', 'acct')]) { try { await f(); said.push(''); } catch (e) { said.push(e.message); } }
  said.push((await MR.addToMergedNote('cal-14m', path.basename(lm), { dryRun: false })).refused);
  const untouched = cutFiles === JSON.stringify(fs.readdirSync(REC).sort().map((n) => [n, read(path.join(REC, n))]));
  const fin = await MR.unmergeRecordingCli('cal-14m', { dryRun: false });
  check('14: cut short: Re-summarize, Reprocess and adding a recording say to finish it first, and change nothing; run again it finishes, asking nothing',
    said.length === 3 && said.every((x) => /unmerge it again to finish/.test(x ?? '')) && untouched && fin.ok && !fin.edited && !info(a), JSON.stringify({ said, untouched, fin }));
  await MR.resummarizeRecording('cal-14m', `${a}.m4a`, 'W');
  check('14: …and then Re-summarize works again', MR.listRecordings().find((x) => x.eventId === 'cal-14m')?.state === 'done');

  // started by hand beside a merged note: it can't be added, so the notice does not say to
  ({ a, ids } = two('cal-14f'));
  await MR.mergeRecordingsCli(ids, { dryRun: false, force: false, hideSegments: true });
  const h = take('2026-12-18_1100__W__cal-14f', 'cal-14f', '11:00', '11:29');
  M.writeSegmentInfo(`${h}.m4a`, { eventId: 'cal-14f', title: 'W', meetCode: null, startedAt: at('11:00'), endedAt: at('11:29'), reason: 'x', manual: true });
  notes().length = 0;
  await MR.reprocessRecording('cal-14f', `${h}.m4a`, 'W', 'acct');
  check('14: started by hand beside the note: the notice says why it stays apart, not to add it', notes().some((n) => /kept beside/.test(n.title) && /by hand/.test(n.body)) && !notes().some((n) => /Add to this note/.test(n.body)), JSON.stringify(notes()));
  await settled();
}

// ── 15. Re-summarize of an ordinary note with a speaker the user added ────
{
  clean();
  const b = take('2026-12-18_1300__Solo__cal-15', 'cal-15', '13:00', '13:20');
  const given = () => read(path.join(HOME, 'read-transcript'));
  const forget = () => { for (const f of ['read-transcript', 'read-context']) fs.rmSync(path.join(HOME, f), { force: true }); };
  const file = path.join(USERDATA, 'meeting-notes.json');
  const note = (n) => fs.writeFileSync(file, JSON.stringify({ version: 1, updatedAt: Date.now(), notes: { 'cal-15': { ...n, updatedAt: Date.now() } } }));
  forget(); note({ segHtml: { g1: 'fixed words' } });
  await MR.resummarizeRecording('cal-15', `${b}.m4a`, 'Solo', 'acct');
  check('15: without an added speaker the summary reads transcript.txt, as before', !given(), given());
  note({ segSpeakers: { g1: 'sp-new-0000000a' }, speakerNames: { 'sp-new-0000000a': 'Gina' } });
  await MR.resummarizeRecording('cal-15', `${b}.m4a`, 'Solo', 'acct');
  check('15: with one, it reads that line under the name, the words corrected earlier included; transcript.txt is untouched and nothing is left behind',
    given() === '[00:01] Gina: fixed words\n' && /- \[Gina\]/.test(read(path.join(HOME, 'read-context'))) && /^\[00:01\] Me: in /.test(read(`${b}.transcript.txt`))
      && !fs.existsSync(`${b}.corrected-transcript.txt`), given());
  forget();
  await MR.reprocessRecording('cal-15', `${b}.m4a`, 'Solo', 'acct');
  check('15: a Reprocess transcribes again and is not given the old text', !given(), given());
  forget(); fs.rmSync(file, { force: true });
}

// ── 16. telling the mic's voices apart: asked for by the settings ────────
{
  clean();
  const b = take('2026-12-18_1400__Room__cal-16', 'cal-16', '14:00', '14:20');
  // A venv that reads as ready: marker, interpreter, the pinned commit.
  const venv = path.join(YCAL, 'diarize-venv');
  const info16 = path.join(venv, 'lib/python3.12/site-packages/transformers-5.0.dist-info');
  fs.mkdirSync(info16, { recursive: true }); fs.mkdirSync(path.join(venv, 'bin'));
  fs.writeFileSync(path.join(venv, 'bin/python'), '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(path.join(venv, '.ycal-diarize-ready'), '');
  const pin = /DIARIZE_TRANSFORMERS_COMMIT = '([0-9a-f]{40})'/.exec(fs.readFileSync(path.join(ROOT, 'src/main/recorderSetup.ts'), 'utf8'))[1];
  fs.writeFileSync(path.join(info16, 'direct_url.json'), JSON.stringify({ vcs_info: { commit_id: pin } }));
  const settings = path.join(USERDATA, 'settings.json');
  const was = read(settings);
  const asked = async (ui, run = 'reprocessRecording') => {
    fs.writeFileSync(settings, JSON.stringify({ ui: { recordingUploadAudio: false, ...ui } }));
    await MR[run]('cal-16', `${b}.m4a`, 'Room', 'acct');
    return read(path.join(HOME, 'read-room')).trim();
  };
  const on = { recorderDiarize: { enabled: true, hfToken: null }, recorderVoiceprint: { enabled: true } };
  const got = {
    default: await asked(on), off: await asked({ ...on, recorderRoomSpeakers: { enabled: false } }), backOn: await asked({ ...on, recorderRoomSpeakers: { enabled: true } }),
    playbackOn: await asked({ ...on, recorderRelabelPlayback: { enabled: true } }), playbackAlone: await asked({ ...on, recorderRoomSpeakers: { enabled: false }, recorderRelabelPlayback: { enabled: true } }),
    onlineOff: await asked({ ...on, recorderOwnerOnline: { enabled: false } }), onlineAlone: await asked({ ...on, recorderRoomSpeakers: { enabled: false }, recorderOwnerOnline: { enabled: true } }),
    noVoices: await asked({ recorderDiarize: on.recorderDiarize }), resummarize: await asked(on, 'resummarizeRecording'),
  };
  check('16: on by default with voiceprints on; off when switched off; never without voiceprints, never for a Re-summarize',
    got.default === 'room=1 voices=1 playback=unset online=1' && got.off === 'room=unset voices=1 playback=unset online=1' && got.backOn === got.default
      && got.playbackOn === 'room=1 voices=1 playback=1 online=1' && got.playbackAlone === 'room=unset voices=1 playback=1 online=1'
      && got.onlineOff === 'room=1 voices=1 playback=unset online=unset' && got.onlineAlone === got.off
      && got.noVoices === 'room=unset voices=unset playback=unset online=unset' && got.resummarize === 'room=unset voices=unset playback=unset online=unset', JSON.stringify(got));
  fs.writeFileSync(settings, was);
}

fs.rmSync(stubDir, { recursive: true, force: true });
fs.rmSync(HOME, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
