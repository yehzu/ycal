// Installs a stub `window.ycal` backed by /__harness/data.json, then boots
// the real renderer entry. Writes (settings, overlay edits, rhythm drags)
// stay in memory for the session; nothing reaches disk or Google.

import { applyIntentCommand, emptyLww, type IntentCommand, type IntentState } from '../../src/shared/intents';
import { seedDemoIntents } from '../../src/shared/demoData';
import {
  bodySkips, importOpsFromLww, parseOpId, redoTarget, replayIntents, replayOps, undoTarget, unionOps,
  writeBackLww, type IntentHistory, type IntentOp, type IntentOpBody,
} from '../../src/shared/intentOps';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

// Intents: seeded through the real command path (@shared/demoData, shared
// with main's YCAL_DEMO_DATA mode). ?intents=empty starts with none.
function seedIntents(demo: Json, empty: boolean): IntentState {
  return empty ? { intents: emptyLww(), assign: emptyLww() } : seedDemoIntents(demo);
}

// The intent op log (T-743) in memory: a fictional history from June to the
// demo's "now", ending in exactly the demo tree, so the intents tab's
// timeline has something to show. Tree state is always the replay.
function seedOps(demo: Json): IntentOp[] {
  if (!demo) return [];
  const at = (m: number, d: number, h = 10) => new Date(2026, m - 1, d, h).getTime();
  const c = demo.createdAt as number;
  const I = (id: string) => (demo.intents as Json[]).find((x) => x.id === id);
  const spec = (id: string, over: Json = {}) => ({ node: id, name: I(id)?.name ?? id, parent: I(id)?.parent ?? null, color: I(id)?.color ?? '#8a6d4f', order: 0, createdAt: c, ...over });
  const snap = ['work', 'personal', 'family', 'body'].map((id, k) => ({ id, name: I(id).name, parent: I(id).parent, color: I(id).color, archived: false, order: k, createdAt: c }));
  const bodies: Array<[number, IntentOpBody]> = [
    [at(6, 1, 9), { kind: 'snapshot', intents: snap }],
    [at(7, 6), { kind: 'fork', ...spec('asurada', { order: 1 }) }],
    [at(7, 20), { kind: 'create', ...spec('tool', { name: 'Tooling budget', parent: 'work', color: '#8a6d4f', order: 9 }) }],
    [at(8, 3), { kind: 'fork', ...spec('gonexus', { name: 'Platform', order: 2 }) }],
    [at(8, 17), { kind: 'create', ...spec('ceo', { parent: 'personal', order: 5 }) }],
    [at(9, 1), { kind: 'create', ...spec('sdlc', { order: 3 }) }],
    [at(9, 15), { kind: 'fork', ...spec('sdlc-agents', { order: 1 }) }],
    [at(9, 29), { kind: 'fork', ...spec('sdlc-adopt', { order: 2 }) }],
    [at(10, 13), { kind: 'create', ...spec('oncall', { name: 'On-call rotation', parent: 'gonexus', color: '#b0605a', order: 1 }) }],
    [at(10, 27), { kind: 'merge', node: 'tool', into: 'sdlc' }],
    [at(11, 9), { kind: 'move', node: 'ceo', parent: 'work', order: 4 }],
    [at(11, 20), { kind: 'archive', node: 'oncall' }],
    [at(12, 2), { kind: 'rename', node: 'gonexus', name: 'GoNexus' }],
  ];
  return bodies.map(([t, b], k) => ({ ...b, id: `seed:${k + 1}`, t }) as IntentOp);
}

