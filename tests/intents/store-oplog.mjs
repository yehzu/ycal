// src/main/intentsStore.ts on the op log, against the stubbed cloudStore
// (store-harness.mjs), with several simulated Macs in one process.
// Covers the first upgrade (backup once, one content-hashed snapshot for
// three Macs, zero-intent users untouched), Settings-style commands (one op
// each, same visible state as the 0.8.58 path), the LWW write-back that
// keeps 0.8.58 peers working (merged intent = archived, name unchanged),
// and the import rule (new-version write-backs never import; an old-build
// edit imports exactly once).
//
//   part of: npm run test:intents
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { checker, loadShared, loadStore } from './store-harness.mjs';

const I = await loadShared('src/shared/intents.ts');
const O = await loadShared('src/shared/intentOps.ts');
const T = checker();
const SCRATCH = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'ycal-intents-store-'));

let clock = 1_800_000_000_000;
const realNow = Date.now;
Date.now = () => clock;

const mac = async (name) => {
  const S = await loadStore(name);
  const dir = path.join(SCRATCH, name);
  S.configureIntentsStore({ backupDir: dir, appVersion: '0.8.58' });
  return { S, name, dir, disk: S.cloud.disk, dirs: S.cloud.dirs };
};
const opsDir = (m) => m.dirs.get('intent-ops') ?? new Map();
const ownOps = (m) => O.parseOpFile(opsDir(m).get(`${m.name}.json`))?.ops ?? [];
const unionOf = (...ms) => O.unionOps(ms.flatMap((m) => [...opsDir(m).values()].map((b) => O.parseOpFile(b)?.ops ?? [])));
// iCloud-style copy of peer files: op files (peer's own), and/or a LWW file.
const copyOps = (from, to) => {
  for (const [n, b] of opsDir(from)) if (n !== `${to.name}.json`) {
    if (!to.dirs.has('intent-ops')) to.dirs.set('intent-ops', new Map());
    to.dirs.get('intent-ops').set(n, b);
  }
  to.S.ingestRemoteIntentOps();
};
const copyLww = (from, to, file = 'intents.json') => {
  const body = from.disk.get(file);
  to.disk.set(file, body);
  to.S.ingestRemoteIntents(file, body);
};
const visible = (lww) => I.intentsFromFile(lww).map(({ id, name, parent, color, archived, order, createdAt }) =>
  ({ id, name, parent, color, archived, order, createdAt }));

// A 0.8.58 intents.json + event-intents.json.
let legacy = { intents: I.emptyLww(), assign: I.emptyLww() };
for (const [cmd, at] of [
  [{ type: 'create', id: 'work', name: 'Work', parent: null }, 1000],
  [{ type: 'create', id: 'sdlc', name: 'SDLC', parent: 'work' }, 1100],
  [{ type: 'create', id: 'home', name: 'Home', parent: null }, 1200],
  [{ type: 'assign', eventId: 'ev1', ids: ['sdlc'] }, 1300],
]) legacy = I.applyIntentCommand(legacy, cmd, at).state;
const legacyBodies = { intents: JSON.stringify(legacy.intents, null, 2), assign: JSON.stringify(legacy.assign, null, 2) };
const seedLegacy = (m) => { m.disk.set('intents.json', legacyBodies.intents); m.disk.set('event-intents.json', legacyBodies.assign); };

// ── first upgrade ──
const A = await mac('mac-aaaaaaaa'), B = await mac('mac-bbbbbbbb'), C = await mac('mac-cccccccc');
{
  for (const m of [A, B, C]) seedLegacy(m);
  const st = A.S.getIntentState();
  const bk = (f) => path.join(A.dir, f);
  T.check('upgrade: both files backed up to userData with the version in the name',
    fs.readFileSync(bk('intents.backup-0.8.58.json'), 'utf8') === JSON.stringify(legacy.intents, null, 2)
    && fs.readFileSync(bk('event-intents.backup-0.8.58.json'), 'utf8') === JSON.stringify(legacy.assign, null, 2));
  T.check('upgrade: one snapshot op in this Mac\'s own file', ownOps(A).length === 1 && ownOps(A)[0].kind === 'snapshot', ownOps(A).map((o) => o.kind));
  T.check('upgrade: intents.json untouched (replay equals it, nothing to write back)', A.disk.get('intents.json') === legacyBodies.intents);
  T.check('upgrade: event-intents.json untouched', A.disk.get('event-intents.json') === legacyBodies.assign);
  T.check('upgrade: visible tree identical to 0.8.58', JSON.stringify(visible(st.intents)) === JSON.stringify(visible(legacy.intents)));
  // Only once: a later change to the live file must not refresh the backup.
  A.S.runIntentCommand({ type: 'rename', id: 'home', name: 'Life' });
  A.S.configureIntentsStore({ backupDir: A.dir, appVersion: '0.8.59' });
  A.S.getIntentState();
  T.check('upgrade: backup happens once (no second backup, first one unchanged)',
    fs.readdirSync(A.dir).sort().join(',') === 'event-intents.backup-0.8.58.json,intents.backup-0.8.58.json'
    && fs.readFileSync(bk('intents.backup-0.8.58.json'), 'utf8') === JSON.stringify(legacy.intents, null, 2));
  // B and C upgrade independently from the same file, before any sync.
  B.S.getIntentState(); C.S.getIntentState();
  const snaps = unionOf(A, B, C).filter((o) => o.kind === 'snapshot');
  T.check('upgrade: three Macs upgrading independently → one snapshot op after the union', snaps.length === 1, snaps.length);
}

