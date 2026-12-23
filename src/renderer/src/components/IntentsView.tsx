// The `intents` tab: a React shell around the imperative mind-map engine
// (intentsMap.ts). React supplies the data — the current files and the
// recorded history (IntentsHistory),
// the assignments and the events the meeting counts come from — and the
// writes (IntentsApplyGroup / IntentsUndo / IntentsRedo through useIntents).

import { useEffect, useMemo, useRef, useState } from 'react';
import { entryOp, type HistoryEntry, type IntentHistory, type IntentOp } from '@shared/intentOps';
import type { CalendarEvent, MeetingNoteSummary } from '@shared/types';
import type { IntentsStore } from '../intents';
import { partCounts, targetContext, useSplitMeetings, useSplitStore } from '../intentSplit';
import { IntentSidePanel } from './IntentSidePanel';
import { PANEL_INIT, panelReduce, type PanelEvent, type PanelState } from '../intentPanelState';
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
  const [panel, setPanel] = useState<PanelState>(PANEL_INIT);
  const panelRef = useRef(panel); panelRef.current = panel;
  const dispatch = (e: PanelEvent): void => {
    const r = panelReduce(panelRef.current, e);
    panelRef.current = r.state; setPanel(r.state);
    if (r.engineSelect !== undefined) handleRef.current?.select(r.engineSelect);
  };
  const dispatchRef = useRef(dispatch); dispatchRef.current = dispatch;
  const { selId, past } = panel;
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

  // Formats and ¶N on the nodes; null with splitting off.
  const cx = useSplitStore();
  const splitOn = !!cx;
  const splitMeetings = useSplitMeetings(cx, store, notes);
  const split = useMemo<MapData['split']>(() => (splitOn ? {
    formats: new Set(store.intents.filter((i) => i.format).map((i) => i.id)),
    parts: partCounts(splitMeetings, targetContext(store)),
  } : null), [splitOn, store, splitMeetings]);

  const data = useMemo<MapData>(() => ({
    sorted: hist ? hist.entries.map(entryOp) : NO_OPS,
    entries: hist ? hist.entries : NO_ENTRIES,
    intents: store.state.intents,
    assign: store.state.assign,
    events,
    canUndo: !!hist?.canUndo,
    canRedo: !!hist?.canRedo,
    split,
  }), [hist, store.state.intents, store.state.assign, events, split]);

  const hostRef = useRef({ applyGroup: store.applyGroup, undo: store.undo, redo: store.redo });
  hostRef.current = { applyGroup: store.applyGroup, undo: store.undo, redo: store.redo };

  useEffect(() => {
    if (!rootRef.current || !hist) return;
    if (!handleRef.current) {
      handleRef.current = mountIntentsMap(rootRef.current, {
        applyGroup: (ops, carry) => hostRef.current.applyGroup(ops, carry),
        undo: (target) => hostRef.current.undo(target),
        redo: () => hostRef.current.redo(),
        onSelect: (id) => dispatchRef.current({ type: 'select', id }),
        onPast: (p) => dispatchRef.current({ type: 'past', past: p }),
      }, data);
    } else handleRef.current.update(data);
  }, [data, hist]);

  useEffect(() => () => { handleRef.current?.destroy(); handleRef.current = null; }, []);

  const selIntent = selId ? store.byId.get(selId) : undefined;
  // A class toggle, not a className prop: the engine owns other classes on this element (with-tl).
  const open = !!selIntent;
  useEffect(() => { rootRef.current?.classList.toggle('side-open', open); }, [open]);
  const focusMap = (): void => rootRef.current?.focus({ preventScroll: true });
  const close = (): void => { dispatch({ type: 'close' }); focusMap(); };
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
          onFieldDone={focusMap}
        />
      )}
    </div>
  );
}
