// Ticking a to-do records ONLY its done state (overlay `actionDone`), so a
// re-summary still replaces the note's action list. Before, a tick wrote the
// whole list into the overlay (`actions`), which then hid every later summary.
//
// Matching: an action's key is its text — lower-cased, whitespace collapsed
// — plus its ordinal among actions with the same text (`text#0`, `text#1`),
// so two identical items tick separately. After a re-summary an item whose
// text (and ordinal) is unchanged keeps its tick; a ticked item the new
// summary no longer has simply isn't shown — its key matches nothing and
// never brings the old item back; a reworded item starts unticked. Keys
// that match nothing here are KEPT (another Mac's note may still have that
// item). A hand-edited list (`actions` in the overlay, from the note
// editor) still wins and is ticked in place.
//
// Legacy: earlier builds froze the whole list on a tick. A frozen list that
// differs from the summary ONLY in done states is converted on load
// (`legacyActionDone`, notesOverlayStore.unfreezeLegacyActions, backed up
// first); anything else stays a hand-edited list.
//
// `actionDone` is one scalar overlay field (whole map, LWW): older builds
// merge and keep it as an unknown scalar, and ignore it on read.
// Pure; tested by tests/intents/action-done.mjs.

import type { NoteAction, NoteOverlay } from './types';

const norm = (text: string): string => text.toLowerCase().replace(/\s+/g, ' ').trim();

/** Keys of a list, in order: normalized text + ordinal among identical texts. */
export function actionKeys(actions: readonly Pick<NoteAction, 'text'>[]): string[] {
  const seen = new Map<string, number>();
  return actions.map((a) => {
    const t = norm(a.text);
    const k = seen.get(t) ?? 0;
    seen.set(t, k + 1);
    return `${t}#${k}`;
  });
}

/** The base actions with the recorded done states applied. */
export function applyActionDone(actions: readonly NoteAction[], done: Readonly<Record<string, boolean>> | undefined): NoteAction[] {
  if (!done) return [...actions];
  const keys = actionKeys(actions);
  return actions.map((a, i) => {
    const d = done[keys[i]];
    return typeof d === 'boolean' && d !== a.done ? { ...a, done: d } : a;
  });
}

/** The overlay after ticking / unticking `action` (an item of the effective list over `baseActions`). */
export function toggleActionDone(cur: NoteOverlay, baseActions: readonly NoteAction[], action: NoteAction): NoteOverlay {
  const next = !action.done;
  if (cur.actions && cur.actions.length) {
    return { ...cur, actions: cur.actions.map((x) => (x.id === action.id ? { ...x, done: next } : x)) };
  }
  const i = baseActions.findIndex((a) => a.id === action.id);
  if (i < 0) return cur;
  return { ...cur, actionDone: { ...(cur.actionDone ?? {}), [actionKeys(baseActions)[i]]: next } };
}

/**
 * A legacy frozen list (overlay `actions`) that differs from the base ONLY in
 * done states → the done-only records that replace it; anything else
 * (an item added, removed, reworded, reordered or re-owned) → null.
 */
export function legacyActionDone(frozen: readonly NoteAction[], base: readonly NoteAction[]): Record<string, boolean> | null {
  if (frozen.length !== base.length) return null;
  // Exact match: a case- or whitespace-only edit is still a hand edit and stays frozen.
  const own = (o: string | null | undefined): string => o ?? '';
  for (let i = 0; i < base.length; i++) {
    if (frozen[i].text !== base[i].text || own(frozen[i].owner) !== own(base[i].owner)) return null;
  }
  const keys = actionKeys(base);
  const out: Record<string, boolean> = {};
  base.forEach((b, i) => { if (!!frozen[i].done !== !!b.done) out[keys[i]] = !!frozen[i].done; });
  return out;
}
