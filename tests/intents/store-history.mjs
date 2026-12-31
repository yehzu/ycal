// The intents store (src/main/intentsStore.ts) against the stubbed cloudStore:
//
//   1. INVARIANT — the history (intent-ops/) never decides or blocks the
//      current state. With the whole history deleted, corrupted, replaced
//      by `.X.json.icloud` placeholders (own and peer), or carrying
//      wild-clock entries, the tree, aliases and event assignments are
//      byte-identical to a control Mac with intact history, and every write
//      command (create / rename / move / color / archive / reorder / merge /
//      assign / Apply with carry) succeeds and writes exactly what the
//      control writes;
//   2. one history entry per Settings tree command / Apply / undo / redo,
//      none for assignments;
//   3. undo of an entry whose field was edited since keeps the field and
//      says so (toast text); undo only targets THIS device's newest step;
//   4. upgrade backup once; an unreadable source leaves it not done.
//
//   part of: npm run test:intents
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { checker, loadShared, loadStore } from './store-harness.mjs';

const I = await loadShared('src/shared/intents.ts');
const O = await loadShared('src/shared/intentOps.ts');
const T = checker();
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-store-history-'));
let clock = 1_900_000_000_000;
Date.now = () => clock;
console.warn = () => {};
const quietErr = console.error; console.error = (...a) => { if (String(a[0]).startsWith("FAIL")) quietErr(...a); };

let seed = { intents: I.emptyLww(), assign: I.emptyLww() };
for (const [cmd, at] of [
  [{ type: 'create', id: 'work', name: 'Work', parent: null }, 1000],
  [{ type: 'create', id: 'studio', name: 'Studio', parent: 'work' }, 1100],
  [{ type: 'create', id: 'tool', name: 'Tooling', parent: 'work' }, 1200],
  [{ type: 'create', id: 'home', name: 'Home', parent: null }, 1300],
  [{ type: 'assign', eventId: 'e1', ids: ['tool'] }, 1400],
  [{ type: 'assign', eventId: 'r_1', seriesId: 'R', ids: ['studio'] }, 1500],
]) seed = I.applyIntentCommand(seed, cmd, at).state;

const DEV = 'mac-hist0001';
const mac = async (name = DEV) => {
  const S = await loadStore(name);
  S.configureIntentsStore({ backupDir: path.join(SCRATCH, `${name}-${Math.random().toString(36).slice(2)}`), appVersion: '0.9.0' });
  return { S, name, disk: S.cloud.disk, dirs: S.cloud.dirs, cloud: S.cloud };
};
const opsDir = (m) => { if (!m.dirs.has('intent-ops')) m.dirs.set('intent-ops', new Map()); return m.dirs.get('intent-ops'); };

// A Mac with some history: a merge, a rename, an undo — then everything is on disk.
const base = await mac();
base.disk.set('intents.json', JSON.stringify(seed.intents, null, 2));
base.disk.set('event-intents.json', JSON.stringify(seed.assign, null, 2));
clock += 1000; base.S.applyIntentGroup([{ kind: 'merge', node: 'tool', into: 'studio' }]);
clock += 1000; base.S.runIntentCommand({ type: 'rename', id: 'home', name: 'Family' });
clock += 1000; base.S.runIntentCommand({ type: 'rename', id: 'work', name: 'Job' });
clock += 1000; base.S.undoIntentOp();
const peerFile = JSON.stringify({ version: 2, device: 'mac-peer0001', entries: [{ id: 'mac-peer0001:1', t: clock - 500, kind: 'command', changes: [{ f: 'i', key: 'i|home|color', prev: '#000000', next: '#111111' }] }] });
opsDir(base).set('mac-peer0001.json', peerFile);

