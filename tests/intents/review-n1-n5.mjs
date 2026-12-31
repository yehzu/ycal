// PR #18 round-3 follow-ups N1–N5, each asserting the failure no longer
// occurs. In-memory cloudStore stub; one module instance per simulated Mac.
// (The real-cloudStore half of N5 — segment names through poll / Drive /
// storage switch — is in review-cloud.mjs; the renderer half of N1 / N4 is
// pinned in ui-tripwires.mjs.)
//
//   part of: npm run test:intents
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { checker, loadShared, loadStore } from './store-harness.mjs';

const I = await loadShared('src/shared/intents.ts');
const O = await loadShared('src/shared/intentOps.ts');
const T = checker();
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-n1n5-'));
let clock = 2_000_000_000_000;
Date.now = () => clock;
console.warn = () => {};
const quietErr = console.error; console.error = (...a) => { if (String(a[0]).startsWith('FAIL')) quietErr(...a); };
const mac = async (name) => {
  const S = await loadStore(name);
  S.configureIntentsStore({ backupDir: path.join(SCRATCH, name), appVersion: 'x' });
  return { S, name, disk: S.cloud.disk, dirs: S.cloud.dirs, cloud: S.cloud };
};
const opsDir = (m) => { if (!m.dirs.has('intent-ops')) m.dirs.set('intent-ops', new Map()); return m.dirs.get('intent-ops'); };
const copyLww = (f, t, file = 'intents.json') => { const b = f.disk.get(file); if (!b) return; t.disk.set(file, b); t.S.ingestRemoteIntents(file, b); };
const seed = (cmds) => { let s = { intents: I.emptyLww(), assign: I.emptyLww() }; for (const [c, at] of cmds) s = I.applyIntentCommand(s, c, at).state; return s; };
const node = (m, id) => I.intentsFromFile(m.S.getIntentState().intents).find((i) => i.id === id);
const base = seed([
  [{ type: 'create', id: 'tool', name: 'Tooling', parent: null }, 1000],
  [{ type: 'create', id: 'studio', name: 'Studio', parent: null }, 1100],
  [{ type: 'assign', eventId: 'eT', ids: ['tool'] }, 1200],
  [{ type: 'assign', eventId: 'eS', ids: ['studio'] }, 1300],
]);
const put = (m, s) => { m.disk.set('intents.json', JSON.stringify(s.intents)); m.disk.set('event-intents.json', JSON.stringify(s.assign)); m.S.getIntentState(); };
const filed = (st, e) => { const a = I.resolveAssignment(st.assign, e, null, st.alias); return a.state === 'filed' ? a.ids.join() : a.state; };

// ── N1: concurrent opposite merges form an alias cycle ────────────────────
{
  T.check('N1 resolveAlias: ids on a cycle resolve to themselves', I.resolveAlias({ a: 'b', b: 'a' }, 'a') === 'a' && I.resolveAlias({ a: 'b', b: 'a' }, 'b') === 'b');
  T.check('N1 resolveAlias: a chain into a cycle stops at the cycle entry', I.resolveAlias({ c: 'a', a: 'b', b: 'a' }, 'c') === 'a');
  T.check('N1 resolveAlias: plain chains still follow through', I.resolveAlias({ a: 'b', b: 'w' }, 'a') === 'w');
  T.check('N1 aliasCycleIds lists only cycle members', I.aliasCycleIds({ c: 'a', a: 'b', b: 'a', x: 'y' }).join() === 'a,b');

  const A = await mac('mac-n1aaaaaa'), B = await mac('mac-n1bbbbbb');
  put(A, base); put(B, base);
  clock += 1000; const ra = A.S.applyIntentGroup([{ kind: 'merge', node: 'tool', into: 'studio' }]);
  clock += 1;    const rb = B.S.applyIntentGroup([{ kind: 'merge', node: 'studio', into: 'tool' }]);
  copyLww(A, B); copyLww(B, A);
  const st = A.S.getIntentState();
  T.check('N1 both merges accepted locally, then synced into a cycle', ra.ok && rb.ok && st.alias.tool === 'studio' && st.alias.studio === 'tool');
  T.check('N1 cycle → assignments NOT swapped (each meeting stays with its own intent)', filed(st, 'eT') === 'tool' && filed(st, 'eS') === 'studio', [filed(st, 'eT'), filed(st, 'eS')]);
  const ops = O.cycleResolveBodies(st.intents);
  T.check('N1 Resolve = one unarchive per cycle node', ops.length === 2 && ops.every((o) => o.kind === 'unarchive'));
  const before = A.S.getIntentHistory().entries.length;
  clock += 1000; const r = A.S.applyIntentGroup(ops);
  const after = A.S.getIntentState();
  T.check('N1 Resolve clears mergedInto and unarchives both', r.ok && !after.alias.tool && !after.alias.studio && !node(A, 'tool').archived && !node(A, 'studio').archived);
  const h = A.S.getIntentHistory().entries;
  T.check('N1 Resolve is recorded as ONE history group', h.length === before + 1 && h.at(-1).kind === 'group' && r.id === h.at(-1).id);
  T.check('N1 after Resolve nothing is on a cycle any more', I.aliasCycleIds(after.alias).length === 0 && O.cycleResolveBodies(after.intents).length === 0);
}

