// src/main/intentsStore.ts against a stubbed cloudStore (an in-memory
// "disk" with the real readJsonStrict semantics: missing / corrupt / ok).
// Covers review items 1 (iCloud watcher path must announce), 3 (unreadable
// file on cold start must not be overwritten) and 16 (CLI read never writes).
//
//   part of: npm run test:intents
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const STUB = `
export const disk = new Map();
export let writes = 0;
export function resetWrites() { writes = 0; }
export function readJsonStrict(name) {
  if (!disk.has(name)) return { status: 'missing', data: null };
  const body = disk.get(name);
  if (!body) return { status: 'corrupt', data: null };
  try { return { status: 'ok', data: JSON.parse(body) }; } catch { return { status: 'corrupt', data: null }; }
}
export function writeJson(name, data) {
  const body = JSON.stringify(data, null, 2);
  if (disk.get(name) === body) return;
  writes++; disk.set(name, body);
}
`;
const built = await esbuild.build({
  stdin: {
    contents: `export * from ${JSON.stringify(path.join(ROOT, 'src/main/intentsStore.ts'))};
               export * as cloud from 'stub-cloud';`,
    resolveDir: ROOT, loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'node', write: false,
  alias: { '@shared': path.join(ROOT, 'src/shared') },
  plugins: [{
    name: 'stub-cloud',
    setup(b) {
      b.onResolve({ filter: /^(\.\/cloudStore|stub-cloud)$/ }, () => ({ path: 'stub-cloud', namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: STUB, loader: 'js' }));
    },
  }],
});
const S = await import('data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].text).toString('base64'));
const I = await import('data:text/javascript;base64,' + Buffer.from((await esbuild.build({
  entryPoints: [path.join(ROOT, 'src/shared/intents.ts')], bundle: true, format: 'esm', platform: 'node', write: false,
})).outputFiles[0].text).toString('base64'));
const { disk } = S.cloud;

let pass = 0, fail = 0;
const check = (name, ok, info) => {
  if (ok) { pass++; console.log(`ok       ${name}`); }
  else { fail++; console.error(`FAIL     ${name}${info !== undefined ? `\n  got ${JSON.stringify(info)}` : ''}`); }
};
const coldStart = () => { S.__resetIntentsStoreForTests(); disk.clear(); };

// ── item 1: the iCloud watcher path announces ──
{
  coldStart();
  const announced = [];
  const off = S.onRemoteIntents((s) => announced.push(s));
  // This Mac already has a tree in memory.
  S.runIntentCommand({ type: 'create', id: 'work', name: 'Work', parent: null });
  // Another Mac's version (adds an intent) — iCloud writes it to disk FIRST,
  // then the watcher hands the same body to ingestRemote.
  const peer = I.applyIntentCommand({ intents: JSON.parse(disk.get('intents.json')), assign: I.emptyLww() },
    { type: 'create', id: 'home', name: 'Home', parent: null }, Date.now() + 5).state.intents;
  const body = JSON.stringify(peer);
  disk.set('intents.json', body);
  S.ingestRemoteIntents('intents.json', body);
  check('item 1: iCloud watcher path (body already on disk) announces IntentsChanged', announced.length === 1, announced.length);
  check('item 1: the announced state carries the other Mac\'s intent',
    I.intentsFromFile(announced[0]?.intents).some((i) => i.id === 'home'));
  // Drive path (body not on disk yet) still announces.
  const peer2 = I.applyIntentCommand({ intents: peer, assign: I.emptyLww() },
    { type: 'create', id: 'side', name: 'Side', parent: null }, Date.now() + 10).state.intents;
  S.ingestRemoteIntents('intents.json', JSON.stringify(peer2));
  check('item 1: Drive pull path announces too', announced.length === 2, announced.length);
  // Same body again: nothing moved → no announce.
  S.ingestRemoteIntents('intents.json', JSON.stringify(peer2));
  check('item 1: an unchanged body does not announce', announced.length === 2, announced.length);
  // Cold start: watcher delivers a tree before anything is in memory.
  S.__resetIntentsStoreForTests();
  disk.set('event-intents.json', JSON.stringify(I.applyIntentCommand({ intents: peer2, assign: I.emptyLww() },
    { type: 'none', eventId: 'e1' }, Date.now()).state.assign));
  S.ingestRemoteIntents('event-intents.json', disk.get('event-intents.json'));
  check('item 1: cold start + watcher body announces (second Mac sees the tree, not the empty state)', announced.length === 3, announced.length);
  off();
}

// ── item 3: unreadable file on cold start refuses writes, both files ──
for (const [file, cmd] of [
  ['event-intents.json', { type: 'none', eventId: 'e1' }],
  ['intents.json', { type: 'create', id: 'x', name: 'X', parent: null }],
]) {
  for (const [label, body] of [['0-byte placeholder', ''], ['corrupt JSON', '{"entries": {"i|w|name": {"c": 1, "v": "W"']]) {
    coldStart();
    // The real file would be here; iCloud serves a placeholder at launch.
    disk.set(file, body);
    S.cloud.resetWrites();
    const r = S.runIntentCommand(cmd);
    check(`item 3: ${file} ${label} on cold start → command refused with an error`, r.ok === false && /syncing/.test(r.error), r);
    check(`item 3: ${file} ${label} → file untouched, nothing written`, disk.get(file) === body && S.cloud.writes === 0, { body: disk.get(file), writes: S.cloud.writes });
  }
}
{
  // Once the real content arrives the command goes through and keeps it.
  coldStart();
  const good = I.applyIntentCommand({ intents: I.emptyLww(), assign: I.emptyLww() },
    { type: 'create', id: 'work', name: 'Work', parent: null }, 1000).state;
  disk.set('intents.json', JSON.stringify(good.intents));
  disk.set('event-intents.json', '');
  check('item 3: still refused while the second file is unreadable', S.runIntentCommand({ type: 'none', eventId: 'e1' }).ok === false);
  disk.set('event-intents.json', JSON.stringify(I.applyIntentCommand(good, { type: 'none', eventId: 'old' }, 1100).state.assign));
  const r = S.runIntentCommand({ type: 'none', eventId: 'e1' });
  const a = JSON.parse(disk.get('event-intents.json'));
  check('item 3: after the real content arrives, the write keeps it (union, not replace)',
    r.ok && I.resolveAssignment(a, 'old').state === 'none' && I.resolveAssignment(a, 'e1').state === 'none');
  // With an authoritative copy in memory, a later placeholder does not block.
  disk.set('event-intents.json', '');
  check('item 3: with an in-memory copy, a transient placeholder does not block', S.runIntentCommand({ type: 'none', eventId: 'e2' }).ok === true);
  check('item 3: … and the rewritten file still holds every earlier entry',
    ['old', 'e1', 'e2'].every((id) => I.resolveAssignment(JSON.parse(disk.get('event-intents.json')), id).state === 'none'));
}

// ── item 16: the CLI read path never writes ──
{
  coldStart();
  S.runIntentCommand({ type: 'create', id: 'work', name: 'Work', parent: null });
  // Disk falls behind (a stale peer copy replaced it): the GUI path would
  // write the union back; the CLI path must not.
  disk.set('intents.json', JSON.stringify(I.emptyLww()));
  S.cloud.resetWrites();
  const st = S.peekIntentState();
  check('item 16: peekIntentState returns the union', I.intentsFromFile(st.intents).length === 1);
  check('item 16: peekIntentState writes nothing', S.cloud.writes === 0, S.cloud.writes);
  const cli = (await import('node:fs')).readFileSync(path.join(ROOT, 'src/main/cli.ts'), 'utf8');
  const i = cli.indexOf('async function cmdIntents(');
  check('item 16: cmdIntents reads through peekIntentState, never getIntentState',
    i > 0 && /peekIntentState\(\)/.test(cli.slice(i, i + 1500)) && !/getIntentState\(\)/.test(cli.slice(i, i + 1500)));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
