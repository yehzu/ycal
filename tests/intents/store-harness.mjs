// Shared by store.mjs / store-oplog.mjs: bundles src/main/intentsStore.ts
// against an in-memory cloudStore stub (real readJsonStrict semantics:
// missing / corrupt / ok, plus the synced `intent-ops/` directory). Each
// call loads a FRESH module instance with its own "disk" — one per
// simulated Mac — so two devices can run in one process.
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const stub = (device) => `
export const disk = new Map();
export const dirs = new Map();
export const device = ${JSON.stringify(device)};
export let minted = false;
export let writes = 0;
// iCloud-evicted entries: 'intents.json' or 'intent-ops/<name>' — the body is
// gone from disk/dirs, a \`.<name>.icloud\` placeholder stands in its place.
export const placeholders = new Set();
let seqHighMark = 0;
export function seqHigh() { return seqHighMark; }
// A brand-new device: no id minted, nothing ever written (tests' cold start with wiped dirs).
export function resetDevice() { minted = false; seqHighMark = 0; }
export function resetWrites() { writes = 0; }
export function readJsonStrict(name) {
  if (!disk.has(name)) return { status: placeholders.has(name) ? 'corrupt' : 'missing', data: null };
  const body = disk.get(name);
  if (!body) return { status: 'corrupt', data: null };
  try { return { status: 'ok', data: JSON.parse(body) }; } catch { return { status: 'corrupt', data: null }; }
}
export function writeJson(name, data) {
  const body = JSON.stringify(data, null, 2);
  if (disk.get(name) === body) return;
  writes++; disk.set(name, body);
}
const dirOf = (d) => { if (!dirs.has(d)) dirs.set(d, new Map()); return dirs.get(d); };
export function ownDirFileName() { minted = true; return device + '.json'; }
export function peekOwnDirFileName() { return minted ? device + '.json' : null; }
export function readOwnDirFile(d) { if (!minted) return null; const m = dirOf(d); return m.has(device + '.json') ? m.get(device + '.json') : null; }
export function isOwnDirName(n) { if (!minted) return false; if (n === device + '.json') return true; const mid = n.startsWith(device + '.') && n.endsWith('.json') ? n.slice(device.length + 1, -5) : ''; return mid.length > 0 && [...mid].every((c) => c >= '0' && c <= '9'); }
export function ownDirSegmentName(k) { minted = true; return device + '.' + k + '.json'; }
export function writeOwnDirFile(d, body, seg) { const m = dirOf(d); const n = seg ?? ownDirFileName(); if (!isOwnDirName(n)) throw new Error('not own ' + n); if (m.get(n) === body) return; writes++; m.set(n, body); }
export function readOwnDirFileStrict(d, seg) {
  if (!minted) return { status: 'none' };
  const m = dirOf(d), own = seg ?? device + '.json';
  if (m.has(own)) return m.get(own) ? { status: 'ok', body: m.get(own) } : { status: 'unreadable' };
  return { status: placeholders.has(d + '/' + own) ? 'placeholder' : 'missing' };
}
export function dirPlaceholders(d) {
  const m = dirOf(d);
  return [...placeholders].filter((k) => k.startsWith(d + '/')).map((k) => k.slice(d.length + 1)).filter((n) => !m.get(n)).sort();
}
export function getOwnDirSeqHigh() { return seqHighMark; }
export function raiseOwnDirSeqHigh(d, n) { if (n > seqHighMark) seqHighMark = n; }
export function listDirFiles(d) { return [...dirOf(d).entries()].filter(([, b]) => b).sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, body]) => ({ name, body })); }
`;

let n = 0;
/**
 * `opts.entry` / `opts.shared`: bundle another copy of the store (e.g. the
 * 0.8.58 sources extracted with `git show`) against the same stub.
 */
export async function loadStore(device = 'dev-aaaaaaaa', opts = {}) {
  const entry = opts.entry ?? path.join(ROOT, 'src/main/intentsStore.ts');
  const shared = opts.shared ?? path.join(ROOT, 'src/shared');
  const built = await esbuild.build({
    stdin: {
      contents: `export * from ${JSON.stringify(entry)};
                 export * as cloud from 'stub-cloud';
                 export const __instance = ${++n};`,
      resolveDir: ROOT, loader: 'ts',
    },
    bundle: true, format: 'esm', platform: 'node', write: false,
    alias: { '@shared': shared },
    plugins: [{
      name: 'stub-cloud',
      setup(b) {
        b.onResolve({ filter: /^(\.\/cloudStore|stub-cloud)$/ }, () => ({ path: 'stub-cloud', namespace: 'stub' }));
        b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: stub(device), loader: 'js' }));
      },
    }],
  });
  return import('data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].text).toString('base64'));
}

export async function loadShared(file) {
  return import('data:text/javascript;base64,' + Buffer.from((await esbuild.build({
    entryPoints: [path.join(ROOT, file)], bundle: true, format: 'esm', platform: 'node', write: false,
    alias: { '@shared': path.join(ROOT, 'src/shared') },
  })).outputFiles[0].text).toString('base64'));
}

export function checker() {
  const s = { pass: 0, fail: 0 };
  s.check = (name, ok, info) => {
    if (ok) { s.pass++; console.log(`ok       ${name}`); }
    else { s.fail++; console.error(`FAIL     ${name}${info !== undefined ? `\n  got ${JSON.stringify(info)}` : ''}`); }
  };
  s.done = () => { console.log(`\n${s.pass} passed, ${s.fail} failed`); process.exit(s.fail === 0 ? 0 : 1); };
  return s;
}
