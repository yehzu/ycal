// PR #18 review regressions (items 1–5, 8, 9 of the independent review),
// a "three Macs upgrade in turn" integration run, and iCloud placeholder
// scenarios — all against the stubbed cloudStore (store-harness.mjs), with
// several simulated Macs in one process. Item 6 (cloudStore routing) lives
// in review-cloud.mjs against the REAL cloudStore.
//
//   part of: npm run test:intents
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { checker, loadShared, loadStore } from './store-harness.mjs';

const I = await loadShared('src/shared/intents.ts');
const O = await loadShared('src/shared/intentOps.ts');
const T = checker();
const SCRATCH = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'ycal-review-'));
let clock = 1_800_000_000_000;
Date.now = () => clock;
const quiet = console.warn; console.warn = () => {};

const mac = async (name) => {
  const S = await loadStore(name);
  const dir = path.join(SCRATCH, name);
  S.configureIntentsStore({ backupDir: dir, appVersion: '0.8.59' });
  return { S, name, dir, disk: S.cloud.disk, dirs: S.cloud.dirs, cloud: S.cloud };
};
const opsDir = (m) => { if (!m.dirs.has('intent-ops')) m.dirs.set('intent-ops', new Map()); return m.dirs.get('intent-ops'); };
const ownOps = (m) => O.parseOpFile(opsDir(m).get(`${m.name}.json`))?.ops ?? [];
const copyOps = (from, to) => {
  for (const [n, b] of opsDir(from)) if (n !== `${to.name}.json` && b) opsDir(to).set(n, b);
  to.S.ingestRemoteIntentOps();
};
const copyLww = (from, to, file = 'intents.json') => {
  const body = from.disk.get(file);
  if (!body) return;
  to.disk.set(file, body);
  to.S.ingestRemoteIntents(file, body);
};
const exchange = (ms, rounds = 3) => {
  for (let k = 0; k < rounds; k++) for (const a of ms) for (const b of ms) if (a !== b) { copyOps(a, b); copyLww(a, b); }
};
const names = (m) => Object.fromEntries(I.intentsFromFile(m.S.getIntentState().intents).map((i) => [i.id, i.name]));
const lwwName = (m, id) => JSON.parse(m.disk.get('intents.json')).entries[`i|${id}|name`]?.v;
const view = (list) => JSON.stringify(list.map(({ id, name, parent, color, archived }) => ({ id, name, parent, color, archived })).sort((a, b) => (a.id < b.id ? -1 : 1)));
const replayView = (m) => view(m.S.getIntentHistory().intents);
const lwwView = (m) => view(I.intentsFromFile(JSON.parse(m.disk.get('intents.json'))));
const stateView = (m) => view(I.intentsFromFile(m.S.getIntentState().intents));
const seed = (cmds) => {
  let s = { intents: I.emptyLww(), assign: I.emptyLww() };
  for (const [cmd, at] of cmds) s = I.applyIntentCommand(s, cmd, at).state;
  return s;
};
const old = (lwwBody, cmd, at) => I.applyIntentCommand({ intents: JSON.parse(lwwBody), assign: I.emptyLww() }, cmd, at).state.intents;
// iCloud evicts a file: the body goes, a `.<name>.icloud` placeholder stays.
const evictDir = (m, name) => { const b = opsDir(m).get(name); opsDir(m).delete(name); m.cloud.placeholders.add(`intent-ops/${name}`); return b; };
const restoreDir = (m, name, b) => { m.cloud.placeholders.delete(`intent-ops/${name}`); opsDir(m).set(name, b); };
const evictFile = (m, f) => { const b = m.disk.get(f); m.disk.delete(f); m.cloud.placeholders.add(f); return b; };
const restoreFile = (m, f, b) => { m.cloud.placeholders.delete(f); m.disk.set(f, b); };
const snap = (m) => JSON.stringify([...m.disk.entries(), ...opsDir(m).entries()]);

