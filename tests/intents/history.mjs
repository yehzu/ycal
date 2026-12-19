// The pure history layer (@shared/intentOps): Apply translation into LWW
// writes (merge = archive + mergedInto + children re-parented), the alias
// the mergedInto keys form, history entries ({key, prev, next}), walking the
// current files back to a past point, the undo / redo stacks, conditional
// revert (keys edited since are kept), the toast text, and the tolerant
// history-file parser.
//
//   part of: npm run test:intents
import { checker, loadShared } from './store-harness.mjs';

const I = await loadShared('src/shared/intents.ts');
const O = await loadShared('src/shared/intentOps.ts');
const T = checker();
const same = (a, b) => I.stableJson(a) === I.stableJson(b);

let st = { intents: I.emptyLww(), assign: I.emptyLww() };
for (const [cmd, at] of [
  [{ type: 'create', id: 'work', name: 'Work', parent: null }, 1000],
  [{ type: 'create', id: 'a', name: 'A', parent: 'work' }, 1100],
  [{ type: 'create', id: 'b', name: 'B', parent: 'work' }, 1200],
  [{ type: 'create', id: 'a1', name: 'A1', parent: 'a' }, 1300],
  [{ type: 'create', id: 'a2', name: 'A2', parent: 'a' }, 1400],
  [{ type: 'archive', id: 'a2', archived: true }, 1500],
  [{ type: 'assign', eventId: 'e1', ids: ['a'] }, 1600],
]) st = I.applyIntentCommand(st, cmd, at).state;
const tree = (f) => Object.fromEntries(I.intentsFromFile(f).map((i) => [i.id, `${i.name}<${i.parent ?? '-'}${i.archived ? ' x' : ''}`]));

// ── translation ──
{
  const r = O.translateGroup(st.intents, [{ kind: 'merge', node: 'a', into: 'b' }], 5000);
  const t = r.ok ? tree(r.intents) : {};
  T.check('merge: source archived, name unchanged', r.ok && t.a === 'A<work x');
  T.check('merge: mergedInto key written (the only new key)', r.ok && r.intents.entries['i|a|mergedInto'].v === 'b');
  T.check('merge: active children re-parented to the target, archived child left', t.a1 === 'A1<b' && t.a2 === 'A2<a x', t);
  T.check('merge: alias from the LWW file', same(O.aliasFromLww(r.intents), { a: 'b' }));
  T.check('merge: event-intents untouched; resolution follows the alias', I.resolveAssignment(st.assign, 'e1', null, O.aliasFromLww(r.intents)).ids[0] === 'b');
  T.check('merge: intentsFromFile (0.8.58 reader) ignores the mergedInto key', I.intentsFromFile(r.intents).length === 5);
  const again = O.translateGroup(r.intents, [{ kind: 'merge', node: 'a', into: 'work' }], 6000);
  T.check('merge refused: already merged', !again.ok);
  T.check('merge refused: into its own descendant', !O.translateGroup(st.intents, [{ kind: 'merge', node: 'a', into: 'a1' }], 6000).ok);
  T.check('merge refused: B → A once A → B (alias cycle)', !O.translateGroup(r.intents, [{ kind: 'merge', node: 'b', into: 'a' }], 6000).ok);
  { const un = O.translateGroup(r.intents, [{ kind: 'unarchive', node: 'a' }], 6000);
    T.check('N2: unarchive of a merged intent unmerges it (archived false, mergedInto cleared)', un.ok && !O.aliasFromLww(un.intents).a && !I.intentsFromFile(un.intents).find((i) => i.id === 'a').archived); }
  const chain = O.translateGroup(r.intents, [{ kind: 'merge', node: 'b', into: 'work' }], 7000);
  T.check('merge chain a → b → work resolves through', chain.ok && I.resolveAssignment(st.assign, 'e1', null, O.aliasFromLww(chain.intents)).ids[0] === 'work');
}
{
  const fork = { kind: 'fork', node: 'f', name: 'Fork', parent: 'a1', color: '#123456', order: 42, createdAt: 777 };
  const r = O.translateGroup(st.intents, [fork, { kind: 'rename', node: 'f', name: 'Forked' }, { kind: 'move', node: 'b', parent: 'a1', order: 3 }, { kind: 'color', node: 'b', color: '#654321' }, { kind: 'reorder', node: 'a1', order: 9 }], 8000);
  const e = r.ok ? r.intents.entries : {};
  T.check('fork: explicit color / order / createdAt kept; later ops in the batch see it', r.ok && e['i|f|color'].v === '#123456' && e['i|f|order'].v === 42 && e['i|f|createdAt'].v === 777 && e['i|f|name'].v === 'Forked');
  T.check('no depth limit: fork at level 4, move with explicit order', I.intentDepth(I.intentsFromFile(r.intents), 'f') === 4 && e['i|b|parent'].v === 'a1' && e['i|b|order'].v === 3);
  T.check('batch refused whole when one op is invalid (nothing returned)', !O.translateGroup(st.intents, [fork, { kind: 'rename', node: 'nope', name: 'x' }], 8000).ok);
  T.check('isIntentOpBody rejects garbage', !O.isIntentOpBody({ kind: 'snapshot', intents: [] }) && !O.isIntentOpBody(null) && O.isIntentOpBody({ kind: 'archive', node: 'a' }));
}

