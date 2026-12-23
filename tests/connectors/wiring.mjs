// The files: connector-refs.json through the REAL cloudStore, driveSync and
// refs store, and the encrypted files, in a scratch HOME and userData.
//   npm run test:connectors
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as esbuild from 'esbuild';
import { M, ROOT, checker } from './harness.mjs';

const { check, done } = checker();
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-conn-'));
process.env.HOME = path.join(SCRATCH, 'home');
if (!os.homedir().startsWith(SCRATCH)) { console.error('refusing: HOME override failed'); process.exit(2); }
fs.mkdirSync(process.env.HOME, { recursive: true });

const drive = globalThis.__drive = new Map();
let n = 0;
/** One Mac: its own userData and module instances; Drive is shared. */
async function boot(userData) {
  fs.mkdirSync(userData, { recursive: true });
  const STUBS = {
    electron: `export const app = { getPath: () => ${JSON.stringify(userData)}, getVersion: () => '0' };
      export const keychain = globalThis.__kc ??= { on: true, good: true };
      export const safeStorage = { isEncryptionAvailable: () => keychain.on, encryptString: (s) => Buffer.from('enc:' + Buffer.from(s).toString('hex')),
        decryptString: (b) => { const t = b.toString(); if (!keychain.good || !t.startsWith('enc:')) throw new Error('bad'); return Buffer.from(t.slice(4), 'hex').toString(); } };`,
    './auth': `export async function authClientForAccount() { return {}; }`,
    './tokenStore': `export function getAccount(id) { return { id }; }`,
    './driveAppData': `const drive = globalThis.__drive;
      export class DriveAppDataAPI {
        async list() { return [...drive.keys()].map((name) => ({ id: 'id:' + name, name })); }
        async read(id) { return Buffer.from(drive.get(id.slice(3)) ?? ''); }
        async upsert(name, buf) { drive.set(name, buf.toString()); return name; }
      }`,
    './tasksStore': `export function ingestRemoteOverlay() { return { state: {}, changed: false }; }`,
    './notesOverlayStore': `export const NOTES_OVERLAY_FILE = 'meeting-notes.json'; export function ingestRemoteNotesOverlay() { return { file: {}, changed: false }; }`,
    './voiceprintStore': `export const VOICEPRINTS_FILE = 'v'; export const MEETING_VOICES_FILE = 'w'; export function ingestRemoteVoiceprints() { return {}; } export function ingestRemoteMeetingVoices() { return {}; }`,
  };
  const filter = new RegExp(`^(${Object.keys(STUBS).map((k) => k.replace(/[./]/g, '\\$&')).join('|')})$`);
  const out = await esbuild.build({
    stdin: { contents: ['cloudStore', 'device', 'driveSync', 'connectorRefsStore', 'secretFile', 'settings', 'configKeys'].map((f) => `export * from './${f}';`).join('\n') + `\nexport { keychain } from 'electron'; export const __n = ${++n};`, resolveDir: path.join(ROOT, 'src/main'), loader: 'ts' },
    bundle: true, format: 'esm', platform: 'node', write: false, alias: { '@shared': path.join(ROOT, 'src/shared') },
    plugins: [{ name: 's', setup(b) { b.onResolve({ filter }, (a) => ({ path: a.path, namespace: 'stub' })); b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: STUBS[a.path], loader: 'js' })); } }],
  });
  const f = path.join(SCRATCH, `m${n}.mjs`); fs.writeFileSync(f, out.outputFiles[0].text);
  const m = { ...await import(f) };
  m.setDriveSyncEnabled(true); m.setDriveSyncAccountId('a');
  m.ud = userData; m.file = path.join(userData, 'connector-refs.json');
  return m;
}
const A = await boot(path.join(SCRATCH, 'A')), B = await boot(path.join(SCRATCH, 'B'));
check('off by default, on only by the setting', !A.connectorsOn() && (A.setUiSettings({ connectors: { enabled: true } }), A.connectorsOn()));
B.setUiSettings({ connectors: { enabled: true } });
const where = { source: 'slack', workspace: 'T1', chat: 'C1', scope: 'thread' };
const msg = (id) => ({ id, at: Number(id), thread: null, by: 'U0', link: 'https://x.slack.com/' + id });
const entries = (m) => M.connectorRows(M.indexRefs(m.getConnectorRefs()));

check('registered in CLOUD_FILES, so the storage switch, the watcher and Drive carry it', A.CLOUD_FILES.includes('connector-refs.json'));
A.getConnectorRefs(); A.commitConnectorRefs([]); await A.pushAllNow();
check('nothing sent: no file, here or on Drive', !fs.existsSync(A.file) && !drive.has('connector-refs.json'));

const one = M.sentOps(where, msg('100'), { intentId: 'office' }), two = M.sentOps(where, msg('200'), { intentId: 'office' });
A.commitConnectorRefs(one.ops); B.commitConnectorRefs(two.ops);
await A.pushAllNow(); await B.pullAllNow();
check('a pull merges: what this Mac sent meanwhile stays', entries(B).length === 2);
await B.pushAllNow(); let told = 0; A.onRemoteConnectorRefs(() => { told++; }); await A.pullAllNow();
check('…and the first Mac gets it, and is told', entries(A).length === 2 && told === 1);
A.commitConnectorRefs([{ key: `r|${one.row}|intent`, value: { none: true } }]);
drive.set('connector-refs.json', JSON.stringify({ version: 1, updatedAt: 1, entries: Object.fromEntries(one.ops.map((o) => [o.key, { c: 1, v: o.value }])) }));
await A.pullAllNow();
check('an old copy from a peer reverts nothing', entries(A).length === 1 && entries(A)[0].key === two.row);

