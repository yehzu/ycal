// useIntents — the renderer's view of intents.json + event-intents.json
// (src/main/intentsStore.ts), plus everything the inbox / intent page
// derive from them. All writes go through `run(cmd)`: main validates and
// stamps; the renderer never ships whole files.
//
// With zero intents, `hasIntents` is false and the hook fetches nothing,
// so the UI stays exactly as before (only the "+ Intent" entry shows).

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  CalendarEvent, CalendarSummary, MeetingNoteSummary, MergeCriteria,
} from '@shared/types';
import {
  INTENT_BACKFILL_DAYS, activeIntents, buildInbox, emptyLww, heuristicGuesses,
  inboxSince, intentsFromFile, isFreshUnfiled, isIntentArchived, resolveAssignment,
  type GuessHistoryItem, type Intent, type IntentCommand, type IntentState,
  type InboxRow, type ResolvedAssignment,
} from '@shared/intents';
import { dedupEvents } from '@shared/dedup';
import { calKey } from './store';
import { type CalRoles, isExcludedFromAgenda } from './calRoles';

const EMPTY: IntentState = { intents: emptyLww(), assign: emptyLww() };
const DAY = 24 * 60 * 60 * 1000;

export interface IntentRowView {
  event: CalendarEvent;
  assignment: ResolvedAssignment;
  endMs: number;
  startMs: number;
  guesses: string[];
  fresh: boolean;
  note: MeetingNoteSummary | null;
}

export interface IntentsStore {
  state: IntentState;
  intents: Intent[];            // all (archived included)
  active: Intent[];
  byId: Map<string, Intent>;
  hasIntents: boolean;
  since: number | null;
  run: (cmd: IntentCommand) => Promise<{ ok: true; id?: string } | { ok: false; error: string }>;
  /** Events the inbox / intent page read (own window ∪ the calendar's). */
  events: CalendarEvent[];
  unfiled: IntentRowView[];
  filed: IntentRowView[];
  freshIds: Set<string>;
  resolve: (e: Pick<CalendarEvent, 'id' | 'recurringEventId'>) => ResolvedAssignment;
  guessesFor: (e: CalendarEvent) => string[];
  isLive: (id: string) => boolean;
}

interface Inputs {
  calendarEvents: CalendarEvent[];
  calendars: CalendarSummary[];
  accountsActive: Record<string, boolean>;
  calVisible: Record<string, boolean>;
  calRoles: CalRoles;
  mergeCriteria: MergeCriteria;
  notes: MeetingNoteSummary[];
  now: Date;
}

