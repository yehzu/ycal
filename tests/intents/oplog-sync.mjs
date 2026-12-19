// Synced-directory support (cloudStore CLOUD_DIRS + driveSync) for the
// per-device intent op log `intent-ops/<deviceId>.json`, plus device id.
// Runs the REAL cloudStore / device / driveSync against a scratch HOME and
// a scratch userData (electron, Google auth and Drive are stubbed), so it
// never touches the owner's iCloud Drive or app data.
//
//   part of: npm run test:intents
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-oplog-'));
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
const fileWrites = [];
C.onCloudFileWrite((name) => fileWrites.push(name));

// ── zero intents: nothing created, no id minted ──
{
  reset();
  check('empty: listDirFiles on a missing dir is []', C.listDirFiles('intent-ops').length === 0);
  await C.pollCloudDirs();
  C.setCloudStoragePref('icloud');
  C.migrateMissingToCloud();
  await C.pushAllNow();
  check('empty: no local intent-ops/ created', !fs.existsSync(localDir));
  check('empty: no iCloud intent-ops/ created', !fs.existsSync(cloudDir));
  check('empty: read/poll paths mint no device id', C.peekDeviceId() === null);
  C.setCloudStoragePref('local');
  check('empty: device.json carries no deviceId key', !('deviceId' in readDevice()));
}

// ── device id ──
const ID = C.getDeviceId();
{
  check('device id: generated, file-name safe', /^[A-Za-z0-9-]{8,64}$/.test(ID), ID);
  check('device id: stable across calls', C.getDeviceId() === ID);
  check('device id: persisted in device.json', readDevice().deviceId === ID);
  C.setCaptureMic('Yeti');
  check('device id: survives other device.json writes', readDevice().deviceId === ID && C.getDeviceId() === ID);
}
const OWN = `${ID}.json`;

// ── own write routes by pref ──
{
  reset();
  C.setCloudStoragePref('local');
  C.writeOwnDirFile('intent-ops', '{"ops":[1]}');
  check('local pref: own write lands in userData/intent-ops/<id>.json',
    fs.readFileSync(path.join(localDir, OWN), 'utf-8') === '{"ops":[1]}');
  check('local pref: nothing in iCloud', !fs.existsSync(cloudDir));
  reset();
  C.setCloudStoragePref('icloud');
  C.writeOwnDirFile('intent-ops', '{"ops":[2]}');
  check('icloud pref: own write lands in iCloud yCal/intent-ops/<id>.json',
    fs.readFileSync(path.join(cloudDir, OWN), 'utf-8') === '{"ops":[2]}');
  check('icloud pref: nothing in local', !fs.existsSync(localDir));
  check('own write: no stray tmp files', fs.readdirSync(cloudDir).length === 1, fs.readdirSync(cloudDir));
}

// ── own write: dir write hook once, never the file hook, never an echo ──
{
  reset();
  dirEvents.length = 0; dirWrites.length = 0; fileWrites.length = 0;
  C.writeOwnDirFile('intent-ops', '{"ops":[3]}');
  C.writeOwnDirFile('intent-ops', '{"ops":[3]}'); // dedupe
  check('own write: onCloudDirWrite fires once (content dedupe)', dirWrites.length === 1 && dirWrites[0].name === OWN, dirWrites);
  check('own write: existing onCloudFileWrite subscribers see nothing', fileWrites.length === 0, fileWrites);
  await C.pollCloudDirs(); await C.pollCloudDirs();
  check('own write: watcher does not echo it as a remote change', dirEvents.length === 0, dirEvents);
  check('listDirFiles returns own file', C.listDirFiles('intent-ops').some((f) => f.name === OWN));
}

// ── peer appear / change / placeholder ──
{
  reset();
  dirEvents.length = 0;
  fs.mkdirSync(cloudDir, { recursive: true });
  fs.writeFileSync(path.join(cloudDir, `${PEER}.json`), '{"ops":["a"]}');
  await C.pollCloudDirs(); await C.pollCloudDirs();
  check('peer appear: callback fires exactly once', dirEvents.length === 1 && dirEvents[0].name === `${PEER}.json`, dirEvents);
  fs.writeFileSync(path.join(cloudDir, `${PEER}.json`), '{"ops":["a","b"]}');
  await C.pollCloudDirs(); await C.pollCloudDirs();
  check('peer change: callback fires exactly once more', dirEvents.length === 2 && dirEvents[1].body === '{"ops":["a","b"]}', dirEvents);
  const P2 = 'bbbbbbbb-1111-2222-3333-444444444444.json';
  fs.writeFileSync(path.join(cloudDir, P2), '');
  fs.writeFileSync(path.join(cloudDir, `.${P2}.icloud`), 'bplist');
  fs.writeFileSync(path.join(cloudDir, `${PEER}.json.123.456.tmp`), '{}');
  await C.pollCloudDirs();
  check('placeholder: 0-byte / .icloud / tmp entries ignored', dirEvents.length === 2, dirEvents);
  check('placeholder: listDirFiles skips them', C.listDirFiles('intent-ops').map((f) => f.name).join() === `${PEER}.json`);
  fs.writeFileSync(path.join(cloudDir, P2), '{"ops":["c"]}');
  await C.pollCloudDirs();
  check('placeholder: fires once the real bytes arrive', dirEvents.length === 3 && dirEvents[2].name === P2, dirEvents);
}