// ── 1: own op file missing while the device id exists ──
{
  const A = await mac('mac-aaaaaaaa'), B = await mac('mac-bbbbbbbb');
  const legacy = seed([
    [{ type: 'create', id: 'work', name: 'Work', parent: null }, 1000],
    [{ type: 'create', id: 'tool', name: 'Tooling', parent: null }, 1100],
  ]);
  for (const m of [A, B]) m.disk.set('intents.json', JSON.stringify(legacy.intents));
  A.S.getIntentState();
  clock += 1000; A.S.runIntentCommand({ type: 'create', id: 'proj', name: 'Project', parent: 'work' });
  clock += 1000; A.S.applyIntentGroup([{ kind: 'merge', node: 'tool', into: 'work' }]);
  exchange([A, B], 1);
  const before = ownOps(A).map((o) => `${o.id}:${o.kind}`);
  const own = evictDir(A, `${A.name}.json`);
  clock += 1000;
  A.S.getIntentState();
  T.check('1 own file missing: a plain sync writes no own file', !opsDir(A).has(`${A.name}.json`));
  const r = A.S.runIntentCommand({ type: 'create', id: 'zz', name: 'After eviction', parent: null });
  T.check('1 own file missing: a command is refused (blocked), not written', !r.ok && !opsDir(A).has(`${A.name}.json`), r);
  // genuinely gone (not even a placeholder) — still blocked: the id exists and ops were written before
  A.cloud.placeholders.delete(`intent-ops/${A.name}.json`);
  const r2 = A.S.runIntentCommand({ type: 'create', id: 'zz', name: 'After eviction', parent: null });
  T.check('1 own file gone (no placeholder) but seq high-water > 0: still blocked', !r2.ok && !opsDir(A).has(`${A.name}.json`), r2);
  restoreDir(A, `${A.name}.json`, own);
  clock += 1000;
  const r3 = A.S.runIntentCommand({ type: 'create', id: 'zz', name: 'After restore', parent: null });
  const after = ownOps(A).map((o) => `${o.id}:${o.kind}`);
  const zop = ownOps(A).find((o) => o.kind === 'create' && o.node === 'zz');
  T.check('1 after restore: every earlier own op kept', r3.ok && before.every((x) => after.includes(x)), after);
  T.check('1 seq never reused', !!zop && !before.some((x) => x.startsWith(`${zop.id}:`)), zop?.id);
  copyOps(A, B);
  T.check('1 peer keeps alias + node', B.S.getIntentState().alias.tool === 'work' && !!names(B).proj, names(B));
  // seq high-water survives a cold start even when the file is shorter than what was written
  const hw = A.cloud.seqHigh();
  T.check('1 seq high-water persisted (device.json)', hw >= Math.max(...ownOps(A).map((o) => Number(o.id.split(':').at(-1))).filter(Number.isFinite)), hw);
}

// ── 2: own write-back must not fall into "don't touch"; UI = replay ──
{
  const A = await mac('mac-a5a5a5a5'), B = await mac('mac-b5b5b5b5');
  const base = seed([[{ type: 'create', id: 'x', name: 'X', parent: null }, 1000]]);
  for (const m of [A, B]) m.disk.set('intents.json', JSON.stringify(base.intents));
  A.S.getIntentState(); copyOps(A, B); B.S.getIntentState();
  clock += 1000; A.S.runIntentCommand({ type: 'create', id: 'n', name: 'New on A', parent: null });
  copyOps(A, B); copyLww(A, B);
  clock += 1000; B.S.runIntentCommand({ type: 'rename', id: 'x', name: 'X2' });
  const aFile = evictDir(B, `${A.name}.json`);
  clock += 1000; B.S.getIntentState();
  const lw = JSON.parse(B.disk.get('intents.json')).entries;
  T.check('2 peer file evicted: B writes no tombstone into intents.json', lw['i|n|name']?.v === 'New on A', lw['i|n|name']);
  T.check('2 peer file evicted: B still shows the node (ops never forgotten)', names(B).n === 'New on A', names(B));
  restoreDir(B, `${A.name}.json`, aFile);
  // A forged tombstone with a matching marker and a far clock (what a buggy peer wrote)
  const forged = JSON.parse(A.disk.get('intents.json'));
  const fc = clock + 10_000;
  forged.entries['i|n|name'] = { c: fc };
  forged.entries['x|i|n|name'] = { c: fc, v: fc };
  A.disk.set('intents.json', JSON.stringify(forged)); A.S.ingestRemoteIntents('intents.json', JSON.stringify(forged));
  T.check('2 UI state = replay (node visible despite a marked tombstone)', stateView(A) === replayView(A), { state: stateView(A), replay: replayView(A) });
  T.check('2 no lingering tombstone: intents.json restored to the replay', lwwName(A, 'n') === 'New on A', lwwName(A, 'n'));
}