// ── zero intents: nothing created ──
{
  const Z = await mac('mac-zzzzzzzz');
  Z.S.getIntentState(); Z.S.peekIntentState(); Z.S.getIntentHistory();
  T.check('zero intents: no intents.json, no op dir, no backup', Z.disk.size === 0 && opsDir(Z).size === 0 && !fs.existsSync(Z.dir));
}

// ── Settings-style commands: one op each, same visible state as 0.8.58 ──
{
  const M = await mac('mac-dddddddd');
  let old = { intents: I.emptyLww(), assign: I.emptyLww() };
  const cmds = [
    { type: 'create', id: 'w', name: 'Work', parent: null },
    { type: 'create', id: 's', name: 'SDLC', parent: 'w' },
    { type: 'create', id: 'h', name: 'Home', parent: null, color: '#5f8a55' },
    { type: 'rename', id: 's', name: 'AI SDLC' },
    { type: 'move', id: 's', parent: 'h' },
    { type: 'color', id: 'w', color: '#9a4f6a' },
    { type: 'archive', id: 'h', archived: true },
    { type: 'archive', id: 'h', archived: false },
    { type: 'reorder', id: 'w', order: 7 },
    { type: 'create', id: 'd4', name: 'Deep', parent: 's' },
    { type: 'create', id: 'd5', name: 'Deeper', parent: 'd4' },
  ];
  let allOne = true, allSame = true;
  for (const cmd of cmds) {
    clock += 1000;
    const before = ownOps(M).length;
    const r = M.S.runIntentCommand(cmd);
    old = I.applyIntentCommand(old, cmd, clock).state;
    const added = ownOps(M).length - before;
    if (!r.ok || added !== 1) { allOne = false; console.error('  ', cmd, r, added); }
    if (JSON.stringify(visible(r.state.intents)) !== JSON.stringify(visible(old.intents))) {
      allSame = false; console.error('  ', cmd.type, visible(r.state.intents), visible(old.intents));
    }
  }
  T.check('settings commands: one op each (create/rename/move/color/archive/unarchive/reorder)', allOne);
  T.check('settings commands: same visible state as the 0.8.58 path, incl. 5 levels', allSame);
  T.check('settings commands: intents.json on disk holds that state for 0.8.58 peers',
    JSON.stringify(visible(JSON.parse(M.disk.get('intents.json')))) === JSON.stringify(visible(old.intents)));
  clock += 1000;
  const n = ownOps(M).length;
  const r = M.S.runIntentCommand({ type: 'assign', eventId: 'e1', seriesId: 'R', ids: ['w'] });
  old = I.applyIntentCommand(old, { type: 'assign', eventId: 'e1', seriesId: 'R', ids: ['w'] }, clock).state;
  T.check('assign: no op, event-intents.json written as before (incl. first-confirmation series rule)',
    r.ok && ownOps(M).length === n && I.lwwSignature(JSON.parse(M.disk.get('event-intents.json'))) === I.lwwSignature(old.assign));
  T.check('refused commands stay refused (move under own descendant)', M.S.runIntentCommand({ type: 'move', id: 's', parent: 'd5' }).ok === false);

  // Group / merge / undo / redo / history.
  clock += 1000;
  const g = M.S.applyIntentGroup([
    { kind: 'create', node: 'x', name: 'Tooling', parent: null, color: '#8a6d4f', order: clock, createdAt: clock },
    { kind: 'merge', node: 'x', into: 'w' },
  ]);
  const disk = JSON.parse(M.disk.get('intents.json'));
  T.check('group: one op for the whole batch', g.ok && ownOps(M).at(-1).kind === 'group');
  T.check('merge write-back: merged intent archived ONLY, name unchanged',
    disk.entries['i|x|name'].v === 'Tooling' && disk.entries['i|x|archived'].v === true, disk.entries['i|x|name']);
  T.check('merge: alias in the state', g.ok && g.state.alias.x === 'w');
  const bad = M.S.applyIntentGroup([{ kind: 'move', node: 'w', parent: 'ghost' }]);
  T.check('group with a part that would be skipped is refused whole', bad.ok === false && ownOps(M).at(-1).kind === 'group');
  clock += 1000;
  const u = M.S.undoIntentOp();
  T.check('undo: reverts the whole group', u.ok && !I.intentsFromFile(u.state.intents).some((i) => i.id === 'x') && !u.state.alias?.x);
  clock += 1000;
  const rd = M.S.redoIntentOp();
  T.check('redo: brings it back', rd.ok && rd.state.alias?.x === 'w' && I.intentsFromFile(rd.state.intents).some((i) => i.id === 'x'));
  const h = M.S.getIntentHistory();
  const gi = h.ops.findIndex((o) => o.kind === 'group');
  const past = M.S.getIntentHistory(gi - 1);
  T.check('history: op list + replay at an index (before the group: no Tooling, no alias)',
    h.ops.length === ownOps(M).length && !past.intents.some((i) => i.id === 'x') && Object.keys(past.alias).length === 0 && h.alias.x === 'w');
  T.check('history never writes', (() => { const b = M.disk.get('intents.json'); M.S.getIntentHistory(0); return M.disk.get('intents.json') === b; })());
  // Own op file unreadable → refuse rather than overwrite it.
  const own = opsDir(M).get(`${M.name}.json`);
  opsDir(M).set(`${M.name}.json`, '');
  T.check('own op file unreadable (iCloud placeholder) → command refused, file untouched',
    M.S.runIntentCommand({ type: 'rename', id: 'w', name: 'Nope' }).ok === false && opsDir(M).get(`${M.name}.json`) === '');
  opsDir(M).set(`${M.name}.json`, own);
}

