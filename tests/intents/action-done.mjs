// Review item 5: ticking a to-do (intent page or note) records only its
// done state — it must not freeze the note's action list in the overlay,
// so a re-summary still updates To do. Done states follow items by text.
//
//   part of: npm run test:intents
import { ROOT, checker, loadShared } from './store-harness.mjs';

const D = await loadShared('src/shared/noteActionDone.ts');
const M = await loadShared('src/shared/notesOverlayMerge.ts');
const T = checker();
const act = (id, text, done = false) => ({ id, text, owner: null, done });
const effActions = (base, ov) => (ov.actions && ov.actions.length ? ov.actions : D.applyActionDone(base, ov.actionDone));

const before = [act('a0', 'Write the rollback runbook'), act('a1', 'Order team hoodies'), act('a2', 'Book the venue')];
let ov = {};
ov = D.toggleActionDone(ov, before, before[0]);
T.check('a tick writes no action list into the overlay', ov.actions === undefined && ov.actionDone && Object.keys(ov).join() === 'actionDone', ov);
T.check('the ticked item reads as done', effActions(before, ov)[0].done === true && effActions(before, ov)[1].done === false);

// Re-summary: hoodies dropped (off-goal), runbook reworded only in case/spacing, one new item.
const after = [act('b0', 'write the  rollback runbook'), act('b1', 'Add a cache in front of the fraud rules lookup'), act('b2', 'Book the venue')];
const eff = effActions(after, ov);
T.check('after a re-summary the NEW list is shown (not frozen)', eff.map((a) => a.id).join() === 'b0,b1,b2');
T.check('the tick follows the same item by text (case / spacing ignored)', eff[0].done === true && eff[1].done === false && eff[2].done === false);
T.check('a ticked item the new summary dropped does not come back', !eff.some((a) => /hoodies/i.test(a.text)));
// Round 2 item 6: records from another Mac whose text matches nothing in THIS note are kept.
const peerRec = { ...ov, actionDone: { ...ov.actionDone, 'item only the other mac has#0': true } };
const afterTick = D.toggleActionDone(peerRec, after, after[2]);
T.check('a tick keeps done-records that match nothing here (another Mac\'s items)', afterTick.actionDone['item only the other mac has#0'] === true
  && afterTick.actionDone['write the rollback runbook#0'] === true && afterTick.actionDone['book the venue#0'] === true, afterTick.actionDone);
const unt = D.toggleActionDone(afterTick, after, { ...after[2], done: true });
T.check('unticking records false', unt.actionDone['book the venue#0'] === false && effActions(after, unt)[2].done === false);

// Round 2 item 5: two items with the same text tick separately.
const twins = [act('t0', 'Follow up with legal'), act('t1', 'Something else'), act('t2', 'Follow up with  Legal')];
const tw = D.toggleActionDone({}, twins, twins[2]);
const twEff = effActions(twins, tw);
T.check('same text: ticking the second one does not tick the first', twEff[2].done === true && twEff[0].done === false, tw.actionDone);
const tw2 = D.toggleActionDone(tw, twins, twEff[0]);
T.check('same text: each keeps its own state', effActions(twins, tw2)[0].done === true && effActions(twins, tw2)[2].done === true
  && Object.keys(tw2.actionDone).sort().join() === 'follow up with legal#0,follow up with legal#1');

// Round 2 item 4: legacy frozen lists.
const frozenTicksOnly = before.map((a, i) => (i === 1 ? { ...a, done: true } : { ...a }));
T.check('legacy: a frozen list differing only in ticks converts to done-only records', JSON.stringify(D.legacyActionDone(frozenTicksOnly, before)) === JSON.stringify({ 'order team hoodies#0': true }));
T.check('legacy: a case- or whitespace-only edit is a hand edit and does not convert',
  D.legacyActionDone(frozenTicksOnly.map((a, i) => (i === 0 ? { ...a, text: a.text.toUpperCase() } : a)), before) === null
  && D.legacyActionDone(frozenTicksOnly.map((a, i) => (i === 0 ? { ...a, text: a.text + '  ' } : a)), before) === null
  && D.legacyActionDone(frozenTicksOnly.map((a, i) => (i === 0 ? { ...a, owner: (a.owner ?? 'me').toUpperCase() + ' ' } : a)), before) === null);
T.check('legacy: a reworded / added / re-owned list does not convert', D.legacyActionDone([...frozenTicksOnly, act('x', 'New item')], before) === null
  && D.legacyActionDone(frozenTicksOnly.map((a, i) => (i === 0 ? { ...a, text: 'Write the runbook (edited)' } : a)), before) === null
  && D.legacyActionDone(frozenTicksOnly.map((a, i) => (i === 0 ? { ...a, owner: 'Dana' } : a)), before) === null);

