// Notes split by intent, on an intent's page: the parts filed under it, how
// each format meeting was split, and what no intent took. Renders nothing with
// the setting off. The side panel's part is IntentSplitPanel.tsx, the note's
// NoteSplitUI.tsx.

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { CalendarEvent, MeetingNoteSummary } from '@shared/types';
import { LINE_KIND_LABEL, splitView } from '@shared/intentSegments';
import { MONTH_SHORT, formatTime } from '../dates';
import {
  formatOf, meetingParts, targetContext, useSplitMeetings, useSplitStore, type MeetingParts, type ShownPart, type SplitStore,
} from '../intentSplit';
import type { IntentsStore } from '../intents';
import type { NotesStore } from '../notes';
import { IntentPicker, IntentTag } from './IntentsUI';
import { NoteInline, NoteMarkdown } from './NoteMarkdown';

const md = (ms: number): string => { const d = new Date(ms); return `${MONTH_SHORT[d.getMonth()]} ${d.getDate()}`; };
const stop = (fn: () => void) => (e: { stopPropagation: () => void }): void => { e.stopPropagation(); fn(); };

/** A line that opens with the part's own heading in bold drops that lead (cut only, never reworded). */
function trimLead(t: string, head: string): string {
  const m = /^\*\*(.+?)\*\*\s*[：:]?\s*/.exec(t);
  const lead = m?.[1].replace(/[：:。.\s]+$/, '');
  if (!m || !lead || !(head.includes(lead) || lead.includes(head))) return t;
  return t.slice(m[0].length).trim() ? t.slice(m[0].length) : t;
}

export function PartLines({ part }: { part: ShownPart }) {
  return (
    <ul className="c-x-lines">
      {part.pieces.map((p) => {
        const text = trimLead(p.text, part.heading);
        return (
          <li key={p.key}>
            <em>{LINE_KIND_LABEL[p.kind]}</em>
            {text.includes('\n') ? <NoteMarkdown text={text} id={`part.${p.key}`} /> : <NoteInline text={text} />}
            {p.owner && <i><NoteInline text={p.owner} /></i>}
          </li>
        );
      })}
    </ul>
  );
}

export function MoveButton({ cx, store, part, label }: { cx: SplitStore; store: IntentsStore; part: ShownPart; label: string }) {
  const [at, setAt] = useState<DOMRect | null>(null);
  const name = (id: string | null): string => (id ? store.byId.get(id)?.name ?? '' : 'Not sorted');
  const go = (to: string | null): void => {
    setAt(null);
    if (to !== part.to || part.by === 'rest') cx.move(part, to, `Moved to ${name(to)}`);
  };
  return (
    <span onClick={(e) => e.stopPropagation()}>
      <button className="f-lnk c-x-mv" title="File this part under another intent" onClick={(e) => setAt(e.currentTarget.getBoundingClientRect())}>{label}</button>
      {at && (
        <IntentPicker
          store={store} selected={part.to ? [part.to] : []} anchor={at} onClose={() => setAt(null)} onToggle={go}
          only={(i) => !i.format} none={{ label: 'Not sorted', on: part.to === null, pick: () => go(null) }}
        />
      )}
    </span>
  );
}

/** One part of a format meeting's note, as a row of an intent's Timeline. */
function PartRow({ cx, store, part, note, format, onOpenNote }: {
  cx: SplitStore; store: IntentsStore; part: ShownPart; note: MeetingNoteSummary; format: string | null; onOpenNote: (eventId: string) => void;
}) {
  const fmt = format ? store.byId.get(format) : undefined;
  const at = note.startedAt ?? 0;
  // The note opens on this part.
  const go = (): void => { cx.show(part); onOpenNote(part.eventId); };
  return (
    <div className="c-ev c-x" onClick={go}>
      <div className="c-d">{md(at)}<span>{formatTime(new Date(at))}</span></div>
      <div className="c-b">
        <div className="c-t">
          <span className="c-x-ic" aria-hidden="true">¶</span>
          <span className="c-tt">{part.heading || <NoteInline text={part.pieces[0]?.text ?? ''} />}</span>
          {part.by === 'user' && <span className="c-x-moved">moved here by you</span>}
          <MoveButton cx={cx} store={store} part={part} label="Move…" />
        </div>
        <button className="c-x-src" title="Open the note" onClick={stop(go)}>
          <span className="t">from {note.title}</span>{fmt && <IntentTag intent={fmt} />}
        </button>
        <PartLines part={part} />
      </div>
    </div>
  );
}

