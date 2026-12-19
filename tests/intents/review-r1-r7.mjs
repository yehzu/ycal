// The PR #18 third-round reviewer scenarios (review3.mjs R1–R6, plus R7 from
// the findings list) ported to the LWW-is-current-state design. Each one
// asserts the failure no longer occurs. In-memory cloudStore stub; one
// module instance per simulated Mac.
//
//   part of: npm run test:intents
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { checker, loadShared, loadStore } from './store-harness.mjs';

const I = await loadShared('src/shared/intents.ts');
const T = checker();
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-r1r7-'));
let clock = 2_000_000_000_000;
Date.now = () => clock;
console.warn = () => {};
const mac = async (name) => {
  const S = await loadStore(name);
  S.configureIntentsStore({ backupDir: path.join(SCRATCH, name), appVersion: 'x' });
  return { S, name, disk: S.cloud.disk, dirs: S.cloud.dirs, cloud: S.cloud };
};
const opsDir = (m) => { if (!m.dirs.has('intent-ops')) m.dirs.set('intent-ops', new Map()); return m.dirs.get('intent-ops'); };
const copyOps = (f, t) => { for (const [n, b] of opsDir(f)) if (n !== `${t.name}.json` && b) opsDir(t).set(n, b); t.S.ingestRemoteIntentOps(); };
const copyLww = (f, t, file = 'intents.json') => { const b = f.disk.get(file); if (!b) return; t.disk.set(file, b); t.S.ingestRemoteIntents(file, b); };
const tree = (m) => Object.fromEntries(I.intentsFromFile(m.S.getIntentState().intents).map((i) => [i.id, `${i.name}<${i.parent ?? '-'}${i.archived ? ' x' : ''}`]));
const seed = (cmds) => { let s = { intents: I.emptyLww(), assign: I.emptyLww() }; for (const [c, at] of cmds) s = I.applyIntentCommand(s, c, at).state; return s; };
const one = seed([[{ type: 'create', id: 'x', name: 'X', parent: null }, 1000]]);

// R1: own history file permanently gone after this device wrote entries.
{
  const A = await mac('mac-r1aaaaaa');
  A.disk.set('intents.json', JSON.stringify(one.intents)); A.disk.set('event-intents.json', JSON.stringify(I.emptyLww()));
  A.S.getIntentState();
  clock += 1000; A.S.runIntentCommand({ type: 'rename', id: 'x', name: 'X2' });
  opsDir(A).delete(`${A.name}.json`);
  const results = [];
  for (let k = 0; k < 3; k++) {
    clock += 3600_000; A.S.__resetIntentsStoreForTests();
    results.push(A.S.runIntentCommand({ type: 'assign', eventId: `e${k}`, ids: ['x'] }));
    results.push(A.S.runIntentCommand({ type: 'rename', id: 'x', name: `X${k + 3}` }));
  }
  T.check('R1 filing meetings and tree edits keep working with the own history file gone for good', results.every((r) => r.ok), results.map((r) => r.error));
  T.check('R1 the tree shown is the LWW file', tree(A).x === 'X5<-');
}

// R2: a never-seen peer history file is an evicted placeholder.
{
  const A = await mac('mac-r2aaaaaa');
  A.disk.set('intents.json', JSON.stringify(one.intents));
  A.S.getIntentState();
  A.cloud.placeholders.add('intent-ops/mac-r2cccccc.json');
  A.S.__resetIntentsStoreForTests();
  T.check('R2 a peer history placeholder blocks nothing (assign + Apply)',
    A.S.runIntentCommand({ type: 'assign', eventId: 'e1', ids: ['x'] }).ok && A.S.applyIntentGroup([{ kind: 'rename', node: 'x', name: 'Y' }]).ok);
}

// R3: intents.json evicted while memory holds it → event-intents.json writes go on (0.8.58's rule).
{
  const A = await mac('mac-r3aaaaaa');
  A.disk.set('intents.json', JSON.stringify(one.intents)); A.disk.set('event-intents.json', JSON.stringify(I.emptyLww()));
  A.S.getIntentState();
  A.disk.delete('intents.json'); A.cloud.placeholders.add('intents.json');
  const r = A.S.runIntentCommand({ type: 'assign', eventId: 'e1', ids: ['x'] });
  T.check('R3 assignment not blocked by an intents.json placeholder when memory holds it', r.ok, r.error);
}