const EVENTS = [['e1', null], ['r_1', 'R'], ['r_2', 'R'], ['e9', null]];
const snapshot = (m) => {
  const st = m.S.getIntentState();
  return JSON.stringify({
    intentsJson: m.disk.get('intents.json'), assignJson: m.disk.get('event-intents.json'),
    tree: I.intentsFromFile(st.intents), alias: st.alias,
    resolved: EVENTS.map(([e, s]) => I.resolveAssignment(st.assign, e, s, st.alias)),
  });
};
const cloneFrom = async (src, mutate) => {
  const m = await mac();
  for (const [k, v] of src.disk) m.disk.set(k, v);
  for (const [k, v] of opsDir(src)) opsDir(m).set(k, v);
  m.S.getIntentState(); // first touch mints nothing; device id appears on the first history write
  m.cloud.ownDirFileName();
  for (const p of src.cloud.placeholders) m.cloud.placeholders.add(p);
  for (let k = 0; k < 4; k++) m.cloud.raiseOwnDirSeqHigh('intent-ops', 4); // device.json survives
  mutate?.(m);
  m.S.__resetIntentsStoreForTests(); // cold start
  return m;
};

const WRITES = [
  ['create', (S) => S.runIntentCommand({ type: 'create', id: 'new1', name: 'New', parent: 'studio', color: '#4a6fa5' })],
  ['rename', (S) => S.runIntentCommand({ type: 'rename', id: 'studio', name: 'Studio 2' })],
  ['move', (S) => S.runIntentCommand({ type: 'move', id: 'new1', parent: 'home' })],
  ['color', (S) => S.runIntentCommand({ type: 'color', id: 'home', color: '#5f8a55' })],
  ['archive', (S) => S.runIntentCommand({ type: 'archive', id: 'new1', archived: true })],
  ['reorder', (S) => S.runIntentCommand({ type: 'reorder', id: 'home', order: 3 })],
  ['assign', (S) => S.runIntentCommand({ type: 'assign', eventId: 'e9', ids: ['home'] })],
  ['merge (Apply)', (S) => S.applyIntentGroup([{ kind: 'merge', node: 'home', into: 'work' }])],
  ['Apply group + carry', (S) => S.applyIntentGroup([{ kind: 'fork', node: 'f1', name: 'Evals', parent: 'studio', color: '#3f6fb5', order: 7, createdAt: 7 }, { kind: 'rename', node: 'f1', name: 'Evals!' }], [{ key: 's|R', from: 'studio', to: 'f1' }])],
];
const runWrites = (m, t0) => WRITES.map(([name, fn], k) => { clock = t0 + k * 1000; const r = fn(m.S); return [name, r.ok ? 'ok' : r.error]; });

const control = await cloneFrom(base);
const baseline = snapshot(control);
const T0 = clock + 60_000;
const controlResults = runWrites(control, T0);
const controlAfter = snapshot(control);
T.check('control: every write command succeeds with intact history', controlResults.every(([, r]) => r === 'ok'), controlResults);

