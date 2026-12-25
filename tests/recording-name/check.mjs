// The event id read back from a recording's file name
// (src/shared/recordingName.ts). An id that starts with `_` used to lose it:
// the note matched nothing on Drive and was listed twice.
//
//   npm run test:recording-name
import fs from 'node:fs';
import os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const load = async (file) => import('data:text/javascript;base64,' + Buffer.from((await esbuild.build({
  entryPoints: [path.join(ROOT, file)], bundle: true, format: 'esm', platform: 'node', write: false,
  alias: { '@shared': path.join(ROOT, 'src/shared') },
})).outputFiles[0].text).toString('base64'));

let pass = 0, fail = 0;
const eq = (name, got, want) => {
  if (got === want) { pass++; console.log(`ok       ${name}`); }
  else { fail++; console.error(`FAIL     ${name}\n  got ${JSON.stringify(got)}\n  want ${JSON.stringify(want)}`); }
};

const PLAIN = 'abcdefghij0123456789abcdef';
const INVITED = '_60q30c1g60o30e1i60o4ac1g60rj8gpl88rj2c1h84s34h9g60s30c1g60o30c1g';
const IDS = {
  plain: PLAIN,
  'one of a series': `${PLAIN}_20260101T010000Z`,
  'one of an all-day series': `${PLAIN}_20260101`,
  'ad-hoc Meet': 'meet-2026-01-01T01-00-00-000Z',
  'from an invitation': INVITED,
  'from an invitation, one of a series': `${INVITED}_20260101T010000Z`,
};
const { takeBaseName } = await load('src/shared/meetImport.ts');

// The reader the merge and the Notes list share.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-recording-name-'));
try {
  for (const id of Object.values(IDS)) fs.writeFileSync(path.join(dir, `${takeBaseName('Weekly sync', id, 0)}.m4a`), 'x');
  const { loadSegments } = await load('src/main/recordingMerge.ts');
  const segs = loadSegments(dir);
  eq('loadSegments: every id whole', segs.map((s) => s.eventId).sort().join(), Object.values(IDS).sort().join());
  eq('loadSegments: titles keep no _', segs.every((s) => s.title === 'Weekly-sync'), true);
} finally { fs.rmSync(dir, { recursive: true, force: true }); }

// Every reader had its own copy of this once.
const strays = [];
const walk = (d) => {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const f = path.join(d, e.name);
    if (e.isDirectory()) walk(f);
    else if (/\.tsx?$/.test(e.name) && e.name !== 'recordingName.ts' && fs.readFileSync(f, 'utf8').includes("lastIndexOf('__')")) strays.push(e.name);
  }
};
walk(path.join(ROOT, 'src'));
eq('nobody cuts the id out by hand', strays.join(), '');

const { eventIdInName } = await load('src/shared/recordingName.ts');
for (const [what, id] of Object.entries(IDS)) {
  eq(what, eventIdInName(takeBaseName('Weekly sync', id, 0)), id);
}
for (const what of ['plain', 'one of a series', 'ad-hoc Meet']) {
  eq(`${what}, title ends in _`, eventIdInName(takeBaseName('draft_', IDS[what], 0)), IDS[what]);
}
eq('no id in the name', eventIdInName('notes'), null);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
