// The intents tab's side panel, by behaviour (review: the #21 checks were
// regex over source). Covers:
//   - panel ↔ map selection through history playback (panelReduce): the
//     panel stays open and read-only while viewing history, and on the way
//     back the panel's intent is pushed back into the map so the next Esc
//     closes it (item 6);
//   - a field's Esc / Enter stop propagation (never reach the map / app);
//   - read-only rendering: no edit affordance at all, a read-only chip;
//   - the chip counts like the map node, plus the subtree separately.
//
//   part of: npm run test:intents
import * as path from 'node:path';
import * as esbuild from 'esbuild';
import { ROOT, checker, loadShared } from './store-harness.mjs';

const S = await loadShared('src/renderer/src/intentPanelState.ts');
const T = checker();

// ── selection through history ──
{
  let st = S.PANEL_INIT; const pushed = [];
  const go = (e) => { const r = S.panelReduce(st, e); st = r.state; if (r.engineSelect !== undefined) pushed.push(r.engineSelect); };
  go({ type: 'select', id: 'pipe' });
  go({ type: 'past', past: true });
  T.check('history: panel stays on its intent and is read-only (past flag set)', st.selId === 'pipe' && st.past === true);
  go({ type: 'past', past: false });
  T.check('back to now: read-only cleared and the intent pushed back into the map', st.past === false && pushed.at(-1) === 'pipe');
  go({ type: 'select', id: null });   // the map's Esc (now that it has a selection again)
  T.check('then Esc on the map closes the panel', st.selId === null);
  go({ type: 'select', id: 'work' }); go({ type: 'close' });
  T.check('× closes and clears the map selection', st.selId === null && pushed.at(-1) === null);
}

// ── field keys ──
{
  const ev = (key, mods = {}) => { const e = { key, ...mods, stopped: 0, prevented: 0 }; e.stopPropagation = () => { e.stopped++; }; e.preventDefault = () => { e.prevented++; }; return e; };
  const calls = [];
  const on = { commit: () => calls.push('commit'), cancel: () => calls.push('cancel') };
  const esc = ev('Escape'); S.handleFieldKey(esc, false, on);
  T.check('field Esc: cancels and stops propagation (never reaches the map / app)', esc.stopped === 1 && esc.prevented === 1 && calls.at(-1) === 'cancel');
  const ent = ev('Enter'); S.handleFieldKey(ent, false, on);
  T.check('field Enter (one line): saves and stops propagation', ent.stopped === 1 && calls.at(-1) === 'commit');
  const ml = ev('Enter'); S.handleFieldKey(ml, true, on);
  T.check('field Enter (multi-line): a newline, nothing stopped', ml.stopped === 0 && calls.length === 2);
  const cmd = ev('Enter', { metaKey: true }); S.handleFieldKey(cmd, true, on);
  T.check('field ⌘Enter (multi-line): saves', cmd.stopped === 1 && calls.at(-1) === 'commit');
}

// ── counts ──
{
  const evs = [
    { id: 'a', start: '2026-12-01T10:00:00Z', end: '2026-12-01T11:00:00Z' },
    { id: 'b', start: '2026-12-02T10:00:00Z', end: '2026-12-02T10:30:00Z' },
    { id: 'c', start: '2026-12-03T10:00:00Z', end: '2026-12-03T12:00:00Z' },
    { id: 'a', start: '2026-12-01T10:00:00Z', end: '2026-12-01T11:00:00Z' },   // duplicate copy
    { id: 'd', start: '2026-12-04T00:00:00Z', end: '2026-12-05T00:00:00Z', allDay: true },
  ];
  const filed = { a: ['work'], b: ['pipe'], c: ['pipe', 'home'], d: ['work'] };
  const c = S.panelCounts(evs, (e) => filed[e.id] ?? null, 'work', new Set(['work', 'studio', 'pipe']));
  T.check('chip: own = filed directly (as the map node), duplicates and all-day left out', c.own === 1 && c.ownMin === 60);
  T.check('chip: with sub-intents counted separately', c.withSub === 3);
}

// ── read-only rendering (the real component, server-rendered) ──
{
  const out = await esbuild.build({
    stdin: {
      contents: `import { renderToStaticMarkup } from 'react-dom/server';
        import { createElement } from 'react';
        import { IntentSidePanel } from ${JSON.stringify(path.join(ROOT, 'src/renderer/src/components/IntentSidePanel.tsx'))};
        export const render = (props) => renderToStaticMarkup(createElement(IntentSidePanel, props));`,
      resolveDir: ROOT, loader: 'tsx',
    },
    bundle: true, format: 'cjs', platform: 'node', write: false, jsx: 'automatic',
    alias: { '@shared': path.join(ROOT, 'src/shared') },
  });
  const fs = await import('node:fs'); const os = await import('node:os'); const { createRequire } = await import('node:module');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-panel-'));
  fs.writeFileSync(path.join(tmp, 'panel.cjs'), out.outputFiles[0].text);
  const P = createRequire(import.meta.url)(path.join(tmp, 'panel.cjs'));
  fs.rmSync(tmp, { recursive: true, force: true });
  const intent = { id: 'pipe', name: 'Agent pipeline', parent: null, color: '#4a6fa5', archived: false, order: 0, createdAt: 0 };
  const store = { events: [], olderEvents: [], resolve: () => ({ state: 'unfiled' }), intents: [intent], byId: new Map([['pipe', intent]]), run: async () => ({ ok: true }) };
  const props = (readOnly, extra = {}) => ({ store, intent: { ...intent, ...extra }, readOnly, notes: [], onClose() {}, onOpenPage() {}, onOpenNote() {}, onOpenEvent() {}, onFieldDone() {} });
  const live = P.render(props(false));
  const ro = P.render(props(true));
  const roFilled = P.render(props(true, { goal: 'Ship it', description: 'Two\nlines' }));
  T.check('live: empty fields offer "Add a goal" / "Add a description"', /isp-add[^>]*>Add a goal</.test(live) && /Add a description/.test(live));
  T.check('history (read-only): no add buttons, no editable values, a read-only chip', !/isp-add/.test(ro) && !/isp-v[^"]* ed/.test(roFilled) && /Read-only while viewing history/.test(ro));
  T.check('history (read-only): the goal / description are still shown', /Ship it/.test(roFilled) && /Two\nlines/.test(roFilled));
}
T.done();
