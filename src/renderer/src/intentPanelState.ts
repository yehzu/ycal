// The intents tab's side panel — the pure parts, so they are tested by
// behaviour (tests/intents/side-panel.mjs), not by reading source:
//   - panelReduce: panel ↔ map selection. The map reports user selection
//     (onSelect) and history playback (onPast); a history view clears the
//     map's selection silently, so on the way back to now the panel's
//     intent is pushed back into the map (`engineSelect`) — a second Esc
//     then closes it instead of leaking to the app (review item 6).
//   - handleFieldKey: a field's keys never reach the map or the app.
//   - panelCounts: the chip, counted like the map node (meetings filed
//     directly under the intent, through merge aliases) plus the subtree.

export interface PanelState { selId: string | null; past: boolean }
export type PanelEvent =
  | { type: 'select'; id: string | null }
  | { type: 'past'; past: boolean }
  | { type: 'close' };

export const PANEL_INIT: PanelState = { selId: null, past: false };

/** Next state, plus a selection to push into the map (undefined = none). */
export function panelReduce(s: PanelState, e: PanelEvent): { state: PanelState; engineSelect?: string | null } {
  switch (e.type) {
    case 'select': return { state: { ...s, selId: e.id } };
    case 'past': return e.past
      ? { state: { ...s, past: true } }
      : { state: { ...s, past: false }, ...(s.selId ? { engineSelect: s.selId } : {}) };
    case 'close': return { state: { ...s, selId: null }, engineSelect: null };
  }
}

export interface KeyLike { key: string; metaKey?: boolean; ctrlKey?: boolean; preventDefault: () => void; stopPropagation: () => void }

/** A panel field's keydown: Esc cancels, Enter (⌘Enter when multi-line) saves; both stop there. */
export function handleFieldKey(e: KeyLike, multiline: boolean, on: { commit: () => void; cancel: () => void }): void {
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); on.cancel(); }
  else if (e.key === 'Enter' && (!multiline || e.metaKey || e.ctrlKey)) { e.preventDefault(); e.stopPropagation(); on.commit(); }
}

export interface CountEvent { id: string; start: string; end: string; allDay?: boolean }

/** `own` / `ownMin` as the map node counts them; `withSub` includes child intents. */
export function panelCounts<E extends CountEvent>(
  events: readonly E[], filedIds: (e: E) => string[] | null, id: string, subtree: ReadonlySet<string>,
): { own: number; ownMin: number; withSub: number } {
  let own = 0, ownMin = 0, withSub = 0;
  const seen = new Set<string>();
  for (const e of events) {
    if (e.allDay || seen.has(e.id)) continue;
    seen.add(e.id);
    const ids = filedIds(e);
    if (!ids) continue;
    if (ids.includes(id)) { own++; ownMin += Math.max(0, Date.parse(e.end) - Date.parse(e.start)) / 60000; }
    if (ids.some((x) => subtree.has(x))) withSub++;
  }
  return { own, ownMin, withSub };
}