const good = fs.readFileSync(B.file, 'utf8');
const C = await boot(path.join(SCRATCH, 'B')); fs.writeFileSync(C.file, '');
check('unreadable (iCloud placeholder) at a cold start: refuses, writes nothing over it', C.commitConnectorRefs(one.ops) === false && fs.readFileSync(C.file, 'utf8') === '');
fs.writeFileSync(C.file, good);
check('…and works once it is back', C.commitConnectorRefs([]) === true && entries(C).length === 2);

{ // the very first write fails: the ref is in memory only, and has to reach the disk
  const F = await boot(path.join(SCRATCH, 'F')); fs.chmodSync(F.ud, 0o555);
  const fails = (ops) => { try { F.commitConnectorRefs(ops); return false; } catch { return true; } };
  const both = fails(one.ops) && fails([]); fs.chmodSync(F.ud, 0o755);
  check('a failed first write is not called saved', both && !fs.existsSync(F.file) && entries(F).length === 1);
  check('…and is made up for before anything is', F.commitConnectorRefs([]) === true && fs.existsSync(F.file) && entries(await boot(F.ud)).length === 1);
}

{ // off: what another Mac sends is left alone, and is there once it is on
  const D = await boot(path.join(SCRATCH, 'D')); const from = JSON.stringify({ version: 1, updatedAt: 1, entries: Object.fromEntries(two.ops.map((o) => [o.key, { c: 1, v: o.value }])) });
  drive.delete('settings.json'); drive.set('connector-refs.json', from); let heard = 0; D.onRemoteConnectorRefs(() => { heard++; });
  await D.pullAllNow(); const r = D.ingestRemoteConnectorRefs(from); await D.pushAllNow();
  check('off: a pull and the watcher write nothing, push nothing, say nothing', !fs.existsSync(D.file) && !r.changed && heard === 0 && drive.get('connector-refs.json') === from);
  D.setUiSettings({ connectors: { enabled: true } }); await D.pullAllNow();
  check('…switched on: the same file is taken in', entries(D).length === 1 && fs.existsSync(D.file));
  D.commitConnectorRefs(one.ops); D.setUiSettings({ connectors: { enabled: false } }); const mine = fs.readFileSync(D.file, 'utf8');
  drive.set('connector-refs.json', from); await D.pullAllNow(); await D.pushAllNow();
  check('…switched off again: the file stays as it is, here and on Drive', fs.readFileSync(D.file, 'utf8') === mine && drive.get('connector-refs.json') === from);
}

// encrypted files
const key = A.createSecretFile('connector-slack.key'); key.set('hush');
const p = path.join(A.ud, 'connector-slack.key');
check('key file: encrypted, only for this user, readable again', !fs.readFileSync(p, 'utf8').includes('hush') && (fs.statSync(p).mode & 0o777) === 0o600 && A.createSecretFile('connector-slack.key').get() === 'hush');
check('key and drafts are never synced', !A.CLOUD_FILES.some((f) => /slack|draft/.test(f)) && ![...drive.keys()].some((f) => /slack|draft/.test(f)));
A.keychain.on = false; let threw = 0;
try { A.createSecretFile('connector-slack.key').get(); } catch { threw++; } try { key.set('plain'); } catch { threw++; }
check('Keychain unavailable: never written in plain text, and not read as "none"', threw === 2 && !fs.readFileSync(p, 'utf8').includes('plain'));
A.keychain.on = true; A.keychain.good = false;
check('a file another Keychain wrote: none, kept aside', A.createSecretFile('connector-slack.key').get() === null && fs.readdirSync(A.ud).some((f) => f.startsWith('connector-slack.key.unreadable-')));
A.keychain.good = true; key.set('x'); key.set(null);
check('forgetting the key removes the file', !fs.existsSync(p));

// the switch
A.setUiSettings({ showWeekNums: true });
check('…and the window saving its own settings keeps it', A.getUiSettings().connectors.enabled === true);

const src = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
check('tripwire: the watcher merges connector-refs.json', /case 'connector-refs\.json':[\s\S]{0,120}ingestRemoteConnectorRefs\(body\)/.test(src('src/main/index.ts')));
check('tripwire: the service gate reads the setting, off unless true', /enabled: connectorsOn,/.test(src('src/main/connectorsRunner.ts')) && /getUiSettings\(\)\.connectors\?\.enabled === true/.test(src('src/main/connectorRefsStore.ts')));
check('tripwire: the demo never gets the real Slack', /if \(demo\) return \[createFakeConnector\(\)\]/.test(src('src/main/connectors/index.ts')) && /registerConnectorsIpc\(isDemoMode\(\)\)/.test(src('src/main/index.ts')));
check('tripwire: only the registry names a source', ['src/main/connectorService.ts', 'src/main/connectorDrafts.ts', 'src/main/connectorsRunner.ts'].every((f) => !/slack/i.test(src(f).replace(/\/\/.*$/gm, ''))));
fs.rmSync(SCRATCH, { recursive: true, force: true });
done();
