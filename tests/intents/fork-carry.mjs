// Fork "bring meetings" (carry) through src/main/intentsStore.ts, against
// the stubbed cloudStore (store-harness.mjs). Apply writes the new
// assignments as plain event-intents.json entries and its ONE history entry
// records every carried key's {prev, next}; ⌘Z / ⇧⌘Z restore them only where
// the key still holds what the other direction left; a peer receiving the
// history file never writes event-intents.json.
//
//   part of: npm run test:intents
import { checker, loadShared, loadStore } from './store-harness.mjs';

const I = await loadShared('src/shared/intents.ts');
const O = await loadShared('src/shared/intentOps.ts');
const T = checker();

let clock = 1_800_000_000_000;
Date.now = () => clock;
const tick = () => { clock += 1000; };

// 0.8.58-format seed: Work › Studio, Home; four meetings + one series rule under Studio.
let legacy = { intents: I.emptyLww(), assign: I.emptyLww() };
for (const [cmd, at] of [
  [{ type: 'create', id: 'work', name: 'Work', parent: null }, 1000],
  [{ type: 'create', id: 'studio', name: 'Studio', parent: 'work' }, 1100],
  [{ type: 'create', id: 'home', name: 'Home', parent: null }, 1200],
  [{ type: 'assign', eventId: 'e1', ids: ['studio'] }, 1300],
  [{ type: 'assign', eventId: 'e2', ids: ['studio', 'home'] }, 1310],
  [{ type: 'assign', eventId: 'e3', ids: ['studio'] }, 1320],
  [{ type: 'assign', eventId: 'e4', ids: ['studio'] }, 1330],
  [{ type: 'assign', eventId: 'ser1_a', seriesId: 'ser1', ids: ['studio'] }, 1340],   // first confirmation → s|ser1 rule
]) legacy = I.applyIntentCommand(legacy, cmd, at).state;

const mac = async (name) => {
  const S = await loadStore(name);
  S.cloud.disk.set('intents.json', JSON.stringify(legacy.intents));
  S.cloud.disk.set('event-intents.json', JSON.stringify(legacy.assign));
  return { S, name, disk: S.cloud.disk, dirs: S.cloud.dirs };
};
const A = await mac('dev-aaaa');
const B = await mac('dev-bbbb');
const assignOf = (m) => JSON.parse(m.disk.get('event-intents.json'));
const val = (m, key) => assignOf(m).entries[key]?.v;
const same = (a, b) => I.stableJson(a ?? null) === I.stableJson(b ?? null);
const lastOp = (m) => { const f = O.parseHistoryFile(m.dirs.get('intent-ops')?.get(`${m.name}.json`)); return f.entries[f.entries.length - 1]; };
const carryOf = (e) => e.changes.filter((c) => c.f === 'a');
const fork = (node, parent, name) => ({ kind: 'fork', node, name, parent, color: '#3f6fb5', order: clock, createdAt: clock });
const copyOps = (from, to) => {
  if (!to.dirs.has('intent-ops')) to.dirs.set('intent-ops', new Map());
  for (const [n, b] of from.dirs.get('intent-ops') ?? []) if (n !== `${to.name}.json`) to.dirs.get('intent-ops').set(n, b);
  to.S.ingestRemoteIntentOps();
};

A.S.getIntentState(); B.S.getIntentState();
const before = { e1: val(A, 'e|e1'), e2: val(A, 'e|e2'), e3: val(A, 'e|e3'), e4: val(A, 'e|e4'), s: val(A, 's|ser1') };
const beforeClocks = Object.fromEntries(['e|e1', 'e|e2', 'e|e3'].map((k) => [k, assignOf(A).entries[k].c]));

// 1 fork carrying 3 meetings → Apply
tick();
let r = A.S.applyIntentGroup([fork('evals', 'studio', 'Evals')], ['e1', 'e2', 'e3'].map((e) => ({ key: `e|${e}`, from: 'studio', to: 'evals' })));
T.check('apply: fork + carry of 3 accepted', r.ok, r.error);
let g = lastOp(A);
T.check('apply: ONE history entry; it records key + prev + next for the 3 meetings',
  g.kind === 'group' && carryOf(g).length === 3 && same(carryOf(g).find((c) => c.key === 'e|e1').prev, before.e1) && same(carryOf(g).find((c) => c.key === 'e|e2').prev, before.e2)
  && same(carryOf(g).find((c) => c.key === 'e|e1').next, { ids: ['evals'] }), carryOf(g));
T.check('apply: the 3 assignments moved to the fork (others kept: e2 keeps Home)',
  same(val(A, 'e|e1'), { ids: ['evals'] }) && same(val(A, 'e|e2'), { ids: ['evals', 'home'] }) && same(val(A, 'e|e3'), { ids: ['evals'] }));
T.check('apply: only the carried keys were written (e4, the series rule untouched)', same(val(A, 'e|e4'), before.e4) && same(val(A, 's|ser1'), before.s));
T.check('apply: returned state carries the new assignments', r.ok && I.resolveAssignment(r.state.assign, 'e1').ids?.[0] === 'evals');

