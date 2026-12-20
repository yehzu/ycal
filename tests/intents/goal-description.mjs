// Intent goal / description (0.8.61) as LWW fields of intents.json:
//   - the commands write `i|<id>|goal` / `i|<id>|description` only (create
//     is unchanged), clearing is an LWW remove, a no-op writes nothing;
//   - per-field merge: goal edited on one Mac and description (or a rename)
//     on the other both survive; concurrent edits of one field converge in
//     either merge order; a clear with a newer clock beats an older value;
//   - the store: commands go through, are history entries, undo restores;
//     a peer's file carrying the fields is ingested;
//   - the intent page's Re-summarize plan: eligible vs skipped (with reason).
//
//   part of: npm run test:intents
import { checker, loadShared, loadStore } from './store-harness.mjs';

const I = await loadShared('src/shared/intents.ts');
const R = await loadShared('src/renderer/src/intentResummarize.ts');
const T = checker();
let clock = 1_980_000_000_000;
Date.now = () => clock;

const apply = (st, c) => { clock += 1000; const r = I.applyIntentCommand(st, c, clock); if (!r.ok) throw new Error(r.error); return r.state; };
let base = { intents: I.emptyLww(), assign: I.emptyLww() };
base = apply(base, { type: 'create', id: 'a', name: 'A', parent: null });
base = apply(base, { type: 'create', id: 'b', name: 'B', parent: 'a' });
const createKeys = Object.keys(base.intents.entries).sort();
T.check('create writes no goal / description key', !createKeys.some((k) => /\|(goal|description)$/.test(k)));
T.check('intentsFromFile: no goal / description property when empty', I.intentsFromFile(base.intents).every((i) => !('goal' in i) && !('description' in i)));

const g = I.intentCommandOps(base, { type: 'goal', id: 'a', goal: 'Win' }, clock + 1);
T.check('goal command → one op on i|a|goal', g.ok && g.intentOps.length === 1 && g.intentOps[0].key === 'i|a|goal' && g.assignOps.length === 0);
const withGoal = apply(base, { type: 'goal', id: 'a', goal: 'Win' });
T.check('same goal again → no op', I.intentCommandOps(withGoal, { type: 'goal', id: 'a', goal: ' Win ' }, clock + 1).intentOps.length === 0);
const clr = I.intentCommandOps(withGoal, { type: 'goal', id: 'a', goal: '' }, clock + 1);
T.check('clearing → LWW remove of the key', clr.ok && clr.intentOps.length === 1 && clr.intentOps[0].remove === true);
T.check('clearing an empty field → no op', I.intentCommandOps(base, { type: 'description', id: 'a', description: ' \n ' }, clock + 1).intentOps.length === 0);
const cleared = apply(withGoal, { type: 'goal', id: 'a', goal: '' });
T.check('cleared: the key is a clock-only tombstone; the intent has no goal', cleared.intents.entries['i|a|goal'].v === undefined
  && typeof cleared.intents.entries['i|a|goal'].c === 'number' && !('goal' in I.intentsFromFile(cleared.intents).find((i) => i.id === 'a')));
const desc = apply(base, { type: 'description', id: 'b', description: 'line 1\r\nline 2   \n\n\n\nline 3' });
T.check('description keeps lines (CRLF normalised, trailing spaces and blank runs trimmed)',
  I.intentsFromFile(desc.intents).find((i) => i.id === 'b').description === 'line 1\nline 2\n\nline 3');

