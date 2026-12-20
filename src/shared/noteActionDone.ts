// Ticking a to-do records ONLY its done state (overlay `actionDone`), so a
// re-summary still replaces the note's action list. Before, a tick wrote the
// whole list into the overlay (`actions`), which then hid every later summary.
//
// Matching: an action's key is its text, lower-cased with whitespace
// collapsed. After a re-summary, an item whose text is unchanged keeps its
// tick; a ticked item the new summary no longer has simply isn't shown (its
// key matches nothing — it never brings the old item back); a reworded item
// starts unticked. Keys that match nothing are dropped on the next tick.
// A hand-edited list (`actions` in the overlay, from the note editor) still
// wins as before and is ticked in place.
//
// `actionDone` is one scalar overlay field (whole map, LWW): older builds
// merge and keep it as an unknown scalar, and ignore it on read.
// Pure; tested by tests/intents/action-done.mjs.

import type { NoteAction, NoteOverlay } from './types';

export const actionKey = (text: string): string => text.toLowerCase().replace(/\s+/g, ' ').trim();

/** The base actions with the recorded done states applied (by text). */
export function applyActionDone(actions: readonly NoteAction[], done: Readonly<Record<string, boolean>> | undefined): NoteAction[] {
  if (!done) return [...actions];
  return actions.map((a) => {
    const d = done[actionKey(a.text)];
    return typeof d === 'boolean' && d !== a.done ? { ...a, done: d } : a;
  });
}

/** The overlay after ticking / unticking one action of the note whose base actions are `baseActions`. */
export function toggleActionDone(cur: NoteOverlay, baseActions: readonly NoteAction[], action: NoteAction): NoteOverlay {
  const next = !action.done;
  if (cur.actions && cur.actions.length) {
    return { ...cur, actions: cur.actions.map((x) => (x.id === action.id ? { ...x, done: next } : x)) };
  }
  const live = new Set(baseActions.map((a) => actionKey(a.text)));
  const map: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(cur.actionDone ?? {})) if (live.has(k)) map[k] = v;
  map[actionKey(action.text)] = next;
  return { ...cur, actionDone: map };
}