// ── entries, walk-back, undo ──
const g1 = O.translateGroup(st.intents, [{ kind: 'rename', node: 'a', name: 'A!' }], 9000);
const e1 = { id: 'dev:1', t: 9000, kind: 'group', ops: [], changes: O.diffChanges('i', st.intents, g1.intents, O.touchedKeys(st.intents, g1.intents)) };
const g2 = O.translateGroup(g1.intents, [{ kind: 'merge', node: 'a', into: 'b' }], 9100);
const e2 = { id: 'dev:2', t: 9100, kind: 'group', ops: [], changes: O.diffChanges('i', g1.intents, g2.intents, O.touchedKeys(g1.intents, g2.intents)) };
T.check('diffChanges: rename records prev + next', same(e1.changes, [{ f: 'i', key: 'i|a|name', prev: 'A', next: 'A!' }]), e1.changes);
T.check('diffChanges: mergedInto absent before (no prev)', e2.changes.some((c) => c.key === 'i|a|mergedInto' && !('prev' in c) && c.next === 'b'));
{
  const entries = [e1, e2];
  const at = (idx) => tree(O.historyAt(g2.intents, st.assign, entries, idx).intents);
  T.check('historyAt(-1): before both entries', same(at(-1), tree(st.intents)));
  T.check('historyAt(0): after the rename, before the merge', at(0).a === 'A!<work' && at(0).a1 === 'A1<a');
  T.check('historyAt(last) = now', same(at(1), tree(g2.intents)));
  T.check('historyAt: alias of that time', same(O.aliasFromLww(O.historyAt(g2.intents, st.assign, entries, 0).intents), {}));
  // an edit not recorded (older build) stays: walk-back only undoes recorded entries
  const older = I.applyLwwOps(g2.intents, [{ key: 'i|work|name', value: 'Job' }], 9200);
  T.check('historyAt: unrecorded edits are not walked back (best effort)', O.historyAt(older, st.assign, entries, -1).intents.entries['i|work|name'].v === 'Job');
  const wild = { id: 'peer:1', t: 9e15, kind: 'command', changes: [{ f: 'i', key: 'i|b|name', prev: 'B', next: 'B?' }] };
  T.check('historyAt: a wild-clock entry only moves the display, never throws', O.historyAt(g2.intents, st.assign, O.unionEntries([entries, [wild]]), 1).intents.entries['i|b|name'].v === 'B');
}
{
  const s = O.undoStacks([e1, e2, { id: 'dev:3', t: 1, kind: 'undo', target: 'dev:2', changes: [] }, { id: 'peer:9', t: 2, kind: 'group', changes: [] }], 'dev');
  T.check('undoStacks: own entries by seq; undo moves to redo; peers ignored', same(s, { done: ['dev:1'], redo: ['dev:2'] }), s);
  const s2 = O.undoStacks([e1, e2, { id: 'dev:3', t: 1, kind: 'undo', target: 'dev:2', changes: [] }, { id: 'dev:4', t: 3, kind: 'command', changes: [] }], 'dev');
  T.check('undoStacks: a new own edit clears redo', same(s2, { done: ['dev:1', 'dev:4'], redo: [] }));
  T.check('undoneSet: the newest undo/redo decides', same([...O.undoneSet([e2, { id: 'x:1', t: 1, kind: 'undo', target: 'dev:2', changes: [] }])], ['dev:2'])
    && O.undoneSet([e2, { id: 'x:1', t: 1, kind: 'undo', target: 'dev:2', changes: [] }, { id: 'x:2', t: 2, kind: 'redo', target: 'dev:2', changes: [] }]).size === 0);
}
{
  // undo the merge after someone renamed A1 → its parent change still reverts; a later parent edit is kept
  const later = I.applyLwwOps(g2.intents, [{ key: 'i|a1|parent', value: 'work' }], 9300);
  const u = O.revertEntry(later, st.assign, O.revertibleChanges(e2), 'undo', 9400);
  T.check('undo: unmerged (mergedInto removed, A unarchived)', u.intents.entries['i|a|mergedInto'].v === undefined && u.intents.entries['i|a|archived'].v === false);
  T.check('undo: a key edited since is kept (A1 stays under Work) and counted', u.intents.entries['i|a1|parent'].v === 'work' && u.kept.length === 1 && u.kept[0].key === 'i|a1|parent');
  T.check('undo: toast text', O.keptNotice(u.kept) === '1 field kept — changed again since' && O.keptNotice([]) === undefined
    && O.keptNotice([{ f: 'a', key: 'e|1' }, { f: 'a', key: 'e|2' }, { f: 'i', key: 'i|x|name' }]) === '1 field and 2 meetings kept — changed again since');
  const r = O.revertEntry(u.intents, st.assign, O.revertibleChanges(e2), 'redo', 9500);
  T.check('redo: merged again', r.intents.entries['i|a|mergedInto'].v === 'b' && r.kept.length === 1);
  const twice = O.revertEntry(r.intents, st.assign, O.revertibleChanges(e2), 'redo', 9600);
  T.check('redo twice: writes nothing, keeps nothing new', twice.applied.length === 0);
}
{
  const c = O.translateGroup(st.intents, [{ kind: 'create', node: 'n', name: 'N', parent: null, color: '#111111', order: 1, createdAt: 1 }], 9700);
  const e = { id: 'dev:5', t: 9700, kind: 'group', changes: O.diffChanges('i', st.intents, c.intents, O.touchedKeys(st.intents, c.intents)) };
  const u = O.revertEntry(c.intents, st.assign, O.revertibleChanges(e), 'undo', 9800);
  T.check('undo of a create archives it (name kept, no tombstones)', u.intents.entries['i|n|name'].v === 'N' && u.intents.entries['i|n|archived'].v === true);
  const r = O.revertEntry(u.intents, st.assign, O.revertibleChanges(e), 'redo', 9900);
  T.check('redo of that create unarchives it', r.intents.entries['i|n|archived'].v === false && r.kept.length === 0);
}
{
  T.check('parseHistoryFile: garbage / old op-log format / empty → null',
    O.parseHistoryFile('{') === null && O.parseHistoryFile('{"version":1,"ops":[]}') === null && O.parseHistoryFile('') === null);
  const f = O.parseHistoryFile(JSON.stringify({ version: 2, device: 'd', entries: [e1, { id: 'bad' }, { ...e2, changes: 'x' }] }));
  T.check('parseHistoryFile: malformed entries dropped', f.entries.length === 1 && f.entries[0].id === 'dev:1');
  T.check('entryOp: group / command / undo shapes for the timeline',
    O.entryOp(e1).kind === 'group' && O.entryOp({ ...e1, kind: 'command', ops: [{ kind: 'rename', node: 'a', name: 'x' }] }).kind === 'rename'
    && O.entryOp({ id: 'd:9', t: 1, kind: 'undo', target: 'd:1', changes: [] }).kind === 'undo');
}
T.done();
