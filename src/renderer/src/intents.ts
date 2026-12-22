// useIntents — the renderer's view of intents.json + event-intents.json
// (src/main/intentsStore.ts), plus everything the inbox / intent page
// derive from them. All writes go through `run(cmd)`: main validates and
// stamps; the renderer never ships whole files.
//
// With zero intents, `hasIntents` is false, the hook fetches nothing and its
// return value stays referentially stable — so the contexts built on it
// re-render nothing and the UI costs what 0.8.57 cost.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  CalendarEvent, CalendarSummary, MeetingNoteSummary, MergeCriteria,
} from '@shared/types';
import {
  activeIntents, buildGuessIndex, buildInbox, emptyLww, groupUnfiledSeries, guessFromIndex,
  inboxSince, intentsFromFile, isFreshUnfiled, isIntentArchived, resolveAssignment,
  type GuessHistoryItem, type Intent, type IntentCommand, type IntentState,
  type InboxRow, type ResolvedAssignment,
} from '@shared/intents';
import type { CarryRequest, IntentOpBody } from '@shared/intentOps';
import { dedupEvents } from '@shared/dedup';
import { olderIntentEvents, windowIntentEvents } from './intentEvents';
import { calKey } from './store';
import { type CalRoles, isExcludedFromAgenda } from './calRoles';

const EMPTY: IntentState = { intents: emptyLww(), assign: emptyLww() };
const DAY = 24 * 60 * 60 * 1000;
/** Inbox / filed-list / fetch horizon (review item 5). Older: intent page, on demand. */
export const INTENT_WINDOW_DAYS = 60;
const AHEAD_DAYS = 90;
const NO_ROWS: IntentRowView[] = [];
const NO_EVENTS: CalendarEvent[] = [];
const NO_IDS: Set<string> = new Set();
const NO_NOTES: Map<string, MeetingNoteSummary> = new Map();

export interface IntentRowView {
  event: CalendarEvent;
  assignment: ResolvedAssignment;
  endMs: number;
  startMs: number;
  guesses: string[];
  fresh: boolean;
  note: MeetingNoteSummary | null;
  /** Unfiled instances of a rule-less series folded into this row (item 7). */
  count: number;
}

