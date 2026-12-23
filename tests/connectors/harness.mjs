// Shared by the connector suites: bundles the real modules, and builds one
// "Mac" — the real service, drafts and refs merge — around a fake or a Slack
// connector, with files, clock and Keychain in memory.
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const built = await esbuild.build({
  stdin: {
    contents: ['src/shared/connectors.ts', 'src/main/connectorService.ts', 'src/main/connectorDrafts.ts', 'src/main/connectors/types.ts',
      'src/main/connectors/fake.ts', 'src/main/connectors/slack.ts'].map((f) => `export * from ${JSON.stringify(path.join(ROOT, f))};`).join('\n')
      + `\nexport { emptyLww, mergeLww, lwwSignature } from ${JSON.stringify(path.join(ROOT, 'src/shared/intents.ts'))};`,
    resolveDir: ROOT, loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'node', write: false,
  alias: { '@shared': path.join(ROOT, 'src/shared') },
});
// Bundling with no electron stub is itself a check: these files may not import it.
export const M = await import('data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].text).toString('base64'));

export const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
export const T0 = Date.UTC(2026, 11, 22, 2, 0);

export function clock(start = T0) { const c = () => c.t; c.t = start; return c; }

/** `mac.disk` survives `restart(mac)`; everything else is one run of yCal. */
export function mac(o = {}) {
  const now = o.now ?? clock();
  const disk = o.disk ?? { refs: M.emptyLww(), drafts: null, aside: 0 };
  const m = { now, disk, on: o.on ?? true, blocked: false, draftsFail: false, refsFail: false, ahead: null, refWrites: 0, changes: 0, intents: new Set(['office', 'hiring']), archived: new Set() };
  m.connector = o.connector ?? M.createFakeConnector({ clock: now });
  m.service = new M.ConnectorService({
    enabled: () => m.on,
    connectors: [m.connector],
    drafts: new M.ConnectorDrafts({
      read: () => disk.drafts,
      write: (b) => { if (m.draftsFail) throw new Error('disk full'); disk.drafts = b; },
      setAside: () => { disk.aside++; disk.drafts = null; },
    }),
    refs: {
      // Like the real store: a failed write leaves memory (`ahead`) ahead of the disk.
      get: () => m.ahead ?? disk.refs,
      commit: (ops) => {
        if (m.blocked) return false;
        if (!ops.length && !m.ahead) return true;
        m.ahead = M.applyRefOps(m.ahead ?? disk.refs, ops, now());
        if (m.refsFail) throw new Error('disk full');
        m.refWrites++; disk.refs = m.ahead; m.ahead = null; return true;
      },
    },
    intentExists: (id) => m.intents.has(id), liveIntents: () => (id) => m.intents.has(id) && !m.archived.has(id),
    now, changed: () => { m.changes++; },
  });
  return m;
}
export const restart = (m, o = {}) => mac({ now: m.now, disk: m.disk, connector: m.connector, ...o });
/** Two Macs' files meet, in both directions. */
export function sync(a, b) { const u = M.mergeLww(a.disk.refs, b.disk.refs); a.disk.refs = u; b.disk.refs = M.mergeLww(b.disk.refs, u); }

export const PRIYA = { source: 'slack', id: 'U1', kind: 'person', name: 'Priya Nair' };
export const JONAS = { source: 'slack', id: 'U2', kind: 'person', name: 'Jonas Reed' };
export const OFFICE = { source: 'slack', id: 'C1', kind: 'channel', name: '#office-move' };

let n = 0;
export const draft = (o) => ({ id: `d${++n}`, intentId: 'office', row: null, target: null, text: 'Hello', ...o });
export async function write(m, o) {
  const d = draft(o);
  const saved = m.service.saveDraft(d);
  if (!saved.ok) throw new Error(saved.error);
  return { d, result: await m.service.send(d.id, { text: d.text, target: d.target, row: d.row }) };
}
export const rows = (m) => m.service.view().rows;
export const texts = (row) => row.messages.map((x) => x.text);
/** One round of reading, whatever was read lately. */
export async function readNow(m, ms = 31_000) { m.now.t += ms; m.service.focus([]); m.service.focus(rows(m).map((r) => r.key)); await m.service.tick(); await m.service.tick(); }

export function checker() {
  const s = { pass: 0, fail: 0 };
  s.check = (name, ok, info) => {
    if (ok) { s.pass++; console.log(`ok       ${name}`); } else { s.fail++; console.error(`FAIL     ${name}${info !== undefined ? `\n  got ${JSON.stringify(info)}` : ''}`); }
  };
  s.done = () => { console.log(`\n${s.pass} passed, ${s.fail} failed`); process.exit(s.fail === 0 ? 0 : 1); };
  return s;
}