// ── 3a: independent upgrades from divergent intents.json keep both edits ──
{
  const A = await mac('mac-a2a2a2a2'), B = await mac('mac-b2b2b2b2');
  const base = seed([[{ type: 'create', id: 'x', name: 'X', parent: null }, 1000], [{ type: 'create', id: 'y', name: 'Y', parent: null }, 1100]]);
  const withO = I.applyIntentCommand(base, { type: 'rename', id: 'x', name: 'X renamed on O' }, 2000).state;
  const withB = I.applyIntentCommand(base, { type: 'rename', id: 'y', name: 'Y renamed on B' }, 3000).state;
  A.disk.set('intents.json', JSON.stringify(withO.intents));
  B.disk.set('intents.json', JSON.stringify(withB.intents));
  A.S.getIntentState(); B.S.getIntentState();
  exchange([A, B]);
  T.check('3a divergent snapshots: both 0.8.58 edits survive (per-key clocks)',
    names(A).x === 'X renamed on O' && names(A).y === 'Y renamed on B' && names(B).x === 'X renamed on O', { A: names(A), B: names(B) });
}

// ── 3b: a lagging Mac's later snapshot does not revert a new-version rename ──
{
  const base = seed([[{ type: 'create', id: 'x', name: 'X', parent: null }, 1000], [{ type: 'create', id: 'y', name: 'Y', parent: null }, 1100]]);
  const A = await mac('mac-a6a6a6a6'), B = await mac('mac-b6b6b6b6');
  for (const m of [A, B]) m.disk.set('intents.json', JSON.stringify(base.intents));
  clock = 1_900_000_000_000; A.S.getIntentState();
  clock += 60_000; A.S.runIntentCommand({ type: 'rename', id: 'x', name: 'X renamed on new A' });
  clock += 60_000;
  B.disk.set('intents.json', JSON.stringify(I.applyIntentCommand(base, { type: 'color', id: 'y', color: '#9a4f6a' }, clock).state.intents));
  clock += 60_000; B.S.getIntentState();
  exchange([A, B]);
  T.check('3b later snapshot keeps the earlier op-log rename', names(A).x === 'X renamed on new A' && names(B).x === 'X renamed on new A', { A: names(A), B: names(B) });
}

// ── 4: write-back clock = the op's own time ──
{
  const A = await mac('mac-a3a3a3a3'), B = await mac('mac-b3b3b3b3');
  const base = seed([[{ type: 'create', id: 'x', name: 'X', parent: null }, 1000]]);
  for (const m of [A, B]) m.disk.set('intents.json', JSON.stringify(base.intents));
  A.S.getIntentState(); copyOps(A, B); B.S.getIntentState();
  const bStale = B.disk.get('intents.json');
  clock = 1_950_000_000_000;
  A.S.runIntentCommand({ type: 'rename', id: 'x', name: 'Foo (A, 10:00)' });
  clock += 120_000;
  const oFile = old(A.disk.get('intents.json'), { type: 'rename', id: 'x', name: 'Bar (O, 10:02)' }, clock);
  clock += 180_000;
  B.disk.set('intents.json', bStale);
  copyOps(A, B);
  const merged = I.mergeLww(I.mergeLww(JSON.parse(B.disk.get('intents.json')), oFile), JSON.parse(A.disk.get('intents.json')));
  const body = JSON.stringify(merged);
  for (const m of [A, B]) { m.disk.set('intents.json', body); m.S.ingestRemoteIntents('intents.json', body); }
  exchange([A, B], 2);
  T.check('4 a 0.8.58 rename made after A\'s rename survives a late write-back', names(A).x === 'Bar (O, 10:02)' && lwwName(A, 'x') === 'Bar (O, 10:02)' && names(B).x === 'Bar (O, 10:02)', { A: names(A).x, B: names(B).x, lww: lwwName(A, 'x') });
}

