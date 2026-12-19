// The intent op log (@shared/intentOps) — pure replay, framework-free.
//
//   part of: npm run test:intents
//
// Its way of being wrong is silent: two Macs replaying the same ops into
// different trees, a merge that loses the meetings filed under the source,
// an undo that leaves half a group behind, or a 0.8.58 edit imported twice.
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const load = async (f) => import('data:text/javascript;base64,' + Buffer.from((await esbuild.build({
  entryPoints: [path.join(ROOT, f)], bundle: true, format: 'esm', platform: 'node', write: false,
  alias: { '@shared': path.join(ROOT, 'src/shared') },
})).outputFiles[0].text).toString('base64'));
const O = await load('src/shared/intentOps.ts');
const I = await load('src/shared/intents.ts');

let pass = 0, fail = 0;
const canon = (v) => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
const eq = (name, got, want) => {
  if (canon(got) === canon(want)) { pass++; console.log(`ok       ${name}`); }
  else { fail++; console.error(`FAIL     ${name}\n  want ${canon(want)}\n  got  ${canon(got)}`); }
};

// Helpers: a device that authors ops with HLC stamps.
const device = (name) => {
  let seq = 0;
  return (t, body) => ({ id: `${name}:${++seq}`, t, ...body });
};
const create = (node, name, parent = null, t = 0) => ({ kind: 'create', node, name, parent, color: '#4a6fa5', order: t, createdAt: t });
const tree = (st) => O.replayIntents(st).map((i) => `${i.name}<${i.parent ?? '-'}>${i.archived ? '[A]' : ''}`).sort();
const view = (ops) => { const st = O.replayOps(O.unionOps([ops])); return { tree: tree(st), alias: st.alias, skipped: st.skipped }; };

// ── replay ──
{
  const a = device('A');
  const ops = [
    a(100, create('work', 'Work', null, 100)),
    a(110, create('sdlc', 'SDLC', 'work', 110)),
    a(120, create('agents', 'Agents', 'sdlc', 120)),
    a(130, create('deep', 'Deep', 'agents', 130)),
    a(140, { kind: 'rename', node: 'sdlc', name: 'AI SDLC' }),
    a(150, { kind: 'color', node: 'work', color: '#3f7f9e' }),
    a(160, { kind: 'archive', node: 'deep' }),
    a(170, { kind: 'unarchive', node: 'deep' }),
    a(180, { kind: 'reorder', node: 'agents', order: 5 }),
  ];
  const st = O.replayOps(O.unionOps([ops]));
  eq('replay: create / rename / color / archive+unarchive / reorder; no depth limit (4 levels)', tree(st),
    ['AI SDLC<work>', 'Agents<sdlc>', 'Deep<agents>', 'Work<->']);
  eq('replay: fields land', [st.nodes.get('work').color, st.nodes.get('agents').order], ['#3f7f9e', 5]);
  const bad = [...ops, a(200, { kind: 'move', node: 'work', parent: 'deep' }), a(210, { kind: 'rename', node: 'ghost', name: 'x' }),
    a(220, { kind: 'move', node: 'agents', parent: 'nope' })];
  eq('replay: a move into own descendant, and ops on missing nodes, are skipped and reported',
    view(bad).skipped.map((s) => `${s.id}:${s.reason}`), ['A:10:cycle', 'A:11:missing', 'A:12:parent missing']);
  eq('replay: skipped ops leave the tree as it was', view(bad).tree, tree(st));
  eq('replay up to index: the past tree', tree(O.replayOps(O.unionOps([ops]), 1)), ['SDLC<work>', 'Work<->']);
  eq('replayUntil(T): every op with t ≤ T', tree(O.replayUntil(O.unionOps([ops]), 145)),
    ['AI SDLC<work>', 'Agents<sdlc>', 'Deep<agents>', 'Work<->']);
}

