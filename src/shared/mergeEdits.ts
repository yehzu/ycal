// Carrying hand edits through a merge of recordings (recordingMerge.ts). Pure.
//
// Notes keeps every correction in the overlay (meeting-notes.json), keyed by
// things that only mean something inside ONE recording's note:
//   segHtml / segSpeakers  the nth spoken line of its transcript ("g12")
//   speakerNames           a speaker label of its transcript ("sp-spk1")
//   resolvedTermIds        a position in its note.json's term list ("t-3")
//   summary / decisions /  replace that note's own list
//   actions
// A merged note has one transcript (the parts' lines in order, SPKn labels
// prefixed with their part) and one new summary, so each kind moves its own way:
//   lines     → shifted by the spoken lines of the parts before it. Checked
//               line by line against the real merged transcript
//               (`alignmentProblem`); a mismatch refuses the merge.
//   names     → the part's label in the merged transcript (S2·SPK1). `Me` /
//               `Other` are shared by every part, so a name given in one part
//               would leak into the others: such a label is prefixed too
//               unless every part that has it agrees (`labelsToSplit`).
//   terms     → by the word heard, matched again against the new summary's
//               terms once it exists (`resolvedIdsFor`).
//   the note  → never laid over the new summary (it would hide it): handed to
//               the summary as the user's corrected notes (`mergeContextText`)
//               and kept with the merge, readable in the merged note.
//
// A merge that carried edits is never rebuilt or merged again: it is unmerged
// first, which gives every recording its own entry back. One thing can be
// added: a later recording of the same event, at the end — no line before it
// moves, and it has no edits of its own (its event's entry is the merged note's).

import { isSystemAudioMark } from './systemAudioGap';
import type { NoteAction, NoteOverlay } from './types';
import { GAP_LINE_RE } from './continuousRecording';
import { applyActionDone } from './noteActionDone';
import { applyTextFixes } from './noteMarkdown';
import { htmlToPlainText } from './htmlText';
import { parseTranscript, segIdOf, segNumber, type RawLine } from './noteTranscript';
import { isNumberedSpeaker } from './continuousRecording';
import { speakerIdOf } from './voiceprint';
import { addedLabel, addedSpeakers, addedSpeakersText, isAddedSpeaker } from './addedSpeaker';

/** What a merge knows about one part's transcript, kept in merge.json. */
export interface PartShape {
  /** The take's file stem. */
  key: string;
  /** Spoken lines in its own transcript. */
  lines: number;
  /** Speaker labels in its own transcript (Me / Other / SPK1 …). */
  labels: string[];
  /** Added to a finished merge: every label of it has the prefix, whatever `split` says. */
  added?: boolean;
}

/** How a merged transcript was put together. */
export interface MergeShape {
  parts: PartShape[];
  /** Labels other than SPKn that got a part prefix. */
  split: string[];
}

/** One part's corrections, free of any numbering but its own. */
export interface PartEdits {
  names: Record<string, string>;                              // label → name
  html: Record<number, string>;                               // line → html
  speakers: Record<number, { key: string; label: string }>;   // line → whose label
  added: Record<number, { id: string; name: string }>;        // line → a speaker the user added
}

const emptyEdits = (): PartEdits => ({ names: {}, html: {}, speakers: {}, added: {} });

export function shapeOf(key: string, transcript: string): PartShape {
  const { lines, labels } = parseTranscript(transcript);
  return { key, lines: lines.length, labels };
}

/** A part's label as the merged transcript writes it (k is 1-based). */
export function mergedLabel(label: string, k: number, split: ReadonlySet<string>): string {
  return isNumberedSpeaker(label) || split.has(label) ? `S${k}·${label}` : label;
}

const labelOf = (label: string, part: PartShape, k: number, split: ReadonlySet<string>): string =>
  (part.added ? `S${k}·${label}` : mergedLabel(label, k, split));

