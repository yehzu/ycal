// Intents UI — the Notes-list inbox (left column), intent tags on calendar
// events and in the event popover, the intent picker, the intent page, and
// the Settings → Intents tab. Reference: the F-fused "Sidebar" prototype.
//
// Everything is gated on `store.hasIntents`: with no intents, the only
// thing this file renders is the single "+ Intent" entry (AddIntentEntry).
// Keyboard: the inbox takes keys ONLY while it has focus (a row was
// clicked); otherwise every shortcut keeps its 0.8.57 meaning.

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { CalendarEvent, MeetingNoteSummary } from '@shared/types';
import {
  INTENT_BACKFILL_DAYS, INTENT_DESCRIPTION_MAX, INTENT_GOAL_MAX, ancestorIds, rowOptions, descendantIds,
  flattenIntentTree, isInboxCandidate, isIntentArchived,
  type Intent, type ResolvedAssignment,
} from '@shared/intents';
import { INTENT_WINDOW_DAYS, type IntentRowView, type IntentsStore } from '../intents';
import type { NotesStore } from '../notes';
import { DOW_SHORT, MONTH_SHORT, formatTime, sameYMD } from '../dates';
import { actionGroups, effectiveNote } from './NotesView';
import { NoteInline, NoteMarkdown } from './NoteMarkdown';
import { dropCopies, ownActionList, ownList, toggleShown, type ShownAction } from '@shared/noteActions';
import type { MeIdentity } from '@shared/noteOwner';
import { planIntentResummarize, type ResumPlan } from '../intentResummarize';
import type { ResummarizeBatchStatus } from '@shared/resummarizeBatch';
import { isAdhocRecordingId, noteAsEvent } from '@shared/noteEvent';
import { OutsideBadge } from './OutsideBadge';
import { SilentBadge } from './SilentBadge';
import { useIntentMessages } from './ConnectorsUI';
import { usePageSplit } from './IntentSplitUI';

// ── context (calendar views + popover read it; null = feature off) ────────

export interface IntentUi {
  store: IntentsStore;
  openIntent: (id: string) => void;
}
export const IntentCtx = createContext<IntentUi | null>(null);
/**
 * Just the red-dot ids, in their own context (review item 6): the calendar
 * grid's memoized cells read only this, so they re-render when a dot
 * changes — never because the intents store object did. With no intents
 * it is the same empty Set forever.
 */
export const FreshCtx = createContext<ReadonlySet<string>>(new Set());
export const useIntentUi = (): IntentUi | null => {
  const c = useContext(IntentCtx);
  return c && c.store.hasIntents ? c : null;
};

const DAY = 24 * 60 * 60 * 1000;
const noteColor = (hue: number): string => `hsl(${hue} 32% 42%)`;   // as LeftColumn's RecentNotes

// ── tags ───────────────────────────────────────────────────────────────────

export function IntentTag({
  intent, dashed, onOpen,
}: { intent: Intent; dashed?: boolean; onOpen?: (id: string) => void }) {
  return (
    <span
      role="button"
      tabIndex={-1}
      className={'f-tag' + (dashed ? ' g' : '')}
      style={{ ['--ic' as never]: intent.color }}
      title={dashed ? `Guess: ${intent.name}` : intent.name}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => { e.stopPropagation(); onOpen?.(intent.id); }}
    >
      {intent.name}
    </span>
  );
}

function TagsFor({
  store, assignment, guesses, onOpen,
}: { store: IntentsStore; assignment: ResolvedAssignment; guesses: string[]; onOpen: (id: string) => void }) {
  if (assignment.state === 'none') return <span className="f-none" title="Not part of any intent">—</span>;
  const ids = assignment.state === 'filed' ? assignment.ids : guesses;
  const shown = ids.map((id) => store.byId.get(id)).filter(Boolean) as Intent[];
  if (shown.length === 0) {
    return assignment.state === 'filed' ? null : <span className="f-q" title="No guess">?</span>;
  }
  return <>{shown.map((i) => <IntentTag key={i.id} intent={i} dashed={assignment.state !== 'filed'} onOpen={onOpen} />)}</>;
}

/** Solid tags under a filed event on the week / day grid. */
export function EventIntentDecor({ event }: { event: CalendarEvent }) {
  const ui = useIntentUi();
  if (!ui) return null;
  const a = ui.store.resolve(event);
  if (a.state !== 'filed') return null;
  const shown = a.ids.map((id) => ui.store.byId.get(id)).filter(Boolean) as Intent[];
  if (!shown.length) return null;
  return (
    <span className="f-evt">
      {shown.map((i) => (
        <span
          key={i.id}
          role="button"
          tabIndex={-1}
          style={{ ['--ic' as never]: i.color }}
          onClick={(e) => { e.stopPropagation(); ui.openIntent(i.id); }}
        >{i.name}</span>
      ))}
    </span>
  );
}

/** Red-dot class for a just-ended, still-unfiled event ('' otherwise). */
export function useFreshClass(): (id: string) => string {
  const fresh = useContext(FreshCtx);
  return useCallback((id: string) => (fresh.has(id) ? ' f-fresh-ev' : ''), [fresh]);
}

// ── picker ("…") ───────────────────────────────────────────────────────────

