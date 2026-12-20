// The Notes list refresh (src/renderer/src/notesListRefresh.ts), whose way
// of being wrong is the list "flashing": rows that live only on Drive
// vanish while the local list is painted and come back when Drive answers.
// Shown rows must never drop between the two phases, and a failed Drive
// read must leave the last complete list on screen.
//
//   npm run test:notes-list
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const R = await import('data:text/javascript;base64,' + Buffer.from((await esbuild.build({
  entryPoints: [path.join(ROOT, 'src/renderer/src/notesListRefresh.ts')], bundle: true, format: 'esm',
  platform: 'node', write: false, alias: { '@shared': path.join(ROOT, 'src/shared') },
})).outputFiles[0].text).toString('base64'));

let pass = 0, fail = 0;
const check = (name, ok, info) => {
  if (ok) { pass++; console.log(`ok       ${name}`); }
  else { fail++; console.error(`FAIL     ${name}${info !== undefined ? `\n  got ${JSON.stringify(info)}` : ''}`); }
};
const row = (id, v = 1) => ({ id, eventId: id, title: `${id}#${v}` });
const ids = (l) => l.map((n) => n.eventId).join(',');

async function refresh(shown, local, full) {
  let cur = shown;
  const samples = [];
  await R.refreshNotesList({
    listLocal: async () => local,
    listFull: async () => full,
    update: (fn) => { cur = fn(cur); samples.push(cur.length); },
    onLocalReady: () => {}, onFull: () => {}, onError: () => {},
  });
  return { cur, samples };
}

{
  // Shown: two Drive-only rows + one local row. Local list has only the local one.
  const shown = [row('d1'), row('d2'), row('l1')];
  const { cur, samples } = await refresh(shown, { ok: true, notes: [row('l1', 2)] },
    { ok: true, notes: [row('d1'), row('d2'), row('l1', 2), row('n1')] });
  check('row count never drops between local and Drive phases', samples.every((n) => n >= shown.length), samples);
  check('full list lands with additions', ids(cur) === 'd1,d2,l1,n1', ids(cur));
}
{
  let cur = [row('d1'), row('l1')];
  let mid;
  await R.refreshNotesList({
    listLocal: async () => ({ ok: true, notes: [row('l1', 2)] }),
    listFull: async () => { mid = cur; return { ok: true, notes: [row('d1'), row('l1', 2)] }; },
    update: (fn) => { cur = fn(cur); }, onLocalReady: () => {}, onFull: () => {}, onError: () => {},
  });
  check('local phase updates rows it carries in place (no reorder, no drop)', mid.map((n) => n.title).join() === 'd1#1,l1#2', mid.map((n) => n.title));
}
{
  const shown = [row('d1'), row('l1')];
  const { cur } = await refresh(shown, { ok: true, notes: [row('l1')] }, { ok: false, error: 'offline' });
  check('Drive failure keeps the last complete list (not the local-only one)', ids(cur) === 'd1,l1', ids(cur));
}
{
  const { cur, samples } = await refresh([], { ok: true, notes: [row('l1')] }, { ok: true, notes: [row('d1'), row('l1')] });
  check('first load still paints the local list right away', samples[0] === 1 && ids(cur) === 'd1,l1', samples);
}
{
  const shown = [row('gone'), row('l1')];
  const { cur } = await refresh(shown, { ok: true, notes: [row('l1')] }, { ok: true, notes: [row('l1')] });
  check('removals happen when the full list lands', ids(cur) === 'l1', ids(cur));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