/** A merged transcript up to (and with) its first `n` spoken lines, and what is said about missing audio after them. */
export function firstLines(merged: string, n: number): string {
  const out: string[] = [];
  let seen = 0;
  for (const line of merged.split(/\r?\n/)) {
    const spoken = /^\[\d+:\d+(?::\d+)?\]\s*[^:]+?:/.test(line);
    if (seen === n && (spoken || (GAP_LINE_RE.test(line) && !isSystemAudioMark(line)))) break;
    if (spoken) seen++;
    out.push(line);
  }
  return out.join('\n').trimEnd();
}

/**
 * Do the lines of `text` (its own transcript) follow the `n` lines `merged`
 * already had, those unchanged, and nothing else? null = yes.
 */
export function additionProblem(before: string, merged: string, text: string, k: number): string | null {
  const was = parseTranscript(before).lines, own = parseTranscript(text).lines, all = parseTranscript(merged).lines;
  if (all.length !== was.length + own.length) return `${all.length} lines instead of ${was.length} + ${own.length}`;
  const off = all.findIndex((l, i) => (i < was.length
    ? l.text !== was[i].text || l.label !== was[i].label
    : l.text !== own[i - was.length].text || l.label !== `S${k}·${own[i - was.length].label}`));
  return off < 0 ? null : `line ${off + 1} is not where it should be`;
}

/** The corrections of a note that is not a merge. `dropped` = keys that match nothing in its transcript. */
export function editsFromOverlay(overlay: NoteOverlay | undefined, shape: PartShape): { edits: PartEdits; dropped: string[] } {
  const edits = emptyEdits();
  const dropped: string[] = [];
  const labelFor = (id: string): string | undefined => shape.labels.find((l) => speakerIdOf(l) === id);
  const lineOf = (id: string): number | null => {
    const n = segNumber(id);
    return n !== null && n <= shape.lines ? n : null;
  };
  for (const [id, name] of Object.entries(overlay?.speakerNames ?? {})) {
    if (isAddedSpeaker(id)) continue;   // goes with its lines, below
    const label = labelFor(id);
    if (label === undefined) dropped.push(`speakerNames.${id}`); else edits.names[label] = name;
  }
  for (const [id, html] of Object.entries(overlay?.segHtml ?? {})) {
    const n = lineOf(id);
    if (n === null) dropped.push(`segHtml.${id}`); else edits.html[n] = html;
  }
  for (const [id, spk] of Object.entries(overlay?.segSpeakers ?? {})) {
    const n = lineOf(id);
    if (n !== null && isAddedSpeaker(spk)) { edits.added[n] = { id: spk, name: overlay?.speakerNames?.[spk] ?? '' }; continue; }
    const label = labelFor(spk);
    if (n === null || label === undefined) dropped.push(`segSpeakers.${id}`);
    else edits.speakers[n] = { key: shape.key, label };
  }
  return { edits, dropped };
}

/**
 * The shared labels (Me / Other / Me?) that need a part prefix: two or more
 * parts have the label and they do not all give it the same name (no name at
 * all included). Agreeing parts keep one shared label and one name.
 */
export function labelsToSplit(parts: ReadonlyArray<{ shape: PartShape; edits: PartEdits }>): string[] {
  const names = new Map<string, Array<string | null>>();
  for (const p of parts) {
    for (const label of p.shape.labels) {
      if (!isNumberedSpeaker(label)) names.set(label, [...(names.get(label) ?? []), p.edits.names[label] ?? null]);
    }
  }
  return [...names].filter(([, v]) => v.length > 1 && v.some((x) => x !== v[0])).map(([label]) => label);
}

