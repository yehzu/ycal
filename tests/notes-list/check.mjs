// The Notes list refresh (src/renderer/src/notesListRefresh.ts), whose way
// of being wrong is the list "flashing": rows that live only on Drive
// vanish while the local list is painted and come back when Drive answers.
// Shown rows must never drop between the two phases, and a failed Drive
// read must leave the last complete list on screen.
//
//   npm run test:notes-list
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const R = await import('data:text/javascript;base64,' + Buffer.from((await esbuild.build({
  entryPoints: [path.join(ROOT, 'src/renderer/src/notesListRefresh.ts')], bundle: true, format: 'esm',
  platform: 'node', write: false, alias: { '@shared': path.join(ROOT, 'src/shared') },
})).outputFiles[0].text).toString('base64'));

let pass = 0, fail = 0;
const check = (name, ok, info) => {
  if (ok) { pass++; console.log(`ok       ${name}`); }
  else { fail++; console.error(`FAIL     ${name}${info !== undefined ? `\n  got ${JSON.stringify(info)}` : ''}`); }
};
const row = (id, v = 1) => ({ id, eventId: id, title: `${id}#${v}` });
const ids = (l) => l.map((n) => n.eventId).join(',');

async function refresh(shown, local, full) {
  let cur = shown;
  const samples = [];
  await R.refreshNotesList({
    listLocal: async () => local,
    listFull: async () => full,
    update: (fn) => { cur = fn(cur); samples.push(cur.length); },
    onLocalReady: () => {}, onFull: () => {}, onError: () => {},
  });
  return { cur, samples };
}

{
  // Shown: two Drive-only rows + one local row. Local list has only the local one.
  const shown = [row('d1'), row('d2'), row('l1')];
  const { cur, samples } = await refresh(shown, { ok: true, notes: [row('l1', 2)] },
    { ok: true, notes: [row('d1'), row('d2'), row('l1', 2), row('n1')] });
  check('row count never drops between local and Drive phases', samples.every((n) => n >= shown.length), samples);
  check('full list lands with additions', ids(cur) === 'd1,d2,l1,n1', ids(cur));
}
{
  let cur = [row('d1'), row('l1')];
  let mid;
  await R.refreshNotesList({
    listLocal: async () => ({ ok: true, notes: [row('l1', 2)] }),
    listFull: async () => { mid = cur; return { ok: true, notes: [row('d1'), row('l1', 2)] }; },
    update: (fn) => { cur = fn(cur); }, onLocalReady: () => {}, onFull: () => {}, onError: () => {},
  });
  check('local phase updates rows it carries in place (no reorder, no drop)', mid.map((n) => n.title).join() === 'd1#1,l1#2', mid.map((n) => n.title));
}
{
  // What main ACTUALLY answers when Drive cannot be read: listNotes swallows
  // the error and returns the local rows with ok:true — plus remoteComplete:false.
  const shown = [row('d1'), row('d2'), row('l1')];
  const { cur, samples } = await refresh(shown, { ok: true, notes: [row('l1')] },
    { ok: true, notes: [row('l1', 2), row('n1')], remoteComplete: false });
  check('Drive unreadable (ok:true, remoteComplete:false): last complete list kept, nothing drops',
    ids(cur) === 'd1,d2,l1,n1' && samples.every((n) => n >= shown.length), { cur: ids(cur), samples });
  check('Drive unreadable: rows it does carry still update', cur.find((n) => n.eventId === 'l1').title === 'l1#2');
}
{
  const shown = [row('d1'), row('l1')];
  const { cur } = await refresh(shown, { ok: true, notes: [row('l1')] }, { ok: false, error: 'boom' });
  check('IPC failure (ok:false) keeps the last complete list too', ids(cur) === 'd1,l1', ids(cur));
}
{
  // Two refreshes overlap; the OLDER one's Drive answer arrives last and
  // still lists a row deleted in between. It must be ignored.
  let cur = [row('a'), row('del')];
  let seq = 0;
  const run = (fullNotes, delay) => { const mine = ++seq; return R.refreshNotesList({
    isCurrent: () => mine === seq,
    listLocal: async () => ({ ok: true, notes: [] }),
    listFull: () => new Promise((r) => setTimeout(() => r({ ok: true, notes: fullNotes }), delay)),
    update: (fn) => { cur = fn(cur); }, onLocalReady: () => {}, onFull: () => {}, onError: () => {},
  }); };
  const older = run([row('a'), row('del')], 60);
  const newer = run([row('a')], 10);
  await Promise.all([older, newer]);
  check('a stale refresh answering late cannot bring back a deleted row', ids(cur) === 'a', ids(cur));
}
{
  const { cur, samples } = await refresh([], { ok: true, notes: [row('l1')] }, { ok: true, notes: [row('d1'), row('l1')] });
  check('first load still paints the local list right away', samples[0] === 1 && ids(cur) === 'd1,l1', samples);
}
{
  const shown = [row('gone'), row('l1')];
  const { cur } = await refresh(shown, { ok: true, notes: [row('l1')] }, { ok: true, notes: [row('l1')] });
  check('removals happen when the full list lands', ids(cur) === 'l1', ids(cur));
}

