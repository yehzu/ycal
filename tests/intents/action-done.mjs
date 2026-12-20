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
ov = D.toggleActionDone(ov, before, before[1]);
ov = D.toggleActionDone(ov, after, after[2]);
T.check('stale keys (matching nothing in the current list) are pruned on the next tick', Object.keys(ov.actionDone).sort().join('|') === ['book the venue', 'write the rollback runbook'].join('|'), ov.actionDone);
const unt = D.toggleActionDone(ov, after, { ...after[2], done: true });
T.check('unticking records false', unt.actionDone['book the venue'] === false && effActions(after, unt)[2].done === false);

// A hand-edited list still wins and is ticked in place (old behaviour kept).
const hand = { actions: [act('h0', 'My own item')] };
const hand2 = D.toggleActionDone(hand, before, hand.actions[0]);
T.check('hand-edited list: ticked in place, no actionDone', hand2.actions[0].done === true && hand2.actionDone === undefined);

// Through the overlay merge: the renderer diff → main's ops → a merge with another copy.
const ops = M.diffNoteOverlay({}, ov);
const file = M.applyNoteOverlayOps({ version: 1, notes: {}, updatedAt: 0 }, 'ev1', ops, 1_990_000_000_000);
T.check('the tick is one scalar op on actionDone and survives main\'s apply', ops.length === 1 && ops[0].field === 'actionDone' && file.notes.ev1.actionDone['write the rollback runbook'] === true);
const peer = M.applyNoteOverlayOps({ version: 1, notes: {}, updatedAt: 0 }, 'ev1', [{ field: 'title', value: 'Renamed on the other Mac' }], 1_990_000_000_500);
const merged = M.mergeNotesOverlay(file, peer);
T.check('merge with a peer that edited another field keeps both', merged.notes.ev1.actionDone['write the rollback runbook'] === true && merged.notes.ev1.title === 'Renamed on the other Mac');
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
    && back.notes.ev1.actionDone['write the rollback runbook'] === true && back.notes.ev1.status === 'corrected');
  fs.rmSync(dir, { recursive: true, force: true });
}
T.done();
