// PR #18 review item 6 (a non-author Mac must never write a peer's op file
// into iCloud; storage switch / startup migration must not replace a longer
// copy or an evicted `.X.icloud` placeholder) and the cloudStore half of the
// placeholder scenarios, against the REAL cloudStore / device / driveSync in a
// scratch HOME + userData (electron, Google auth and Drive stubbed) — never
// the owner's iCloud Drive or app data.
//
//   part of: npm run test:intents
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-review-cloud-'));
// HOME drives cloudStore's ICLOUD_ROOT (os.homedir()) — point it at scratch
// BEFORE the bundle loads, and refuse to run if that didn't take.
process.env.HOME = path.join(SCRATCH, 'home');
if (!os.homedir().startsWith(SCRATCH)) { console.error('refusing: HOME override failed'); process.exit(2); }
const USER_DATA = path.join(SCRATCH, 'userData');
const ICLOUD_ROOT = path.join(os.homedir(), 'Library/Mobile Documents/com~apple~CloudDocs');
const ICLOUD_DIR = path.join(ICLOUD_ROOT, 'yCal');
fs.mkdirSync(USER_DATA, { recursive: true });
fs.mkdirSync(ICLOUD_ROOT, { recursive: true });

const STUBS = {
  electron: `export const app = { getPath: () => ${JSON.stringify(USER_DATA)} };`,
  './auth': `export async function authClientForAccount() { return {}; }`,
  './tokenStore': `export function getAccount(id) { return { id }; }`,
  './driveAppData': `
    export const drive = new Map();
    export class DriveAppDataAPI {
      async list() { return [...drive.keys()].map((name) => ({ id: 'id:' + name, name })); }
      async read(id) { return Buffer.from(drive.get(id.slice(3)) ?? '', 'utf-8'); }
      async upsert(name, buf) { drive.set(name, buf.toString('utf-8')); return 'id:' + name; }
    }`,
  './tasksStore': `export function ingestRemoteOverlay() { return { state: {}, changed: false }; }`,
  './notesOverlayStore': `export const NOTES_OVERLAY_FILE = 'meeting-notes.json';
    export function ingestRemoteNotesOverlay() { return { file: {}, changed: false }; }`,
  './intentsStore': `export const INTENTS_FILE = 'intents.json'; export const EVENT_INTENTS_FILE = 'event-intents.json';
    export function ingestRemoteIntents() { return { file: {}, changed: false }; }`,
  './voiceprintStore': `export const VOICEPRINTS_FILE = 'voiceprints.json'; export const MEETING_VOICES_FILE = 'meeting-voices.json';
    export function ingestRemoteVoiceprints() { return { file: {}, changed: false }; }
    export function ingestRemoteMeetingVoices() { return { file: {}, changed: false }; }`,
};
const stubFilter = new RegExp(`^(${Object.keys(STUBS).map((k) => k.replace(/[./]/g, '\\$&')).join('|')})$`);
const built = await esbuild.build({
  stdin: {
    contents: `export * from ${JSON.stringify(path.join(ROOT, 'src/main/cloudStore.ts'))};
               export * from ${JSON.stringify(path.join(ROOT, 'src/main/device.ts'))};
               export * from ${JSON.stringify(path.join(ROOT, 'src/main/driveSync.ts'))};
               export { drive } from './driveAppData';`,
    resolveDir: path.join(ROOT, 'src/main'), loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'node', write: false,
  alias: { '@shared': path.join(ROOT, 'src/shared') },
  plugins: [{
    name: 'stubs',
    setup(b) {
      b.onResolve({ filter: stubFilter }, (a) => ({ path: a.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: STUBS[a.path], loader: 'js' }));
    },
  }],
});
const bundleFile = path.join(SCRATCH, 'bundle.mjs');
fs.writeFileSync(bundleFile, built.outputFiles[0].text);
const C = await import(bundleFile);

let pass = 0, fail = 0;
const check = (name, ok, info) => {
  if (ok) { pass++; console.log(`ok       ${name}`); }
  else { fail++; console.error(`FAIL     ${name}${info !== undefined ? `\n  got ${JSON.stringify(info)}` : ''}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const localDir = path.join(USER_DATA, 'intent-ops');
const cloudDir = path.join(ICLOUD_DIR, 'intent-ops');
const readDevice = () => JSON.parse(fs.readFileSync(path.join(USER_DATA, 'device.json'), 'utf-8'));
const PEER = 'aaaaaaaa-1111-2222-3333-444444444444';
const reset = () => {
  fs.rmSync(localDir, { recursive: true, force: true });
  fs.rmSync(ICLOUD_DIR, { recursive: true, force: true });
  C.rebuildCloudWatcher(); // clears lastSeen + dir stat cache
};
const dirEvents = [];
C.onCloudDirChange((dir, name, body) => dirEvents.push({ dir, name, body }));
const dirWrites = [];
C.onCloudDirWrite((dir, name, body) => dirWrites.push({ dir, name, body }));
const ph = (dir, name) => path.join(dir, `.${name}.icloud`);
const write = (p, b) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, b); };
const ID = C.getDeviceId();
const OWN = `${ID}.json`;

// ── 6a: Drive pull of a peer file in iCloud mode never writes into iCloud ──
{
  reset();
  C.setCloudStoragePref('icloud');
  const body = JSON.stringify({ version: 1, device: PEER, ops: [{ id: `${PEER}:1`, t: 1, kind: 'rename', node: 'x', name: 'n' }] });
  C.ingestPeerDirFile('intent-ops', `${PEER}.json`, body);
  check('6a Drive-pulled peer file: not written into the iCloud folder', !fs.existsSync(path.join(cloudDir, `${PEER}.json`)));
  check('6a Drive-pulled peer file: still readable locally', C.listDirFiles('intent-ops').some((f) => f.body === body), C.listDirFiles('intent-ops').map((f) => f.name));
  C.setCloudStoragePref('local');
}

// ── 6b: local → iCloud switch: peers not copied in, a longer own copy not replaced ──
{
  reset();
  C.setCloudStoragePref('local');
  write(path.join(localDir, OWN), '{"ops":[1]}');
  write(path.join(localDir, `${PEER}.json`), '{"ops":[1,2]}');
  write(path.join(cloudDir, OWN), '{"ops":[1,2,3,4]}');
  C.setStorage('icloud', C.CLOUD_FILES);
  check('6b switch: longer iCloud own file not replaced by the shorter local one', fs.readFileSync(path.join(cloudDir, OWN), 'utf-8') === '{"ops":[1,2,3,4]}');
  check('6b switch: a peer file is not copied into iCloud by a non-author', !fs.existsSync(path.join(cloudDir, `${PEER}.json`)));
  C.setCloudStoragePref('local');
}

// ── 6c: startup migration treats placeholders as present ──
{
  reset();
  C.setCloudStoragePref('local');
  write(path.join(localDir, OWN), '{"ops":[1]}');
  write(path.join(USER_DATA, 'intents.json'), '{"version":1,"entries":{},"updatedAt":0}');
  write(ph(cloudDir, OWN), 'x');
  write(ph(ICLOUD_DIR, 'intents.json'), 'x');
  C.setCloudStoragePref('icloud');
  // (ii) placeholder reads: present-but-unreadable, never "missing"
  check('(ii) readJsonStrict on a placeholder is not "missing"', C.readJsonStrict('intents.json').status !== 'missing', C.readJsonStrict('intents.json'));
  C.migrateMissingToCloud();
  check('6c migration: evicted own op file not replaced by the userData copy', !fs.existsSync(path.join(cloudDir, OWN)));
  check('6c migration: evicted intents.json not replaced by the userData copy', !fs.existsSync(path.join(ICLOUD_DIR, 'intents.json')));
  check('(ii) own op file placeholder reads as blocked, not absent', typeof C.readOwnDirFileStrict === 'function' && C.readOwnDirFileStrict('intent-ops').status === 'placeholder', typeof C.readOwnDirFileStrict === 'function' ? C.readOwnDirFileStrict('intent-ops') : 'no readOwnDirFileStrict');
  write(ph(cloudDir, `${PEER}.json`), 'x');
  check('(ii) a peer placeholder is reported', typeof C.dirPlaceholders === 'function' && C.dirPlaceholders('intent-ops').includes(`${PEER}.json`));
  C.setCloudStoragePref('local');
}

// ── N5: own-file segments `<id>.<n>.json` travel like the base file ──
{
  reset();
  C.setCloudStoragePref('local');
  const SEG = C.ownDirSegmentName(7);
  check('N5 segment name is this device\'s', SEG === `${ID}.7.json` && C.isOwnDirName(SEG) && C.isOwnDirName(OWN) && !C.isOwnDirName(`${PEER}.7.json`));
  check('N5 segment names are dir entries; drive name round-trips', C.isDirEntryName(SEG) && C.dirFileForDriveName(C.driveNameForDirFile('intent-ops', `${PEER}.3.json`))?.name === `${PEER}.3.json`);
  dirWrites.length = 0;
  C.writeOwnDirFile('intent-ops', '{"seg":1}', SEG);
  check('N5 writing a segment fires the Drive push hook under its own name', dirWrites.some((w) => w.name === SEG));
  let threw = false; try { C.writeOwnDirFile('intent-ops', '{}', `${PEER}.json`); } catch { threw = true; }
  check('N5 a peer name can never be written as own', threw && !fs.existsSync(path.join(localDir, `${PEER}.json`)));
  check('N5 a Drive pull never ingests one of this device\'s segments', !C.ingestPeerDirFile('intent-ops', `${ID}.9.json`, '{"x":1}'));
  write(path.join(localDir, `${PEER}.5.json`), '{"peerseg":1}');
  dirEvents.length = 0;
  await C.pollCloudDirs();
  check('N5 poll reports a peer segment, skips own segment', dirEvents.some((e) => e.name === `${PEER}.5.json`) && !dirEvents.some((e) => e.name === SEG));
  check('N5 listDirFiles lists every segment; listOwnDirFiles only own', C.listDirFiles('intent-ops').map((f) => f.name).includes(`${PEER}.5.json`) && C.listOwnDirFiles('intent-ops').map((f) => f.name).join() === SEG);
  check('N5 readOwnDirFileStrict reads a named segment', C.readOwnDirFileStrict('intent-ops', SEG).status === 'ok' && C.readOwnDirFileStrict('intent-ops', `${ID}.8.json`).status === 'missing');
  C.setStorage('icloud', C.CLOUD_FILES);
  check('N5 switch to iCloud copies own segment, never a peer segment', fs.existsSync(path.join(cloudDir, SEG)) && !fs.existsSync(path.join(cloudDir, `${PEER}.5.json`)));
  C.setStorage('local', C.CLOUD_FILES);
  C.setCloudStoragePref('local');
}

fs.rmSync(SCRATCH, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