// ── import rule ──
{
  const P = await mac('mac-pppppppp'), Q = await mac('mac-qqqqqqqq');
  seedLegacy(P); P.S.getIntentState();
  copyLww(P, Q); copyOps(P, Q);
  // Two new-version Macs edit and write back to each other repeatedly,
  // delivering intents.json BEFORE the op files half the time (iCloud
  // gives no ordering between files).
  for (let k = 0; k < 6; k++) {
    clock += 1000;
    const [from, to] = k % 2 ? [Q, P] : [P, Q];
    from.S.runIntentCommand({ type: 'rename', id: 'work', name: `Work ${k}` });
    from.S.runIntentCommand({ type: 'move', id: 'home', parent: k % 2 ? 'work' : null });
    if (k % 3 === 0) { copyLww(from, to); copyOps(from, to); } else { copyOps(from, to); copyLww(from, to); }
    copyLww(to, from); copyOps(to, from);
  }
  const imports = unionOf(P, Q).filter((o) => o.kind === 'import');
  T.check('import rule: two new-version Macs writing back to each other → zero import ops', imports.length === 0, imports);
  const sp = visible(P.S.getIntentState().intents), sq = visible(Q.S.getIntentState().intents);
  T.check('import rule: both Macs converge', JSON.stringify(sp) === JSON.stringify(sq) && sp.find((i) => i.id === 'work').name === 'Work 5');

  // A 0.8.58 Mac renames through the LWW file (no marker, its own clock).
  clock += 1000;
  const oldBuild = I.applyIntentCommand({ intents: JSON.parse(P.disk.get('intents.json')), assign: I.emptyLww() },
    { type: 'rename', id: 'sdlc', name: 'Renamed on 0.8.58' }, clock).state.intents;
  const body = JSON.stringify(oldBuild);
  P.disk.set('intents.json', body); P.S.ingestRemoteIntents('intents.json', body);
  Q.disk.set('intents.json', body); Q.S.ingestRemoteIntents('intents.json', body);
  copyOps(P, Q); copyOps(Q, P); copyLww(P, Q); copyLww(Q, P);
  clock += 1000;
  P.S.getIntentState(); Q.S.getIntentState(); copyOps(P, Q); copyOps(Q, P);
  const imp = unionOf(P, Q).filter((o) => o.kind === 'import');
  T.check('import rule: a 0.8.58 rename is imported exactly once (both Macs saw it)', imp.length === 1 && imp[0].field === 'name', imp.map((o) => o.id));
  T.check('import rule: the rename shows on both Macs',
    [P, Q].every((m) => I.intentsFromFile(m.S.getIntentState().intents).find((i) => i.id === 'sdlc').name === 'Renamed on 0.8.58'));
  // An old-build edit that equals the replay already is no import.
  clock += 1000;
  const same = I.applyIntentCommand({ intents: JSON.parse(P.disk.get('intents.json')), assign: I.emptyLww() },
    { type: 'rename', id: 'sdlc', name: 'Renamed on 0.8.58' }, clock).state.intents;
  P.disk.set('intents.json', JSON.stringify(same)); P.S.ingestRemoteIntents('intents.json', JSON.stringify(same));
  T.check('import rule: an LWW change equal to the replay is not imported',
    unionOf(P, Q).filter((o) => o.kind === 'import').length === 1);
}

Date.now = realNow;
fs.rmSync(SCRATCH, { recursive: true, force: true });
T.done();