export interface PageSplit {
  /** Rows for the Timeline: the parts filed under this page's intents. */
  rows: Array<{ at: number; el: JSX.Element }>;
  /** "· 3 excerpts", or null. */
  stat: ReactNode;
  /** Under a format meeting's own row: how its note was split, or why not. */
  under: (e: CalendarEvent) => ReactNode;
  /** A format's own page: the parts no intent took. */
  aside: ReactNode;
  notice: ReactNode;
}

/** More than the newest meeting's would push To do, which is ticked here, off the screen. */
const MEETINGS_SHOWN = 1;

/** What an intent's page shows of split notes; null with the setting off. */
export function usePageSplit(p: {
  store: IntentsStore; notes: NotesStore; intentId: string; scope: ReadonlySet<string>; past: readonly CalendarEvent[]; since: number;
  onOpenNote: (eventId: string) => void;
}): PageSplit | null {
  const cx = useSplitStore();
  const { store, notes, scope } = p;
  const [all, setAll] = useState(false);
  const meetings = useSplitMeetings(cx, store, notes.summaries);
  const ctx = useMemo(() => targetContext(store), [store]);
  const notesById = useMemo(() => new Map(notes.summaries.map((n) => [n.eventId, n])), [notes.summaries]);
  // Meetings that may have a part for this page: known from the split alone, so
  // only those notes are read. A correction that looks lost may still have its
  // line; the note tells.
  const here = useMemo(() => meetings.filter((m) => (m.note.startedAt ?? 0) >= p.since
    && (({ parts, lost }) => [...parts, ...lost].some((x) => x.to && scope.has(x.to)))(splitView(m.split, ctx))), [meetings, ctx, scope, p.since]);
  const { bases, ensureNote } = notes;
  const tried = useRef(new Set<string>());
  const key = here.map((m) => m.note.id).join('|');
  useEffect(() => {
    for (const { note: n } of here) {
      if (bases[n.id] || tried.current.has(n.id)) continue;
      tried.current.add(n.id);
      void ensureNote(n.id, n.accountId);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const overlay = notes.overlay.notes;
  const partsOf = useMemo(() => {
    const seen = new Map<string, MeetingParts | null>();
    return (eventId: string): MeetingParts | null => {
      if (!cx) return null;
      if (!seen.has(eventId)) {
        const base = bases[eventId];
        seen.set(eventId, base ? meetingParts(eventId, cx.index.get(eventId), ctx, base, overlay[eventId]) : null);
      }
      return seen.get(eventId)!;
    };
  }, [cx, bases, overlay, ctx]);
  if (!cx) return null;

  const mine = here.flatMap((m) => (partsOf(m.note.eventId)?.parts ?? []).filter((x) => x.to && scope.has(x.to)).map((part) => ({ m, part })));
  const intent = store.byId.get(p.intentId);
  const unsorted = intent?.format
    ? p.past.flatMap((e) => { const n = notesById.get(e.id); const v = n && cx.index.get(e.id)?.record ? partsOf(e.id) : null; const parts = v?.parts.filter((x) => !x.to) ?? []; return n && parts.length ? [{ e, parts }] : []; })
    : [];
  return {
    rows: mine.map(({ m, part }) => ({
      at: m.note.startedAt ?? 0,
      el: <PartRow key={`${part.eventId}:${part.id}`} cx={cx} store={store} part={part} note={m.note} format={m.format} onOpenNote={p.onOpenNote} />,
    })),
    stat: mine.length > 0 && <> · <b>{mine.length}</b> excerpt{mine.length === 1 ? '' : 's'}</>,
    under: (e) => {
      const n = notesById.get(e.id);
      if (!n?.hasSummary || !formatOf(store, e)) return null;
      return <SplitLine cx={cx} store={store} eventId={e.id} parts={partsOf(e.id)} />;
    },
    aside: unsorted.length > 0 && (
      <div className="c-un">
        <h4>Not sorted</h4>
        <p className="c-aside-hint">Parts of split notes that no intent took.</p>
        {(all ? unsorted : unsorted.slice(0, MEETINGS_SHOWN)).map(({ e, parts }) => (
          <div key={e.id} className="c-src">
            <button className="c-src-h" title="Open note" onClick={() => p.onOpenNote(e.id)}>
              <span className="c-src-t">{e.title}</span> · {md(Date.parse(e.start))}
            </button>
            <ul>{parts.map((x) => (
              <li key={x.id} title={x.pieces.map((y) => y.text).join('\n')}>
                {x.heading || <NoteInline text={x.pieces[0]?.text ?? ''} />}
                {x.by === 'user' && <span className="c-x-moved">by you</span>}
                <MoveButton cx={cx} store={store} part={x} label="File under…" />
              </li>
            ))}</ul>
          </div>
        ))}
        {unsorted.length > MEETINGS_SHOWN && !all && <button className="f-lnk" onClick={() => setAll(true)}>Show {unsorted.length - MEETINGS_SHOWN} more meeting{unsorted.length - MEETINGS_SHOWN === 1 ? '' : 's'}</button>}
      </div>
    ),
    notice: <SplitNotice cx={cx} />,
  };
}

/** What was just done, with an Undo. */
export function SplitNotice({ cx }: { cx: SplitStore }) {
  return cx.notice && (
    <div className="c-x-toast" role="status">
      {cx.notice.text}
      {cx.notice.undo && <button onClick={cx.undo}>Undo</button>}
      <button aria-label="Close" onClick={cx.dismiss}>×</button>
    </div>
  );
}

/** How a format meeting's note was split. A failure never reads like "nothing to split". */
export function SplitLine({ cx, store, eventId, parts: v, onOpen }: { cx: SplitStore; store: IntentsStore; eventId: string; parts: MeetingParts | null; onOpen?: (id: string) => void }) {
  const again = (label: string) => <button className="f-lnk" onClick={stop(() => cx.split(eventId))}>{label}</button>;
  if (cx.running.has(eventId)) return <div className="c-split" role="status">Splitting this note by intent…</div>;
  if (!v) return null;   // the note is still being read
  const count = new Map<string, number>();
  let un = 0;
  for (const p of v.parts) { if (p.to) count.set(p.to, (count.get(p.to) ?? 0) + 1); else un++; }
  const tags = [...count].map(([id, n]) => { const i = store.byId.get(id); return i && <span key={id} className="c-split-t"><IntentTag intent={i} onOpen={onOpen} /><span className="n">{n}</span></span>; });
  return (
    <>
      {v.status === 'failed' && <div className="c-split bad" role="alert">This note couldn’t be split: {v.why}. {again('Try again')}</div>}
      {v.status === 'no-intents' && <div className="c-split">Not split by intent: there is no other intent to file its parts under yet.</div>}
      {v.status === 'none' && <div className="c-split">Not split by intent yet. {again('Split notes')}</div>}
      {v.parts.length > 0 && v.status !== 'no-intents' && (
        <div className="c-split">
          {count.size > 0 ? <>Split into {tags}{un > 0 && <span>· {un} not sorted</span>}</> : <span>Split: no part is about one of your other intents.</span>}
          {v.stale ? <span>· the note has changed since. {again('Split again')}</span>
            : v.status === 'nothing' ? <span>Changed them since? {again('Split again')}</span> : v.status !== 'failed' && again('Split again')}
        </div>
      )}
      {v.lost.map((l) => (
        <div key={l.group} className="c-split bad">
          You had filed “{l.heading}” under {l.to ? store.byId.get(l.to)?.name : 'Not sorted'}, but the note no longer has that text.
          <button className="f-lnk" onClick={stop(() => cx.forget(eventId, l.keys))}>Dismiss</button>
        </div>
      ))}
    </>
  );
}