const SCENARIOS = [
  ['history deleted', (m) => { m.dirs.delete('intent-ops'); }],
  ['own history corrupt', (m) => { opsDir(m).set(`${DEV}.json`, '{"version":2,"entries":[{"id":'); }],
  ['own + peer history in old op-log format', (m) => { opsDir(m).set(`${DEV}.json`, '{"version":1,"ops":[{"id":"x:1","t":1,"kind":"snapshot","intents":[]}]}'); opsDir(m).set('mac-peer0001.json', '{"version":1,"ops":[]}'); }],
  ['own + peer replaced by .X.json.icloud placeholders', (m) => {
    opsDir(m).delete(`${DEV}.json`); opsDir(m).delete('mac-peer0001.json');
    m.cloud.placeholders.add(`intent-ops/${DEV}.json`); m.cloud.placeholders.add('intent-ops/mac-peer0001.json');
  }],
  ['wild-clock entries (own +100 y, peer −50 y / NaN-ish)', (m) => {
    const own = O.parseHistoryFile(opsDir(m).get(`${DEV}.json`));
    own.entries.push({ id: `${DEV}:99`, t: 5e12, kind: 'command', changes: [{ f: 'i', key: 'i|studio|name', prev: 'Zzz', next: 'Studio' }] });
    opsDir(m).set(`${DEV}.json`, JSON.stringify(own));
    opsDir(m).set('mac-peer0002.json', JSON.stringify({ version: 2, device: 'mac-peer0002', entries: [
      { id: 'mac-peer0002:1', t: -1.5e12, kind: 'group', changes: [{ f: 'a', key: 'e|e1', prev: { ids: ['home'] }, next: { ids: ['tool'] } }] },
      { id: 'mac-peer0002:2', t: 'soon', kind: 'group', changes: [] },
    ] }));
  }],
];
for (const [label, mutate] of SCENARIOS) {
  const m = await cloneFrom(base, mutate);
  T.check(`invariant [${label}]: tree, aliases, assignments, both LWW files byte-identical to control`, snapshot(m) === baseline);
  const results = runWrites(m, T0);
  T.check(`invariant [${label}]: every write command succeeds`, results.every(([, r]) => r === 'ok'), results);
  T.check(`invariant [${label}]: …and writes exactly what the control wrote`, snapshot(m) === controlAfter);
  const h = m.S.getIntentHistory();
  T.check(`invariant [${label}]: the history view still answers (entries + current files)`, Array.isArray(h.entries) && h.intents.entries['i|studio|name'].v === 'Studio 2');
}
{
  // placeholder own file: entries wait in memory and are written once it reads again — never over the placeholder
  const m = await cloneFrom(base, (x) => { opsDir(x).delete(`${DEV}.json`); x.cloud.placeholders.add(`intent-ops/${DEV}.json`); });
  m.S.runIntentCommand({ type: 'rename', id: 'studio', name: 'Later' });
  T.check('placeholder own file: not overwritten', !opsDir(m).has(`${DEV}.json`));
  opsDir(m).set(`${DEV}.json`, opsDir(base).get(`${DEV}.json`)); m.cloud.placeholders.delete(`intent-ops/${DEV}.json`);
  m.S.ingestRemoteIntentOps();
  const f = O.parseHistoryFile(opsDir(m).get(`${DEV}.json`));
  T.check('placeholder own file: once readable, old entries + the deferred one are written (seq never reused)',
    f.entries.length === O.parseHistoryFile(opsDir(base).get(`${DEV}.json`)).entries.length + 1 && new Set(f.entries.map((e) => e.id)).size === f.entries.length);
}

// ── 2. entries per command ──
{
  const m = await mac('mac-hist0002');
  m.disk.set('intents.json', JSON.stringify(seed.intents)); m.disk.set('event-intents.json', JSON.stringify(seed.assign));
  const own = () => O.parseHistoryFile(opsDir(m).get('mac-hist0002.json'))?.entries ?? [];
  m.S.getIntentState();
  T.check('history: reads write no history', own().length === 0);
  clock += 1000; m.S.runIntentCommand({ type: 'assign', eventId: 'e5', ids: ['home'] });
  T.check('history: assignments are not recorded', own().length === 0);
  clock += 1000; m.S.runIntentCommand({ type: 'rename', id: 'home', name: 'Home 2' });
  T.check('history: a Settings tree command = one entry with {key, prev, next}', own().length === 1 && own()[0].kind === 'command'
    && I.stableJson(own()[0].changes) === I.stableJson([{ f: 'i', key: 'i|home|name', prev: 'Home', next: 'Home 2' }]));
  clock += 1000; m.S.runIntentCommand({ type: 'rename', id: 'home', name: 'Home 2' });
  T.check('history: a command that changed nothing adds nothing', own().length === 1);
  clock += 1000; const g = m.S.applyIntentGroup([{ kind: 'rename', node: 'studio', name: 'S' }, { kind: 'archive', node: 'tool' }]);
  T.check('history: Apply = ONE entry carrying the draft ops; id returned', own().length === 2 && own()[1].kind === 'group' && own()[1].ops.length === 2 && g.id === own()[1].id);
  clock += 1000; m.S.undoIntentOp(g.id);
  clock += 1000; m.S.redoIntentOp();
  T.check('history: undo and redo are entries too', own().map((e) => e.kind).join() === 'command,group,undo,redo');
  T.check('history: Apply refused whole → nothing written, nothing recorded', !m.S.applyIntentGroup([{ kind: 'rename', node: 'nope', name: 'x' }]).ok && own().length === 4);
}