// ── N2: unarchive = unmerge, Settings and canvas alike ────────────────────
{
  const M = await mac('mac-n2aaaaaa');
  put(M, base);
  clock += 1000; M.S.applyIntentGroup([{ kind: 'merge', node: 'tool', into: 'studio' }]);
  T.check('N2 merged: tool\'s meeting counts under studio', filed(M.S.getIntentState(), 'eT') === 'studio');
  clock += 1000; const s = M.S.runIntentCommand({ type: 'archive', id: 'tool', archived: false }); // Settings → Unarchive
  const st = M.S.getIntentState();
  T.check('N2 Settings unarchive clears mergedInto: visible AND counts its own meetings', s.ok && !node(M, 'tool').archived && !st.alias.tool && filed(st, 'eT') === 'tool');
  T.check('N2 Settings unarchive recorded with the mergedInto key', M.S.getIntentHistory().entries.at(-1).changes.some((c) => c.key === 'i|tool|mergedInto' && c.prev === 'studio' && !('next' in c)));

  const N = await mac('mac-n2bbbbbb');
  put(N, base);
  clock += 1000; N.S.applyIntentGroup([{ kind: 'merge', node: 'tool', into: 'studio' }]);
  clock += 1000; const c = N.S.applyIntentGroup([{ kind: 'unarchive', node: 'tool' }]); // canvas → Unarchive
  const nst = N.S.getIntentState();
  T.check('N2 canvas unarchive behaves the same', c.ok && !node(N, 'tool').archived && !nst.alias.tool && filed(nst, 'eT') === 'tool');
  const keysOf = (m) => m.S.getIntentHistory().entries.at(-1).changes.map((x) => x.key).sort().join();
  T.check('N2 same keys written by Settings and canvas', keysOf(M) === keysOf(N), [keysOf(M), keysOf(N)]);
  const p = O.stateFromLww(N.S.getIntentState().intents);
  const pm = O.stateFromLww(seed([[{ type: 'create', id: 'a', name: 'A', parent: null }, 1], [{ type: 'create', id: 'b', name: 'B', parent: null }, 2]]).intents);
  O.applyBodies(pm, [{ kind: 'merge', node: 'a', into: 'b' }, { kind: 'unarchive', node: 'a' }], 5);
  T.check('N2 canvas preview (applyBodies) unmerges too', !pm.alias.a && pm.nodes.get('a').mergedInto === null && !pm.nodes.get('a').archived && p.nodes.size === 2);
}

// ── N3: undoing a create also hides children another Mac added ────────────
{
  const A = await mac('mac-n3aaaaaa'), B = await mac('mac-n3bbbbbb');
  put(A, base); put(B, base);
  clock += 1000;
  const g = A.S.applyIntentGroup([{ kind: 'create', node: 'proj', name: 'Project', parent: null, color: '#336699', order: clock, createdAt: clock }]);
  copyLww(A, B);
  clock += 1000; B.S.runIntentCommand({ type: 'create', id: 'k1', name: 'Kid 1', parent: 'proj' });
  clock += 1000; B.S.runIntentCommand({ type: 'create', id: 'k2', name: 'Kid 2', parent: 'k1' });
  clock += 1000; B.S.runIntentCommand({ type: 'create', id: 'k3', name: 'Kid 3', parent: 'proj' });
  clock += 1000; B.S.runIntentCommand({ type: 'archive', id: 'k3', archived: true });
  copyLww(B, A);
  clock += 1000; const u = A.S.undoIntentOp(g.id);
  T.check('N3 undo of the create archives it', u.ok && node(A, 'proj').archived);
  T.check('N3 toast counts the active children archived with it (k1, k2; not the already-archived k3)', u.notice === '2 more child intents archived with it', u.notice);
  T.check('N3 singular wording', O.hiddenChildrenNotice(1) === '1 more child intent archived with it' && O.hiddenChildrenNotice(0) === undefined);
  // no children → no notice
  const C = await mac('mac-n3cccccc'); put(C, base);
  clock += 1000; const g2 = C.S.applyIntentGroup([{ kind: 'create', node: 'solo', name: 'Solo', parent: null, color: '#336699', order: clock, createdAt: clock }]);
  clock += 1000; const u2 = C.S.undoIntentOp(g2.id);
  T.check('N3 no foreign children → no notice', u2.ok && u2.notice === undefined, u2.notice);
}

