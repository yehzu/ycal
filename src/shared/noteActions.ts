// The action items Notes shows, and where a tick on one is kept.
//
// The rows come from summary.md's table (it alone has the Due column). Ticks
// stay keyed by the text of the note's structured list (`base.actions`, from
// note.json — @shared/noteActionDone), which is what older builds on the
// user's other Macs show and tick: each row is paired with its entry there,
// so a tick made on either build shows on both. A row with no entry is keyed
// by its own text.
//
// Pure; tested by tests/notes-markdown/check.mjs.

import type { MeetingNote, NoteAction, NoteOverlay } from './types';
import { actionKeys } from './noteActionDone';
import { addTextFixes, applyTextFixes, isCopyOf, readActionTable, sectionToList, splitSections, type ActionRow, type TextFix } from './noteMarkdown';

export interface ShownAction extends NoteAction {
  /** Its key in the overlay's `actionDone`; absent on a hand-edited list. */
  doneKey?: string;
  /** Its place in the structured list, when it has an entry there. */
  baseIdx?: number;
}

const norm = (s: string | null | undefined): string => (s ?? '').toLowerCase().replace(/[\s[\]*_`]+/g, '');

/** How alike two texts are, 0–1 (shared pairs of characters). */
export function likeness(a: string, b: string): number {
  const grams = (s: string): Map<string, number> => {
    const t = norm(s), m = new Map<string, number>();
    for (let i = 0; i < t.length - 1; i++) m.set(t.slice(i, i + 2), (m.get(t.slice(i, i + 2)) ?? 0) + 1);
    return m;
  };
  const x = grams(a), y = grams(b);
  let shared = 0, total = 0;
  for (const [g, n] of x) { shared += Math.min(n, y.get(g) ?? 0); total += n; }
  for (const n of y.values()) total += n;
  return total ? (2 * shared) / total : norm(a) === norm(b) ? 1 : 0;
}

/**
 * For each row, the index of the structured item that is the same to-do, or
 * -1. In turn: same owner and clearly alike, the best matches first; nearly
 * the same words under another owner ("Me" / "Robin Vale"); and, when both
 * lists are equally long, the same place and owner in other words.
 */
export function pairRows(rows: readonly ActionRow[], items: ReadonlyArray<Pick<NoteAction, 'text' | 'owner'>>): number[] {
  const out = rows.map(() => -1);
  const used = new Set<number>();
  const pairs: Array<{ r: number; i: number; s: number }> = [];
  rows.forEach((row, r) => items.forEach((it, i) => {
    const same = norm(row.owner) === norm(it.owner);
    const s = Math.max(likeness(row.text, it.text), row.due ? likeness(`${row.text} (due ${row.due})`, it.text) : 0);
    if (s >= (same ? 0.4 : 0.8)) pairs.push({ r, i, s: s + (same ? 2 : 0) + (r === i ? 0.05 : 0) });
  }));
  pairs.sort((a, b) => b.s - a.s || a.r - b.r || a.i - b.i);
  for (const p of pairs) {
    if (out[p.r] >= 0 || used.has(p.i)) continue;
    out[p.r] = p.i; used.add(p.i);
  }
  if (rows.length === items.length) rows.forEach((row, r) => {
    if (out[r] < 0 && !used.has(r) && norm(row.owner) === norm(items[r].owner)) out[r] = r;
  });
  return out;
}

/** The note's own rows (no hand edits, no ticks); from its structured list when there is no table. */
export function ownActions(base: Pick<MeetingNote, 'actions' | 'markdown'>): { items: ShownAction[]; fromTable: boolean } {
  const baseKeys = actionKeys(base.actions);
  const section = base.markdown ? splitSections(base.markdown).find((s) => s.key === 'actions') : undefined;
  const table = section ? readActionTable(section.body) : null;
  if (!table) return { items: base.actions.map((a, i) => ({ ...a, doneKey: baseKeys[i], baseIdx: i })), fromTable: false };
  const pair = pairRows(table.rows, base.actions);
  // A row on its own must not take a key of the structured list: the tick
  // would be somebody else's item. actionKeys numbers equal texts in order, so
  // listing those items first leaves the rows the numbers after them.
  const lone = table.rows.filter((_, i) => pair[i] < 0).map((r) => ({ text: r.due ? `${r.text} (due ${r.due})` : r.text }));
  const loneKeys = actionKeys([...base.actions, ...lone]).slice(base.actions.length);
  return {
    fromTable: true,
    items: table.rows.map((r, i) => ({
      id: `r-${i}`, text: r.text, owner: r.owner, done: false,
      ...(r.due ? { due: r.due } : {}),
      doneKey: pair[i] >= 0 ? baseKeys[pair[i]] : loneKeys.shift()!,
      ...(pair[i] >= 0 ? { baseIdx: pair[i] } : {}),
    })),
  };
}

type Lists = Pick<MeetingNote, 'summary' | 'decisions' | 'actions' | 'terms' | 'markdown' | 'glossaryFixes'>;

// Up to 0.8.76 a term fix stored all three lists with the word replaced. Such
// a list is a copy, not something the user wrote: the full text is shown
// instead, with the same words fixed. The words were not recorded, so they
// are looked for: a flagged term's suggestion, or what the glossary says —
// both ways of correcting by hand (selected text, the dictionary panel)
// taught it. Only a correction the copy really shows counts.
const knownFixes = (base: Lists, ov: NoteOverlay | undefined): TextFix[] => {
  const ids = new Set(ov?.resolvedTermIds ?? []);
  return [
    ...base.terms.flatMap((t) => (ids.has(t.id) && t.suggestion ? [{ heard: t.heard, correct: t.suggestion }] : [])),
    ...(base.glossaryFixes ?? []),
  ];
};
const times = (s: string, w: string): number => s.split(w).length - 1;
// "lin" → "lin.w" was also made on a "lin.w" already there ("lin.w.w"), which
// adds no "lin.w": then any change of the item will do (isCopyOf decides).
const fixesMade = (list: readonly string[], own: readonly string[], known: readonly TextFix[]): TextFix[] =>
  addTextFixes(undefined, known.filter((f) => f.heard && f.correct && list.some((s, i) =>
    (own[i] ?? '').includes(f.heard) && s !== own[i]
    && (times(s, f.correct) > times(own[i], f.correct) || (f.correct.includes(f.heard) && s.includes(f.correct))))));

type ListKey = 'summary' | 'decisions' | 'actions';
const textsOf = (l: Pick<NoteOverlay, ListKey>, k: ListKey): string[] | null =>
  (k === 'actions' ? l.actions?.map((a) => a.text) : l[k]) ?? null;

/** The fixes a stored list was copied with, or null when it is no copy of the note's. */
function copiedWith(base: Lists, ov: NoteOverlay | undefined, k: ListKey): TextFix[] | null {
  const list = ov && textsOf(ov, k), own = textsOf(base, k)!;
  if (!list?.length || ov![`${k}Own`] || list.length !== own.length) return null;
  if (k === 'actions' && !ov!.actions!.every((a, i) => (a.owner ?? '') === (base.actions[i].owner ?? ''))) return null;
  const made = fixesMade(list, own, knownFixes(base, ov));
  return isCopyOf(list, own, addTextFixes(made, ov!.textFixes ?? [])) ? made : null;
}

/** The words to correct in this note wherever its own text is shown. */
export function noteFixes(base: Lists, ov: NoteOverlay | undefined): TextFix[] {
  const made = (['summary', 'decisions', 'actions'] as const).flatMap((k) => copiedWith(base, ov, k) ?? []);
  return addTextFixes(made, ov?.textFixes ?? []);
}

/** The user's own version of a list, or null when what is stored is only a copy of the note's. */
export function ownList(base: Lists, ov: NoteOverlay | undefined, k: 'summary' | 'decisions'): string[] | null {
  const list = ov?.[k];
  if (list && ov?.[`${k}Own`]) return list;   // also an emptied one
  return list?.length && !copiedWith(base, ov, k) ? list : null;
}
export function ownActionList(base: Lists, ov: NoteOverlay | undefined): NoteAction[] | null {
  const list = ov?.actions;
  if (list && ov?.actionsOwn) return list;
  return list?.length && !copiedWith(base, ov, 'actions') ? list : null;
}

/** Which item of `from` each own text still is, word for word (fixed words aside), or -1. Each is taken once. */
function unchanged(own: readonly string[], from: readonly string[], fixes: readonly TextFix[]): number[] {
  const used = new Set<number>();
  return own.map((t) => {
    const at = from.findIndex((s, i) => !used.has(i) && (s === t || applyTextFixes(s, fixes) === t));
    if (at >= 0) used.add(at);
    return at;
  });
}

/**
 * The lists a note is split by (@shared/intentSegments): the user's own where
 * they made one, but an item they left as it was stays the structured list's.
 * Notes stores a whole list on any change, in summary.md's words (an action's
 * Due apart from its text), so without this one new owner made every other
 * item a line the split had never seen.
 */
export function splitLists(base: Lists, ov: NoteOverlay | undefined): Pick<MeetingNote, 'summary' | 'decisions' | 'actions'> {
  const fixes = noteFixes(base, ov);
  const texts = (k: 'summary' | 'decisions'): string[] => {
    const own = ownList(base, ov, k);
    if (!own) return base[k];
    const direct = unchanged(own, base[k], fixes);
    const body = k === 'decisions' && base.markdown ? splitSections(base.markdown).find((s) => s.key === k)?.body : undefined;
    const written = body ? sectionToList(body) : [];
    const pair = pairRows(written.map((text) => ({ text, owner: null, due: null })), base[k].map((text) => ({ text, owner: null })));
    const viaText = unchanged(own, written, fixes).map((w) => (w >= 0 ? pair[w] : -1));
    const used = new Set(direct);
    return own.map((t, i) => {
      if (direct[i] >= 0) return base[k][direct[i]];
      const at = viaText[i];
      if (at < 0 || used.has(at)) return t;
      used.add(at);
      return base[k][at];
    });
  };
  const own = ownActionList(base, ov);
  let actions = base.actions;
  if (own) {
    const rows = ownActions(base).items;
    const at = unchanged(own.map((a) => a.text), rows.map((r) => r.text), fixes);
    actions = own.map((a, i) => {
      const row = rows[at[i]];
      // Another date is the user's change too: the note's line has the old one in it.
      return row?.baseIdx === undefined || (row.due ?? '') !== (a.due ?? '') ? a : { ...a, text: base.actions[row.baseIdx].text };
    });
  }
  return { summary: texts('summary'), decisions: texts('decisions'), actions };
}

/** What Notes shows: the user's own list if they made one, else the note's with ticks and word fixes. */
export function shownActions(base: Lists, ov: NoteOverlay | undefined): ShownAction[] {
  const mine = ownActionList(base, ov);
  if (mine) return mine;
  const fixes = noteFixes(base, ov);
  const done = ov?.actionDone ?? {};
  // A stored copy keeps its ticks in the copy, where older builds put them.
  const copy = ov?.actions?.length ? ov.actions : null;
  return ownActions(base).items.map((a) => ({
    ...a, text: applyTextFixes(a.text, fixes), owner: a.owner && applyTextFixes(a.owner, fixes),
    done: copy && a.baseIdx !== undefined ? copy[a.baseIdx].done === true : done[a.doneKey!] === true,
  }));
}

/**
 * The overlay without the copies older builds stored: their word fixes and
 * ticks are kept as such. For when the note is about to be summarized again —
 * a copy of the last summary would then pass for the user's own version.
 */
export function dropCopies(base: Lists, ov: NoteOverlay): NoteOverlay {
  const next = { ...ov };
  const fixes = noteFixes(base, ov);
  for (const k of ['summary', 'decisions'] as const) if (ov[k] && !ownList(base, ov, k)) delete next[k];
  if (ov.actions && !ownActionList(base, ov)) {
    const keys = actionKeys(base.actions);
    // The copy has the latest state: an untick there also undoes an older tick here.
    const done = Object.fromEntries(ov.actions.flatMap((a, i) => (a.done || ov.actionDone?.[keys[i]] ? [[keys[i], a.done]] : [])));
    if (Object.keys(done).length) next.actionDone = { ...(ov.actionDone ?? {}), ...done };
    delete next.actions;
  }
  if (fixes.length) next.textFixes = fixes;
  return next;
}

/** The overlay after ticking / unticking a shown item. */
export function toggleShown(cur: NoteOverlay, a: ShownAction): NoteOverlay {
  const next = !a.done;
  if (cur.actions?.length && a.doneKey === undefined) return { ...cur, actions: cur.actions.map((x) => (x.id === a.id ? { ...x, done: next } : x)) };
  if (cur.actions?.length && a.baseIdx !== undefined) return { ...cur, actions: cur.actions.map((x, i) => (i === a.baseIdx ? { ...x, done: next } : x)) };
  if (a.doneKey === undefined) return cur;
  return { ...cur, actionDone: { ...(cur.actionDone ?? {}), [a.doneKey]: next } };
}

/** Shown items as the overlay stores a hand-edited list. */
export const asOwnList = (items: readonly ShownAction[]): NoteAction[] =>
  items.map(({ doneKey: _key, baseIdx: _idx, ...a }) => a);