export interface IntentsStore {
  state: IntentState;
  intents: Intent[];            // all (archived included)
  active: Intent[];
  byId: Map<string, Intent>;
  hasIntents: boolean;
  since: number | null;
  run: (cmd: IntentCommand) => Promise<{ ok: true; id?: string } | { ok: false; error: string }>;
  /** Op-log writes from the intents tab: one Apply = one group op. */
  applyGroup: (ops: IntentOpBody[], carry?: CarryRequest[]) => Promise<{ ok: true; notice?: string; id?: string; unrecorded?: true } | { ok: false; error: string }>;
  /** `target`: the op id to revert (the intents tab passes a group it applied). */
  undo: (target?: string) => Promise<{ ok: true; notice?: string; id?: string } | { ok: false; error: string }>;
  redo: () => Promise<{ ok: true; notice?: string } | { ok: false; error: string }>;
  /** The last refused command (item 14), cleared by the next success / dismiss. */
  error: string | null;
  clearError: () => void;
  /** Events the inbox / intent page read (own window ∪ the calendar's). */
  events: CalendarEvent[];
  /** Older events the intent page asked for (before the 60-day window). */
  olderEvents: CalendarEvent[];
  olderFrom: number | null;
  loadOlder: () => void;
  windowStart: number;
  unfiled: IntentRowView[];
  filed: IntentRowView[];
  freshIds: Set<string>;
  resolve: (e: Pick<CalendarEvent, 'id' | 'recurringEventId'>) => ResolvedAssignment;
  guessesFor: (e: CalendarEvent) => string[];
  isLive: (id: string) => boolean;
  /** This event has a meeting note (a declined meeting with one still files). */
  hasNote: (eventId: string) => boolean;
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

const emailsOf = (e: CalendarEvent): string[] =>
  (e.attendees ?? []).map((x) => x.email).filter(Boolean) as string[];

export function useIntents(p: Inputs): IntentsStore {
  const [state, setState] = useState<IntentState>(EMPTY);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    void window.ycal.intentsGet?.().then((s) => { if (alive && s) setState(s); });
    const off = window.ycal.onIntentsChanged?.((s) => setState(s));
    return () => { alive = false; off?.(); };
  }, []);

  const run = useCallback(async (cmd: IntentCommand) => {
    const r = await window.ycal.intentsCommand(cmd);
    if (r.ok) { setState(r.state); setError(null); return { ok: true as const, id: r.id }; }
    setError(r.error);
    return { ok: false as const, error: r.error };
  }, []);
  const clearError = useCallback(() => setError(null), []);
  const settle = useCallback((r: { ok: true; state: IntentState; notice?: string; id?: string; unrecorded?: true } | { ok: false; error: string }) => {
    if (r.ok) { setState(r.state); return { ok: true as const, ...(r.notice ? { notice: r.notice } : {}), ...(r.id ? { id: r.id } : {}), ...(r.unrecorded ? { unrecorded: true as const } : {}) }; }
    return { ok: false as const, error: r.error };
  }, []);
  const applyGroup = useCallback(async (ops: IntentOpBody[], carry?: CarryRequest[]) => settle(await window.ycal.intentsApplyGroup(ops, carry)), [settle]);
  const undo = useCallback(async (target?: string) => settle(await window.ycal.intentsUndo(target)), [settle]);
  const redo = useCallback(async () => settle(await window.ycal.intentsRedo()), [settle]);

  const intents = useMemo(() => intentsFromFile(state.intents), [state.intents]);
  const active = useMemo(() => activeIntents(intents), [intents]);
  const byId = useMemo(() => new Map(intents.map((i) => [i.id, i])), [intents]);
  const hasIntents = intents.length > 0;
  const since = useMemo(() => inboxSince(state.intents, state.assign), [state.intents, state.assign]);

  // Own fetch window, independent of where the calendar is paged to, capped
  // at INTENT_WINDOW_DAYS back (item 5). Re-fetched hourly AND whenever the
  // calendar refreshes (item 4: a meeting declined / moved / deleted after
  // it ended must not linger).
  const nowHour = Math.floor(p.now.getTime() / (60 * 60 * 1000));
  // Frozen at 0 with no intents, so nothing downstream changes hourly.
  const windowStart = hasIntents ? (nowHour * 60 * 60 * 1000) - INTENT_WINDOW_DAYS * DAY : 0;
  const [ownEvents, setOwnEvents] = useState<CalendarEvent[]>(NO_EVENTS);
  const fetchSeq = useRef(0);
  const calendarEvents = hasIntents ? p.calendarEvents : NO_EVENTS;
  useEffect(() => {
    if (!hasIntents) { setOwnEvents(NO_EVENTS); return; }
    const nowMs = nowHour * 60 * 60 * 1000;
    const seq = ++fetchSeq.current;
    void window.ycal.listEvents({
      timeMin: new Date(windowStart).toISOString(),
      timeMax: new Date(nowMs + AHEAD_DAYS * DAY).toISOString(),
      force: true,
    }).then((res) => {
      if (seq !== fetchSeq.current || !res.ok) return;
      setOwnEvents(res.events);
    });
  }, [hasIntents, nowHour, windowStart, calendarEvents]);

  // Older events, only when the intent page asks (item 5).
  const [olderFrom, setOlderFrom] = useState<number | null>(null);
  const [olderRaw, setOlderRaw] = useState<CalendarEvent[]>(NO_EVENTS);
  const loadOlder = useCallback(() => {
    const to = olderFrom ?? windowStart;
    const from = to - INTENT_WINDOW_DAYS * DAY;
    void window.ycal.listEvents({ timeMin: new Date(from).toISOString(), timeMax: new Date(to).toISOString() })
      .then((res) => {
        if (!res.ok) return;
        setOlderRaw((prev) => [...prev, ...res.events]);
        setOlderFrom(from);
      });
  }, [olderFrom, windowStart]);

  const visibleFilter = useCallback((list: CalendarEvent[]): CalendarEvent[] => {
    const visible = list.filter((e) => p.accountsActive[e.accountId] && p.calVisible[calKey(e.accountId, e.calendarId)]);
    return dedupEvents(visible, p.calendars, p.mergeCriteria).filter((e) => !isExcludedFromAgenda(e, p.calRoles));
  }, [p.accountsActive, p.calVisible, p.calendars, p.mergeCriteria, p.calRoles]);

  const events = useMemo(() => {
    if (!hasIntents) return NO_EVENTS;
    // The calendar's copy wins (item 4): it is the freshest view of any
    // event both hold. Ad-hoc recordings (no calendar event) join as
    // synthetic events so they file like any meeting.
    return windowIntentEvents(
      calendarEvents.filter((e) => !isExcludedFromAgenda(e, p.calRoles)), visibleFilter(ownEvents), p.notes, windowStart);
  }, [hasIntents, ownEvents, calendarEvents, visibleFilter, p.calRoles, p.notes, windowStart]);
  const olderEvents = useMemo(() => {
    if (!hasIntents || (olderFrom === null && !olderRaw.length)) return NO_EVENTS;
    const out = olderIntentEvents(visibleFilter(olderRaw), events, p.notes, olderFrom, windowStart);
    return out.length ? out : NO_EVENTS;
  }, [hasIntents, olderRaw, visibleFilter, events, p.notes, olderFrom, windowStart]);

  const notesById = useMemo(
    () => (hasIntents ? new Map(p.notes.map((n) => [n.eventId, n])) : NO_NOTES),
    [hasIntents, p.notes],
  );
  const hasNote = useCallback((eventId: string) => notesById.has(eventId), [notesById]);
  const resolve = useCallback(
    (e: Pick<CalendarEvent, 'id' | 'recurringEventId'>) => resolveAssignment(state.assign, e.id, e.recurringEventId, state.alias),
    [state.assign, state.alias],
  );
  const isLive = useCallback((id: string) => byId.has(id) && !isIntentArchived(intents, id), [byId, intents]);

  // Local guesses: history indexed once per change, guesses cached per
  // event (item 5).
  const guessIndex = useMemo(() => {
    if (!hasIntents) return null;
    const history: GuessHistoryItem[] = [];
    for (const e of events) {
      const a = resolveAssignment(state.assign, e.id, e.recurringEventId, state.alias);
      if (a.state !== 'filed') continue;
      history.push({ title: e.title, recurringEventId: e.recurringEventId, attendees: emailsOf(e), ids: a.ids });
    }
    return buildGuessIndex(history, intents);
  }, [hasIntents, events, state.assign, state.alias, intents]);
  const guessCache = useMemo(() => new Map<string, string[]>(), [guessIndex, notesById]);
  const guessesFor = useCallback((e: CalendarEvent): string[] => {
    const hit = guessCache.get(e.id);
    if (hit) return hit;
    const fromNote = (notesById.get(e.id)?.intentGuesses ?? []).filter(isLive).slice(0, 3);
    const g = fromNote.length || !guessIndex ? fromNote
      : guessFromIndex(guessIndex, { title: e.title, recurringEventId: e.recurringEventId, attendees: emailsOf(e) });
    guessCache.set(e.id, g);
    return g;
  }, [guessCache, notesById, isLive, guessIndex]);

  const nowMin = Math.floor(p.now.getTime() / 60_000);
  const { unfiled, filed, freshIds } = useMemo(() => {
    if (!hasIntents || since === null) return { unfiled: NO_ROWS, filed: NO_ROWS, freshIds: NO_IDS };
    const nowMs = nowMin * 60_000;
    const r = buildInbox(events, state.assign, Math.max(since, windowStart), nowMs, state.alias, hasNote);
    const view = (row: InboxRow<CalendarEvent> & { count?: number }): IntentRowView => ({
      ...row,
      count: row.count ?? 1,
      guesses: row.assignment.state === 'unfiled' ? guessesFor(row.event) : [],
      fresh: isFreshUnfiled(row.endMs, row.assignment, nowMs),
      note: notesById.get(row.event.id) ?? null,
    });
    const u = groupUnfiledSeries(r.unfiled, state.assign).map(view);
    const f = r.filed.map(view);
    // Fresh dot: every just-ended unfiled instance, grouped or not.
    const fresh = new Set(r.unfiled.filter((x) => isFreshUnfiled(x.endMs, x.assignment, nowMs)).map((x) => x.event.id));
    return { unfiled: u, filed: f, freshIds: fresh.size ? fresh : NO_IDS };
  }, [hasIntents, events, state.assign, state.alias, since, windowStart, nowMin, guessesFor, notesById, hasNote]);

  return useMemo(() => ({
    state, intents, active, byId, hasIntents, since, run, applyGroup, undo, redo, error, clearError,
    events, olderEvents, olderFrom, loadOlder, windowStart,
    unfiled, filed, freshIds, resolve, guessesFor, isLive, hasNote,
  }), [state, intents, active, byId, hasIntents, since, run, applyGroup, undo, redo, error, clearError,
    events, olderEvents, olderFrom, loadOlder, windowStart,
    unfiled, filed, freshIds, resolve, guessesFor, isLive, hasNote]);
}