// ── N4: the history record for an Apply fails ─────────────────────────────
{
  const M = await mac('mac-n4aaaaaa'); put(M, base);
  const before = M.S.getIntentHistory().entries.length;
  M.S.__failNextHistoryWriteForTests();
  clock += 1000; const r = M.S.applyIntentGroup([{ kind: 'rename', node: 'tool', name: 'Tools' }]);
  T.check('N4 the Apply still lands', r.ok && node(M, 'tool').name === 'Tools');
  T.check('N4 the result says the step is unrecorded (no id)', r.ok && r.unrecorded === true && !r.id, r);
  T.check('N4 no history entry was added', M.S.getIntentHistory().entries.length === before);
  clock += 1000; const r2 = M.S.applyIntentGroup([{ kind: 'rename', node: 'tool', name: 'Tools 2' }]);
  T.check('N4 the next Apply records normally', r2.ok && !r2.unrecorded && !!r2.id);
  const map = fs.readFileSync(path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../src/renderer/src/components/intentsMap.ts'), 'utf8');
  T.check('N4 UI: toast text "Applied, but this step can’t be undone"', map.includes("UNRECORDED_MSG = 'Applied, but this step can’t be undone'") && /r\.unrecorded \? UNRECORDED_MSG : okMsg/.test(map));
  T.check('N4 UI: an unrecorded Apply settles at once (no waiting for the history to grow)', /if \(ok && unrecorded\) \{ APPLYING = -1; settleApply\(\); return; \}/.test(map));
}

// ── N5: own history file read as missing must never be overwritten ────────
{
  const M = await mac('mac-n5aaaaaa'); put(M, base);
  for (let k = 0; k < 4; k++) { clock += 1000; M.S.runIntentCommand({ type: 'rename', id: 'tool', name: `T${k}` }); }
  const own = `${M.name}.json`;
  const full = opsDir(M).get(own);
  const oldIds = O.parseHistoryFile(full).entries.map((e) => e.id);
  T.check('N5 setup: 4 entries in the own base file', oldIds.length === 4);
  // A new launch on a Mac where iCloud hasn't listed the own file yet.
  M.S.__resetIntentsStoreForTests();
  opsDir(M).delete(own);
  clock += 1000; const r = M.S.runIntentCommand({ type: 'rename', id: 'tool', name: 'T-new' });
  T.check('N5 the command succeeds', r.ok);
  T.check('N5 the missing own file is NOT recreated with a shorter body', !opsDir(M).has(own));
  const segs = [...opsDir(M).keys()].filter((n) => n !== own && n.startsWith(`${M.name}.`));
  T.check('N5 the new entry went to a new segment <id>.<n>.json', segs.length === 1 && /\.\d+\.json$/.test(segs[0]), segs);
  // ...then iCloud lists the real file.
  opsDir(M).set(own, full);
  M.S.ingestRemoteIntentOps();
  const ids = M.S.getIntentHistory().entries.map((e) => e.id);
  T.check('N5 file appears again: nothing lost (old 4 + new 1, readers union segments)', oldIds.every((id) => ids.includes(id)) && ids.length === 5, ids);
  T.check('N5 the reappeared base file is untouched', opsDir(M).get(own) === full);
  clock += 1000; M.S.runIntentCommand({ type: 'rename', id: 'tool', name: 'T-later' });
  T.check('N5 later entries keep going to the segment; base still untouched', opsDir(M).get(own) === full && O.parseHistoryFile(opsDir(M).get(segs[0])).entries.length >= 2);
  const seqs = M.S.getIntentHistory().entries.map((e) => O.parseEntryId(e.id).seq);
  T.check('N5 ids stay unique across segments', new Set(seqs).size === seqs.length);
  // Cold start again: the newest readable segment is picked up, no new segment minted.
  M.S.__resetIntentsStoreForTests();
  clock += 1000; M.S.runIntentCommand({ type: 'rename', id: 'tool', name: 'T-cold' });
  T.check('N5 cold start appends to the existing segment (no segment per launch)', [...opsDir(M).keys()].filter((n) => n.startsWith(`${M.name}.`) && n !== own).length === 1);
  T.check('N5 undo still works on an entry living in a segment', M.S.undoIntentOp().ok && node(M, 'tool').name === 'T-later');
  // A genuinely new device still writes the plain <id>.json.
  const F = await mac('mac-n5ffffff'); put(F, base);
  clock += 1000; F.S.runIntentCommand({ type: 'rename', id: 'studio', name: 'S' });
  T.check('N5 a fresh device writes <id>.json (no segment)', [...opsDir(F).keys()].join() === `${F.name}.json`);
}

console.error = quietErr;
fs.rmSync(SCRATCH, { recursive: true, force: true });
T.done();
