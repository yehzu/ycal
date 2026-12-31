// Mixed fleet: intent goal / description (0.8.61) against the ACTUAL
// 0.8.58, 0.8.59 and 0.8.60 code. Each old version's src/main/intentsStore.ts
// and src/shared/ are extracted with `git show` and bundled against the
// in-memory cloudStore stub (store-harness). For each old version:
//   - it reads an intents.json carrying goal / description keys without
//     error, and shows the same tree (the fields are invisible to it);
//   - its own writes (rename, move, color, archive, assign, and for 0.8.59+
//     an intents-tab Apply + undo) keep the goal / description entries,
//     values AND clocks, on disk;
//   - the new version reads the old Mac's edits and the fields back intact;
//   - a later goal edit on the new Mac still wins over the old Mac's copy.
// Needs the release commits in the local history (full clone).
//
//   part of: npm run test:intents
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ROOT, checker, loadShared, loadStore } from './store-harness.mjs';

const VERSIONS = [['0.8.58', '05eb86f'], ['0.8.59', '95eecc9'], ['0.8.60', 'ab27f34']];
const I = await loadShared('src/shared/intents.ts');
const T = checker();
let clock = 1_990_000_000_000;
Date.now = () => clock;
const tmp = [];

function extract(rev) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ycal-${rev}-`));
  tmp.push(dir);
  const files = execFileSync('git', ['ls-tree', '-r', '--name-only', rev, 'src/shared/'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n').filter(Boolean).concat('src/main/intentsStore.ts');
  for (const f of files) {
    fs.mkdirSync(path.join(dir, path.dirname(f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), execFileSync('git', ['show', `${rev}:${f}`], { cwd: ROOT }));
  }
  return dir;
}
const sync = (from, to, file) => { const b = from.cloud.disk.get(file); to.cloud.disk.set(file, b); to.ingestRemoteIntents(file, b); };
const tree = (intents) => I.intentsFromFile(intents).map(({ goal: _g, description: _d, ...rest }) => rest);

let k = 0;
for (const [ver, rev] of VERSIONS) {
  const dir = extract(rev);
  const OldI = await (async () => {
    const esbuild = await import('esbuild');
    const out = await esbuild.build({ entryPoints: [path.join(dir, 'src/shared/intents.ts')], bundle: true, format: 'esm', platform: 'node', write: false });
    return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64'));
  })();
  const Old = await loadStore(`mac-old0000${++k}`, { entry: path.join(dir, 'src/main/intentsStore.ts'), shared: path.join(dir, 'src/shared') });
  const N = await loadStore(`mac-new0000${k}`);
  T.check(`${ver}: the extracted code has no goal field`, !fs.readFileSync(path.join(dir, 'src/shared/intents.ts'), 'utf8').includes("'goal'"));

  clock += 1000; N.runIntentCommand({ type: 'create', id: 'work', name: 'Work', parent: null });
  clock += 1000; N.runIntentCommand({ type: 'create', id: 'studio', name: 'Studio', parent: 'work' });
  clock += 1000; N.runIntentCommand({ type: 'create', id: 'home', name: 'Home', parent: null });
  clock += 1000; N.runIntentCommand({ type: 'goal', id: 'work', goal: 'Ship the quarter' });
  clock += 1000; N.runIntentCommand({ type: 'description', id: 'studio', description: 'Agents do more.\nHumans review.' });
  const newDisk = JSON.parse(N.cloud.disk.get('intents.json'));
  sync(N, Old, 'intents.json'); sync(N, Old, 'event-intents.json');

  let oldState;
  try { oldState = Old.getIntentState(); } catch (e) { oldState = null; }
  T.check(`${ver} read: no error, keeps the goal / description entries in its copy`, !!oldState
    && oldState.intents.entries['i|work|goal']?.v === 'Ship the quarter' && oldState.intents.entries['i|studio|description']?.v === 'Agents do more.\nHumans review.');
  T.check(`${ver} read: same tree as the new version shows (fields aside)`,
    JSON.stringify(OldI.intentsFromFile(oldState.intents)) === JSON.stringify(tree(N.getIntentState().intents)));

  const results = [];
  clock += 1000; results.push(Old.runIntentCommand({ type: 'rename', id: 'work', name: 'Work (old Mac)' }));
  clock += 1000; results.push(Old.runIntentCommand({ type: 'move', id: 'home', parent: 'work' }));
  clock += 1000; results.push(Old.runIntentCommand({ type: 'color', id: 'studio', color: '#9a4f6a' }));
  clock += 1000; results.push(Old.runIntentCommand({ type: 'archive', id: 'home', archived: true }));
  clock += 1000; results.push(Old.runIntentCommand({ type: 'assign', eventId: 'e1', ids: ['studio'] }));
  if (typeof Old.applyIntentGroup === 'function') {
    clock += 1000; const g = Old.applyIntentGroup([{ kind: 'rename', node: 'studio', name: 'Studio (tab)' }]);
    results.push(g);
    clock += 1000; results.push(Old.undoIntentOp(g.id));
  }
  T.check(`${ver} writes go through (${results.length})`, results.every((r) => r.ok), results.filter((r) => !r.ok));
  const oldDisk = JSON.parse(Old.cloud.disk.get('intents.json'));
  T.check(`${ver} write: goal / description entries survive on disk, value and clock unchanged`,
    ['i|work|goal', 'i|studio|description'].every((key) => JSON.stringify(oldDisk.entries[key]) === JSON.stringify(newDisk.entries[key])));

  sync(Old, N, 'intents.json'); sync(Old, N, 'event-intents.json');
  const t = Object.fromEntries(I.intentsFromFile(N.getIntentState().intents).map((i) => [i.id, i]));
  T.check(`new reads ${ver}'s edits and the fields intact`, t.work.name === 'Work (old Mac)' && t.home.parent === 'work' && t.home.archived
    && t.studio.color === '#9a4f6a' && t.studio.name === 'Studio' && t.work.goal === 'Ship the quarter' && t.studio.description === 'Agents do more.\nHumans review.'
    && I.resolveAssignment(N.getIntentState().assign, 'e1').ids[0] === 'studio');

  clock += 1000; N.runIntentCommand({ type: 'goal', id: 'work', goal: 'Ship the quarter, v2' });
  sync(N, Old, 'intents.json');
  clock += 1000; Old.runIntentCommand({ type: 'rename', id: 'studio', name: 'Studio again' });
  sync(Old, N, 'intents.json');
  T.check(`${ver}: a later goal edit on the new Mac survives the old Mac's next write`,
    I.intentsFromFile(N.getIntentState().intents).find((i) => i.id === 'work').goal === 'Ship the quarter, v2');
}

for (const d of tmp) fs.rmSync(d, { recursive: true, force: true });
T.done();