// ── merge + alias ──
{
  const a = device('A');
  const ops = [
    a(100, create('x', 'X', null, 100)),
    a(101, create('y', 'Y', null, 101)),
    a(102, create('z', 'Z', null, 102)),
    a(103, create('xkid', 'X kid', 'x', 103)),
    a(200, { kind: 'merge', node: 'x', into: 'y' }),
    a(300, { kind: 'merge', node: 'y', into: 'z' }),
  ];
  const sorted = O.unionOps([ops]);
  const now = O.replayOps(sorted);
  eq('merge: source archived with its name unchanged, live children moved to the target',
    tree(now), ['X kid<z>', 'X<->[A]', 'Y<->[A]', 'Z<->']);
  eq('merge alias: chain X → Y → Z resolves to Z', [O.resolveAlias(now.alias, 'x'), O.resolveAlias(now.alias, 'y'), O.resolveAlias(now.alias, 'z')], ['z', 'z', 'z']);
  eq('merge alias: past view (before the second merge) maps X → Y only',
    [O.resolveAlias(O.replayUntil(sorted, 250).alias, 'x'), O.resolveAlias(O.replayUntil(sorted, 250).alias, 'y')], ['y', 'y']);
  eq('merge alias: past view before any merge maps nothing', O.replayUntil(sorted, 150).alias, {});
  eq('merge alias: assignment ids go through the alias (deduped)', O.aliasIds(['x', 'y', 'z'], now.alias), ['z']);
  eq('merge alias: resolveAssignment maps through the alias, event-intents untouched',
    I.resolveAssignment(I.applyLwwOps(I.emptyLww(), [{ key: 'e|ev1', value: { ids: ['x'] } }], 1), 'ev1', null, now.alias),
    { state: 'filed', ids: ['z'], via: 'event' });
  const cyc = [...ops, a(400, { kind: 'merge', node: 'z', into: 'x' })];
  eq('merge: merging a target back into its own source is skipped (no alias cycle)',
    view(cyc).skipped.map((s) => s.reason), ['cycle']);
  const cyc2 = [a(1, create('p', 'P')), a(2, create('q', 'Q', 'p')), a(3, { kind: 'merge', node: 'p', into: 'q' })];
  eq('merge: into own descendant is skipped', view(cyc2).skipped.map((s) => s.reason), ['cycle']);
}

// ── undo / redo ──
{
  const a = device('A');
  const base = [a(100, create('w', 'Work', null, 100)), a(101, create('h', 'Home', null, 101))];
  const g = a(200, { kind: 'group', ops: [
    create('n', 'New', 'w', 200), { kind: 'rename', node: 'h', name: 'Life' }, { kind: 'merge', node: 'h', into: 'w' }] });
  const withG = [...base, g];
  eq('group: applies as one step', view(withG).tree, ['Home<->[A]', 'New<w>', 'Work<->'].map((s) => s.replace('Home', 'Life')));
  eq('undo target: the whole group', O.undoTarget(O.unionOps([withG])), g.id);
  const u = a(300, { kind: 'undo', target: g.id });
  eq('undo of a group: every sub-op reverted, alias gone', [view([...withG, u]).tree, view([...withG, u]).alias], [['Home<->', 'Work<->'], {}]);
  eq('redo target: the undo', O.redoTarget(O.unionOps([[...withG, u]])), u.id);
  const r = a(400, { kind: 'undo', target: u.id });
  eq('redo (undo of the undo) brings the group back', view([...withG, u, r]).tree, view(withG).tree);
  eq('nothing to redo after a redo', O.redoTarget(O.unionOps([[...withG, u, r]])), null);
  const later = a(500, { kind: 'rename', node: 'w', name: 'Job' });
  eq('nothing to redo once a new edit follows the undo', O.redoTarget(O.unionOps([[...withG, u, later]])), null);
  eq('undo of a later op (target after the undo) is ignored', view([...base, a(50, { kind: 'undo', target: 'A:1' })]).tree, ['Home<->', 'Work<->']);
}