// ── migration local → iCloud ──
{
  reset();
  C.setCloudStoragePref('local');
  C.writeOwnDirFile('intent-ops', '{"ops":["own"]}');
  fs.writeFileSync(path.join(localDir, `${PEER}.json`), '{"ops":["peer-local"]}');
  fs.mkdirSync(cloudDir, { recursive: true });
  const P3 = 'cccccccc-1111-2222-3333-444444444444.json';
  fs.writeFileSync(path.join(localDir, P3), '{"ops":["stale"]}');
  fs.writeFileSync(path.join(cloudDir, P3), '{"ops":["cloud-wins"]}');
  C.setCloudStoragePref('icloud');
  C.migrateMissingToCloud();
  check('migration: own file copied to iCloud', fs.readFileSync(path.join(cloudDir, OWN), 'utf-8') === '{"ops":["own"]}');
  // PR #18 review item 6: a non-author never writes a peer's file into iCloud.
  check('migration: peer file NOT copied to iCloud (only its author writes it there)', !fs.existsSync(path.join(cloudDir, `${PEER}.json`)));
  check('migration: existing iCloud entry not overwritten', fs.readFileSync(path.join(cloudDir, P3), 'utf-8') === '{"ops":["cloud-wins"]}');
  reset();
  C.setCloudStoragePref('local');
  C.writeOwnDirFile('intent-ops', '{"ops":["toggle"]}');
  C.setStorage('icloud', C.CLOUD_FILES);
  check('storage toggle: dir entries move with the toggle', fs.readFileSync(path.join(cloudDir, OWN), 'utf-8') === '{"ops":["toggle"]}');
}

// ── Drive push / pull mapping ──
{
  reset();
  C.setCloudStoragePref('local');
  C.setDriveSyncAccountId('acct');
  C.setDriveSyncEnabled(true);
  check('drive name mapping: <dir>__<name> round-trips',
    C.driveNameForDirFile('intent-ops', OWN) === `intent-ops__${OWN}`
    && C.dirFileForDriveName(`intent-ops__${OWN}`)?.name === OWN
    && C.dirFileForDriveName('settings.json') === null
    && C.dirFileForDriveName('intent-ops__../x.json') === null);
  C.drive.clear();
  C.startDriveSync({ isDestroyed: () => true });
  await sleep(50);
  dirEvents.length = 0;
  C.writeOwnDirFile('intent-ops', '{"ops":["push-me"]}');
  await sleep(1800);
  check('drive push: own file uploaded as intent-ops__<id>.json', C.drive.get(`intent-ops__${OWN}`) === '{"ops":["push-me"]}', [...C.drive.keys()]);
  C.drive.set(`intent-ops__${PEER}.json`, '{"ops":["from-ios"]}');
  C.drive.set(`intent-ops__${OWN}`, '{"ops":["stale-own"]}');
  await C.pullAllNow();
  check('drive pull: peer file stored under local intent-ops/', fs.readFileSync(path.join(localDir, `${PEER}.json`), 'utf-8') === '{"ops":["from-ios"]}');
  check('drive pull: peer arrival announced once', dirEvents.length === 1 && dirEvents[0].name === `${PEER}.json`, dirEvents);
  check('drive pull: own file never overwritten from Drive', fs.readFileSync(path.join(localDir, OWN), 'utf-8') === '{"ops":["push-me"]}');
  await C.pollCloudDirs();
  check('drive pull: watcher does not re-announce the ingested file', dirEvents.length === 1, dirEvents);
  C.drive.set(`intent-ops__${PEER}.json`, '{"ops":[]}');
  await C.pullAllNow();
  check('drive pull: shorter (stale) peer copy does not truncate local', fs.readFileSync(path.join(localDir, `${PEER}.json`), 'utf-8') === '{"ops":["from-ios"]}');
  C.drive.delete(`intent-ops__${OWN}`);
  C.setAccount('acct2'); // new bucket → driveSync forgets what it pushed
  await C.pushAllNow();
  check('drive pushAllNow (fresh bucket): uploads own file', C.drive.get(`intent-ops__${OWN}`) === '{"ops":["push-me"]}');
  C.writeJson('settings.json', { a: 1 });
  await sleep(1800);
  check('drive: existing CLOUD_FILES push unchanged', C.drive.get('settings.json') === JSON.stringify({ a: 1 }, null, 2));
  C.stopDriveSync();
}

fs.rmSync(SCRATCH, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
