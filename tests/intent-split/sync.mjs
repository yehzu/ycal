// intent-segments.json through the REAL cloudStore, driveSync and store, on
// two Macs sharing one Drive, in a scratch HOME and userData.
//   npm run test:intent-split
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-split-sync-'));
process.env.HOME = path.join(SCRATCH, 'home');
if (!os.homedir().startsWith(SCRATCH)) { console.error('refusing: HOME override failed'); process.exit(2); }
fs.mkdirSync(process.env.HOME, { recursive: true });
let pass = 0, fail = 0;
const check = (name, ok) => { if (ok) { pass++; console.log(`ok       ${name}`); } else { fail++; console.error(`FAIL     ${name}`); } };

const FILE = 'intent-segments.json';
const drive = globalThis.__drive = new Map();
let n = 0;
async function boot(name) {
  const ud = path.join(SCRATCH, name); fs.mkdirSync(ud, { recursive: true });
  const STUBS = {
    electron: `export const app = { getPath: () => ${JSON.stringify(ud)}, getVersion: () => '0' }; export const safeStorage = {};`,
    './auth': 'export async function authClientForAccount() { return {}; }',
    './tokenStore': 'export function getAccount(id) { return { id }; }',
    './driveAppData': `const drive = globalThis.__drive; export class DriveAppDataAPI {
      async list() { return [...drive.keys()].map((name) => ({ id: 'id:' + name, name })); }
      async read(id) { return Buffer.from(drive.get(id.slice(3)) ?? ''); }
      async upsert(name, buf) { drive.set(name, buf.toString()); return name; } }`,
    './tasksStore': 'export function ingestRemoteOverlay() { return { state: {}, changed: false }; }',
    './notesOverlayStore': "export const NOTES_OVERLAY_FILE = 'meeting-notes.json'; export function ingestRemoteNotesOverlay() { return { file: {}, changed: false }; }",
    './voiceprintStore': "export const VOICEPRINTS_FILE = 'v'; export const MEETING_VOICES_FILE = 'w'; export function ingestRemoteVoiceprints() { return {}; } export function ingestRemoteMeetingVoices() { return {}; }",
  };
  const filter = new RegExp(`^(${Object.keys(STUBS).map((k) => k.replace(/[./]/g, '\\$&')).join('|')})$`);
  const out = await esbuild.build({
    stdin: { contents: ['./cloudStore', './device', './driveSync', './intentSegmentsStore', './settings', './configKeys', '@shared/intentSegments'].map((f) => `export * from '${f}';`).join('\n') + `\nexport const __n = ${++n};`, resolveDir: path.join(ROOT, 'src/main'), loader: 'ts' },
    bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'error', alias: { '@shared': path.join(ROOT, 'src/shared') },
    plugins: [{ name: 's', setup(b) { b.onResolve({ filter }, (a) => ({ path: a.path, namespace: 'stub' })); b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: STUBS[a.path], loader: 'js' })); } }],
  });
  const f = path.join(SCRATCH, `m${n}.mjs`); fs.writeFileSync(f, out.outputFiles[0].text);
  const m = { ...await import(f), file: path.join(ud, FILE) };
  m.setDriveSyncEnabled(true); m.setDriveSyncAccountId('a');
  return m;
}
const A = await boot('A'), B = await boot('B');
const EV = 'ev1';
const rec = (at, to) => ({ at, lines: ['aa', 'bb'], segs: [{ heading: 'One', to, refs: [{ line: 'aa', from: 0, to: 5 }] }, { heading: 'Two', to: null, refs: [{ line: 'bb', from: 0, to: 5 }] }] });
const at = (m) => m.indexSplits(m.getIntentSegments()).get(EV);
const seed = JSON.stringify({ version: 1, updatedAt: 1, entries: { [`x|${EV}`]: { c: 1, v: { at: 1, why: 'model' } } } });

check('registered in CLOUD_FILES', A.CLOUD_FILES.includes(FILE));
check('off by default; `ycal config` knows the switch', !A.intentSplitOn() && A.lookupKey('intentSplit.enabled').default === false);
drive.set(FILE, seed);
await A.pullAllNow();
check('off: a file on Drive is not taken in, no file is made, no write goes through', !fs.existsSync(A.file) && Object.keys(A.getIntentSegments().entries).length === 0
  && A.commitIntentSegments(A.splitFailedOps(EV, 'model', 1)) === false && !A.ingestRemoteIntentSegments(seed).changed && !fs.existsSync(A.file));
fs.writeFileSync(A.file, seed.replace('"model"', '"answer"')); drive.delete(FILE);
await A.pushAllNow();
check('off: a file already here is left alone and not pushed', !drive.has(FILE) && fs.readFileSync(A.file, 'utf8').includes('answer'));
fs.rmSync(A.file);

for (const m of [A, B]) m.setUiSettings({ intentSplit: { enabled: true } });
A.getIntentSegments(); A.commitIntentSegments([]); await A.pushAllNow();
check('on, nothing split yet: still no file, here or on Drive', !fs.existsSync(A.file) && !drive.has(FILE));

A.commitIntentSegments(A.splitDoneOps(EV, rec(1, 'ai'))); await A.pushAllNow(); let told = 0; B.onRemoteIntentSegments(() => { told++; }); await B.pullAllNow();
check('split on one Mac, shown on the other, which is told', at(B)?.record.segs[0].to === 'ai' && told === 1);
// Both offline: B corrects, A splits again.
const mv = B.correctionOps({ intents: [{ id: 'ops', name: 'Ops', parent: null, color: '#000000', archived: false, order: 0, createdAt: 0 }] }, { type: 'move', eventId: EV, refs: [{ line: 'aa', from: 0, to: 5 }], heading: 'One', to: 'ops', texts: ['aaaaa'] });
B.commitIntentSegments(mv.ops); A.commitIntentSegments(A.splitDoneOps(EV, rec(2, 'other')));
await A.pushAllNow(); await B.pullAllNow(); await B.pushAllNow(); await A.pullAllNow();
check('corrected there, split again here: both Macs have both', [A, B].every((m) => at(m).record.at === 2 && at(m).corrections.length === 1 && at(m).corrections[0].to === 'ops'));
drive.set(FILE, seed); await A.pullAllNow();
check('an old copy on Drive takes nothing away', at(A).corrections.length === 1 && at(A).record.at === 2);
const body = fs.readFileSync(A.file, 'utf8');
const C = await boot('A'); fs.writeFileSync(C.file, '');
check('unreadable (iCloud placeholder) at a cold start: nothing is written over it', C.commitIntentSegments(C.splitFailedOps(EV, 'model', 3)) === false && fs.readFileSync(C.file, 'utf8') === '');
fs.writeFileSync(C.file, body);
check('…and works once it is back', C.commitIntentSegments(C.splitFailedOps(EV, 'model', 3)) === true && at(C).failed?.at === 3 && at(C).corrections.length === 1);
fs.rmSync(SCRATCH, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