// ── 5: a fast clock does not make later 0.8.58 edits look stale ──
{
  const A = await mac('mac-a4a4a4a4');
  const base = seed([[{ type: 'create', id: 'x', name: 'X', parent: null }, 1000], [{ type: 'create', id: 'y', name: 'Y', parent: null }, 1100]]);
  A.disk.set('intents.json', JSON.stringify(base.intents));
  clock = 2_000_000_000_000;
  A.S.getIntentState();
  const o1 = old(A.disk.get('intents.json'), { type: 'rename', id: 'y', name: 'Y (O1 fast clock)' }, clock + 600_000);
  A.disk.set('intents.json', JSON.stringify(o1)); A.S.ingestRemoteIntents('intents.json', JSON.stringify(o1));
  clock += 1000;
  A.S.runIntentCommand({ type: 'rename', id: 'x', name: 'X (A)' });
  clock += 60_000;
  const o2 = old(A.disk.get('intents.json'), { type: 'rename', id: 'x', name: 'X (O2, later)' }, clock);
  A.disk.set('intents.json', JSON.stringify(o2)); A.S.ingestRemoteIntents('intents.json', JSON.stringify(o2));
  T.check('5 0.8.58 edit after A\'s edit survives a peer\'s fast clock', names(A).x === 'X (O2, later)', names(A));
  // a remote op 3 days in the future is ignored (logged) and does not drag the HLC
  const far = clock + 3 * 86_400_000;
  opsDir(A).set('mac-ffffffff.json', O.serializeOpFile({ version: 1, device: 'mac-ffffffff', ops: [{ id: 'mac-ffffffff:1', t: far, kind: 'rename', node: 'y', name: 'From the future' }] }));
  A.S.ingestRemoteIntentOps();
  clock += 1000;
  A.S.runIntentCommand({ type: 'color', id: 'x', color: '#9a4f6a' });
  const mine = ownOps(A).find((o) => o.kind === 'color' && o.node === 'x');
  T.check('5 remote t beyond now+24h ignored', names(A).y !== 'From the future', names(A));
  T.check('5 local stamp stays within now+5min', mine && mine.t <= clock + 300_000, mine && mine.t - clock);
}

// ── 8: undo scope + refusing snapshot / import ids ──
{
  const A = await mac('mac-a8a8a8a8'), B = await mac('mac-b8b8b8b8');
  const base = seed([[{ type: 'create', id: 'x', name: 'X', parent: null }, 1000]]);
  for (const m of [A, B]) m.disk.set('intents.json', JSON.stringify(base.intents));
  A.S.getIntentState(); copyOps(A, B); B.S.getIntentState();
  clock += 1000; const g = A.S.applyIntentGroup([{ kind: 'rename', node: 'x', name: 'A group' }]);
  clock += 1000; B.S.runIntentCommand({ type: 'color', id: 'x', color: '#9a4f6a' });
  copyOps(B, A);
  const snapId = ownOps(A).find((o) => o.kind === 'snapshot')?.id;
  const rs = A.S.undoIntentOp(snapId);
  T.check('8 undo refuses a snapshot id', !rs.ok, rs);
  const ru = A.S.undoIntentOp();
  const undo = ownOps(A).filter((o) => o.kind === 'undo').at(-1);
  const target = O.unionOps([ownOps(A), O.parseOpFile(opsDir(A).get(`${B.name}.json`)).ops]).find((o) => o.id === undo?.target);
  T.check('8 default undo targets THIS device\'s op, not the peer\'s newer one', ru.ok && target && target.id.startsWith(A.name), target?.id);
  void g;
}

// ── 9: upgrade backup with intents.json as a placeholder ──
{
  const A = await mac('mac-a9a9a9a9');
  const legacy = seed([[{ type: 'create', id: 'x', name: 'X', parent: null }, 1000], [{ type: 'assign', eventId: 'e1', ids: ['x'] }, 1100]]);
  A.disk.set('intents.json', JSON.stringify(legacy.intents));
  A.disk.set('event-intents.json', JSON.stringify(legacy.assign));
  const body = evictFile(A, 'intents.json');
  A.S.getIntentState();
  const b1 = fs.existsSync(path.join(A.dir, 'intents.backup-0.8.59.json'));
  T.check('9 placeholder intents.json: backup NOT marked done', !b1);
  restoreFile(A, 'intents.json', body);
  A.S.getIntentState();
  const bk = JSON.parse(fs.readFileSync(path.join(A.dir, 'intents.backup-0.8.59.json'), 'utf-8'));
  T.check('9 retried after restore: backup holds the real file', !!bk && !!bk.entries && !!bk.entries['i|x|name'], bk);
}