/** The parts' corrections as the merged note's overlay fields. */
export function composeOverlay(
  parts: ReadonlyArray<{ shape: PartShape; edits: PartEdits }>, split: ReadonlySet<string>,
): { fields: Pick<NoteOverlay, 'speakerNames' | 'segSpeakers' | 'segHtml'>; dropped: string[] } {
  const speakerNames: Record<string, string> = {};
  const segSpeakers: Record<string, string> = {};
  const segHtml: Record<string, string> = {};
  const dropped: string[] = [];
  const indexOf = new Map(parts.map((p, i) => [p.shape.key, i + 1] as const));
  let offset = 0;
  parts.forEach((p, i) => {
    for (const [label, name] of Object.entries(p.edits.names)) {
      if (!p.shape.labels.includes(label)) { dropped.push(`${p.shape.key}: name of ${label}`); continue; }
      speakerNames[speakerIdOf(mergedLabel(label, i + 1, split))] = name;
    }
    // A line past the part's end would land in the next part: never.
    for (const [n, html] of Object.entries(p.edits.html)) {
      if (+n > p.shape.lines) dropped.push(`${p.shape.key}: line ${n}`); else segHtml[segIdOf(offset + +n)] = html;
    }
    for (const [n, who] of Object.entries(p.edits.speakers)) {
      const k = indexOf.get(who.key);
      const known = k !== undefined && parts[k - 1].shape.labels.includes(who.label);
      if (+n > p.shape.lines || !known) dropped.push(`${p.shape.key}: speaker of line ${n}`);
      else segSpeakers[segIdOf(offset + +n)] = speakerIdOf(mergedLabel(who.label, k, split));
    }
    for (const [n, who] of Object.entries(p.edits.added)) {
      if (+n > p.shape.lines) { dropped.push(`${p.shape.key}: speaker of line ${n}`); continue; }
      // One id, two names: renamed differently from part to part — kept apart.
      const id = speakerNames[who.id] === undefined || speakerNames[who.id] === who.name ? who.id : `${who.id}-s${i + 1}`;
      segSpeakers[segIdOf(offset + +n)] = id;
      if (who.name) speakerNames[id] = who.name;
    }
    offset += p.shape.lines;
  });
  const some = <T extends object>(m: T): T | undefined => (Object.keys(m).length ? m : undefined);
  return { fields: { speakerNames: some(speakerNames), segSpeakers: some(segSpeakers), segHtml: some(segHtml) }, dropped };
}

/**
 * Do the merged transcript's lines really sit where `composeOverlay` puts
 * them? Compares every line's words and label with the part it came from.
 * null = yes; otherwise what is off (the merge is refused, never guessed).
 */
export function alignmentProblem(merged: string, parts: ReadonlyArray<{ key: string; text: string }>, split: ReadonlySet<string>): string | null {
  const all = parseTranscript(merged).lines;
  let at = 0;
  for (const [i, p] of parts.entries()) {
    const own = parseTranscript(p.text).lines;
    for (const [j, line] of own.entries()) {
      const m: RawLine | undefined = all[at + j];
      // A next part that opens with an unstamped line is read as the
      // continuation of this part's last line — same line, longer text.
      const same = m && (m.text === line.text || (j === own.length - 1 && m.text.startsWith(line.text)));
      if (!same || m.label !== mergedLabel(line.label, i + 1, split)) return `line ${j + 1} of ${p.key} is not line ${at + j + 1} of the merged transcript`;
    }
    at += own.length;
  }
  return at === all.length ? null : `the merged transcript has ${all.length} lines, its parts ${at}`;
}

// ── flagged terms ────────────────────────────────────────────────────────

const normHeard = (s: string): string => s.trim().toLowerCase();

/** The words a note's resolvedTermIds stand for, and the flagged ones still open. */
export function termsByState(terms: ReadonlyArray<{ id: string; heard: string }>, resolvedIds: readonly string[] | undefined): { resolved: string[]; open: string[] } {
  const ids = new Set(resolvedIds ?? []);
  const pick = (want: boolean): string[] => [...new Set(terms.filter((t) => ids.has(t.id) === want).map((t) => normHeard(t.heard)))];
  return { resolved: pick(true), open: pick(false) };
}

/** Words settled in the merged note: resolved in a part, and open in none. */
export function settledWords(parts: ReadonlyArray<{ resolved: readonly string[]; open: readonly string[] }>): string[] {
  const open = new Set(parts.flatMap((p) => p.open));
  return [...new Set(parts.flatMap((p) => p.resolved))].filter((w) => !open.has(w));
}

/** resolvedTermIds for a new summary's terms, given the settled words. */
export function resolvedIdsFor(terms: ReadonlyArray<{ id: string; heard: string }>, settled: readonly string[]): string[] {
  const words = new Set(settled);
  return terms.filter((t) => words.has(normHeard(t.heard))).map((t) => t.id);
}