// R4: a Mac whose clock is BEHIND moves a node — accepted on the author = in effect everywhere.
{
  const A = await mac('mac-r4aaaaaa'), B = await mac('mac-r4bbbbbb');
  const s = seed([
    [{ type: 'create', id: 'x', name: 'X', parent: null }, 1000],
    [{ type: 'create', id: 'y', name: 'Y', parent: 'x' }, 1100],
    [{ type: 'create', id: 'w', name: 'W', parent: 'y' }, 1200],
  ]);
  for (const m of [A, B]) m.disk.set('intents.json', JSON.stringify(s.intents));
  clock = 2_100_000_000_000;
  A.S.getIntentState(); B.S.getIntentState();
  clock += 600_000; B.S.runIntentCommand({ type: 'move', id: 'y', parent: null });
  copyOps(B, A); copyLww(B, A);
  const real = clock; clock = real - 240_000;
  const r = A.S.runIntentCommand({ type: 'move', id: 'x', parent: 'w' });
  clock = real + 1000;
  copyOps(A, B); copyLww(A, B);
  T.check('R4 the behind-clock move is in effect on its author', r.ok && tree(A).x === 'X<w', tree(A));
  T.check('R4 … and on the peer (same LWW file → same tree)', JSON.stringify(tree(A)) === JSON.stringify(tree(B)));
}

// R5: undo of a create on A while B lags on the history file → no ping-pong.
{
  const A = await mac('mac-r5aaaaaa'), B = await mac('mac-r5bbbbbb');
  for (const m of [A, B]) m.disk.set('intents.json', JSON.stringify(one.intents));
  clock = 2_200_000_000_000;
  A.S.getIntentState(); B.S.getIntentState();
  clock += 1000; A.S.runIntentCommand({ type: 'create', id: 'n', name: 'N', parent: null });
  copyLww(A, B);
  clock += 1000; const u = A.S.undoIntentOp();
  const seen = [];
  for (let k = 0; k < 6; k++) { clock += 1000; copyLww(A, B); seen.push(tree(B).n); copyLww(B, A); seen.push(tree(A).n); }
  T.check('R5 undo of a create = archive; both sides show it archived every round, no flip', u.ok && seen.every((v) => v === 'N<- x'), seen);
  T.check('R5 intents.json identical on both after the exchange (history file never sent)', A.disk.get('intents.json') === B.disk.get('intents.json'));
}

// R6: a Mac whose clock is 2 days fast renames X — plain LWW, as in 0.8.58.
{
  const A = await mac('mac-r6aaaaaa'), F = await mac('mac-r6ffffff');
  for (const m of [A, F]) m.disk.set('intents.json', JSON.stringify(one.intents));
  clock = 2_300_000_000_000;
  A.S.getIntentState(); F.S.getIntentState();
  const real = clock; clock = real + 2 * 86_400_000;
  F.S.runIntentCommand({ type: 'rename', id: 'x', name: 'X by F (fast clock)' });
  clock = real + 1000;
  copyOps(F, A); copyLww(F, A);
  const lww = JSON.parse(A.disk.get('intents.json')).entries['i|x|name'].v;
  T.check('R6 new and old readers agree after a fast-clock edit (the LWW value is what everyone shows)', tree(A).x.startsWith(lww) && tree(F).x.startsWith(lww));
  clock += 1000; const r = A.S.runIntentCommand({ type: 'rename', id: 'x', name: 'X by A later' });
  copyLww(A, F);
  T.check('R6 a normal-clock Mac can still rename the key afterwards (stamp past the old clock) — "ok" means in effect',
    r.ok && tree(A).x === 'X by A later<-' && tree(F).x === 'X by A later<-' && JSON.parse(A.disk.get('intents.json')).entries['i|x|name'].v === 'X by A later');
}

// R7: mixed sync settings — a peer never receives this Mac's history file.
{
  const A = await mac('mac-r7aaaaaa'), B = await mac('mac-r7bbbbbb');
  for (const m of [A, B]) { m.disk.set('intents.json', JSON.stringify(one.intents)); m.disk.set('event-intents.json', JSON.stringify(I.emptyLww())); }
  clock += 1000; A.S.applyIntentGroup([{ kind: 'fork', node: 'f', name: 'F', parent: 'x', color: '#4a6fa5', order: 1, createdAt: clock }, { kind: 'merge', node: 'x', into: 'f' }].slice(0, 1));
  clock += 1000; A.S.applyIntentGroup([{ kind: 'create', node: 'z', name: 'Z', parent: null, color: '#4a6fa5', order: 2, createdAt: clock }, { kind: 'merge', node: 'f', into: 'z' }]);
  copyLww(A, B); copyLww(A, B, 'event-intents.json');
  const sa = A.S.getIntentState(), sb = B.S.getIntentState();
  T.check('R7 without the history file the peer still has the same tree and aliases', JSON.stringify(tree(A)) === JSON.stringify(tree(B)) && JSON.stringify(sa.alias) === JSON.stringify(sb.alias) && sb.alias.f === 'z');
  T.check('R7 only its timeline lacks the entries', A.S.getIntentHistory().entries.length === 2 && B.S.getIntentHistory().entries.length === 0);
}

fs.rmSync(SCRATCH, { recursive: true, force: true });
T.done();