// ── (i) three Macs upgrade in turn ──
{
  clock = 2_100_000_000_000;
  const legacy = seed([
    [{ type: 'create', id: 'x', name: 'X', parent: null }, clock - 9000],
    [{ type: 'create', id: 'y', name: 'Y', parent: null }, clock - 8000],
    [{ type: 'create', id: 'z', name: 'Z', parent: 'x' }, clock - 7000],
  ]);
  const A = await mac('mac-3a3a3a3a'), B = await mac('mac-3b3b3b3b'), C = await mac('mac-3c3c3c3c');
  const L = JSON.stringify(legacy.intents);
  // A upgrades first and edits
  A.disk.set('intents.json', L);
  A.S.getIntentState();
  clock += 60_000; A.S.runIntentCommand({ type: 'rename', id: 'x', name: 'X by A' });
  clock += 60_000; A.S.applyIntentGroup([{ kind: 'create', node: 'w', name: 'W by A', parent: 'y', color: '#9a4f6a', order: 5, createdAt: clock }]);
  // B is still 0.8.58 and lagging (never saw A's write-back): edits its stale copy
  clock += 60_000;
  let bLww = old(L, { type: 'color', id: 'y', color: '#4f6a9a' }, clock);
  clock += 10_000; bLww = I.applyIntentCommand({ intents: bLww, assign: I.emptyLww() }, { type: 'create', id: 'v', name: 'V by old B', parent: null }, clock).state.intents;
  // C (0.8.58) saw A's write-back, renames Z
  clock += 60_000;
  const cLww = old(A.disk.get('intents.json'), { type: 'rename', id: 'z', name: 'Z by old C' }, clock);
  // B upgrades before A's files arrive
  clock += 60_000;
  B.disk.set('intents.json', JSON.stringify(bLww));
  B.S.getIntentState();
  clock += 60_000; B.S.runIntentCommand({ type: 'rename', id: 'y', name: 'Y by B' });
  exchange([A, B]);
  // C upgrades last, with its own 0.8.58 copy merged with what iCloud brought
  clock += 60_000;
  C.disk.set('intents.json', JSON.stringify(I.mergeLww(cLww, JSON.parse(A.disk.get('intents.json')))));
  C.S.getIntentState();
  exchange([A, B, C], 4);
  const rv = [A, B, C].map(replayView), lv = [A, B, C].map(lwwView);
  T.check('(i) three replays equal', rv[0] === rv[1] && rv[1] === rv[2], rv);
  T.check('(i) each replay equals its intents.json', rv.every((r, k) => r === lv[k]), { rv, lv });
  const nm = names(C);
  const yColor = I.intentsFromFile(C.S.getIntentState().intents).find((i) => i.id === 'y')?.color;
  T.check('(i) no edit lost', nm.x === 'X by A' && nm.w === 'W by A' && nm.v === 'V by old B' && nm.y === 'Y by B' && nm.z === 'Z by old C' && yColor === '#4f6a9a', { nm, yColor });
}

// ── (ii) placeholders: own op file, a peer's op file, intents.json ──
{
  clock = 2_200_000_000_000;
  const A = await mac('mac-paaaaaaa'), B = await mac('mac-pbbbbbbb');
  const base = seed([[{ type: 'create', id: 'x', name: 'X', parent: null }, clock - 5000]]);
  for (const m of [A, B]) m.disk.set('intents.json', JSON.stringify(base.intents));
  A.S.getIntentState(); copyOps(A, B); B.S.getIntentState();
  clock += 1000; A.S.runIntentCommand({ type: 'create', id: 'a1', name: 'A1', parent: null });
  clock += 1000; B.S.runIntentCommand({ type: 'create', id: 'b1', name: 'B1', parent: null });
  exchange([A, B]);
  const want = replayView(A);
  for (const which of ['own', 'peer', 'intents']) {
    // cold start on A (fresh process memory) with one file evicted
    A.S.__resetIntentsStoreForTests();
    const name = which === 'own' ? `${A.name}.json` : `${B.name}.json`;
    const saved = which === 'intents' ? evictFile(A, 'intents.json') : evictDir(A, name);
    A.cloud.resetWrites();
    const before = snap(A);
    clock += 1000;
    A.S.getIntentState();
    const r = A.S.runIntentCommand({ type: 'rename', id: 'x', name: `X while ${which} evicted` });
    const wrote = snap(A) !== before;
    T.check(`(ii) ${which} placeholder: no write at all`, !wrote && A.cloud.writes === 0, { writes: A.cloud.writes, r });
    T.check(`(ii) ${which} placeholder: command refused`, !r.ok, r);
    if (which === 'intents') restoreFile(A, 'intents.json', saved); else restoreDir(A, name, saved);
    exchange([A, B], 2);
    T.check(`(ii) ${which} restored: nothing lost, consistent`, replayView(A) === want && replayView(B) === want && lwwView(A) === want, { A: replayView(A), B: replayView(B), lww: lwwView(A) });
  }
}

console.warn = quiet;
fs.rmSync(SCRATCH, { recursive: true, force: true });
T.done();