export function IntentPicker({
  store, selected, anchor, onToggle, onClose, only, none,
}: {
  store: IntentsStore; selected: string[]; anchor: DOMRect;
  onToggle: (id: string) => void; onClose: () => void;
  /** Offer only these; and an entry above them for "none of them" (a part of a split note). */
  only?: (i: Intent) => boolean; none?: { label: string; on: boolean; pick: () => void };
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [q, setQ] = useState('');
  const [cur, setCur] = useState(0);
  const items = useMemo(() => flattenIntentTree(store.active)
    .filter((i) => !only || only(i))
    .filter((i) => !q.trim() || i.name.toLowerCase().includes(q.trim().toLowerCase())),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [store.active, q]);
  useEffect(() => {
    const down = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) onClose(); };
    document.addEventListener('mousedown', down, true);
    return () => document.removeEventListener('mousedown', down, true);
  }, [onClose]);
  const top = Math.min(anchor.bottom + 4, window.innerHeight - 320);
  const left = Math.min(anchor.left, window.innerWidth - 260);
  return (
    <div
      ref={ref}
      className="f-menu"
      style={{ top, left }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Escape') { e.preventDefault(); onClose(); }
        else if (e.key === 'ArrowDown') { e.preventDefault(); setCur((c) => Math.min(items.length - 1, c + 1)); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); setCur((c) => Math.max(0, c - 1)); }
        else if (e.key === 'Enter') { e.preventDefault(); if (items[cur]) { onToggle(items[cur].id); onClose(); } }
      }}
    >
      <input
        autoFocus
        className="f-menu-q"
        placeholder="Find intent…"
        value={q}
        onChange={(e) => { setQ(e.target.value); setCur(0); }}
      />
      <div className="f-menu-list">
        {none && !q.trim() && (
          <button className="f-menu-it none" onClick={none.pick}><i className="f-sw-dot" /><span>{none.label}</span>{none.on && <b>✓</b>}</button>
        )}
        {items.map((i, n) => (
          <button
            key={i.id}
            className={'f-menu-it' + (n === cur ? ' cur' : '')}
            style={{ paddingLeft: 10 + (i.depth - 1) * 14, ['--ic' as never]: i.color }}
            onMouseEnter={() => setCur(n)}
            // One pick closes the menu; reopen "…" to pick another.
            onClick={() => { onToggle(i.id); onClose(); }}
          >
            <i className="f-sw-dot" />
            <span>{i.name}</span>
            {selected.includes(i.id) && <b>✓</b>}
          </button>
        ))}
        {items.length === 0 && <div className="f-menu-empty">No match</div>}
      </div>
    </div>
  );
}

// ── shared filing actions ──────────────────────────────────────────────────

function confirmedIds(a: ResolvedAssignment): string[] {
  return a.state === 'filed' ? a.ids : [];
}

/** The 1 / 2 / 3 options of a row: confirmed first, then guesses. */
function optionsFor(store: IntentsStore, e: CalendarEvent, a: ResolvedAssignment): string[] {
  return rowOptions(confirmedIds(a), store.guessesFor(e), store.isLive);
}

// A refused command (unknown intent, file still syncing, …) lands in
// store.error, which the inbox and the popover show (review item 14).
function toggleIntent(store: IntentsStore, e: Pick<CalendarEvent, 'id' | 'recurringEventId'>, a: ResolvedAssignment, id: string): void {
  const cur = confirmedIds(a);
  const next = cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id];
  void store.run({ type: 'assign', eventId: e.id, seriesId: e.recurringEventId ?? null, ids: next });
}

// ── event popover row ──────────────────────────────────────────────────────

export function PopoverIntents({ event }: { event: CalendarEvent }) {
  const ui = useIntentUi();
  const [pick, setPick] = useState<DOMRect | null>(null);
  if (!ui) return null;
  const { store } = ui;
  const a = store.resolve(event);
  const candidate = isInboxCandidate(event, Date.now(), store.hasNote(event.id));
  if (a.state === 'unfiled' && !candidate) return null;
  const guesses = a.state === 'unfiled' ? store.guessesFor(event) : [];
  return (
    <div className="f-pi">
      <TagsFor store={store} assignment={a} guesses={guesses} onOpen={ui.openIntent} />
      {a.state === 'unfiled' && guesses.length > 0 && (
        <button
          className="f-lnk"
          onClick={() => void store.run({ type: 'assign', eventId: event.id, seriesId: event.recurringEventId ?? null, ids: [guesses[0]] })}
        >Accept</button>
      )}
      <button className="f-lnk" title="Choose intents" onClick={(e) => setPick(e.currentTarget.getBoundingClientRect())}>…</button>
      {store.error && <span className="f-err" role="alert">Couldn’t file: {store.error}</span>}
      {pick && (
        <IntentPicker
          store={store}
          selected={confirmedIds(a)}
          anchor={pick}
          onToggle={(id) => toggleIntent(store, event, store.resolve(event), id)}
          onClose={() => setPick(null)}
        />
      )}
    </div>
  );
}

// ── "+ Intent" (the one create entry while no intents exist) ───────────────

export function AddIntentEntry({ store }: { store: IntentsStore }) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState('');
  const [err, setErr] = useState<string | null>(null);
  if (store.hasIntents) return null;
  const submit = async (): Promise<void> => {
    const r = await store.run({ type: 'create', id: '', name, parent: null });
    if (r.ok) { setEditing(false); setName(''); setErr(null); } else setErr(r.error);
  };
  return (
    <div className="f-add">
      {editing ? (
        <>
          <input
            autoFocus
            className="f-add-in"
            placeholder="Intent name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === 'Enter') void submit();
              if (e.key === 'Escape') { setEditing(false); setName(''); setErr(null); }
            }}
            onBlur={() => { if (!name.trim()) { setEditing(false); setErr(null); } }}
          />
          {err && <span className="f-add-err">{err}</span>}
        </>
      ) : (
        <button className="f-add-btn" onClick={() => setEditing(true)}>+ Intent</button>
      )}
    </div>
  );
}

// ── the inbox (Notes left list) ────────────────────────────────────────────

type Row =
  | { kind: 'event'; key: string; view: IntentRowView }
  | { kind: 'note'; key: string; note: MeetingNoteSummary };

const rowEventId = (r: Row): string => (r.kind === 'event' ? r.view.event.id : r.note.eventId);

function fmtGroup(d: Date, today: Date): string {
  if (sameYMD(d, today)) return 'Today';
  return `${DOW_SHORT[d.getDay()]}, ${MONTH_SHORT[d.getMonth()]} ${d.getDate()}`;
}