// ── what the merged summary reads ────────────────────────────────────────

/** One part's note as the user left it (its own edits over its own summary). */
export interface PartNote {
  /** The take's file stem. */
  key: string;
  title: string;
  startedAt: number;
  endedAt: number;
  /** Fields the user edited by hand (overlayHasEdits). */
  edited: string[];
  summary: string[];
  decisions: string[];
  actions: Array<{ text: string; owner: string | null; done: boolean }>;
  /** summary.md, for a part with no structured note. */
  markdown?: string;
  /** Names its own note gave its speakers (by its own label): guesses, not confirmed. */
  guesses?: Record<string, string>;
}

interface BaseNote {
  summary?: string[];
  decisions?: string[];
  actions?: Array<{ text?: string; owner?: string | null }>;
}

/** The lists Notes shows for a note: the overlay's, else (empty = no edit) the base's. */
export function effectiveLists(base: BaseNote | null, overlay: NoteOverlay | undefined): Pick<PartNote, 'summary' | 'decisions' | 'actions'> {
  // Word fixes are kept apart from the lists (overlay `textFixes`): the summary
  // of a merge must read the corrected words.
  const fix = (s: string): string => applyTextFixes(s, overlay?.textFixes);
  // An empty list is no edit, unless it is marked as one: emptied on purpose.
  const pick = (k: 'summary' | 'decisions'): string[] => {
    const over = overlay?.[k];
    return (over && (over.length || overlay?.[`${k}Own`]) ? over : (base?.[k] ?? []).map(fix)).filter(Boolean);
  };
  const own: NoteAction[] = (base?.actions ?? [])
    .map((a, i) => ({ id: 'a-' + i, text: (a.text ?? '').trim(), owner: a.owner || null, done: false }))
    .filter((a) => a.text);
  const actions = overlay?.actions && (overlay.actions.length || overlay.actionsOwn) ? overlay.actions : applyActionDone(own, overlay?.actionDone).map((a) => ({ ...a, text: fix(a.text) }));
  return {
    summary: pick('summary'),
    decisions: pick('decisions'),
    actions: actions.map((a) => ({ text: a.due ? `${a.text} (due ${a.due})` : a.text, owner: a.owner ?? null, done: a.done === true })),
  };
}

const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** A corrected line's HTML back to the plain words the summary should read. */
export const lineText = (html: string): string => oneLine(htmlToPlainText(html) ?? '');

/**
 * The merged transcript as the user corrected it: each edited line's text and
 * reassigned speaker, labels kept (names go in the context, so the summary
 * still maps labels). Stamps, gaps and the header line stay as they are.
 * `byHand` = the numbers (from 1) of the text's lines that hold the user's own words.
 */
export function correctedTranscript(merged: string, overlay: NoteOverlay | undefined): { text: string; byHand: number[] } {
  const html = overlay?.segHtml ?? {};
  const who = overlay?.segSpeakers ?? {};
  if (!Object.keys(html).length && !Object.keys(who).length) return { text: merged, byHand: [] };
  const { labels } = parseTranscript(merged);
  const labelById = new Map(labels.map((l) => [speakerIdOf(l), l] as const));
  for (const s of addedSpeakers(overlay, Object.keys(who))) labelById.set(s.id, addedLabel(s.name));
  const out: string[] = [];
  const byHand: number[] = [];
  let n = 0;
  let replaced = false;
  for (const line of merged.split(/\r?\n/)) {
    const raw = line.trimEnd();
    if (!raw.trim() || raw.startsWith('[gap ') || raw.startsWith('[merged transcript of ')) { out.push(raw); continue; }
    const m = /^(\[\d+:\d+(?::\d+)?\]\s*)([^:]+?)(:\s*)(.*)$/.exec(raw);
    if (!m) {
      // A wrapped line belongs to the line above; its edit already covers it.
      if (!replaced) out.push(raw);
      continue;
    }
    n++;
    const id = segIdOf(n);
    replaced = id in html;
    const label = labelById.get(who[id] ?? '') ?? m[2];
    out.push(`${m[1]}${label}${m[3]}${replaced ? lineText(html[id]) : m[4]}`);
    if (replaced) byHand.push(out.length);
  }
  return { text: out.join('\n'), byHand };
}