// ── per-field merge between two Macs ──
{
  let macA = base, macB = base;
  macA = apply(macA, { type: 'goal', id: 'a', goal: 'Goal from A' });
  macB = apply(macB, { type: 'description', id: 'a', description: 'Desc from B' });
  macB = apply(macB, { type: 'rename', id: 'a', name: 'A renamed on B' });
  const ab = I.mergeLww(macA.intents, macB.intents);
  const ba = I.mergeLww(macB.intents, macA.intents);
  const a = I.intentsFromFile(ab).find((i) => i.id === 'a');
  T.check('merge: goal (A) + description and rename (B) all survive', a.goal === 'Goal from A' && a.description === 'Desc from B' && a.name === 'A renamed on B');
  T.check('merge is commutative', I.lwwSignature(ab) === I.lwwSignature(ba));
  T.check('merge is idempotent', I.lwwSignature(I.mergeLww(ab, ab)) === I.lwwSignature(ab));

  // Concurrent edits of the SAME field: newer clock wins in either order.
  let x = apply(base, { type: 'goal', id: 'a', goal: 'older' });
  let y = apply(base, { type: 'goal', id: 'a', goal: 'newer' });
  T.check('same field: newer clock wins, either order', I.intentsFromFile(I.mergeLww(x.intents, y.intents)).find((i) => i.id === 'a').goal === 'newer'
    && I.intentsFromFile(I.mergeLww(y.intents, x.intents)).find((i) => i.id === 'a').goal === 'newer');
  // Equal clocks: deterministic tie-break, converges.
  const t = clock + 5000;
  const e1 = I.applyLwwOps(base.intents, [{ key: 'i|a|goal', value: 'one' }], t);
  const e2 = I.applyLwwOps(base.intents, [{ key: 'i|a|goal', value: 'two' }], t);
  T.check('same field, equal clocks: converges', I.lwwSignature(I.mergeLww(e1, e2)) === I.lwwSignature(I.mergeLww(e2, e1)));
  // A newer clear beats an older value.
  x = apply(base, { type: 'goal', id: 'a', goal: 'set first' });
  y = apply(x, { type: 'goal', id: 'a', goal: '' });
  T.check('a newer clear beats the older value (either order)', !('goal' in I.intentsFromFile(I.mergeLww(x.intents, y.intents)).find((i) => i.id === 'a'))
    && !('goal' in I.intentsFromFile(I.mergeLww(y.intents, x.intents)).find((i) => i.id === 'a')));
  // The tree Apply path (translateGroup) writes keys, never drops the fields.
  const O = await loadShared('src/shared/intentOps.ts');
  const tx = O.translateGroup(ab, [{ kind: 'rename', node: 'a', name: 'Again' }, { kind: 'move', node: 'b', parent: null }], clock + 9000);
  const a2 = tx.ok && I.intentsFromFile(tx.intents).find((i) => i.id === 'a');
  T.check('intents-tab Apply (rename / move) keeps goal and description', a2 && a2.goal === 'Goal from A' && a2.description === 'Desc from B' && a2.name === 'Again');
}