export function IntentInbox({
  store, notes, selectedNoteId, onOpenNote, suspended, now,
}: {
  store: IntentsStore;
  notes: NotesStore;
  selectedNoteId: string | null;
  onOpenNote: (eventId: string) => void;
  suspended: boolean;
  now: Date;
}) {
  const [focus, setFocus] = useState(false);
  const [cur, setCur] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [pick, setPick] = useState<{ id: string; rect: DOMRect } | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  // The expanded row's 1/2/3 list, frozen when it opens: a pick turns a
  // guess into a confirmed id, which would otherwise renumber the options
  // under the user's fingers. Dropped when the row closes.
  const frozenOpts = useRef<{ key: string; opts: string[] } | null>(null);
  useEffect(() => { if (frozenOpts.current && frozenOpts.current.key !== open) frozenOpts.current = null; }, [open]);
  const optsOf = (key: string, e: CalendarEvent, a: ResolvedAssignment): string[] => {
    if (open !== key) return optionsFor(store, e, a);
    if (frozenOpts.current?.key !== key) frozenOpts.current = { key, opts: optionsFor(store, e, a) };
    return frozenOpts.current.opts;
  };
  const ctx = useContext(IntentCtx);
  const openIntentFromCtx = (id: string): void => { setFocus(false); ctx?.openIntent(id); };

  // Lower section: filed / none events, plus recorded notes that are not
  // inbox rows (older than the inbox start), grouped by date, newest first.
  const lower = useMemo(() => {
    const seen = new Set<string>([...store.unfiled, ...store.filed].map((r) => r.event.id));
    const items: Array<{ at: number; row: Row }> = store.filed.map((v) => ({ at: v.startMs, row: { kind: 'event', key: 'e:' + v.event.id, view: v } }));
    for (const n of notes.summaries) {
      if (seen.has(n.eventId)) continue;
      const at = n.startedAt ?? Date.parse(n.date + 'T00:00:00');
      // Same 60-day horizon as the filed rows (review item 5); older notes
      // stay reachable from the Notes view and the intent pages.
      if (!(at >= store.windowStart)) continue;
      seen.add(n.eventId);
      if (isAdhocRecordingId(n.eventId)) {
        // An ad-hoc recording (no calendar event) older than the inbox start
        // is still an event row, so it can be filed like any meeting. A
        // calendar meeting's note keeps its note row (Enter opens it).
        const e = noteAsEvent(n);
        const view: IntentRowView = {
          event: e, assignment: store.resolve(e), endMs: Date.parse(e.end), startMs: Date.parse(e.start),
          guesses: [], fresh: false, note: n, count: 1,
        };
        items.push({ at, row: { kind: 'event', key: 'e:' + n.eventId, view } });
        continue;
      }
      items.push({ at, row: { kind: 'note', key: 'n:' + n.eventId, note: n } });
    }
    items.sort((a, b) => b.at - a.at);
    const groups: Array<{ label: string; rows: Row[] }> = [];
    for (const it of items) {
      const label = fmtGroup(new Date(it.at), now);
      const last = groups[groups.length - 1];
      if (last && last.label === label) last.rows.push(it.row); else groups.push({ label, rows: [it.row] });
    }
    return groups;
  }, [store.unfiled, store.filed, store.windowStart, store.resolve, notes.summaries, now]);

  const unfiledRows: Row[] = useMemo(
    () => store.unfiled.map((v) => ({ kind: 'event' as const, key: 'e:' + v.event.id, view: v })),
    [store.unfiled],
  );
  const flat = useMemo(() => [...unfiledRows, ...lower.flatMap((g) => g.rows)], [unfiledRows, lower]);
  const flatRef = useRef(flat);
  flatRef.current = flat;

  const takeFocus = useCallback((id?: string) => {
    setFocus(true);
    setCur((c) => id ?? c ?? flatRef.current[0]?.key ?? null);
  }, []);

  // Clicking anywhere outside the list hands the keyboard back.
  useEffect(() => {
    if (!focus) return;
    const down = (e: MouseEvent) => {
      const t = e.target as Node;
      if (listRef.current?.contains(t)) return;
      if ((t as HTMLElement).closest?.('.f-menu')) return;
      setFocus(false);
      setOpen(null);
    };
    document.addEventListener('mousedown', down, true);
    return () => document.removeEventListener('mousedown', down, true);
  }, [focus]);

  const move = useCallback((d: number) => {
    const l = flatRef.current;
    if (!l.length) return;
    setCur((c) => {
      const i = l.findIndex((r) => r.key === c);
      const n = l[Math.max(0, Math.min(l.length - 1, i < 0 ? 0 : i + d))].key;
      setOpen((o) => (o && o !== n ? n : o));
      return n;
    });
  }, []);

  const nextUnfiledAfter = useCallback((key: string): string | null => {
    const u = flatRef.current.filter((r) => r.kind === 'event' && r.view.assignment.state === 'unfiled');
    const i = u.findIndex((r) => r.key === key);
    const rest = u.filter((_, n) => n !== i);
    if (!rest.length) return key;
    return (rest[i] ?? rest[i - 1] ?? rest[0]).key;
  }, []);

  const act = useCallback((r: Row, k: string): boolean => {
    if (r.kind === 'note') {
      if (k === 'Enter') { onOpenNote(r.note.eventId); return true; }
      return false;
    }
    const { event: e, assignment: a } = r.view;
    if (k === 'Enter') {
      if (a.state === 'unfiled') {
        const g = store.guessesFor(e)[0];
        if (!g) { setOpen(r.key); return true; }
        const next = nextUnfiledAfter(r.key);
        void store.run({ type: 'assign', eventId: e.id, seriesId: e.recurringEventId ?? null, ids: [g] })
          .then((res) => { if (res.ok) { setCur(next); setOpen(null); } });
        return true;
      }
      if (r.view.note) onOpenNote(e.id);
      return true;
    }
    if (k === 'n') {
      const next = nextUnfiledAfter(r.key);
      void store.run({ type: 'none', eventId: e.id })
        .then((res) => { if (res.ok && a.state === 'unfiled') { setCur(next); setOpen(null); } });
      return true;
    }
    if (k === '1' || k === '2' || k === '3') {
      const id = optsOf(r.key, e, a)[Number(k) - 1];
      if (id) toggleIntent(store, e, a, id);
      return true;
    }
    return false;
  }, [store, onOpenNote, nextUnfiledAfter]);

  // Capture-phase so the inbox wins over App's shortcuts — but only while
  // it has focus and nothing modal is open. Unhandled keys fall through.
  useEffect(() => {
    if (!focus || suspended || pick) return;
    const onKey = (ev: KeyboardEvent) => {
      const t = ev.target as HTMLElement | null;
      if (t?.tagName === 'INPUT' || t?.tagName === 'TEXTAREA' || t?.isContentEditable) return;
      if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
      const k = ev.key.length === 1 ? ev.key.toLowerCase() : ev.key;
      let handled = true;
      if (k === 'ArrowDown' || k === 'j') move(1);
      else if (k === 'ArrowUp' || k === 'k') move(-1);
      else if (k === ' ') setOpen((o) => (o === cur ? null : cur));
      else if (k === 'Escape') { if (open) setOpen(null); else setFocus(false); }
      else {
        const r = flatRef.current.find((x) => x.key === cur);
        handled = r ? act(r, k) : false;
      }
      if (handled) { ev.preventDefault(); ev.stopPropagation(); }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [focus, suspended, pick, cur, open, move, act]);

  // Keep the cursor row visible.
  useEffect(() => {
    if (!focus || !cur) return;
    listRef.current?.querySelector('.f-row.cur')?.scrollIntoView({ block: 'nearest' });
  }, [focus, cur]);

  const backfillReach = now.getTime() - INTENT_BACKFILL_DAYS * DAY;
  const canBackfill = store.since !== null && store.since > backfillReach + 60_000;

  const renderRow = (r: Row, inLower: boolean) => {
    const isCur = focus && cur === r.key;
    if (r.kind === 'note') {
      const n = r.note;
      const ov = notes.overlay.notes[n.id];
      const a = store.resolve({ id: n.eventId });
      const st = n.startedAt ? new Date(n.startedAt) : null;
      return (
        <div
          key={r.key}
          className={'f-row' + (isCur ? ' cur' : '') + (n.eventId === selectedNoteId ? ' on' : '')}
          onMouseDown={() => takeFocus(r.key)}
        >
          <time>{st ? formatTime(st) : ''}</time>
          <button className="f-ttl" onClick={() => onOpenNote(n.eventId)}>
            <i className="f-pip" style={{ background: noteColor(n.hue) }} />{ov?.title ?? n.title}
          </button>
          <span className="f-tags">
            <SilentBadge note={n} />
            <OutsideBadge count={n.outsideCount} />
            {a.state !== 'unfiled' && <TagsFor store={store} assignment={a} guesses={[]} onOpen={openIntentFromCtx} />}
          </span>
        </div>
      );
    }
    const v = r.view;
    const e = v.event;
    const un = v.assignment.state === 'unfiled';
    const start = new Date(v.startMs);
    const label = inLower || sameYMD(start, now) ? formatTime(start) : `${MONTH_SHORT[start.getMonth()]} ${start.getDate()}`;
    const isOpen = open === r.key;
    const opts = isOpen ? optsOf(r.key, e, v.assignment) : [];
    const sel = confirmedIds(v.assignment);
    const ov = v.note ? notes.overlay.notes[v.note.id] : undefined;
    return (
      <div
        key={r.key}
        className={'f-row' + (isCur ? ' cur' : '') + (un ? ' un' : '') + (e.id === selectedNoteId ? ' on' : '')}
        onMouseDown={() => takeFocus(r.key)}
      >
        <time>{v.fresh && <i className="f-fresh" />}{label}</time>
        <button
          className="f-ttl"
          title={e.title}
          onClick={() => { if (v.note) onOpenNote(e.id); }}
        >
          {/* The 0.8.57 list's per-note colour pip (review item 15). */}
          {v.note && <i className="f-pip" style={{ background: noteColor(v.note.hue) }} />}
          {ov?.title ?? e.title}
        </button>
        <span className="f-tags">
          <SilentBadge note={v.note} />
          <OutsideBadge count={v.note?.outsideCount} />
          {/* Unfiled rows show the guess Enter would accept (dashed); Space shows the rest. */}
          <TagsFor store={store} assignment={v.assignment} guesses={v.guesses.slice(0, 1)} onOpen={openIntentFromCtx} />
          {/* A rule-less series folded into one row (review item 7). */}
          {v.count > 1 && <span className="f-count" title={`${v.count} unfiled meetings in this series — filing this one files the series`}>×{v.count}</span>}
        </span>
        {isOpen && (
          <div className="f-det">
            {v.note?.summaryHead
              ? <p>{v.note.summaryHead}</p>
              : <p className="mute">{Math.max(0, Math.round((v.endMs - v.startMs) / 60000))} min · {v.note ? 'no summary' : 'no notes'}</p>}
            <div className="f-alt">
              {opts.map((id, n) => {
                const i = store.byId.get(id)!;
                return (
                  <button
                    key={id}
                    className={'f-opt' + (sel.includes(id) ? ' on' : '')}
                    style={{ ['--ic' as never]: i.color }}
                    onMouseDown={(ev) => ev.stopPropagation()}
                    onClick={() => toggleIntent(store, e, v.assignment, id)}
                  ><b>{n + 1}</b>{i.name}</button>
                );
              })}
              <button
                className="f-opt"
                title="Any intent"
                onMouseDown={(ev) => ev.stopPropagation()}
                onClick={(ev) => setPick({ id: e.id, rect: ev.currentTarget.getBoundingClientRect() })}
              >…</button>
            </div>
          </div>
        )}
      </div>
    );
  };

  const pickRow = pick ? flat.find((r) => r.kind === 'event' && r.view.event.id === pick.id) : null;
  return (
    <div ref={listRef} className={'f-list b-rlist' + (focus ? ' focus' : '')}>
      <div className="b-rg f-hd">
        <span>Unfiled <b>{store.unfiled.length}</b></span>
        {canBackfill && (
          <button
            className="f-lnk"
            title={`Also file meetings from the past ${INTENT_BACKFILL_DAYS} days`}
            onClick={() => void store.run({ type: 'backfill', from: backfillReach })}
          >Backfill {INTENT_BACKFILL_DAYS} days</button>
        )}
      </div>
      {store.error && (
        <div className="f-err" role="alert">
          Couldn’t file: {store.error}
          <button className="f-lnk" onClick={store.clearError}>Dismiss</button>
        </div>
      )}
      {unfiledRows.map((r) => renderRow(r, false))}
      {lower.map((g) => (
        <div key={g.label}>
          <div className="b-rg">{g.label}</div>
          {g.rows.map((r) => renderRow(r, true))}
        </div>
      ))}
      {notes.error && <div className="b-rlist-empty">Notes: {notes.error}</div>}
      {flat.length === 0 && (
        <div className="b-rlist-empty">{notes.loading ? 'Loading meetings…' : 'Nothing to file yet.'}</div>
      )}
      {pick && pickRow && pickRow.kind === 'event' && (
        <IntentPicker
          store={store}
          selected={confirmedIds(pickRow.view.assignment)}
          anchor={pick.rect}
          onToggle={(id) => toggleIntent(store, pickRow.view.event, pickRow.view.assignment, id)}
          onClose={() => setPick(null)}
        />
      )}
    </div>
  );
}

// ── intent page ────────────────────────────────────────────────────────────

const minutes = (e: CalendarEvent): number => Math.max(0, (Date.parse(e.end) - Date.parse(e.start)) / 60000);

/** The meetings with the parts among them, newest first; a meeting comes before the parts of the same time. */
function withParts(parts: Array<{ at: number; el: JSX.Element }> | undefined, meetings: Array<{ at: number; el: JSX.Element }>): Array<{ at: number; el: JSX.Element }> {
  return parts?.length ? [...meetings, ...parts].sort((a, b) => b.at - a.at) : meetings;
}

export function IntentPage({
  store, notes, me, intentId, backLabel, onBack, onOpenNote, onOpenEvent, now,
}: {
  store: IntentsStore;
  notes: NotesStore;
  me: MeIdentity;
  intentId: string;
  backLabel: string;
  onBack: () => void;
  onOpenNote: (eventId: string) => void;
  onOpenEvent: (e: CalendarEvent, el: HTMLElement) => void;
  now: Date;
}) {
  const ui = useContext(IntentCtx);
  const intent = store.byId.get(intentId);
  const scope = useMemo(() => new Set([intentId, ...descendantIds(store.intents, intentId)]), [store.intents, intentId]);
  // The 60-day window plus whatever "Show older" has loaded (review item 5).
  const { events: winEvents, olderEvents, resolve } = store;
  const matching = useMemo(() => [...winEvents, ...olderEvents].filter((e) => {
    if (e.allDay) return false;
    const a = resolve(e);
    return a.state === 'filed' && a.ids.some((id) => scope.has(id));
  }), [winEvents, olderEvents, resolve, scope]);
  const olderIdSet = useMemo(() => new Set(olderEvents.map((e) => e.id)), [olderEvents]);
  const nowMs = now.getTime();
  // Messages sent from here and their replies; null with connectors off.
  const msgs = useIntentMessages({ alias: store.state.alias, intentId, scope, since: store.olderFrom ?? store.windowStart });
  const past = useMemo(() => matching.filter((e) => Date.parse(e.start) < nowMs)
    .sort((a, b) => Date.parse(b.start) - Date.parse(a.start)), [matching, nowMs]);
  const next = useMemo(() => matching.filter((e) => Date.parse(e.start) >= nowMs)
    .sort((a, b) => Date.parse(a.start) - Date.parse(b.start))[0] ?? null, [matching, nowMs]);
  const notesById = useMemo(() => new Map(notes.summaries.map((n) => [n.eventId, n])), [notes.summaries]);
  // Parts of format meetings' notes filed here; null with the setting off.
  const split = usePageSplit({ store, notes, intentId, scope, past, since: store.olderFrom ?? store.windowStart, onOpenNote });

  // Decisions / To do come from the full notes: fetch each one ONCE per
  // page (review item 8) — keyed on the set of note ids, never on the notes
  // store object (a new object every render), and a failed fetch is not
  // retried on every render.
  const { bases, ensureNote } = notes;
  const overlayNotes = notes.overlay.notes;
  const pastNotes = useMemo(
    () => past.map((e) => notesById.get(e.id)).filter(Boolean) as MeetingNoteSummary[],
    [past, notesById],
  );
  const pastNoteKey = pastNotes.map((n) => n.id).join('|');
  const tried = useRef(new Set<string>());
  useEffect(() => {
    for (const n of pastNotes) {
      if (bases[n.id] || tried.current.has(n.id)) continue;
      tried.current.add(n.id);
      void ensureNote(n.id, n.accountId);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pastNoteKey]);
  // Grouped by source meeting, newest first (`past` is already sorted that
  // way), so each decision / to-do can be traced back to its note.
  const { decisionGroups, todoGroups } = useMemo(() => {
    const decisionGroups: Array<{ e: CalendarEvent; items: string[] }> = [];
    const todoGroups: Array<{ e: CalendarEvent; items: Array<{ a: ShownAction; noteId: string }> }> = [];
    for (const e of past) {
      const n = notesById.get(e.id);
      const base = n ? bases[n.id] : undefined;
      if (!n || !base) continue;
      const eff = effectiveNote(base, overlayNotes[n.id]);
      if (eff.decisions.length > 0) decisionGroups.push({ e, items: [...eff.decisions] });
      // Only the user's own: other people's items stay in the note.
      const mine = actionGroups(eff, overlayNotes[n.id], me).filter((g) => g.mine).flatMap((g) => g.items);
      if (mine.length > 0) {
        todoGroups.push({ e, items: mine.map((a) => ({ a, noteId: n.id })) });
      }
    }
    return { decisionGroups, todoGroups };
  }, [past, notesById, bases, overlayNotes, me]);

  if (!intent) {
    return (
      <div className="c-page"><div className="c-in">
        <button className="f-back" onClick={onBack}>← {backLabel}<span className="kbd">Esc</span></button>
        <p className="mute">This intent no longer exists.</p>
      </div></div>
    );
  }
  const crumb = ancestorIds(store.intents, intent.id).map((id) => store.byId.get(id)?.name).filter(Boolean).join(' › ');
  const hours = past.reduce((s, e) => s + minutes(e), 0) / 60;
  const kids = store.intents.filter((i) => i.parent === intent.id && !i.archived);
  const md = (iso: string): string => { const d = new Date(iso); return `${MONTH_SHORT[d.getMonth()]} ${d.getDate()}`; };
  const toggleTodo = (t: (typeof todoGroups)[number]['items'][number]): void => {
    // Only the done state is recorded (@shared/noteActions): the list
    // itself stays the summary's, so a re-summary still updates To do.
    notes.patchOverlay(t.noteId, (c) => toggleShown(c, t.a));
  };
  const open = (id: string): void => ui?.openIntent(id);
  return (
    <div className="c-page" style={{ ['--ic' as never]: intent.color }}>
      <div className="c-in">
        <button className="f-back" onClick={onBack}>← {backLabel}<span className="kbd">Esc</span></button>
        {crumb && <div className="c-crumb">{crumb}</div>}
        <IntentContextEditor store={store} intent={intent} action={msgs?.button} />
        <div className="c-stats">
          <span><b>{past.length}</b> events · <b>{hours.toFixed(1)}h</b>{msgs?.any && <> · <b>{msgs.count}</b> message{msgs.count === 1 ? '' : 's'}</>}{split?.stat}</span>
          {kids.map((k) => <IntentTag key={k.id} intent={k} onOpen={open} />)}
          <ResummarizeIntent past={past} notesById={notesById} notes={notes} isChild={(id) => { const a = resolve(past.find((e) => e.id === id)!); return a.state === 'filed' && !a.ids.includes(intentId); }} olderIds={olderIdSet} />
        </div>
        {msgs?.composer}
        {split?.notice}
        <div className="c-grid">
          <div>
            {msgs ? msgs.header : <h4>Timeline</h4>}
            {past.length === 0 && !msgs?.any && !split?.rows.length && <p className="mute">Nothing filed here in the last {INTENT_WINDOW_DAYS} days.</p>}
            {((list: Array<{ at: number; el: JSX.Element }>) => (msgs ? msgs.timeline(list) : list.map((x) => x.el)))(withParts(split?.rows, past.map((e) => {
              const n = notesById.get(e.id);
              const a = store.resolve(e);
              const others = a.state === 'filed' ? a.ids.filter((x) => !scope.has(x)) : [];
              const head = n ? (notes.bases[n.id]
                ? effectiveNote(notes.bases[n.id], notes.overlay.notes[n.id]).summary[0]
                : n.summaryHead) : undefined;
              return { at: Date.parse(e.start), el: (
                <div
                  key={e.id}
                  className="c-ev"
                  onClick={(ev) => (n ? onOpenNote(e.id) : onOpenEvent(e, ev.currentTarget))}
                >
                  <div className="c-d">{md(e.start)}<span>{formatTime(new Date(e.start))}</span></div>
                  <div className="c-b">
                    <div className="c-t">
                      <span className="c-dot" style={{ ['--c' as never]: e.color }} />
                      <span className="c-tt">{e.title}</span>
                      {others.map((x) => store.byId.get(x)).filter(Boolean).map((i) => <IntentTag key={i!.id} intent={i!} onOpen={open} />)}
                    </div>
                    {head && <p>{head}</p>}
                    {split?.under(e)}
                  </div>
                </div>
              ) };
            })))}
            <button className="f-lnk c-older" onClick={store.loadOlder}>
              Show older (before {md(new Date(store.olderFrom ?? store.windowStart).toISOString())})
            </button>
          </div>
          <aside>
            <h4>Next</h4>
            {next ? (
              <div className="c-next" onClick={(ev) => onOpenEvent(next, ev.currentTarget)}>
                <b>{next.title}</b>
                <span>{fmtGroup(new Date(next.start), now)} · {formatTime(new Date(next.start))}</span>
              </div>
            ) : <p className="mute">—</p>}
            {msgs?.chats}
            {split?.aside}
            {decisionGroups.length > 0 && (
              <>
                <h4>Decisions</h4>
                {decisionGroups.map((g) => (
                  <div key={g.e.id} className="c-src">
                    <button className="c-src-h" title="Open note" onClick={() => onOpenNote(g.e.id)}>
                      <span className="c-src-t">{g.e.title}</span> · {md(g.e.start)}
                    </button>
                    <ul>{g.items.map((d, n) => <li key={n}>{d.includes('\n') ? <NoteMarkdown text={d} id={`decisions.${n}`} /> : <NoteInline text={d} />}</li>)}</ul>
                  </div>
                ))}
              </>
            )}
            {todoGroups.length > 0 && (
              <>
                <h4>To do</h4>
                {todoGroups.map((g) => (
                  <div key={g.e.id} className="c-src">
                    <button className="c-src-h" title="Open note" onClick={() => onOpenNote(g.e.id)}>
                      <span className="c-src-t">{g.e.title}</span> · {md(g.e.start)}
                    </button>
                    <ul className="c-act">
                      {g.items.map((t) => (
                        <li key={t.noteId + t.a.id} className={t.a.done ? 'done' : ''}>
                          <input type="checkbox" checked={t.a.done} onChange={() => toggleTodo(t)} />
                          <span><NoteInline text={t.a.text} />{t.a.due ? <em>{t.a.due}</em> : null}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </>
            )}
          </aside>
        </div>
      </div>
    </div>
  );
}

// ── goal / description (in place, under the title) ─────────────────────────

/**
 * The title, then the intent's goal (one line) and description (multi-line),
 * edited in place. Both empty → only a faint inline hint at the end of the
 * title line, so the page takes no extra space. Saved through ordinary
 * commands ('goal' / 'description': LWW keys `i|<id>|goal|description`).
 */
function IntentContextEditor({ store, intent, action }: { store: IntentsStore; intent: Intent; action?: JSX.Element }) {
  const [edit, setEdit] = useState<'goal' | 'description' | null>(null);
  const [draft, setDraft] = useState('');
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { setEdit(null); setErr(null); }, [intent.id]);
  const goal = intent.goal ?? '';
  const description = intent.description ?? '';
  const start = (f: 'goal' | 'description'): void => {
    setDraft(f === 'goal' ? goal : description); setErr(null); setEdit(f);
  };
  const commit = async (): Promise<void> => {
    if (!edit) return;
    const f = edit;
    const before = f === 'goal' ? goal : description;
    if (draft.trim() === before.trim()) { setEdit(null); return; }
    const r = await store.run(f === 'goal'
      ? { type: 'goal', id: intent.id, goal: draft }
      : { type: 'description', id: intent.id, description: draft });
    if (r.ok) { setEdit(null); setErr(null); } else setErr(r.error);
  };
  const cancel = (): void => { setEdit(null); setErr(null); };
  const showGoal = !!goal || edit === 'goal';
  const showDesc = !!description || edit === 'description';
  const empty = !showGoal && !showDesc;
  return (
    <>
      <h1 className="c-h1">
        <i />{intent.name}{isIntentArchived(store.intents, intent.id) && <span className="c-arch">archived</span>}
        {empty && (
          <button className="c-ctx-hint" title="A goal and description are added to the meeting-notes prompt" onClick={() => start('goal')}>
            Add a goal or description
          </button>
        )}
        {action}
      </h1>
      {!empty && (
        <div className="c-ctx">
          {edit === 'goal' ? (
            <input
              className="c-ctx-goal c-ctx-in"
              autoFocus
              value={draft}
              placeholder="Goal — one line"
              maxLength={INTENT_GOAL_MAX}
              onChange={(e) => setDraft(e.target.value)}
              onBlur={() => void commit()}
              onKeyDown={(e) => {
                if (e.key === 'Enter') { e.preventDefault(); void commit(); }
                if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel(); }
              }}
            />
          ) : goal ? (
            <div className="c-ctx-goal" title="Edit goal" onClick={() => start('goal')}>{goal}</div>
          ) : (
            <button className="c-ctx-hint c-ctx-line" onClick={() => start('goal')}>Add a goal</button>
          )}
          {edit === 'description' ? (
            <textarea
              className="c-ctx-desc c-ctx-in"
              autoFocus
              value={draft}
              placeholder="Description — background for meeting notes"
              maxLength={INTENT_DESCRIPTION_MAX}
              rows={Math.min(10, Math.max(3, draft.split('\n').length + 1))}
              onChange={(e) => setDraft(e.target.value)}
              onBlur={() => void commit()}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void commit(); }
                if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel(); }
              }}
            />
          ) : description ? (
            <div className="c-ctx-desc" title="Edit description" onClick={() => start('description')}>{description}</div>
          ) : (
            <button className="c-ctx-hint c-ctx-line" onClick={() => start('description')}>Add a description</button>
          )}
          {err && <div className="c-ctx-err">Couldn’t save: {err}</div>}
        </div>
      )}
    </>
  );
}

// ── re-summarize the meetings under an intent ──────────────────────────────

function ResummarizeIntent({ past, notesById, notes, isChild, olderIds }: {
  past: CalendarEvent[];
  notesById: Map<string, MeetingNoteSummary>;
  notes: NotesStore;
  isChild: (eventId: string) => boolean;
  olderIds: ReadonlySet<string>;
}) {
  const [plan, setPlan] = useState<ResumPlan | null>(null);
  const [err, setErr] = useState<string | null>(null);
  // The batch lives in main (@shared/resummarizeBatch): its status survives
  // leaving the page, and a second press can't double-queue.
  const [bs, setBs] = useState<ResummarizeBatchStatus | null>(null);
  useEffect(() => {
    let alive = true;
    void window.ycal.recorderResummarizeBatchStatus?.().then((s) => { if (alive && s) setBs(s); });
    const off = window.ycal.onRecorderResummarizeBatchChanged?.((s) => setBs(s));
    return () => { alive = false; off?.(); };
  }, []);
  // Item 8: reload each re-summarized note here, so Decisions / To do update
  // without opening the note.
  const { reloadNote } = notes;
  const reloaded = useRef(new Set<string>());
  useEffect(() => {
    for (const id of bs?.ok ?? []) {
      if (reloaded.current.has(id)) continue;
      reloaded.current.add(id);
      void reloadNote(id, notesById.get(id)?.accountId);
    }
    if (bs && !bs.active && bs.ok.length === 0) reloaded.current.clear();
  }, [bs, reloadNote, notesById]);
  const withNotes = past.filter((e) => notesById.get(e.id)?.hasSummary).length;
  if (withNotes === 0) return null;
  const running = !!bs?.active;
  const open = (): void => {
    setErr(null);
    setPlan(planIntentResummarize(past, notesById, (id) => {
      const base = notes.bases[id];
      if (!base) return undefined;
      const ov = notes.overlay.notes[id];
      const eff = effectiveNote(base, ov);
      return {
        audioFile: base.audioFile, title: eff.title, extraContext: eff.reprocessContext,
        // A list older builds only copied isn't "hand-edited" (dropped in `go`).
        handEdited: !!(ownList(base, ov, 'decisions') || ownActionList(base, ov)),
      };
    }, { isChild, isOlder: (id) => olderIds.has(id) }));
  };
  const go = async (p: ResumPlan): Promise<void> => {
    setPlan(null);
    for (const m of p.run) {
      const base = notes.bases[m.eventId];
      if (base) notes.patchOverlay(m.eventId, (c) => dropCopies(base, c));
    }
    const r = await window.ycal.recorderResummarizeBatch(p.run);
    if (!r.ok) setErr(r.error);
  };
  const n = plan?.run.length ?? 0;
  return (
    <span className="c-resum">
      {running ? (
        <span className="c-resum-st">
          Re-summarizing {bs!.done}/{bs!.total}{bs!.running ? ` · ${bs!.running.title}` : ''}…
          <button className="f-lnk" onClick={() => void window.ycal.recorderResummarizeBatchCancel()} title="Stop after the meeting in progress">Cancel</button>
        </span>
      ) : (
        <button className="f-lnk" onClick={open} title="Re-summarize this intent’s notes with the current goal and description (no re-transcription)">
          Re-summarize notes
        </button>
      )}
      {bs && !running && bs.total + bs.already.length + bs.cancelled > 0 && (
        <span className="c-resum-st">
          {bs.ok.length}/{bs.total} re-summarized
          {bs.already.length > 0 && ` · ${bs.already.length} already processing`}
          {bs.cancelled > 0 && ` · ${bs.cancelled} cancelled`}
          {bs.failed.length > 0 && (
            <span className="c-ctx-err" title={bs.failed.map((f) => `${f.title}: ${f.error}`).join('\n')}>
              {' '}· {bs.failed.length} failed: {bs.failed.map((f) => `${f.title} (${f.error})`).join('; ')}
            </span>
          )}
        </span>
      )}
      {err && <span className="c-ctx-err">Couldn’t start: {err}</span>}
      {plan && (
        <div className="c-resum-pop" role="dialog">
          <p>
            {n === 0 ? 'No meeting here can be re-summarized on this Mac.' : (
              <>
                Re-summarize <b className={n > 10 ? 'c-resum-big' : ''}>{n} meeting{n === 1 ? '' : 's'}</b> with the current goal and description?
                {(plan.fromChildren > 0 || plan.older > 0) && (
                  <> Includes {[plan.fromChildren > 0 && `${plan.fromChildren} from child intents`, plan.older > 0 && `${plan.older} older (loaded with “Show older”)`].filter(Boolean).join(' and ')}.</>
                )}
                {' '}Summary only — no re-transcription. They run one at a time after any new recording; you can cancel.
              </>
            )}
          </p>
          {n > 0 && (
            <p className="mute">
              Ticked to-dos stay ticked when the item is still there.
              {plan.handEdited > 0 && ` ${plan.handEdited} of these note${plan.handEdited === 1 ? ' has' : 's have'} hand-edited Decisions or To do — those edits are kept, so that part won’t change.`}
            </p>
          )}
          {plan.skipped.length > 0 && (
            <>
              <p className="mute">Skipped ({plan.skipped.length}):</p>
              <ul>{plan.skipped.map((s) => <li key={s.eventId}>{s.title} — {s.reason}</li>)}</ul>
            </>
          )}
          <div className="c-resum-btns">
            <button className="f-lnk" onClick={() => setPlan(null)}>Cancel</button>
            {n > 0 && <button className="c-resum-go" onClick={() => void go(plan)}>Re-summarize {n}</button>}
          </div>
        </div>
      )}
    </span>
  );
}

// ── Settings → Intents ─────────────────────────────────────────────────────

export function IntentsSettings({ store }: { store: IntentsStore }) {
  const [err, setErr] = useState<string | null>(null);
  const [adding, setAdding] = useState<{ parent: string | null } | null>(null);
  const [name, setName] = useState('');
  const [renaming, setRenaming] = useState<string | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const run = async (cmd: Parameters<IntentsStore['run']>[0]): Promise<boolean> => {
    const r = await store.run(cmd);
    setErr(r.ok ? null : r.error);
    return r.ok;
  };
  const tree = flattenIntentTree(store.intents);
  const visible = tree.filter((i) => showArchived || !isIntentArchived(store.intents, i.id));
  const archivedCount = tree.filter((i) => isIntentArchived(store.intents, i.id)).length;
  const parentOptions = (id: string) => tree.filter((p) =>
    p.id !== id && !descendantIds(store.intents, id).includes(p.id)
    && !isIntentArchived(store.intents, p.id));
  const addRow = (parent: string | null, depth: number) => (
    <div className="pi-row pi-new" style={{ paddingLeft: 8 + (depth - 1) * 20 }}>
      <input
        autoFocus
        className="pi-name-in"
        placeholder={parent ? 'New sub-intent' : 'New intent'}
        value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={async (e) => {
          e.stopPropagation();
          if (e.key === 'Escape') { setAdding(null); setName(''); }
          if (e.key === 'Enter' && await run({ type: 'create', id: '', name, parent })) { setAdding(null); setName(''); }
        }}
      />
      <button className="pref-btn" onClick={async () => { if (await run({ type: 'create', id: '', name, parent })) { setAdding(null); setName(''); } }}>Add</button>
      <button className="pref-btn" onClick={() => { setAdding(null); setName(''); }}>Cancel</button>
    </div>
  );
  return (
    <div className="pref-section">
      <h3 className="pref-h">Intents</h3>
      <p className="pref-row-hint" style={{ marginTop: 0, maxWidth: '62ch' }}>
        What your meetings are for, nested as deep as you like, one colour each. Filing happens in
        the Notes list; intents sync to your other Macs. Archiving hides an intent (and everything under
        it) from guesses and the picker; filed meetings keep it.
      </p>
      {err && <div className="pi-err" role="alert">{err}</div>}
      <div className="pi-tree">
        {visible.map((i) => {
          const archived = isIntentArchived(store.intents, i.id);
          return (
            <div key={i.id}>
              <div className={'pi-row' + (archived ? ' arch' : '')} style={{ paddingLeft: 8 + (i.depth - 1) * 20 }}>
                <span className="pi-colors">
                  <input
                    type="color"
                    className="pi-color"
                    value={i.color}
                    title="Colour"
                    onChange={(e) => void run({ type: 'color', id: i.id, color: e.target.value })}
                  />
                </span>
                {renaming === i.id ? (
                  <input
                    autoFocus
                    className="pi-name-in"
                    defaultValue={i.name}
                    onKeyDown={async (e) => {
                      e.stopPropagation();
                      if (e.key === 'Escape') setRenaming(null);
                      if (e.key === 'Enter' && await run({ type: 'rename', id: i.id, name: (e.target as HTMLInputElement).value })) setRenaming(null);
                    }}
                    onBlur={async (e) => { if (await run({ type: 'rename', id: i.id, name: e.target.value })) setRenaming(null); }}
                  />
                ) : (
                  <button className="pi-name" title="Rename" onClick={() => setRenaming(i.id)}>{i.name}</button>
                )}
                <select
                  className="pi-parent"
                  title="Move under…"
                  value={i.parent ?? ''}
                  onChange={(e) => void run({ type: 'move', id: i.id, parent: e.target.value || null })}
                >
                  <option value="">(top level)</option>
                  {parentOptions(i.id).map((p) => (
                    <option key={p.id} value={p.id}>{'— '.repeat(p.depth - 1)}{p.name}</option>
                  ))}
                  {i.parent && !parentOptions(i.id).some((p) => p.id === i.parent) && (
                    <option value={i.parent}>{store.byId.get(i.parent)?.name ?? i.parent}</option>
                  )}
                </select>
                <button
                  className="pref-btn"
                  disabled={archived}
                  title="Add a sub-intent"
                  onClick={() => { setAdding({ parent: i.id }); setName(''); }}
                >+ Sub</button>
                <button className="pref-btn" onClick={() => void run({ type: 'archive', id: i.id, archived: !i.archived })}>
                  {i.archived ? 'Unarchive' : 'Archive'}
                </button>
              </div>
              {adding?.parent === i.id && addRow(i.id, i.depth + 1)}
            </div>
          );
        })}
        {adding?.parent === null && addRow(null, 1)}
      </div>
      <div className="pi-foot">
        <button className="pref-btn" onClick={() => { setAdding({ parent: null }); setName(''); }}>+ Intent</button>
        {archivedCount > 0 && (
          <label className="pi-show">
            <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />
            Show archived ({archivedCount})
          </label>
        )}
      </div>
    </div>
  );
}
