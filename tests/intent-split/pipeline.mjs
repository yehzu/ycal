// The whole way from a recording to its split, through the REAL recorder
// (meetRecorder → post-process → note-ready → splitter → claudeAsk) in a
// throwaway HOME. `claude` is a script on PATH that counts its runs, and
// post-meet.sh a fake that writes a note; Google is stubbed out.
// What it guards: with the switch off, finishing a note asks nothing and
// makes no file.
//   npm run test:intent-split
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
// Green without having run must not look like green.
const skip = (why) => { console.error(`\n!!!!!!!! SKIPPED: tests/intent-split/pipeline.mjs DID NOT RUN — ${why}\n!!!!!!!! The way from a recording to its split is NOT covered by this run.\n`); process.exit(0); };
if (spawnSync('ffmpeg', ['-version']).status !== 0) skip('ffmpeg is not on PATH');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-split-home-'));
const USERDATA = path.join(HOME, 'userData'), REC = path.join(HOME, 'Recordings'), YCAL = path.join(HOME, '.ycal'), BIN = path.join(HOME, 'bin');
for (const d of [USERDATA, REC, path.join(YCAL, 'bin'), BIN]) fs.mkdirSync(d, { recursive: true });
process.env.HOME = HOME; process.env.CFFIXED_USER_HOME = HOME; process.env.YCAL_RECORDING_DIR = REC;
fs.writeFileSync(path.join(USERDATA, 'device.json'), JSON.stringify({ cloudStorage: 'local' }));
fs.writeFileSync(path.join(USERDATA, 'settings.json'), JSON.stringify({ ui: {} }));
// The daily belongs to a series changed with "this and following events": only the event says so.
const DAILY = 'daily_20261207T023000Z', SERIES = 'daily_R20261112T023000';
fs.writeFileSync(path.join(USERDATA, 'events-cache.json'), JSON.stringify({ version: 2, lists: {}, colors: null, cals: { 'acct|work': { accountId: 'acct', calendarId: 'work', spans: [], events: [
  { id: DAILY, recurringEventId: SERIES, calendarId: 'work', accountId: 'acct', title: 'Daily', start: new Date(Date.now() - 864e5).toISOString(), end: new Date(Date.now() - 86e6).toISOString() }] } } }));