// ── two devices, concurrent ──
{
  const a = device('aaaaaaaa'), b = device('bbbbbbbb');
  const shared = [a(100, create('p', 'P', null, 100)), a(101, create('q', 'Q', null, 101)), a(102, create('r', 'R', null, 102))];
  // Concurrent moves that together form a cycle, same t on purpose.
  const fileA = [...shared, a(200, { kind: 'move', node: 'p', parent: 'q' }), a(210, { kind: 'rename', node: 'r', name: 'R from A' })];
  const fileB = [b(200, { kind: 'move', node: 'q', parent: 'p' }), b(205, { kind: 'rename', node: 'r', name: 'R from B' }),
    b(220, { kind: 'merge', node: 'r', into: 'p' })];
  const sAB = O.replayOps(O.unionOps([fileA, fileB]));
  const sBA = O.replayOps(O.unionOps([fileB, fileA]));
  eq('concurrent: same tree whatever order the files are read', [tree(sAB), sAB.alias], [tree(sBA), sBA.alias]);
  eq('concurrent moves forming a cycle: the later (by t, device, seq) is skipped on both',
    sAB.skipped.map((s) => s.id), ['bbbbbbbb:1']);
  eq('concurrent: result', tree(sAB), ['P<q>', 'Q<->', 'R from A<->[A]']);
  // Duplicate copies (a Drive copy and an iCloud copy of the same file).
  eq('dedupe: the same op seen twice replays once', O.unionOps([fileA, fileA, fileB]).length, fileA.length + fileB.length);
  // Shuffled delivery inside one list, still the same.
  const shuffled = [...fileB, ...fileA].reverse();
  eq('order inside a list is irrelevant too', tree(O.replayOps(O.unionOps([shuffled]))), tree(sAB));
  eq('compareOps: numeric seq, not string', O.unionOps([[{ id: 'd:10', t: 1, kind: 'undo', target: 'x' }, { id: 'd:9', t: 1, kind: 'undo', target: 'x' }]]).map((o) => o.id), ['d:9', 'd:10']);
}

// ── HLC, ids, parsing ──
{
  eq('nextHlc: past everything seen, never behind now', [O.nextHlc(500, 100), O.nextHlc(50, 100)], [501, 100]);
  eq('parseOpFile: garbage ops dropped, never throws', [O.parseOpFile('{bad')?.ops, O.parseOpFile(JSON.stringify({ ops: [{ id: 'a:1', t: 1, kind: 'rename', node: 'x', name: 'y' }, { kind: 'nope' }, 3] })).ops.length], [undefined, 1]);
  eq('nextSeq: per device', O.nextSeq([{ id: 'd:3', t: 1 }, { id: 'e:9', t: 1 }], 'd'), 4);
}

// ── snapshot + LWW bridge ──
{
  let lww = I.emptyLww();
  for (const [cmd, at] of [
    [{ type: 'create', id: 'work', name: 'Work', parent: null }, 1000],
    [{ type: 'create', id: 'sdlc', name: 'SDLC', parent: 'work' }, 1100],
  ]) lww = I.applyIntentCommand({ intents: lww, assign: I.emptyLww() }, cmd, at).state.intents;
  const s1 = O.snapshotOpFromLww(lww), s2 = O.snapshotOpFromLww(JSON.parse(JSON.stringify(lww)));
  eq('snapshot: content-hash id, so three Macs upgrading make one op', [s1.id === s2.id, O.unionOps([[s1], [s2]]).length], [true, 1]);
  eq('snapshot: nothing for an empty file', O.snapshotOpFromLww(I.emptyLww()), null);
  const st = O.replayOps([s1]);
  eq('snapshot replay = the 0.8.58 tree', O.replayIntents(st).sort((a, b) => (a.id < b.id ? -1 : 1)),
    I.intentsFromFile(lww).sort((a, b) => (a.id < b.id ? -1 : 1)));
  eq('snapshot: LWW equal to the replay → no imports, no write-back', [O.importOpsFromLww(lww, st), O.writeBackLww(lww, st, { seenT: s1.t })], [[], null]);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
