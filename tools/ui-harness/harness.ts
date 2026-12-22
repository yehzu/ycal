// Installs a stub `window.ycal` backed by /__harness/data.json, then boots
// the real renderer entry. Writes (settings, overlay edits, rhythm drags)
// stay in memory for the session; nothing reaches disk or Google.

import { createResummarizeBatch } from '../../src/shared/resummarizeBatch';
import { applyIntentCommand, applyLwwOps, emptyLww, type IntentCommand, type IntentState } from '../../src/shared/intents';
import { seedDemoIntents } from '../../src/shared/demoData';
import {
  aliasFromLww, carryItems, diffChanges, keptNotice, revertEntry, revertibleChanges, touchedKeys, translateGroup, undoStacks,
  type CarryRequest, type HistoryEntry, type IntentHistory, type IntentOpBody,
} from '../../src/shared/intentOps';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

// Intents: seeded through the real command path (@shared/demoData, shared
// with main's YCAL_DEMO_DATA mode). ?intents=empty starts with none.
function seedIntents(demo: Json, empty: boolean): IntentState {
  return empty ? { intents: emptyLww(), assign: emptyLww() } : seedDemoIntents(demo);
}

// Intent history (T-743) in memory: a fictional history from June to the
// demo's "now", built through the real Apply translation, so the intents
// tab's timeline has something to show. The LWW file is the state.
function seedOps(demo: Json): Array<[number, IntentOpBody]> {
  if (!demo) return [];
  const at = (m: number, d: number, h = 10) => new Date(2026, m - 1, d, h).getTime();
  const c = demo.createdAt as number;
  const I = (id: string) => (demo.intents as Json[]).find((x) => x.id === id);
  const spec = (id: string, over: Json = {}) => ({ node: id, name: I(id)?.name ?? id, parent: I(id)?.parent ?? null, color: I(id)?.color ?? '#8a6d4f', order: 0, createdAt: c, ...over });
  const bodies: Array<[number, IntentOpBody]> = [
    ...['work', 'personal', 'family', 'body'].map((id, k): [number, IntentOpBody] => [at(6, 1, 9) + k, { kind: 'create', ...spec(id, { order: k }) }]),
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
  return bodies;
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
  // ?theme=dark — dark mode; ?audio=1 — every other demo note gets a fake
  // local audio path (Re-summarize then has meetings to run; the run is a stub).
  const latencyMs = Number(new URLSearchParams(location.search).get('latency')) || 0;
  const themeParam = new URLSearchParams(location.search).get('theme');
  if (themeParam === 'dark' || themeParam === 'light') ui = { ...ui, theme: themeParam };
  if (new URLSearchParams(location.search).get('audio') === '1') {
    Object.keys(data.noteBodies).sort().forEach((id, k) => {
      if (k % 2 === 0) data.noteBodies[id] = { ...data.noteBodies[id], audioFile: `/harness/${id}.m4a`, hasAudio: true };
    });
  }
  let rhythm: Json = data.rhythm;
  let overlay: Json = { version: 1, notes: {}, updatedAt: 0 };
  const emptyIntents = new URLSearchParams(location.search).get('intents') === 'empty';
  let intents: IntentState = seedIntents(data.intentsDemo, emptyIntents);
  const intentListeners = new Set<(s: IntentState) => void>();
  let entries: HistoryEntry[] = [];
  let seq = 0;
  const DEV = 'harness';
  const record = (e: Omit<HistoryEntry, 'id' | 't'>, t = Date.now()): string => {
    const id = `${DEV}:${++seq}`; entries = [...entries, { ...e, id, t }].sort((x, y) => x.t - y.t || (x.id < y.id ? -1 : 1)); return id;
  };
  const emit = (): IntentState => {
    intents = { ...intents, alias: aliasFromLww(intents.intents) };
    for (const fn of intentListeners) fn(intents);
    return intents;
  };
  if (!emptyIntents && data.intentsDemo) {
    let f = emptyLww();
    for (const [t, b] of seedOps(data.intentsDemo)) {
      const r = translateGroup(f, [b], t);
      if (!r.ok) continue;
      record({ kind: 'group', ops: [b], changes: diffChanges('i', f, r.intents, touchedKeys(f, r.intents)) }, t);
      f = r.intents;
    }
    intents = { ...intents, intents: f, alias: aliasFromLww(f) };
  }
  const revert = (target: string, dir: 'undo' | 'redo') => {
    const e = entries.find((x) => x.id === target)!;
    const r = revertEntry(intents.intents, intents.assign, revertibleChanges(e), dir, Date.now());
    intents = { ...intents, intents: r.intents, assign: r.assign };
    record({ kind: dir, target, changes: r.applied });
    const notice = keptNotice(r.kept);
    return Promise.resolve({ ok: true, state: emit(), ...(notice ? { notice } : {}) });
  };
  const ok = <T extends object>(v: T) => Promise.resolve({ ok: true, ...v });
  const batchListeners = new Set<(s: Json) => void>();
  const batch = createResummarizeBatch({
    resummarize: () => new Promise((r) => setTimeout(r, 700)),
    waitForegroundIdle: () => Promise.resolve(),
    isProcessing: () => false,
    onStatus: (st) => { for (const fn of batchListeners) fn(st); },
  });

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
    // ?mergedOn=1: the newest note was merged on another Mac, its recordings listed again once asked to unmerge
    notesList: () => {
      const n = data.notes[0];
      if (new URLSearchParams(location.search).get('mergedOn') && n && !n.mergedOn) n.mergedOn = { mergeId: 'm', hostname: 'MacBook-M5', unmerging: false };
      return ok({ notes: [...data.notes] });
    },
    recordingsAskUnmerge: (eventId: string) => {
      const i = data.notes.findIndex((x: Json) => x.id === eventId), n = data.notes[i];
      data.notes[i] = { ...n, mergedOn: { ...n.mergedOn, unmerging: true } };
      for (const [k, min] of [['meet-p1', 0], ['meet-p2', 49]] as const) data.notes.push({ ...n, id: k, eventId: k, title: 'abc-defg-hij', startedAt: n.startedAt + min * 60_000, mergedOn: undefined });
      return ok({ on: 'MacBook-M5' });
    },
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
    // Merge dialog (?merge=refused shows a refusal): the opened note plus two ad-hoc recordings of the same meeting.
    recordingsMergeCandidates: (eventId: string) => {
      const n = data.notes.find((x: Json) => x.id === eventId);
      const at = n?.startedAt ?? Date.now();
      const c = (key: string, from: number, to: number, o: Json = {}) => ({ key, eventId: key, title: 'abc-defg-hij', startedAt: at + from * 60_000, endedAt: at + to * 60_000, edited: [], sameMeet: true, blocked: null, ...o });
      return ok({ candidates: [
        c('self', 0, 42, { eventId, title: n?.title, edited: ['summary', 'speakerNames'] }),
        c('meet-p2', 49, 110, { edited: ['segHtml'] }), c('meet-p3', 120, 140),
        c('meet-p4', 300, 320, { title: 'Hallway chat', sameMeet: false, blocked: 'started by hand — manual recordings never merge' }),
      ] });
    },
    recordingsMerge: (req: Json) => new Promise((r) => setTimeout(() => {
      if (new URLSearchParams(location.search).get('merge') === 'refused') { r({ ok: false, error: 'Drive already holds a note for this event (recorded on mac-mini); merging would overwrite it' }); return; }
      const id = req.into?.eventId ?? data.notes[0].id;
      if (!req.dryRun && data.noteBodies[id]) {
        const at = data.noteBodies[id].startedAt;
        data.noteBodies[id] = { ...data.noteBodies[id], merged: [
          { startedAt: at, endedAt: at + 42 * 60_000, edited: ['summary'], summary: ['Chapter one, **corrected** by hand.'], decisions: ['Meet again in January'], actions: [{ text: 'Send the reading list', owner: 'Me', done: false }] },
          { startedAt: at + 49 * 60_000, endedAt: at + 110 * 60_000, edited: [], summary: ['Chapters two to four.'], decisions: [], actions: [] },
        ],
        // ?outside=1: recorded again since; =blocked: one that can't be added
        ...(new URLSearchParams(location.search).get('outside') ? { outsideCount: 1, outside: [{ key: 'late', startedAt: at + 180 * 60_000, endedAt: at + 200 * 60_000, blocked: new URLSearchParams(location.search).get('outside') === 'blocked' ? 'it overlaps the recordings in the note' : null }] } : {}) };
        const row = data.notes.find((x: Json) => x.id === id);
        if (row && data.noteBodies[id].outsideCount) row.outsideCount = 1;
      }
      r({ ok: true, eventId: id, kept: [{ key: 'self', text: '2 speaker names, edited summary (given to the new summary)' }, { key: 'meet-p2', text: '13 edited lines' }].filter((k) => req.keys.includes(k.key)), terms: 7, notes: [] });
    }, 200)),
    recordingsUnmerge: (eventId: string, force?: boolean) => { if (!force && overlay.notes[eventId]?.segHtml) return Promise.resolve({ ok: false, error: 'edited since the merge', edited: ['segHtml'] }); const { merged: _m, ...n } = data.noteBodies[eventId]; data.noteBodies[eventId] = n; return ok({}); },
    recordingsAddToMerge: (eventId: string, _key: string, sure?: boolean) => new Promise((r) => setTimeout(() => {
      if (!sure && overlay.notes[eventId]?.summary) { r({ ok: false, error: 'edited', ask: ['summary'] }); return; }
      const { outside, outsideCount: _c, ...n } = data.noteBodies[eventId];
      data.noteBodies[eventId] = { ...n, merged: [...n.merged, { startedAt: outside[0].startedAt, endedAt: outside[0].endedAt, edited: [], summary: ['The late part.'], decisions: [], actions: [] }] };
      const row = data.notes.find((x: Json) => x.id === eventId); if (row) delete row.outsideCount;
      r({ ok: true });
    }, 300)),
    voiceprintReject: () => Promise.resolve({ ok: true }),
    recorderResummarize: () => new Promise((r) => setTimeout(() => r({ ok: true }), 600)),
    // The intent page's batch: the real @shared/resummarizeBatch with a fake 700 ms summary per item.
    recorderResummarizeBatch: (items: Json[]) => Promise.resolve({ ok: true, ...batch.enqueue(items) }),
    recorderResummarizeBatchCancel: () => Promise.resolve({ ok: true, cancelled: batch.cancel() }),
    recorderResummarizeBatchStatus: () => Promise.resolve(batch.status()),
    onRecorderResummarizeBatchChanged: (fn: (s: Json) => void) => { batchListeners.add(fn); return () => batchListeners.delete(fn); },
    intentsGet: () => Promise.resolve(intents),
    intentsCommand: (cmd: IntentCommand) => {
      const c = cmd.type === 'create' && !cmd.id ? { ...cmd, id: 'int_' + Math.random().toString(36).slice(2, 12) } : cmd;
      const before = intents.intents;
      const r = applyIntentCommand(intents, c, Date.now());
      if (!r.ok) return Promise.resolve(r);
      intents = { ...intents, assign: r.state.assign, intents: r.state.intents };
      const changes = diffChanges('i', before, r.state.intents, touchedKeys(before, r.state.intents));
      // As in main (intentsStore TREE_COMMANDS): goal / description are never history entries.
      if (changes.length && c.type !== 'goal' && c.type !== 'description') record({ kind: 'command', changes });
      // ?latency=<ms>: the push arrives first, the invoke resolves later (an IPC round trip).
      const st = emit();
      const res = { ok: true, state: st, ...(c.type === 'create' ? { id: c.id } : {}) };
      return latencyMs ? new Promise((r) => setTimeout(() => r(res), latencyMs)) : Promise.resolve(res);
    },
    intentsApplyGroup: (bodies: IntentOpBody[], carry?: CarryRequest[]) => {
      if (!Array.isArray(bodies) || !bodies.length) return Promise.resolve({ ok: false, error: 'nothing to apply' });
      const now = Date.now();
      const tx = translateGroup(intents.intents, bodies, now);
      if (!tx.ok) return Promise.resolve(tx);
      let assign = intents.assign;
      if (carry?.length) {
        const ci = carryItems(assign, carry, aliasFromLww(intents.intents));
        if (!ci.ok) return Promise.resolve(ci);
        assign = applyLwwOps(assign, ci.items.map((i) => ({ key: i.key, value: i.next })), now);
      }
      const changes = [...diffChanges('i', intents.intents, tx.intents, touchedKeys(intents.intents, tx.intents)), ...diffChanges('a', intents.assign, assign, touchedKeys(intents.assign, assign))];
      intents = { ...intents, intents: tx.intents, assign };
      const id = record({ kind: 'group', ops: bodies, changes });
      return Promise.resolve({ ok: true, state: emit(), id });
    },
    intentsUndo: (target?: string) => {
      const top = undoStacks(entries, DEV).done.at(-1);
      if (!top || (target && target !== top)) return Promise.resolve({ ok: false, error: 'nothing to undo' });
      return revert(top, 'undo');
    },
    intentsRedo: () => {
      const top = undoStacks(entries, DEV).redo.at(-1);
      if (!top) return Promise.resolve({ ok: false, error: 'nothing to redo' });
      return revert(top, 'redo');
    },
    intentsHistory: () => {
      const st = undoStacks(entries, DEV);
      const history: IntentHistory = { entries, intents: intents.intents, assign: intents.assign, canUndo: st.done.length > 0, canRedo: st.redo.length > 0 };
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