fs.writeFileSync(path.join(YCAL, 'record-meet.sh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
fs.writeFileSync(path.join(YCAL, 'post-meet.sh'), `#!/bin/sh
base="\${1%.m4a}"
printf '[00:01] SPK1: hello\\n' > "$base.transcript.txt"
printf '## TL;DR\\nok\\n' > "$base.summary.md"
printf '{"summary":["The wireframe is done"],"decisions":["Ship it%s"],"actions":[]}' "$(cat '${HOME}/words' 2>/dev/null)" > "$base.note.json"
cat "$YCAL_INTENTS_BLOCK" > '${HOME}/block'
if [ -f '${HOME}/acts' ]; then
  printf '## TL;DR\\nok\\n\\n## Action items\\n| Owner | What | Due |\\n|---|---|---|\\n| Ann | Send the wireframe | today |\\n| Bob | Book a room | 1/8 |\\n' > "$base.summary.md"
  printf '{"summary":["The wireframe is done"],"decisions":[],"actions":[{"text":"Send the wireframe (today)","owner":"Ann"},{"text":"Book a room (1/8)","owner":"Bob"}]}' > "$base.note.json"
fi
echo "$base.summary.md"
`, { mode: 0o755 });
const ASKED = path.join(HOME, 'asked'), ARGS = path.join(HOME, 'args'), REPLY = path.join(HOME, 'reply');
fs.writeFileSync(path.join(BIN, 'claude'), `#!/bin/sh
cat > '${HOME}/prompt'
printf '%s\\n' "$*" >> '${ARGS}'
if [ -f '${HOME}/old' ]; then case "$*" in *--tools*) echo "error: unknown option '--tools'" >&2; exit 1;; esac; fi
echo x >> '${ASKED}'
cat '${REPLY}'
[ ! -f '${HOME}/broken' ]
`, { mode: 0o755 });
const reply = (parts) => fs.writeFileSync(REPLY, JSON.stringify({ type: 'result', is_error: false, result: JSON.stringify({ parts }), usage: { input_tokens: 3, cache_creation_input_tokens: 100, cache_read_input_tokens: 7, output_tokens: 20 } }));
reply([{ heading: 'Wireframe', intent: 'ai', lines: ['s1', 'd1'] }]);
const asked = () => (fs.existsSync(ASKED) ? fs.readFileSync(ASKED, 'utf8').trim().split('\n').length : 0);

const stub = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-split-stub-'));
fs.writeFileSync(path.join(stub, 'electron.mjs'), `
const noop = () => {};
export const app = { getPath: () => ${JSON.stringify(USERDATA)}, getVersion: () => '0.0.0-test', isPackaged: false, on: noop, whenReady: () => Promise.resolve(), getName: () => 'yCal' };
export class Notification { show() {} on() {} close() {} static isSupported() { return true; } }
export const powerSaveBlocker = { start: () => 1, stop: noop, isStarted: () => false };
export const powerMonitor = { on: noop, getSystemIdleState: () => 'active', getSystemIdleTime: () => 0 };
export const shell = { openPath: async () => '', openExternal: async () => {} };
export class BrowserWindow { static getAllWindows() { return []; } }
export const safeStorage = { isEncryptionAvailable: () => false, encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() };
export const handlers = globalThis.__ipc ??= {};
export const ipcMain = { handle: (k, f) => { handlers[k] = f; }, on: noop };
export const dialog = {}; export const globalShortcut = { register: noop }; export const protocol = {}; export const net = {}; export const nativeImage = {}; export const systemPreferences = {}; export const session = {};
export default { app, Notification, powerSaveBlocker, powerMonitor, shell, BrowserWindow, safeStorage, ipcMain };
`);
fs.writeFileSync(path.join(stub, 'mergeSyncDrive.mjs'), "export const syncDrive = { accountIds: () => [], list: async () => [], read: async () => '', put: async () => {}, remove: async () => {} };");
const real = fs.readFileSync(path.join(ROOT, 'src/main/meetingArchive.ts'), 'utf8');
// Every export of the real module, so a new one can't silently reach Google here.
const names = [...real.matchAll(/^export (?:async )?(?:function|const) (\w+)/gm)].map((m) => m[1]);
const special = { uploadMeetingArtifacts: "async () => ({ uploaded: { transcript: 't', summary: 's' }, errors: {} })", listAllMeetingArchives: 'async () => []', listMeetingArchive: 'async () => null',
  fetchMeetingArtifact: "async () => { throw new Error('none'); }", archiveStateAnywhere: 'async () => ({ exists: false, origin: null, accountId: null })', archivedTranscriptName: "(id) => id + '.txt'", otherMacsNote: 'async () => null' };
fs.writeFileSync(path.join(stub, 'meetingArchive.mjs'), names.map((k) => `export const ${k} = ${special[k] ?? 'async () => null'};`).join('\n') + '\nexport class NobodysNote extends Error {}\n');
const out = await esbuild.build({
  stdin: { contents: ['./meetRecorder', './cli', './cliServer', './intentSplitRunner', './intentsStore', '@shared/intents', './settings', './intentSegmentsStore', '@shared/intentSegments', './notesOverlayStore', './notesStore'].map((f) => `export * from '${f}';`).join('\n') + `\nexport { meetingParts } from '${path.join(ROOT, 'src/renderer/src/intentSplit.ts')}';`, resolveDir: path.join(ROOT, 'src/main'), loader: 'ts' },
  bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'error',
  alias: { '@shared': path.join(ROOT, 'src/shared'), electron: path.join(stub, 'electron.mjs') },
  plugins: [{ name: 'stubs', setup(b) { b.onResolve({ filter: /^\.\/(meetingArchive|mergeSyncDrive)$/ }, (x) => ({ path: path.join(stub, `${x.path.slice(2)}.mjs`) })); } }],
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});
const bundle = path.join(stub, 'app.mjs'); fs.writeFileSync(bundle, out.outputFiles[0].text);
const M = await import(bundle);
if (os.homedir() !== HOME || M.recordingsDir() !== REC) { console.error('STOP: HOME not switched'); process.exit(2); }
// buildScriptEnv puts Homebrew's folders before PATH: make sure the fake is the one found.
process.env.PATH = `${BIN}:${process.env.PATH}`;
const which = spawnSync('sh', ['-c', 'command -v claude'], { env: M.buildScriptEnv(), encoding: 'utf8' }).stdout.trim();
if (which !== path.join(BIN, 'claude')) skip(`a real claude (${which}) comes first on PATH`);

let pass = 0, fail = 0;
const check = (name, ok, d) => { if (ok) { pass++; console.log(`ok       ${name}`); } else { fail++; console.error(`FAIL     ${name}${d === undefined ? '' : `\n  ${JSON.stringify(d)}`}`); } };
const FILE = path.join(USERDATA, 'intent-segments.json');
for (const c of [{ type: 'create', id: 'fmt', name: 'Standup', parent: null }, { type: 'create', id: 'ai', name: 'AI', parent: null }, { type: 'assign', eventId: 'daily_20261201T023000Z', seriesId: SERIES, ids: ['fmt'] }, { type: 'assign', eventId: 'other', ids: ['ai'] }]) M.runIntentCommand(c);
const history = M.getIntentHistory().entries.length;
M.runIntentCommand({ type: 'format', id: 'fmt', format: true });
M.runIntentCommand({ type: 'goal', id: 'ai', goal: 'Ship it' });
check('the format switch is no history entry and takes no undo', M.getIntentHistory().entries.length === history);
M.registerIntentSplit();
const take = (id, hhmm) => { const f = path.join(REC, `2026-12-07_${hhmm}__Daily__${id}.m4a`); spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=d=1', '-c:a', 'aac', f]); return f; };
const daily = take(DAILY, '1030'), other = take('other', '1130');
const finish = async (id, f) => { await M.reprocessRecording(id, f, 'Daily', 'acct'); const t = Date.now(); while (M.splitter.running().length && Date.now() - t < 20_000) await new Promise((r) => setTimeout(r, 30)); };
/** The next note says something else, or nothing would be asked. */
let nthWords = 0; const reword = () => fs.writeFileSync(path.join(HOME, 'words'), ` v${++nthWords}`);
const noteOf = (f) => fs.existsSync(f.replace(/\.m4a$/, '.note.json'));
const cli = async (...args) => { let out = '', err = ''; const w = (f) => ({ write: (s) => { f(String(s)); return true; } }); const code = await M.runCli(args, w((s) => { out += s; }), w((s) => { err += s; })); return { code, out, err }; };
const at = () => M.indexSplits(M.getIntentSegments()).get(DAILY);

await finish(DAILY, daily);
check('OFF: the note was made by the whole pipeline…', noteOf(daily));
check('OFF: …claude was not asked to split it…', asked() === 0);
check('OFF: …and there is no intent-segments.json', !fs.existsSync(FILE));
check('OFF: the window is told nothing but "off"', JSON.stringify(globalThis.__ipc['ycal:intentSplitGet']()) === '{"enabled":false}');
await globalThis.__ipc['ycal:intentSplitRun'](null, DAILY);
check('OFF: asking for it by hand does nothing either', asked() === 0 && !fs.existsSync(FILE));

{ const r = await cli('intents', 'split', DAILY); check('OFF: the CLI says how to turn it on', r.code !== 0 && /config set intentSplit\.enabled true/.test(r.err) && asked() === 0 && !fs.existsSync(FILE), r); }

M.setUiSettings({ intentSplit: { enabled: true } });
await finish('other', other);
check('ON: a meeting under an ordinary intent is not split', noteOf(other) && asked() === 0 && !fs.existsSync(FILE));
await finish(DAILY, daily);
await finish(DAILY, daily);
check('ON: a format meeting’s note is split once it is finished; made again with the same lines, claude is not asked again', asked() === 1 && at()?.record.segs[0].to === 'ai' && fs.existsSync(FILE));
{
  const block = () => fs.readFileSync(path.join(HOME, 'block'), 'utf8'), was = block(), n = M.getIntentHistory().entries.length;
  const r = M.runIntentCommand({ type: 'splitHint', id: 'ai', splitHint: 'WIREFRAMES-AND-DEMOS' });
  reword(); await finish(DAILY, daily);
  check('what belongs here: post-meet.sh gets the same intents text as before, the split gets the words; no history entry', r.ok && was.includes('Ship it') && block() === was && fs.readFileSync(path.join(HOME, 'prompt'), 'utf8').includes('WIREFRAMES-AND-DEMOS') && M.getIntentHistory().entries.length === n, { r: r.ok, was, now: block(), n: M.getIntentHistory().entries.length - n });
  fs.rmSync(ASKED); fs.writeFileSync(ASKED, 'x\n');
}
check('the note went in on stdin, not on the command line; no tools, no settings', fs.readFileSync(path.join(HOME, 'prompt'), 'utf8').includes('The wireframe is done') && !fs.readFileSync(ARGS, 'utf8').includes('wireframe') && /--tools\s+--setting-sources/.test(fs.readFileSync(ARGS, 'utf8')));
check('tokens are counted, cached ones too', /split\(daily_20261207T023000Z\) parts=1 filed=1 tokens in=110 out=20/.test(fs.readFileSync(path.join(HOME, 'Library/Logs/yCal/recorder.log'), 'utf8')));
fs.writeFileSync(path.join(HOME, 'broken'), '');
reword(); await finish(DAILY, daily);
check('claude fails: the note is there, the split says failed, the last split stays', noteOf(daily) && at().failed?.why === 'model' && at().record.segs.length === 1);
fs.rmSync(path.join(HOME, 'broken')); fs.writeFileSync(path.join(HOME, 'old'), '');
reword(); await finish(DAILY, daily);
check('an older claude without the flags is asked the plain way', !at().failed && asked() === 3);
{
  const n = asked();
  const dry = await cli('intents', 'split', '--from', '2026-12-07', '--to', '2026-12-07', '--dry-run', '--force', '--format', 'json');
  const list = JSON.parse(dry.out).meetings;
  check('CLI --dry-run over a range: only the format meeting, claude not asked', list.length === 1 && list[0].eventId === DAILY && list[0].result === 'would-split' && asked() === n, dry);
  const again = await cli('intents', 'split', DAILY, '--format', 'json');
  check('CLI: already split is skipped…', JSON.parse(again.out).meetings[0].why === 'already-split' && asked() === n, again);
  const forced = await cli('intents', 'split', DAILY, '--force', '--format', 'json');
  check('CLI: …unless --force; it reports the tokens', JSON.parse(forced.out).meetings[0].usage.inputTokens === 110 && asked() === n + 1, forced);
  const other2 = await cli('intents', 'split', 'other', '--format', 'json');
  check('CLI: a meeting under an ordinary intent is not split', JSON.parse(other2.out).meetings[0].why === 'not-a-format' && asked() === n + 1, other2);
}
{
  // A range: three format meetings, --limit, and a caller that goes away in the middle.
  M.runIntentCommand({ type: 'assign', eventId: 'd2', ids: ['fmt'] }); M.runIntentCommand({ type: 'assign', eventId: 'd3', ids: ['fmt'] });
  for (const [id, t] of [['d2', '1230'], ['d3', '1330']]) await finish(id, take(id, t));
  const range = ['intents', 'split', '--from', '2026-12-07', '--to', '2026-12-07', '--force', '--format', 'json'], n = asked();
  const two = await cli(...range, '--limit', '2');
  check('CLI range: says first how many it will ask about, and stops at --limit', asked() === n + 2 && /^Splitting 2 notes, one claude call each \(newest first; 1 more/.test(two.err) && JSON.parse(two.out).left === 1 && JSON.parse(two.out).meetings.map((m) => m.eventId).join() === 'd3,d2', two);
  check('CLI range: a bad --limit is refused', (await cli(...range, '--limit', '0')).code !== 0 && (await cli(...range, '--limit', 'x')).code !== 0 && asked() === n + 2);
  M.startCliServer();
  const sock = net.connect(path.join(USERDATA, 'cli.sock')); sock.on('error', () => {});
  await new Promise((ok) => { sock.on('connect', () => { sock.write(JSON.stringify({ args: range, stream: true })); sock.end(); }); let seen = ''; sock.on('data', (d) => { seen += d; if (seen.includes('1/3')) ok(); }); setTimeout(ok, 8000); });
  sock.destroy();
  const t0 = Date.now(); let was = -1;
  while (Date.now() - t0 < 6000 && (M.splitter.running().length || was !== asked())) { was = asked(); await new Promise((r) => setTimeout(r, 700)); }
  check('CLI range: the caller is gone (Ctrl-C) = no further note is asked about', asked() - n - 2 >= 0 && asked() - n - 2 <= 1, asked() - n - 2);
}
{
  // An action changed by hand: Notes stores the whole list as it shows it, Due apart from the text.
  const NOTES = path.join(USERDATA, 'meeting-notes.json');
  fs.writeFileSync(path.join(HOME, 'acts'), '');
  reply([{ heading: 'Wireframe', intent: 'ai', lines: ['s1', 'a1', 'a2'] }]);
  await finish(DAILY, daily);
  const mine = [{ id: 'r-0', text: 'Send the wireframe', owner: 'Cat', done: false, due: 'today' }, { id: 'r-1', text: 'Book a room', owner: 'Bob', done: false, due: '2/2' }];
  fs.writeFileSync(NOTES, JSON.stringify({ version: 1, updatedAt: 1, notes: { [DAILY]: { updatedAt: 1, actions: mine, actionsOwn: true } } }));
  const n = asked(), r = await cli('intents', 'split', DAILY);
  const base = await M.getNote(DAILY, null, { markdown: true }), ctx = { intents: M.intentsFromFile(M.peekIntentState().intents) };
  const shown = M.meetingParts(DAILY, at(), ctx, base, M.getNotesOverlayFile().notes[DAILY]);
  check('an action edited by hand: its part keeps it in the window, with the new owner and date', M.getNotesOverlayFile().notes[DAILY]?.actionsOwn === true && !shown.stale && shown.parts.length === 1 && JSON.stringify(shown.parts[0].pieces.slice(1).map((x) => [x.text, x.owner])) === JSON.stringify([['Send the wireframe (today)', 'Cat'], ['Book a room (due 2/2)', 'Bob']]), shown);
  check('…and the splitter sees the same lines: claude is not asked again', asked() === n, r);
  fs.rmSync(path.join(HOME, 'acts'));
  fs.rmSync(NOTES);
  reply([{ heading: 'Wireframe', intent: 'ai', lines: ['s1', 'd1'] }]);
  await finish(DAILY, daily);
}
{
  // A term fix made in 0.8.76 or before left a copy of the lists with the word replaced. The window
  // knows it for a copy by the dictionary; the splitter has to, or they name different lines.
  fs.writeFileSync(path.join(USERDATA, 'glossary.json'), JSON.stringify({ version: 1, updatedAt: 1, entries: [{ id: 'g', canonical: 'wire-frame', aliases: ['wireframe'], category: 'term', addedAt: 1, source: 'manual' }] }));
  const plain = await M.getNote(DAILY, null, { markdown: true });
  const copy = (t) => t.replace('wireframe', 'wire-frame');
  fs.writeFileSync(path.join(USERDATA, 'meeting-notes.json'), JSON.stringify({ version: 1, updatedAt: 1, notes: { [DAILY]: { updatedAt: 1, summary: plain.summary.map(copy), decisions: plain.decisions.map(copy) } } }));
  await cli('intents', 'split', DAILY, '--force');
  const base = await M.getNote(DAILY, null, { markdown: true }), ctx = { intents: M.intentsFromFile(M.peekIntentState().intents) };
  const shown = M.meetingParts(DAILY, at(), ctx, base, M.getNotesOverlayFile().notes[DAILY]);
  check('a list that is only an old term fix: the window finds the lines the splitter filed', plain.summary[0].includes('wireframe') && M.getNotesOverlayFile().notes[DAILY]?.summary?.[0].includes('wire-frame') && !shown.stale && shown.parts.some((p) => p.to === 'ai' && p.pieces.some((x) => x.text.includes('wire-frame'))), shown);
}
const last = asked();
M.setUiSettings({ intentSplit: { enabled: false } });
const kept = fs.readFileSync(FILE, 'utf8');
await finish(DAILY, daily);
check('switched off again: not asked, the file is left as it is', asked() === last && fs.readFileSync(FILE, 'utf8') === kept);
fs.rmSync(HOME, { recursive: true, force: true }); fs.rmSync(stub, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