// ── the store (main): commands, history, undo, peer ingest ──
{
  const S = await loadStore('mac-gd000001');
  clock += 1000; S.runIntentCommand({ type: 'create', id: 'w', name: 'Work', parent: null });
  clock += 1000; const r1 = S.runIntentCommand({ type: 'goal', id: 'w', goal: 'Ship it' });
  clock += 1000; const r2 = S.runIntentCommand({ type: 'description', id: 'w', description: 'Two\nlines' });
  T.check('store: goal / description commands go through', r1.ok && r2.ok);
  const disk = JSON.parse(S.cloud.disk.get('intents.json'));
  T.check('store: written as LWW entries in intents.json', disk.entries['i|w|goal'].v === 'Ship it' && disk.entries['i|w|description'].v === 'Two\nlines');
  const h = S.getIntentHistory();
  T.check('store: goal / description edits write NO history entry (only the create is there)', h.entries.length === 1 && h.entries[0].ops?.[0]?.kind === 'create', h.entries.map((e) => e.kind));
  // Item 2: an edit after an Apply must not take the Apply's undo slot, and must not clear redo.
  clock += 1000; const g = S.applyIntentGroup([{ kind: 'rename', node: 'w', name: 'Work (applied)' }]);
  clock += 1000; S.runIntentCommand({ type: 'goal', id: 'w', goal: 'Edited after the Apply' });
  clock += 1000; const u = S.undoIntentOp(g.id);
  const afterUndo = I.intentsFromFile(u.ok ? u.state.intents : S.getIntentState().intents).find((i) => i.id === 'w');
  T.check('store: after Apply + goal edit, ⌘Z still undoes that Apply (and keeps the goal)', u.ok && afterUndo.name === 'Work' && afterUndo.goal === 'Edited after the Apply', u);
  clock += 1000; S.runIntentCommand({ type: 'description', id: 'w', description: 'Edited while redo is pending' });
  T.check('store: a goal / description edit does not clear the redo stack', S.getIntentHistory().canRedo === true);
  clock += 1000; const rd = S.redoIntentOp();
  T.check('store: redo still re-applies the Apply', rd.ok && I.intentsFromFile(rd.state.intents).find((i) => i.id === 'w').name === 'Work (applied)', rd);
  T.check('store: the timeline gets no marker for the text edits (entries = create, apply, undo, redo)',
    JSON.stringify(S.getIntentHistory().entries.map((e) => e.kind)) === JSON.stringify(['command', 'group', 'undo', 'redo']));
  // Peer file with a newer goal is ingested.
  const P = await loadStore('mac-gd000002');
  P.cloud.disk.set('intents.json', S.cloud.disk.get('intents.json')); P.ingestRemoteIntents('intents.json', S.cloud.disk.get('intents.json'));
  clock += 1000; P.runIntentCommand({ type: 'goal', id: 'w', goal: 'Ship it (peer)' });
  const body = P.cloud.disk.get('intents.json');
  S.cloud.disk.set('intents.json', body); S.ingestRemoteIntents('intents.json', body);
  T.check('store: a peer\'s newer goal is ingested', I.intentsFromFile(S.getIntentState().intents).find((i) => i.id === 'w').goal === 'Ship it (peer)');
}

// ── intent page: Re-summarize plan ──
{
  const past = [
    { id: 'e1', title: 'Ok meeting' }, { id: 'e2', title: 'Other Mac' }, { id: 'e3', title: 'No transcript' },
    { id: 'e4', title: 'No notes' }, { id: 'e5', title: 'Not loaded' }, { id: 'e6', title: 'Not recorded' },
  ];
  const note = (id, o = {}) => [id, { id, hasSummary: true, hasTranscript: true, accountId: 'acc', ...o }];
  const notesById = new Map([note('e1'), note('e2'), note('e3', { hasTranscript: false }), note('e4', { hasSummary: false }), note('e5')]);
  // What the page hands the plan: the EFFECTIVE note (edited title, context, hand-edit flag) per loaded note.
  const notes = {
    e1: { audioFile: '/r/e1.m4a', title: 'Edited title', extraContext: '  focus on X ', handEdited: true },
    e2: { audioFile: null, title: 'Other Mac' }, e3: { audioFile: '/r/e3.m4a', title: 'No transcript' }, e4: { audioFile: '/r/e4.m4a', title: 'No notes' },
  };
  const p = R.planIntentResummarize(past, notesById, (id) => notes[id], { isChild: (id) => id === 'e1', isOlder: (id) => id === 'e1' });
  T.check('plan: only the meeting with notes + local audio + transcript runs', p.run.length === 1 && p.run[0].eventId === 'e1' && p.run[0].audioFile === '/r/e1.m4a');
  T.check('plan: the run sends the EDITED title (not the event\'s), the context and the account', p.run[0].title === 'Edited title' && p.run[0].title !== past[0].title
    && p.run[0].extraContext === 'focus on X' && p.run[0].accountId === 'acc');
  T.check('plan: skipped with reasons (no local audio / no transcript / not loaded)',
    JSON.stringify(p.skipped.map((s) => [s.eventId, s.reason])) === JSON.stringify([['e2', 'no local audio on this Mac'], ['e3', 'no transcript'], ['e5', 'note not loaded on this Mac']]));
  T.check('plan: meetings without notes are neither run nor listed', ![...p.run, ...p.skipped].some((x) => x.eventId === 'e4' || x.eventId === 'e6'));
  T.check('plan: counts child-intent / older / hand-edited meetings for the confirm', p.fromChildren === 1 && p.older === 1 && p.handEdited === 1);
}

T.done();