// ── 3. undo keeps a field edited since; scope ──
{
  const m = await mac('mac-hist0003');
  m.disk.set('intents.json', JSON.stringify(seed.intents)); m.disk.set('event-intents.json', JSON.stringify(seed.assign));
  clock += 1000;
  const g = m.S.applyIntentGroup([{ kind: 'rename', node: 'home', name: 'Family' }, { kind: 'color', node: 'home', color: '#9a4f6a' }]);
  // another Mac renames Home afterwards (arrives through intents.json)
  clock += 1000;
  const peer = I.applyLwwOps(JSON.parse(m.disk.get('intents.json')), [{ key: 'i|home|name', value: 'Kin' }], clock);
  m.S.ingestRemoteIntents('intents.json', JSON.stringify(peer));
  clock += 1000;
  const u = m.S.undoIntentOp(g.id);
  const e = JSON.parse(m.disk.get('intents.json')).entries;
  T.check('undo kept-field: the later rename survives', u.ok && e['i|home|name'].v === 'Kin');
  T.check('undo kept-field: the untouched field (color) is restored', e['i|home|color'].v === seed.intents.entries['i|home|color'].v);
  T.check('undo kept-field: result notice = toast text', u.notice === '1 field kept — changed again since', u.notice);
  T.check('undo kept-field: the toast shows it ("Undid the last applied step · <notice>")',
    fs.readFileSync(path.resolve('src/renderer/src/components/intentsMap.ts'), 'utf8').includes("toast(r.notice ? `${m} · ${r.notice}` : m)"));
  clock += 1000;
  T.check('undo scope: nothing left (Settings edits from other Macs are never undone here)', !m.S.undoIntentOp().ok);
  clock += 1000; const g2 = m.S.applyIntentGroup([{ kind: 'rename', node: 'studio', name: 'S1' }]);
  clock += 1000; m.S.runIntentCommand({ type: 'rename', id: 'work', name: 'W1' });
  T.check('undo scope: a target that is not this device\'s newest step is refused', !m.S.undoIntentOp(g2.id).ok);
  T.check('undo scope: a peer entry id is refused', !m.S.undoIntentOp('mac-peer0001:1').ok);
}

// ── 4. upgrade backup ──
{
  const m = await mac('mac-hist0004');
  const dir = path.join(SCRATCH, 'backup4');
  m.S.configureIntentsStore({ backupDir: dir, appVersion: '0.9.0' });
  m.disk.set('intents.json', ''); // unreadable right now
  m.disk.set('event-intents.json', JSON.stringify(seed.assign));
  m.S.getIntentState();
  T.check('backup: unreadable source → not marked done', !fs.existsSync(path.join(dir, 'intents.backup-0.9.0.json')));
  const r = m.S.runIntentCommand({ type: 'assign', eventId: 'e7', ids: [] });
  T.check('backup: … and it never blocks a write that 0.8.58 would allow', r.ok === false && /syncing/.test(r.error)); // cold start + unreadable = 0.8.58's refusal
  m.disk.set('intents.json', JSON.stringify(seed.intents));
  m.S.getIntentState();
  const b = JSON.parse(fs.readFileSync(path.join(dir, 'intents.backup-0.9.0.json'), 'utf8'));
  T.check('backup: taken once the source reads, before any write', I.stableJson(b) === I.stableJson(seed.intents) && fs.existsSync(path.join(dir, 'event-intents.backup-0.9.0.json')));
  m.S.configureIntentsStore({ backupDir: dir, appVersion: '0.9.1' });
  clock += 1000; m.S.runIntentCommand({ type: 'rename', id: 'home', name: 'X' });
  T.check('backup: once ever (a later version adds none)', !fs.existsSync(path.join(dir, 'intents.backup-0.9.1.json')));
}

console.error = quietErr;
fs.rmSync(SCRATCH, { recursive: true, force: true });
T.done();
