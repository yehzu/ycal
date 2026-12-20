// The `intents` tab: a React shell around the imperative mind-map engine
// (intentsMap.ts). React supplies the data — the current files and the
// recorded history (IntentsHistory),
// the assignments and the events the meeting counts come from — and the
// writes (IntentsApplyGroup / IntentsUndo / IntentsRedo through useIntents).

import { useEffect, useMemo, useRef, useState } from 'react';
import { entryOp, type HistoryEntry, type IntentHistory, type IntentOp } from '@shared/intentOps';
import type { CalendarEvent, MeetingNoteSummary } from '@shared/types';
import type { IntentsStore } from '../intents';
import { IntentSidePanel } from './IntentSidePanel';
import { mountIntentsMap, type MapData, type MapEvent, type MapHandle } from './intentsMap';

interface Props {
  store: IntentsStore;
  notes?: readonly MeetingNoteSummary[];
  onOpenIntent?: (id: string) => void;
  onOpenNote?: (eventId: string) => void;
  onOpenEvent?: (e: CalendarEvent, el: HTMLElement) => void;
}
const NO_NOTES: MeetingNoteSummary[] = [];

const NO_OPS: IntentOp[] = [];
const NO_ENTRIES: HistoryEntry[] = [];

export function IntentsView({ store, notes = NO_NOTES, onOpenIntent, onOpenNote, onOpenEvent }: Props) {
  // Side panel: follows the map's selection (single click); × / Esc close it
  // and clear the selection, so the canvas is never blocked.
  const [selId, setSelId] = useState<string | null>(null);
  const [past, setPast] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const handleRef = useRef<MapHandle | null>(null);
  const [hist, setHist] = useState<IntentHistory | null>(null);

  // History, re-read whenever the state moves (own writes, Settings, a
  // peer's edits or history arriving).
  useEffect(() => {
    let alive = true;
    void window.ycal.intentsHistory?.().then((r) => { if (alive && r && r.ok) setHist(r.history); });
    return () => { alive = false; };
  }, [store.state]);

  const events = useMemo<MapEvent[]>(() => {
    const out: MapEvent[] = [];
    const seen = new Set<string>();
    for (const e of [...store.events, ...store.olderEvents]) {
      if (seen.has(e.id) || e.allDay) continue;
      seen.add(e.id);
      const start = new Date(e.start).getTime(), end = new Date(e.end).getTime();
      if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
      out.push({ id: e.id, rec: e.recurringEventId ?? null, start, end, title: e.title || '(untitled)' });
    }
    return out;
  }, [store.events, store.olderEvents]);

  const data = useMemo<MapData>(() => ({
    sorted: hist ? hist.entries.map(entryOp) : NO_OPS,
    entries: hist ? hist.entries : NO_ENTRIES,
    intents: store.state.intents,
    assign: store.state.assign,
    events,
    canUndo: !!hist?.canUndo,
    canRedo: !!hist?.canRedo,
  }), [hist, store.state.intents, store.state.assign, events]);

  const hostRef = useRef({ applyGroup: store.applyGroup, undo: store.undo, redo: store.redo });
  hostRef.current = { applyGroup: store.applyGroup, undo: store.undo, redo: store.redo };

  useEffect(() => {
    if (!rootRef.current || !hist) return;
    if (!handleRef.current) {
      handleRef.current = mountIntentsMap(rootRef.current, {
        applyGroup: (ops, carry) => hostRef.current.applyGroup(ops, carry),
        undo: (target) => hostRef.current.undo(target),
        redo: () => hostRef.current.redo(),
        onSelect: (id) => setSelId(id),
        onPast: (p) => setPast(p),
      }, data);
    } else handleRef.current.update(data);
  }, [data, hist]);

  useEffect(() => () => { handleRef.current?.destroy(); handleRef.current = null; }, []);

  const selIntent = selId ? store.byId.get(selId) : undefined;
  // A class toggle, not a className prop: the engine owns other classes on this element (with-tl).
  const open = !!selIntent;
  useEffect(() => { rootRef.current?.classList.toggle('side-open', open); }, [open]);
  const close = (): void => { setSelId(null); handleRef.current?.select(null); rootRef.current?.focus({ preventScroll: true }); };
  return (
    <div className="imap-wrap">
      <div className="imap" ref={rootRef} tabIndex={-1} aria-label="Intents mind map" />
      {selIntent && (
        <IntentSidePanel
          store={store}
          intent={selIntent}
          readOnly={past}
          notes={notes}
          onClose={close}
          onOpenPage={(id) => onOpenIntent?.(id)}
          onOpenNote={(id) => onOpenNote?.(id)}
          onOpenEvent={(e, el) => onOpenEvent?.(e, el)}
        />
      )}
    </div>
  );
}
