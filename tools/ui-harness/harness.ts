// Installs a stub `window.ycal` backed by /__harness/data.json, then boots
// the real renderer entry. Writes (settings, overlay edits, rhythm drags)
// stay in memory for the session; nothing reaches disk or Google.

import { applyIntentCommand, emptyLww, type IntentCommand, type IntentState } from '../../src/shared/intents';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

// Intents: seeded through the real command path so the demo exercises the
// same validation + per-entry clocks main uses. ?intents=empty starts with
// none (the 0.8.57 look plus the single "+ Intent" entry).
function seedIntents(demo: Json, empty: boolean): IntentState {
  let st: IntentState = { intents: emptyLww(), assign: emptyLww() };
  if (!demo || empty) return st;
  let t = demo.createdAt as number;
  const run = (cmd: IntentCommand): void => {
    const r = applyIntentCommand(st, cmd, t++);
    if (r.ok) st = r.state; else console.warn('[harness] intents seed:', cmd, r.error);
  };
  for (const i of demo.intents) run({ type: 'create', id: i.id, name: i.name, parent: i.parent, color: i.color });
  for (const a of demo.assign) {
    run(a.none ? { type: 'none', eventId: a.eventId } : { type: 'assign', eventId: a.eventId, seriesId: a.seriesId ?? null, ids: a.ids });
  }
  return st;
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
  let intents: IntentState = seedIntents(data.intentsDemo, new URLSearchParams(location.search).get('intents') === 'empty');
  const intentListeners = new Set<(s: IntentState) => void>();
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
      intents = r.state;
      return Promise.resolve({ ok: true, state: intents, ...(c.type === 'create' ? { id: c.id } : {}) });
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
