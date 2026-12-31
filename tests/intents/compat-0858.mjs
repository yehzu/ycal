// Mixed fleet with the ACTUAL 0.8.58 code. `git show 05eb86f:…` extracts
// 0.8.58's src/shared/intents.ts and src/main/intentsStore.ts into a temp
// dir; both stores are bundled against the same in-memory cloudStore stub.
//
//   A. a 0.8.58 Mac reads, merges and writes an intents.json the new version
//      wrote (merges = mergedInto keys, deeper trees, Apply results): the
//      mergedInto entries survive its writes, and the new version reads the
//      old Mac's edits correctly (alias still in force);
//   B. write-path parity: one command sequence through 0.8.58 and through
//      the new store, same clock → intents.json / event-intents.json
//      byte-identical, except the depth-limit case (refused by 0.8.58 only).
//
// Needs the 05eb86f commit in the local history (full clone).
//
//   part of: npm run test:intents
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ROOT, checker, loadShared, loadStore } from './store-harness.mjs';

const BASE = '05eb86f';
const OLD = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-0858-'));
for (const f of ['src/shared/intents.ts', 'src/main/intentsStore.ts']) {
  fs.mkdirSync(path.join(OLD, path.dirname(f)), { recursive: true });
  fs.writeFileSync(path.join(OLD, f), execFileSync('git', ['show', `${BASE}:${f}`], { cwd: ROOT }));
}
const oldStore = (name) => loadStore(name, { entry: path.join(OLD, 'src/main/intentsStore.ts'), shared: path.join(OLD, 'src/shared') });

const I = await loadShared('src/shared/intents.ts');
const O = await loadShared('src/shared/intentOps.ts');
const T = checker();
let clock = 1_950_000_000_000;
Date.now = () => clock;

T.check('0.8.58 sources extracted (depth limit present there, not here)',
  fs.readFileSync(path.join(OLD, 'src/shared/intents.ts'), 'utf8').includes('INTENT_MAX_DEPTH = 3')
  && !fs.readFileSync(path.join(ROOT, 'src/shared/intents.ts'), 'utf8').includes('INTENT_MAX_DEPTH'));

// ── A. mixed fleet ──
{
  const N = await loadStore('mac-new00001');
  const Old = await oldStore('mac-old00001');
  T.check('the 0.8.58 bundle is the old code (no history API)', typeof Old.applyIntentGroup === 'undefined' && typeof Old.runIntentCommand === 'function');
  const sync = (from, to, file) => { const b = from.cloud.disk.get(file); to.cloud.disk.set(file, b); to.ingestRemoteIntents(file, b); };
  clock += 1000; N.runIntentCommand({ type: 'create', id: 'work', name: 'Work', parent: null });
  clock += 1000; N.runIntentCommand({ type: 'create', id: 'tool', name: 'Tooling', parent: 'work' });
  clock += 1000; N.runIntentCommand({ type: 'create', id: 'studio', name: 'Studio', parent: 'work' });
  clock += 1000; N.runIntentCommand({ type: 'create', id: 'kid', name: 'Kid', parent: 'tool' });
  clock += 1000; N.runIntentCommand({ type: 'assign', eventId: 'e1', ids: ['tool'] });
  clock += 1000; N.runIntentCommand({ type: 'assign', eventId: 'r_1', seriesId: 'R', ids: ['tool'] });
  clock += 1000; const g = N.applyIntentGroup([{ kind: 'merge', node: 'tool', into: 'studio' }, { kind: 'fork', node: 'deep', name: 'Deep', parent: 'kid', color: '#4a6fa5', order: 1, createdAt: clock }]);
  T.check('new: merge + 4th-level fork applied', g.ok, g.error);
  sync(N, Old, 'intents.json'); sync(N, Old, 'event-intents.json');
  const oldState = Old.getIntentState();
  T.check('0.8.58 read: keeps the mergedInto key in its merged copy', oldState.intents.entries['i|tool|mergedInto']?.v === 'studio');
  T.check('0.8.58 read: shows the tree (merged source archived, child under target, deep node under kid)',
    (() => { const t = Object.fromEntries(I.intentsFromFile(oldState.intents).map((i) => [i.id, i])); return t.tool.archived && t.kid.parent === 'studio' && t.deep.parent === 'kid'; })());
  clock += 1000; const r1 = Old.runIntentCommand({ type: 'rename', id: 'studio', name: 'Studio (old Mac)' });
  clock += 1000; const r2 = Old.runIntentCommand({ type: 'assign', eventId: 'e2', ids: ['studio'] });
  clock += 1000; const r3 = Old.runIntentCommand({ type: 'move', id: 'kid', parent: 'work' });
  T.check('0.8.58 writes go through', r1.ok && r2.ok && r3.ok);
  const oldDisk = JSON.parse(Old.cloud.disk.get('intents.json'));
  T.check('0.8.58 write: mergedInto entry survives on disk, clock unchanged', oldDisk.entries['i|tool|mergedInto']?.v === 'studio'
    && oldDisk.entries['i|tool|mergedInto'].c === JSON.parse(N.cloud.disk.get('intents.json')).entries['i|tool|mergedInto'].c);
  T.check('0.8.58 known gap: it ignores the alias (e1 still resolves to the merged source there)', I.resolveAssignment(Old.getIntentState().assign, 'e1').ids[0] === 'tool');
  sync(Old, N, 'intents.json'); sync(Old, N, 'event-intents.json');
  const st = N.getIntentState();
  const t = Object.fromEntries(I.intentsFromFile(st.intents).map((i) => [i.id, i]));
  T.check('new reads the old Mac\'s edits: rename, move, assignment', t.studio.name === 'Studio (old Mac)' && t.kid.parent === 'work' && I.resolveAssignment(st.assign, 'e2', null, st.alias).ids[0] === 'studio');
  T.check('new: alias still in force after the round trip (e1 + series under the target)',
    I.resolveAssignment(st.assign, 'e1', null, st.alias).ids[0] === 'studio' && I.resolveAssignment(st.assign, 'r_9', 'R', st.alias).ids[0] === 'studio');
  T.check('new: event-intents.json was never rewritten for the merge', JSON.parse(N.cloud.disk.get('event-intents.json')).entries['e|e1'].v.ids[0] === 'tool');
  clock += 1000; const u = N.undoIntentOp(g.id);
  T.check('new: undo of the merge after old-Mac edits keeps the edited key (kid moved by old Mac) and says so',
    u.ok && !O.aliasFromLww(u.state.intents).tool && JSON.parse(N.cloud.disk.get('intents.json')).entries['i|kid|parent'].v === 'work' && /kept/.test(u.notice ?? ''), u);
  sync(N, Old, 'intents.json');
  T.check('0.8.58 accepts the unmerge (mergedInto tombstone) without losing anything', Old.getIntentState().intents.entries['i|tool|mergedInto'].v === undefined
    && I.intentsFromFile(Old.getIntentState().intents).find((i) => i.id === 'studio').name === 'Studio (old Mac)');
}