// 2 undo → exactly as before; redo → moved again
tick();
r = A.S.undoIntentOp();
T.check('undo: ok, no notice (nothing edited since)', r.ok && !r.notice, r);
T.check('undo: the 3 assignments are back exactly as before', same(val(A, 'e|e1'), before.e1) && same(val(A, 'e|e2'), before.e2) && same(val(A, 'e|e3'), before.e3));
T.check('undo: restored entries got newer clocks (they sync as edits)', ['e|e1', 'e|e2', 'e|e3'].every((k) => assignOf(A).entries[k].c > beforeClocks[k]));
tick();
r = A.S.redoIntentOp();
T.check('redo: assignments moved to the fork again', r.ok && same(val(A, 'e|e1'), { ids: ['evals'] }) && same(val(A, 'e|e2'), { ids: ['evals', 'home'] }) && same(val(A, 'e|e3'), { ids: ['evals'] }));
tick();
r = A.S.undoIntentOp();
T.check('undo again (undo of the redo): back exactly as before', r.ok && same(val(A, 'e|e1'), before.e1) && same(val(A, 'e|e3'), before.e3));
tick();
const again = assignOf(A);
const rep = O.revertEntry(A.S.getIntentState().intents, again, carryOf(g), 'undo', clock);
T.check('idempotent: restoring an already-restored carry writes nothing, reports nothing', rep.applied.length === 0 && rep.kept.length === 0, rep);
tick(); A.S.redoIntentOp();

// 3 series: a meeting governed by s|ser1 moves as the whole series rule
tick();
r = A.S.applyIntentGroup([fork('ops', 'studio', 'Ops review')], [{ key: 's|ser1', from: 'studio', to: 'ops' }]);
const sAfter = assignOf(A);
T.check('series: the rule moved; every rule-governed instance resolves to the fork',
  r.ok && same(val(A, 's|ser1'), { ids: ['ops'] }) && I.resolveAssignment(sAfter, 'ser1_b', 'ser1').ids?.[0] === 'ops' && I.resolveAssignment(sAfter, 'ser1_zzz', 'ser1').ids?.[0] === 'ops');
T.check('series: no single-occurrence entry was written', !Object.keys(sAfter.entries).some((k) => k.startsWith('e|ser1_') && k !== 'e|ser1_a'));
tick(); A.S.undoIntentOp();
T.check('series: undo restores the rule exactly', same(val(A, 's|ser1'), before.s));
tick(); A.S.redoIntentOp(); tick(); A.S.undoIntentOp();

// 4 a later user edit is not clobbered by undo, and is reported
tick();
r = A.S.applyIntentGroup([fork('hiring', 'studio', 'Hiring')], [{ key: 'e|e4', from: 'studio', to: 'hiring' }, { key: 's|ser1', from: 'studio', to: 'hiring' }]);
T.check('later edit: apply ok', r.ok, r.error);
tick();
A.S.runIntentCommand({ type: 'assign', eventId: 'e4', ids: ['home'] });
tick();
r = A.S.undoIntentOp();
T.check('later edit: undo leaves the user’s later edit (e4 → Home)', r.ok && same(val(A, 'e|e4'), { ids: ['home'] }), val(A, 'e|e4'));
T.check('later edit: the untouched key (series) is restored', same(val(A, 's|ser1'), before.s));
T.check('later edit: the toast reports the kept meeting', r.ok && r.notice === '1 meeting kept — changed again since', r.notice);

// 5 the other device receives the history and writes nothing from it
const bAssign = B.disk.get('event-intents.json'), bIntents = B.disk.get('intents.json');
B.S.cloud.resetWrites();
copyOps(A, B);
B.S.getIntentState();
T.check('other device: history arriving changes neither LWW file (state travels only through them)',
  B.disk.get('event-intents.json') === bAssign && B.disk.get('intents.json') === bIntents);
T.check('other device: its timeline lists A\'s entries', B.S.getIntentHistory().entries.some((e) => e.id.startsWith('dev-aaaa:')));

// 6 refusals
tick();
r = A.S.applyIntentGroup([fork('x1', 'studio', 'X')], [{ key: 'e|e1', from: 'home', to: 'x1' }]);
T.check('refused: carry whose `from` is not the fork’s parent', !r.ok);
r = A.S.applyIntentGroup([fork('x2', 'studio', 'X')], [{ key: 'e|e4', from: 'studio', to: 'x2' }]);
T.check('refused: a meeting no longer filed under the parent (nothing written)', !r.ok && same(val(A, 'e|e4'), { ids: ['home'] }));
r = A.S.applyIntentGroup([fork('x3', 'studio', 'X')], [{ key: 'i|work|name', from: 'studio', to: 'x3' }]);
T.check('refused: a non-assignment key', !r.ok);
T.check('shape: isIntentOpBody accepts a draft op, rejects nested groups and undo',
  O.isIntentOpBody(fork('z', 'studio', 'Z')) && !O.isIntentOpBody({ kind: 'group', ops: [] }) && !O.isIntentOpBody({ kind: 'undo', target: 'x' }));

T.done();