async function boot(): Promise<void> {
  const res = await fetch('/__harness/data.json');
  if (!res.ok) {
    document.body.textContent = 'harness data error: ' + (await res.text());
    return;
  }
  const data: Json = await res.json();

  // Optional frozen "now" (prototype data is pinned to 2026-12-17 10:30).
  // The clock still ticks from there.
  const nowParam = new URLSearchParams(location.search).get('now') ?? data.now;
  if (nowParam) {
    const offset = new Date(nowParam).getTime() - Date.now();
    const RealDate = Date;
    class FakeDate extends RealDate {
      constructor(...args: unknown[]) {
        if (args.length === 0) super(RealDate.now() + offset);
        else super(...(args as [string]));
      }
      static now(): number { return RealDate.now() + offset; }
    }
    (window as unknown as { Date: DateConstructor }).Date = FakeDate as unknown as DateConstructor;
  }

  const syncMode = new URLSearchParams(location.search).get('sync');
  let ui: Json = { theme: 'light', ...data.ui };
  const weekParam = new URLSearchParams(location.search).get('week');
  if (weekParam === 'monday' || weekParam === 'sunday') ui = { ...ui, weekStart: weekParam };
  let rhythm: Json = data.rhythm;
  let overlay: Json = { version: 1, notes: {}, updatedAt: 0 };
  const emptyIntents = new URLSearchParams(location.search).get('intents') === 'empty';
  let intents: IntentState = seedIntents(data.intentsDemo, emptyIntents);
  const intentListeners = new Set<(s: IntentState) => void>();
  let ops: IntentOp[] = emptyIntents ? [] : unionOps([seedOps(data.intentsDemo)]);
  let seq = 0;
  let seenT = ops.reduce((m, o) => Math.max(m, o.t), 0);
  const materialize = (): IntentState => {
    const st = replayOps(ops);
    const lww = writeBackLww(intents.intents, st, Math.max(Date.now(), seenT + 1), 0) ?? intents.intents;
    intents = { ...intents, intents: lww, alias: { ...st.alias } };
    for (const fn of intentListeners) fn(intents);
    return intents;
  };
  const append = (bodies: IntentOpBody[]): void => {
    for (const b of bodies) { seenT = Math.max(Date.now(), seenT + 1); ops = unionOps([ops, [{ ...b, id: `harness:${++seq}`, t: seenT } as IntentOp]]); }
  };
  if (ops.length) intents = { ...intents, intents: { version: 1, entries: {}, updatedAt: 0 } };
  if (ops.length) materialize();
  const ok = <T extends object>(v: T) => Promise.resolve({ ok: true, ...v });

  const impl: Record<string, (...a: Json[]) => unknown> = {
    isConfigured: () => Promise.resolve(true),
    listAccounts: () => Promise.resolve(data.accounts),
    listCalendars: () => ok({ calendars: data.calendars }),
    // ?sync=syncing keeps the fetch pending; ?sync=error returns a failure.
    listEvents: () => {
      if (syncMode === 'syncing') return new Promise(() => undefined);
      const failures = syncMode === 'error'
        ? [{
          accountId: data.accounts[0]?.id ?? 'a', calendarId: data.calendars[0]?.id ?? null,
          accountEmail: data.accounts[0]?.email ?? 'account', calendarName: data.calendars[0]?.name ?? null,
          message: 'HTTP 503 Service Unavailable', transient: false, needsReauth: false,
        }]
        : [];
      return ok({ events: data.events, failures });
    },
    getUiSettings: () => Promise.resolve(ui),
    setUiSettings: (next: Json) => { ui = { ...ui, ...next }; return Promise.resolve({ ok: true }); },
    getWeatherUrl: () => Promise.resolve(data.weather.length ? 'harness://weather' : null),
    getWeather: () => ok({ days: data.weather }),
    rhythmGet: () => Promise.resolve(rhythm),
    rhythmSetOverride: (date: string, patch: Json) => {
      rhythm = { ...rhythm, overrides: { ...rhythm.overrides, [date]: { ...(rhythm.overrides[date] ?? {}), ...patch } } };
      return ok({ data: rhythm });
    },
    rhythmClearOverride: (date: string) => {
      const o = { ...rhythm.overrides }; delete o[date];
      rhythm = { ...rhythm, overrides: o };
      return ok({ data: rhythm });
    },
    rhythmSetDefault: () => ok({ data: rhythm }),
    notesList: () => ok({ notes: data.notes }),
    notesListLocal: () => ok({ notes: data.notes }),
    noteGet: ({ eventId }: Json) => (data.noteBodies[eventId]
      ? ok({ note: data.noteBodies[eventId] })
      : Promise.resolve({ ok: false, error: 'no note' })),
    notesGetOverlay: () => Promise.resolve(overlay),
    notesSetOverlay: ({ eventId, ops, overlay: whole }: Json) => {
      const cur = { ...(overlay.notes[eventId] ?? {}) };
      if (whole) Object.assign(cur, whole);
      for (const op of ops ?? []) {
        if (op.key) {
          const m = { ...(cur[op.field] ?? {}) };
          if (op.remove) delete m[op.key]; else m[op.key] = op.value;
          cur[op.field] = m;
        } else if (op.remove) delete cur[op.field];
        else cur[op.field] = op.value;
      }
      overlay = { ...overlay, notes: { ...overlay.notes, [eventId]: cur }, updatedAt: Date.now() };
      return Promise.resolve({ ok: true, file: overlay });
    },
    voiceprintReject: () => Promise.resolve({ ok: true }),
    intentsGet: () => Promise.resolve(intents),
    intentsCommand: (cmd: IntentCommand) => {
      const c = cmd.type === 'create' && !cmd.id ? { ...cmd, id: 'int_' + Math.random().toString(36).slice(2, 12) } : cmd;
      const r = applyIntentCommand(intents, c, Date.now());
      if (!r.ok) return Promise.resolve(r);
      // Settings keeps immediate-apply: tree edits become ops (here via the
      // import rule), assignments stay LWW.
      const imports = importOpsFromLww(r.state.intents, replayOps(ops));
      intents = { ...intents, assign: r.state.assign, intents: r.state.intents };
      if (imports.length) { seenT = Math.max(Date.now(), seenT + 1); ops = unionOps([ops, imports.map((o) => ({ ...o, t: seenT }))]); }
      materialize();
      return Promise.resolve({ ok: true, state: intents, ...(c.type === 'create' ? { id: c.id } : {}) });
    },
    intentsApplyGroup: (bodies: IntentOpBody[]) => {
      if (!Array.isArray(bodies) || !bodies.length) return Promise.resolve({ ok: false, error: 'nothing to apply' });
      const group: IntentOpBody = { kind: 'group', ops: bodies };
      const skips = bodySkips(ops, group, Math.max(Date.now(), seenT + 1));
      if (skips.length) return Promise.resolve({ ok: false, error: `cannot apply: ${skips.map((x) => `#${(x.sub ?? 0) + 1} ${x.kind} (${x.reason})`).join(', ')}` });
      append([group]);
      return Promise.resolve({ ok: true, state: materialize() });
    },
    intentsUndo: (target?: string) => {
      const id = target ?? undoTarget(ops);
      if (!id) return Promise.resolve({ ok: false, error: 'nothing to undo' });
      append([{ kind: 'undo', target: id }]);
      return Promise.resolve({ ok: true, state: materialize() });
    },
    intentsRedo: () => {
      const id = redoTarget(ops);
      if (!id) return Promise.resolve({ ok: false, error: 'nothing to redo' });
      append([{ kind: 'undo', target: id }]);
      return Promise.resolve({ ok: true, state: materialize() });
    },
    intentsHistory: (index?: number) => {
      const all = replayOps(ops);
      const skipped = new Set(all.skipped.map((x) => x.id));
      const idx = typeof index === 'number' ? Math.max(-1, Math.min(ops.length - 1, index)) : ops.length - 1;
      const at = replayOps(ops, idx);
      const history: IntentHistory = {
        ops: ops.map((op) => ({ id: op.id, t: op.t, kind: op.kind, device: parseOpId(op.id).device, reverted: all.reverted.has(op.id), skipped: skipped.has(op.id), op })),
        index: idx, intents: replayIntents(at), alias: at.alias,
        canUndo: undoTarget(ops) !== null, canRedo: redoTarget(ops) !== null,
      };
      return Promise.resolve({ ok: true, history });
    },
    onIntentsChanged: (fn: (s: IntentState) => void) => { intentListeners.add(fn); return () => intentListeners.delete(fn); },
    glossaryGet: () => Promise.resolve({ version: 1, entries: [], updatedAt: 0 }),
    eventGlossaryGet: () => ok({ glossary: { eventId: '', entries: [] } }),
    cloudGetStorageInfo: () => Promise.resolve({ effective: 'local', preferred: 'local', dir: '(harness)', icloudAvailable: false }),
    driveSyncGetStatus: () => Promise.resolve({ enabled: false, accountId: null, state: 'idle', lastError: null, lastPushedAt: null, lastPulledAt: null }),
    tasksGetProviderInfo: () => Promise.resolve({ id: 'markdown', displayName: 'Markdown', hasCredentials: false, credentialsHint: '' }),
    tasksListProviders: () => Promise.resolve([]),
    tasksList: () => ok({ tasks: [], projects: [] }),
    tasksGetLocal: () => Promise.resolve({ scheduled: {}, doneOn: {} }),
    recorderList: () => Promise.resolve([]),
    recorderListRecent: () => Promise.resolve([]),
    meetingArchiveList: () => ok({ archives: [] }),
    updateGetStatus: () => Promise.resolve({ state: 'idle' }),
  };

  const stub = new Proxy(impl, {
    get(target, prop: string) {
      if (prop in target) return target[prop];
      // Event subscriptions: return an unsubscribe.
      if (/^on[A-Z]/.test(prop)) return () => () => undefined;
      // Unknown calls: lists answer [], everything else a refusal the UI
      // already handles (no Electron here).
      if (/list|recent/i.test(prop)) return () => Promise.resolve([]);
      return () => Promise.resolve({ ok: false, error: 'not available in harness' });
    },
  });
  (window as unknown as { ycal: unknown }).ycal = stub;
  document.documentElement.setAttribute('data-harness', '1');
  await import('../../src/renderer/src/main.tsx');
}

void boot();