// ── B. write-path parity ──
{
  const SEQ = [
    { type: 'create', id: 'a', name: 'A', parent: null },
    { type: 'create', id: 'b', name: 'B', parent: 'a', color: '#3f7f9e' },
    { type: 'create', id: 'c', name: 'C', parent: 'b' },
    { type: 'create', id: 'd', name: 'Too deep for 0.8.58', parent: 'c' },        // depth case
    { type: 'rename', id: 'b', name: '  B   renamed ' },
    { type: 'move', id: 'c', parent: 'a' },
    { type: 'color', id: 'a', color: '#9a4f6a' },
    { type: 'archive', id: 'b', archived: true },
    { type: 'archive', id: 'b', archived: false },
    { type: 'reorder', id: 'c', order: 5 },
    { type: 'create', id: 'x', name: 'Bad __TRANSCRIPT__', parent: null },
    { type: 'move', id: 'a', parent: 'c' },
    { type: 'assign', eventId: 'e1', ids: ['a', 'b'] },
    { type: 'assign', eventId: 'r_1', seriesId: 'R', ids: ['c'] },
    { type: 'assign', eventId: 'r_2', seriesId: 'R', ids: ['a'] },
    { type: 'none', eventId: 'e2' },
    { type: 'clear', eventId: 'e1' },
    { type: 'backfill', from: 1234 },
    { type: 'backfill', from: 9999 },
    { type: 'assign', eventId: 'e3', ids: ['nope'] },
  ];
  const run = async (load, name) => {
    const S = await load(name);
    clock = 1_960_000_000_000;
    const res = SEQ.map((cmd) => { clock += 1000; const r = S.runIntentCommand(cmd); return r.ok ? 'ok' : r.error; });
    return { res, intents: S.cloud.disk.get('intents.json'), assign: S.cloud.disk.get('event-intents.json') };
  };
  const a = await run(oldStore, 'mac-par00001');
  const b = await run((n) => loadStore(n), 'mac-par00002');
  const diffs = a.res.map((r, k) => (r === b.res[k] ? null : [k, SEQ[k].type, r, b.res[k]])).filter(Boolean);
  T.check('parity: same results except the depth case (0.8.58 refuses the 4th level)', diffs.length === 1 && diffs[0][0] === 3 && /3 levels/.test(diffs[0][2]) && diffs[0][3] === 'ok', diffs);
  const strip = (body) => { const f = JSON.parse(body); for (const k of Object.keys(f.entries)) if (k.startsWith('i|d|')) delete f.entries[k]; return JSON.stringify(f.entries); };
  T.check('parity: intents.json identical apart from the depth-case node', strip(a.intents) === strip(b.intents));
  T.check('parity: event-intents.json byte-identical', a.assign === b.assign);
  T.check('parity: no mergedInto key without a merge', !b.intents.includes('mergedInto'));
}

fs.rmSync(OLD, { recursive: true, force: true });
T.done();