const addedNames = (overlay: NoteOverlay | undefined): string[] =>
  [...new Set(addedSpeakers(overlay, Object.keys(overlay?.segSpeakers ?? {})).map((s) => addedLabel(s.name)))];

/**
 * An ordinary note's summary reads transcript.txt as it is — except when the
 * user gave lines to somebody the transcript has no label for: without the
 * corrected text those words stay credited to the wrong person. null = as is.
 */
export function editedSummaryInput(transcript: string, overlay: NoteOverlay | undefined): { text: string; byHand: number[]; context: string } | null {
  const names = addedNames(overlay);
  if (!names.length) return null;
  return { ...correctedTranscript(transcript, overlay), context: addedSpeakersText(names).join('\n').trim() };
}

/**
 * The context block for a merged summary: the names the user confirmed, then
 * each part's note as they left it. `hm` formats a time of day.
 */
export function mergeContextText(input: {
  parts: readonly PartNote[];
  shape: MergeShape;
  /** The merged note's overlay. */
  overlay: NoteOverlay | undefined;
  hm: (ms: number) => string;
}): string {
  const names = input.overlay?.speakerNames ?? {};
  const split = new Set(input.shape.split);
  const labels = [...new Set(input.shape.parts.flatMap((p, i) => p.labels.map((l) => labelOf(l, p, i + 1, split))))];
  const confirmed = labels.filter((l) => names[speakerIdOf(l)]);
  // Only per-part labels: a guess for a shared Me / Other is one part's.
  const guesses = input.parts.flatMap((p) => {
    const k = input.shape.parts.findIndex((x) => x.key === p.key) + 1;
    return k ? Object.entries(p.guesses ?? {}).map(([l, n]) => [labelOf(l, input.shape.parts[k - 1], k, split), n] as const) : [];
  }).filter(([l]) => /^S\d+·/.test(l) && !names[speakerIdOf(l)]);
  const out: string[] = [
    'This transcript joins several recordings of one meeting. Write ONE note for the whole meeting.',
    'The transcript already contains the user\'s corrections. Below is each recording\'s own note as the user left it.',
    'Anything marked "edited by the user" is authoritative: carry its facts, names, decisions and action items into the new note, keep the user\'s wording for them where you can, and never contradict or drop them. Combine duplicates; add what only the transcript has.',
  ];
  if (confirmed.length) {
    out.push('', 'Speaker names confirmed by the user (FIXED: use them for these labels and put them in speakerMap exactly as written):');
    for (const l of confirmed) out.push(`- [${l}] — ${oneLine(names[speakerIdOf(l)])}`);
  }
  out.push(...addedSpeakersText(addedNames(input.overlay)));
  if (guesses.length) {
    out.push('', 'Names an earlier note guessed for these labels (not confirmed; use them only if the transcript agrees):');
    for (const [l, name] of guesses) out.push(`- [${l}] — ${oneLine(name)}`);
  }
  input.parts.forEach((p, i) => {
    const list = (field: string, head: string, items: readonly string[]): void => {
      if (!items.length) return;
      out.push(`${head}${p.edited.includes(field) ? ' (edited by the user)' : ''}:`);
      for (const x of items) out.push(`- ${oneLine(x)}`);
    };
    out.push('', `=== Recording ${i + 1}: ${input.hm(p.startedAt)}–${input.hm(p.endedAt)} · ${oneLine(p.title)} ===`);
    list('summary', 'Summary', p.summary);
    list('decisions', 'Decisions', p.decisions);
    list('actions', 'Action items', p.actions.map((a) => `${a.owner ? `${a.owner}: ` : ''}${a.text}${a.done ? ' [done]' : ''}`));
    if (p.markdown) out.push(p.markdown.trim());
  });
  return out.join('\n') + '\n';
}