// A hand-edited list still wins and is ticked in place (old behaviour kept).
const hand = { actions: [act('h0', 'My own item')] };
const hand2 = D.toggleActionDone(hand, before, hand.actions[0]);
T.check('hand-edited list: ticked in place, no actionDone', hand2.actions[0].done === true && hand2.actionDone === undefined);

// Through the overlay merge: the renderer diff → main's ops → a merge with another copy.
const ops = M.diffNoteOverlay({}, ov);
const file = M.applyNoteOverlayOps({ version: 1, notes: {}, updatedAt: 0 }, 'ev1', ops, 1_990_000_000_000);
T.check('the tick is one scalar op on actionDone and survives main\'s apply', ops.length === 1 && ops[0].field === 'actionDone' && file.notes.ev1.actionDone['write the rollback runbook#0'] === true);
const peer = M.applyNoteOverlayOps({ version: 1, notes: {}, updatedAt: 0 }, 'ev1', [{ field: 'title', value: 'Renamed on the other Mac' }], 1_990_000_000_500);
const merged = M.mergeNotesOverlay(file, peer);
T.check('merge with a peer that edited another field keeps both', merged.notes.ev1.actionDone['write the rollback runbook#0'] === true && merged.notes.ev1.title === 'Renamed on the other Mac');
// 0.8.60's merge (extracted with git show) keeps the unknown scalar through its own merge / apply.
{
  const { execFileSync } = await import('node:child_process');
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const esbuild = await import('esbuild');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-ov0860-'));
  for (const f of ['notesOverlayMerge.ts', 'types.ts']) fs.writeFileSync(path.join(dir, f), execFileSync('git', ['show', `ab27f34:src/shared/${f}`], { cwd: ROOT }));
  const Old = await import('data:text/javascript;base64,' + Buffer.from((await esbuild.build({ entryPoints: [path.join(dir, 'notesOverlayMerge.ts')], bundle: true, format: 'esm', platform: 'node', write: false })).outputFiles[0].text).toString('base64'));
  const oldWrite = Old.applyNoteOverlayOps(file, 'ev1', [{ field: 'status', value: 'corrected' }], 1_990_000_001_000);
  const back = M.mergeNotesOverlay(oldWrite, file);
  T.check('0.8.60 merge / write keeps actionDone', JSON.stringify(Old.mergeNotesOverlay(file, peer).notes.ev1.actionDone) === JSON.stringify(file.notes.ev1.actionDone)
    && back.notes.ev1.actionDone['write the rollback runbook#0'] === true && back.notes.ev1.status === 'corrected');
  fs.rmSync(dir, { recursive: true, force: true });
}
// Legacy conversion through the REAL notesOverlayStore (cloudStore stubbed), with its backup.
{
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const { loadStore } = await import('./store-harness.mjs');
  const O = await loadStore('mac-ov000001', { entry: path.join(ROOT, 'src/main/notesOverlayStore.ts') });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-unfreeze-'));
  const seed = M.applyNoteOverlayOps(M.applyNoteOverlayOps({ version: 1, notes: {}, updatedAt: 0 }, 'conv', [{ field: 'actions', value: frozenTicksOnly }, { field: 'title', value: 'Kept title' }], 1_990_000_000_000),
    'hand', [{ field: 'actions', value: [...frozenTicksOnly, act('x', 'My own extra item')] }], 1_990_000_000_000);
  O.cloud.disk.set('meeting-notes.json', JSON.stringify(seed));
  T.check('no backup dir configured → no conversion', O.unfreezeLegacyActions('conv', before) === null && !!O.getNotesOverlayFile().notes.conv.actions);
  O.configureNotesOverlayBackup(dir);
  const f = O.unfreezeLegacyActions('conv', before);
  const conv = f && f.notes.conv;
  T.check('convert: the frozen list is removed and replaced by done-only records (other fields kept)', !!conv && conv.actions === undefined
    && conv.actionDone['order team hoodies#0'] === true && conv.title === 'Kept title' && JSON.parse(O.cloud.disk.get('meeting-notes.json')).notes.conv.actions === undefined);
  let bk = {}; try { bk = JSON.parse(fs.readFileSync(path.join(dir, 'meeting-notes.unfreeze-backup.json'), 'utf8')); } catch { /* no backup written */ }
  T.check('convert: the previous value was backed up first (userData sibling file)', Array.isArray(bk.conv) && JSON.stringify(bk.conv[0].actions) === JSON.stringify(frozenTicksOnly));
  T.check('non-convertible (hand-edited list) stays as is and is not backed up', O.unfreezeLegacyActions('hand', before) === null
    && O.getNotesOverlayFile().notes.hand.actions.length === 4 && !('hand' in bk));
  T.check('after conversion a re-summary shows the new list again', effActions(after, O.getNotesOverlayFile().notes.conv).map((a) => a.id).join() === 'b0,b1,b2');
  fs.rmSync(dir, { recursive: true, force: true });
}
T.done();