export function useIntents(p: Inputs): IntentsStore {
  const [state, setState] = useState<IntentState>(EMPTY);
  useEffect(() => {
    let alive = true;
    void window.ycal.intentsGet?.().then((s) => { if (alive && s) setState(s); });
    const off = window.ycal.onIntentsChanged?.((s) => setState(s));
    return () => { alive = false; off?.(); };
  }, []);

  const run = useCallback(async (cmd: IntentCommand) => {
    const r = await window.ycal.intentsCommand(cmd);
    if (r.ok) { setState(r.state); return { ok: true as const, id: r.id }; }
    return { ok: false as const, error: r.error };
  }, []);

  const intents = useMemo(() => intentsFromFile(state.intents), [state.intents]);
  const active = useMemo(() => activeIntents(intents), [intents]);
  const byId = useMemo(() => new Map(intents.map((i) => [i.id, i])), [intents]);
  const hasIntents = intents.length > 0;
  const since = useMemo(() => inboxSince(state.intents, state.assign), [state.intents, state.assign]);

  // Own window (independent of where the calendar is paged to): from the
  // inbox start (≤ 14 days back + slack) to 90 days ahead for "Next".
  const [ownEvents, setOwnEvents] = useState<CalendarEvent[]>([]);
  const nowHour = Math.floor(p.now.getTime() / (60 * 60 * 1000));
  const fetchSeq = useRef(0);
  useEffect(() => {
    if (!hasIntents || since === null) { setOwnEvents([]); return; }
    const nowMs = nowHour * 60 * 60 * 1000;
    const from = Math.min(since, nowMs - (INTENT_BACKFILL_DAYS + 1) * DAY);
    const seq = ++fetchSeq.current;
    void window.ycal.listEvents({
      timeMin: new Date(from).toISOString(),
      timeMax: new Date(nowMs + 90 * DAY).toISOString(),
    }).then((res) => {
      if (seq !== fetchSeq.current || !res.ok) return;
      setOwnEvents(res.events);
    });
  }, [hasIntents, since, nowHour]);

  const events = useMemo(() => {
    if (!hasIntents) return [];
    const visible = ownEvents.filter((e) => p.accountsActive[e.accountId] && p.calVisible[calKey(e.accountId, e.calendarId)]);
    const mine = dedupEvents(visible, p.calendars, p.mergeCriteria);
    const out = new Map<string, CalendarEvent>();
    for (const e of [...mine, ...p.calendarEvents]) {
      if (isExcludedFromAgenda(e, p.calRoles)) continue;
      if (!out.has(e.id)) out.set(e.id, e);
    }
    return [...out.values()];
  }, [hasIntents, ownEvents, p.calendarEvents, p.accountsActive, p.calVisible, p.calendars, p.mergeCriteria, p.calRoles]);

  const notesById = useMemo(() => new Map(p.notes.map((n) => [n.eventId, n])), [p.notes]);
  const resolve = useCallback(
    (e: Pick<CalendarEvent, 'id' | 'recurringEventId'>) => resolveAssignment(state.assign, e.id, e.recurringEventId),
    [state.assign],
  );
  const isLive = useCallback((id: string) => byId.has(id) && !isIntentArchived(intents, id), [byId, intents]);

  // Past confirmed events = the history the local heuristics learn from.
  const history = useMemo<GuessHistoryItem[]>(() => {
    if (!hasIntents) return [];
    const out: GuessHistoryItem[] = [];
    for (const e of events) {
      const a = resolveAssignment(state.assign, e.id, e.recurringEventId);
      if (a.state !== 'filed') continue;
      out.push({
        title: e.title,
        recurringEventId: e.recurringEventId,
        attendees: (e.attendees ?? []).map((x) => x.email).filter(Boolean) as string[],
        ids: a.ids,
      });
    }
    return out;
  }, [hasIntents, events, state.assign]);

  const guessesFor = useCallback((e: CalendarEvent): string[] => {
    const n = notesById.get(e.id);
    const fromNote = (n?.intentGuesses ?? []).filter(isLive).slice(0, 3);
    if (fromNote.length) return fromNote;
    return heuristicGuesses({
      title: e.title,
      recurringEventId: e.recurringEventId,
      attendees: (e.attendees ?? []).map((x) => x.email).filter(Boolean) as string[],
    }, history, intents);
  }, [notesById, isLive, history, intents]);

  const { unfiled, filed, freshIds } = useMemo(() => {
    const nowMs = p.now.getTime();
    const r = buildInbox(events, state.assign, since, nowMs);
    const view = (row: InboxRow<CalendarEvent>): IntentRowView => ({
      ...row,
      guesses: row.assignment.state === 'unfiled' ? guessesFor(row.event) : [],
      fresh: isFreshUnfiled(row.endMs, row.assignment, nowMs),
      note: notesById.get(row.event.id) ?? null,
    });
    const u = r.unfiled.map(view);
    const f = r.filed.map(view);
    return { unfiled: u, filed: f, freshIds: new Set(u.filter((x) => x.fresh).map((x) => x.event.id)) };
  }, [events, state.assign, since, p.now, guessesFor, notesById]);

  return {
    state, intents, active, byId, hasIntents, since, run, events,
    unfiled, filed, freshIds, resolve, guessesFor, isLive,
  };
}