{
  // Drive unreadable: a row only the full list carries is inserted where
  // main's order (newest start first) puts it, not at the end.
  const r = (id, at) => ({ id, eventId: id, title: id, startedAt: at });
  const shown = [r('a', 300), r('c', 100)];
  const { cur } = await refresh(shown, { ok: true, notes: [] }, { ok: true, notes: [r('b', 200), r('z', 50)], remoteComplete: false });
  check('Drive unreadable: new rows land in start order, not at the end', ids(cur) === 'a,b,c,z', ids(cur));
}

// Recording length for the list row (an ad-hoc event's span).
{
  const D = await import('data:text/javascript;base64,' + Buffer.from((await esbuild.build({
    entryPoints: [path.join(ROOT, 'src/shared/recordingDuration.ts')], bundle: true, format: 'esm', platform: 'node', write: false,
  })).outputFiles[0].text).toString('base64'));
  // Real shapes from M5's recorder.log: meta endsAt is the SCHEDULED stop
  // (start + 1 h for an ad-hoc Meet), not when the recording stopped.
  const st = Date.parse('2026-12-20T01:58:26.812Z');
  const sched = st + 3600e3;
  check('ad-hoc stopped at 48 min (meta endsAt = start+1h): audio time wins → 48 min, not 60',
    D.recordingDurationSec({ startedAt: st, audioMtimeMs: Date.parse('2026-12-20T02:46:48Z'), metaStartedAt: st, metaEndsAt: sched, adhoc: true }) === 2901);
  check('ad-hoc that ran 65 min (meta endsAt = start+1h): 65 min',
    D.recordingDurationSec({ startedAt: st, audioMtimeMs: st + 65 * 60e3, metaStartedAt: st, metaEndsAt: sched, adhoc: true }) === 3900);
  check('transcript end wins over a later audio write (e.g. a merge rewrote the m4a)',
    D.recordingDurationSec({ startedAt: st, transcriptEndSec: 2870, audioMtimeMs: st + 5 * 3600e3, metaStartedAt: st, metaEndsAt: sched, adhoc: true }) === 2870);
  check('Drive-only ad-hoc with no transcript cache: 0, never the scheduled hour',
    D.recordingDurationSec({ startedAt: null, metaStartedAt: st, metaEndsAt: sched, adhoc: true }) === 0);
  check('Drive-only calendar meeting with no cache: the scheduled span',
    D.recordingDurationSec({ startedAt: null, metaStartedAt: st, metaEndsAt: st + 1800e3, adhoc: false }) === 1800);
  check('negative or > 12 h is unknown',
    D.recordingDurationSec({ startedAt: st, audioMtimeMs: st - 5e3, adhoc: true }) === 0
    && D.recordingDurationSec({ startedAt: st, audioMtimeMs: st + 13 * 3600e3, adhoc: true }) === 0);
  check('transcriptEndSec reads the last [MM:SS] / [H:MM:SS]',
    D.transcriptEndSec('[00:05] Me: hi\n[47:50] Other: bye\n') === 2870
    && D.transcriptEndSec('[0:59:58] Me: a\n[1:02:03] SPK1: b') === 3723 && D.transcriptEndSec('') === null);
}

