// Dev-only demo-data mode: lets a reviewer run the REAL Electron app against
// an isolated userData with fictional data and no Google sign-in.
//
// The dataset is the harness's (tools/ui-harness/demo-intents.mjs) — one
// dataset for both. This file holds the pure parts: the gate, the time shift
// and the intents seed. Main wires them in src/main/demoData.ts.
//
// GATE: on only when YCAL_DEMO_DATA is set AND the app is not packaged. A
// packaged build ignores the variable entirely (tests/intents covers it).

import { applyIntentCommand, emptyLww, type IntentCommand, type IntentState } from './intents';

export function demoDataActive(env: Record<string, string | undefined>, isPackaged: boolean): boolean {
  if (isPackaged) return false;
  const v = (env.YCAL_DEMO_DATA ?? '').trim();
  return v !== '' && v !== '0' && v.toLowerCase() !== 'false';
}

/** Start with zero intents (the empty state) instead of the seeded tree. */
export function demoStartsEmpty(env: Record<string, string | undefined>): boolean {
  const v = (env.YCAL_DEMO_EMPTY ?? '').trim();
  return v !== '' && v !== '0' && v.toLowerCase() !== 'false';
}

const pad = (n: number): string => String(n).padStart(2, '0');
const isoLocal = (d: Date): string =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:00`;

/** Shift a local ISO string ('YYYY-MM-DDTHH:MM:SS', no zone) by ms. */
export function shiftLocalIso(s: string, ms: number): string {
  const t = new Date(s).getTime();
  return Number.isFinite(t) ? isoLocal(new Date(t + ms)) : s;
}

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

/**
 * Move the whole dataset so its pinned "now" becomes `realNow` (to the
 * minute). Every relative timing survives — the meeting that "just ended"
 * still ended 20 minutes ago (red dot), the intents were still created four
 * days back (Backfill has something to pull in) — only clock times and
 * weekdays move. All-day events move by whole days so they stay all-day.
 */
export function shiftDemoData(data: Json, realNow: number): Json {
  const pinned = new Date(data.now).getTime();
  const ms = Math.round((realNow - pinned) / 60_000) * 60_000;
  const dayMs = Math.round(ms / 86_400_000) * 86_400_000;
  const sh = (v: number | null | undefined): number | null | undefined => (typeof v === 'number' ? v + ms : v);
  const events = (data.events as Json[]).map((e) => {
    const by = e.allDay ? dayMs : ms;
    return { ...e, start: shiftLocalIso(e.start, by), end: shiftLocalIso(e.end, by) };
  });
  const fixNote = (n: Json): Json => {
    const startedAt = sh(n.startedAt) as number;
    return {
      ...n, startedAt, updatedAt: sh(n.updatedAt), date: isoLocal(new Date(startedAt)).slice(0, 10),
      ...('transcribedAt' in n ? { transcribedAt: sh(n.transcribedAt), noteAt: sh(n.noteAt) } : {}),
    };
  };
  const noteBodies: Json = {};
  for (const [k, v] of Object.entries(data.noteBodies ?? {})) noteBodies[k] = fixNote(v);
  return {
    ...data,
    now: isoLocal(new Date(pinned + ms)),
    events,
    notes: (data.notes as Json[]).map(fixNote),
    noteBodies,
    intentsDemo: data.intentsDemo ? { ...data.intentsDemo, createdAt: data.intentsDemo.createdAt + ms } : undefined,
  };
}

/**
 * The seeded intent tree + filings, built through the real command path
 * (validation + clocks). Shared by the harness and main's demo mode.
 */
export function seedDemoIntents(demo: Json): IntentState {
  let st: IntentState = { intents: emptyLww(), assign: emptyLww() };
  if (!demo) return st;
  let t = demo.createdAt as number;
  const run = (cmd: IntentCommand): void => {
    const r = applyIntentCommand(st, cmd, t++);
    if (r.ok) st = r.state;
  };
  for (const i of demo.intents) run({ type: 'create', id: i.id, name: i.name, parent: i.parent, color: i.color });
  for (const a of demo.assign) {
    run(a.none
      ? { type: 'none', eventId: a.eventId }
      : { type: 'assign', eventId: a.eventId, seriesId: a.seriesId ?? null, ids: a.ids });
  }
  return st;
}
