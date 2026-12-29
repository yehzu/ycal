// The lines a note is split by, with what the user changed in Notes.
//
// Notes stores a whole list on any change, in the words it shows: summary.md's,
// where an action's Due is apart from its text. A split names a line by its
// text in the structured list (note.json), so read as stored, one new owner
// made every action with a date a line the split had never seen. Here each
// item the user left as it was is found again and keeps its line. The window
// and the splitter both read through this, so they name the same lines.
//
// Pure, writes nothing; tested by tests/intent-split/lines.mjs.

import type { MeetingNote, NoteAction, NoteOverlay } from './types';
import { noteLines, textKey, type LineKind, type NoteLine } from './intentSegments';
import { noteFixes, ownActionList, ownActions, ownList, pairRows } from './noteActions';
import { applyTextFixes, sectionToList, splitSections, type TextFix } from './noteMarkdown';

type Base = Pick<MeetingNote, 'summary' | 'decisions' | 'actions' | 'openQuestions' | 'followups' | 'terms' | 'markdown' | 'glossaryFixes'>;
type Item = Pick<NoteAction, 'text' | 'owner'> & { id?: string; due?: string | null };
/** A way an item of the structured list is written: there, or in the full text. */
type Form = Item & { at: number };

/**
 * Which structured item each own one still is, or undefined. The surest matches
 * go first over the whole list: two items can read the same but for the date
 * or the owner, and one the user removed must not hand its line to the other.
 */
function find(own: readonly Item[], forms: readonly Form[], fixes: readonly TextFix[]): Array<number | undefined> {
  const out: Array<number | undefined> = own.map(() => undefined);
  const used = new Set<number>();
  const written = forms.map((f) => ({ ...f, fixed: applyTextFixes(f.text, fixes) }));
  const due = (a: Item): string => a.due ?? '';
  const who = (a: Item): string => a.owner ?? '';
  const id = (o: Item, f: Form): boolean => !!o.id && o.id === f.id;
  const passes: Array<(o: Item, f: Form) => boolean> = [
    (o, f) => id(o, f) && due(o) === due(f),
    (o, f) => due(o) === due(f) && who(o) === who(f),
    (o, f) => due(o) === due(f),
    id,   // the user gave it another date
  ];
  for (const same of passes) own.forEach((o, i) => {
    if (out[i] !== undefined) return;
    const f = written.find((x) => !used.has(x.at) && (x.text === o.text || x.fixed === o.text) && same(o, x));
    if (f) { out[i] = f.at; used.add(f.at); }
  });
  return out;
}

export function splitLines(base: Base, ov: NoteOverlay | undefined): NoteLine[] {
  const all = noteLines(base);
  const own = { s: ownList(base, ov, 'summary'), d: ownList(base, ov, 'decisions'), a: ownActionList(base, ov) };
  if (!own.s && !own.d && !own.a) return all;
  const fixes = noteFixes(base, ov);
  const taken = new Set(all.map((l) => l.key));
  const plain = (texts: readonly string[]): Item[] => texts.map((text) => ({ text, owner: null }));

  const read = (kind: LineKind, items: readonly Item[], mine: readonly Item[] | null, full: readonly Form[]): NoteLine[] => {
    const was = all.filter((l) => l.kind === kind);
    if (!mine) return was;
    // noteLines leaves empty items out.
    const lineOf = new Map(items.flatMap((x, i) => (x.text.trim() ? [i] : [])).map((i, n) => [i, was[n]]));
    const forms = [...full, ...items.map((x, at) => ({ ...x, at }))].filter((f) => lineOf.has(f.at));
    const at = find(mine, forms, fixes);
    return mine.flatMap((o, i): NoteLine[] => {
      if (!o.text.trim()) return [];
      const dated = o.due ? `${o.text} (due ${o.due})` : o.text;
      if (at[i] !== undefined) {
        const l = lineOf.get(at[i]!)!;
        const asIs = forms.some((f) => f.at === at[i] && (f.due ?? '') === (o.due ?? '') && (f.text === o.text || applyTextFixes(f.text, fixes) === o.text));
        return [{ ...l, owner: o.owner, ...(asIs ? {} : { shown: dated }) }];
      }
      let key = textKey(`${kind}|${o.text}`);
      for (let n = 1; taken.has(key); n++) key = textKey(`${kind}|${o.text}|${n}`);
      taken.add(key);
      return [{ key, kind, text: o.text, owner: o.owner, ...(o.due ? { shown: dated } : {}) }];
    });
  };

  const body = own.d && base.markdown ? splitSections(base.markdown).find((s) => s.key === 'decisions')?.body : undefined;
  const written = plain(body ? sectionToList(body) : []);
  const pair = pairRows(written.map((x) => ({ ...x, owner: null, due: null })), plain(base.decisions));
  const rows = own.a ? ownActions(base).items : [];
  return [
    ...read('s', plain(base.summary), own.s && plain(own.s), []),
    ...read('d', plain(base.decisions), own.d && plain(own.d), written.map((x, i) => ({ ...x, at: pair[i] }))),
    ...read('a', base.actions, own.a, rows.map((r) => ({ ...r, at: r.baseIdx ?? -1 }))),
    ...all.filter((l) => l.kind === 'q' || l.kind === 'f'),
  ];
}