// tokenStore.accountsFileReadable, for real against a scratch userData
// (electron stubbed): missing = signed out = trustworthy; corrupt = not.
{
  const fs = await import('node:fs');
  const os = await import('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-tok-'));
  globalThis.__YCAL_TEST_USERDATA = dir;
  const T = await import('data:text/javascript;base64,' + Buffer.from((await esbuild.build({
    entryPoints: [path.join(ROOT, 'src/main/tokenStore.ts')], bundle: true, format: 'esm', platform: 'node', write: false,
    plugins: [{ name: 'electron-stub', setup(b) {
      b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export const app = { getPath: () => globalThis.__YCAL_TEST_USERDATA }; export const safeStorage = { isEncryptionAvailable: () => false };' }));
    } }],
  })).outputFiles[0].text).toString('base64'));
  const f = path.join(dir, 'accounts.json');
  check('accounts file missing (signed out) → readable', T.accountsFileReadable() === true);
  fs.writeFileSync(f, '{"version":1,"accounts":[]}');
  check('accounts file valid → readable', T.accountsFileReadable() === true);
  fs.writeFileSync(f, '{"version":1,"accou');
  check('accounts file corrupt JSON → NOT readable (Drive list counts as incomplete)', T.accountsFileReadable() === false);
  fs.rmSync(dir, { recursive: true, force: true });
}

// main: a failed Drive account list must reach the renderer as
// remoteComplete:false (main is Electron-bound; checked at the source).
{
  const fs = await import('node:fs');
  const arch = fs.readFileSync(path.join(ROOT, 'src/main/meetingArchive.ts'), 'utf8');
  const store = fs.readFileSync(path.join(ROOT, 'src/main/notesStore.ts'), 'utf8');
  const idx = fs.readFileSync(path.join(ROOT, 'src/main/index.ts'), 'utf8');
  check('meetingArchive reports each failed account list (onAccountError in the catch)',
    /list failed for[\s\S]{0,200}opts\?\.onAccountError\?\.\(acct\.id\)/.test(arch));
  check('listNotesWithRemote turns an account error or a throw into remoteComplete=false',
    /onAccountError: \(\) => \{ remoteComplete = false; \}/.test(store) && /catch \{ remoteComplete = false; \}/.test(store));
  check('a corrupt accounts file starts listNotesWithRemote as incomplete',
    /let remoteComplete = accountsFileReadable\(\);/.test(store));
  check('local rows: duration from transcript (a merged one\'s own) / .m4a mtime; Drive only fills a missing one',
    /buildLocalSummary\(r, meta\?\.title \|\| takeTitle\(r\.audioFile, title\), at, entries, durationSec\)/.test(store)
    // A merged recording reads its own time (recordingMerge.ts#mergeAwareDuration, tests/continuous H).
    && /transcriptEndSec\(merged \? merged\.transcriptText : readFileSafe\(r\.transcriptFile\)\)/.test(store)
    && /transcriptEndSec: tEnd, audioMtimeMs: r\.modifiedAt/.test(store)
    && /if \(!existing\.durationSec\) existing\.durationSec = driveDurationSec\(a\);/.test(store));
  const rec = fs.readFileSync(path.join(ROOT, 'src/main/meetRecorder.ts'), 'utf8');
  const lr = rec.slice(rec.indexOf('export function listRecentRecordings('), rec.indexOf('export function recordingsDir('));
  check('RecentRecording.modifiedAt is the .m4a\'s own mtime (stat of audioFile)',
    /const st = fs\.statSync\(audioFile\);/.test(lr) && /modifiedAt: st\.mtimeMs/.test(lr) && (lr.match(/statSync\(/g) || []).length === 1);
  check('the NotesList IPC answer carries remoteComplete',
    /const \{ notes, remoteComplete \} = await listNotesWithRemote\(\);\s*return \{ ok: true as const, notes, remoteComplete \}/.test(idx));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
