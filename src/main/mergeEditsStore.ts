// The files half of "a merge keeps hand edits" (@shared/mergeEdits has the
// rules). Electron-free: the overlay and the glossary come in through
// NotesPort, so the CLI, the app and the tests run the same code.
//
//   <primary>.merge-edits.json   written with the merge: the overlay the merged
//                                note's event had BEFORE it (unmerge puts it
//                                back), how the transcript was put together,
//                                each part's note as the user left it (read by
//                                every merged summary), and the settled words.
//
// Only the merged note's own overlay entry is ever written. The parts'
// entries stay as they are, so unmerge has nothing to rebuild for them.
//
// Such a merge is made once and undone whole: it is never rebuilt, absorbed
// by another merge or re-processed (recordingMerge.ts refuses: unmerge
// first), so the record always describes exactly what is on disk. The one
// change it takes is a later recording of its own event, at the end (withPart).

import fs from 'node:fs';
import type { GlossaryEntry, MergedPart, MergeKept, NoteOverlay, NoteOverlayOp } from '@shared/types';
import { overlayHasEdits } from '@shared/continuousRecording';
import { addTextFixes, applyTextFixes } from '@shared/noteMarkdown';
import { diffNoteOverlay } from '@shared/notesOverlayMerge';
import { deriveTermsFromGlossary, termsFromNoteJson } from '@shared/noteTranscript';
import {
  type MergeShape, type PartNote, type PartShape,
  alignmentProblem, composeOverlay, correctedTranscript, editedSummaryInput, editsFromOverlay, effectiveLists, labelsToSplit,
  mergeContextText, resolvedIdsFor, settledWords, shapeOf, termsByState,
} from '@shared/mergeEdits';

export interface NotesPort {
  /** false = the edits file can't be read now (iCloud took it away, damaged): "no edits" would be a guess. */
  readable(): boolean;
  overlay(eventId: string): NoteOverlay | undefined;
  apply(eventId: string, ops: NoteOverlayOp[]): void;
  glossary(eventId: string): GlossaryEntry[];
}

export interface MergeEditsFile {
  version: 1;
  /** The event whose overlay entry holds the merged note's edits. */
  eventId: string;
  /** The overlay now holds the merged note's edits (false: a quit came first). */
  applied: boolean;
  before: NoteOverlay | null;
  /** What the merge wrote: tells an applied overlay from an untouched one, and later edits from carried ones. */
  after: NoteOverlay;
  shape: MergeShape;
  parts: PartNote[];
  /** Words confirmed in the parts and open in none. */
  settled: string[];
  /** Words the user confirmed on the merged note itself since. */
  confirmed?: string[];
  /** The ids `confirmed` was read from when a recording was added: until the new summary lands they stand for nothing on show. */
  counted?: string[];
  /** The flagged terms on show when a summary run began: what the confirmed ids meant until it lands. */
  shown?: Array<{ id: string; heard: string }>;
}

export const UNREADABLE = 'your note edits can’t be read right now (the file may still be downloading from iCloud) — try again in a moment';

const editsPath = (base: string): string => `${base}.merge-edits.json`;

function readJson<T>(file: string): T | null {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return null; }
}
const readText = (file: string): string | null => {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
};

/** Overlay content without its merge bookkeeping. */
function content(ov: NoteOverlay | null | undefined): NoteOverlay {
  const { clocks: _c, updatedAt: _u, ...rest } = ov ?? {};
  return rest;
}
const same = (a: NoteOverlay | null | undefined, b: NoteOverlay | null | undefined): boolean =>
  diffNoteOverlay(content(a), content(b)).length === 0;

/** The merge's edits record, as it really stands (a quit half-way included). */
export function readMergeEdits(base: string, notes: NotesPort): MergeEditsFile | null {
  const f = readJson<MergeEditsFile>(editsPath(base));
  if (!f || f.version !== 1 || !f.shape || !f.after) return null;
  return { ...f, applied: f.applied || same(notes.overlay(f.eventId), f.after) };
}

/** Is there a record at all (readable or not)? Such a merge is only ever unmerged. */
export const hasMergeEdits = (base: string): boolean => fs.existsSync(editsPath(base));

// Temp + rename: a half-written record would lose the only copy of `before`.
function write(base: string, f: MergeEditsFile): void {
  const tmp = `${editsPath(base)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(f, null, 2));
  fs.renameSync(tmp, editsPath(base));
}

/** A take as this module needs it. */
export interface CarryTake { key: string; eventId: string; title: string; base: string; startedAt: number; endedAt: number }

export interface CarryPlan {
  ok: boolean;
  refused: string | null;
  file: MergeEditsFile;
  split: ReadonlySet<string>;
  /** One line each for the CLI plan. */
  lines: string[];
  kept: MergeKept[];
}

interface NoteFile { summary?: string[]; decisions?: string[]; actions?: Array<{ text?: string; owner?: string | null }>; speakerMap?: Record<string, string>; terms?: Array<{ heard?: string }> }

export function flaggedTerms(noteFile: string, transcript: string, glossary: GlossaryEntry[]): Array<{ id: string; heard: string }> {
  const note = readJson<NoteFile>(noteFile);
  return note ? termsFromNoteJson(note.terms) : deriveTermsFromGlossary(transcript, glossary);
}

/** A take's own note as the user left it. */
function partNote(take: CarryTake, overlay: NoteOverlay | undefined, shape: PartShape): PartNote {
  const note = readJson<NoteFile>(`${take.base}.note.json`);
  const md = note ? null : readText(`${take.base}.summary.md`);
  const guesses = Object.fromEntries(Object.entries(note?.speakerMap ?? {}).filter(([l, n]) => shape.labels.includes(l) && typeof n === 'string' && n.trim()));
  return {
    key: take.key, title: overlay?.title ?? take.title, startedAt: take.startedAt, endedAt: take.endedAt,
    edited: overlayHasEdits(overlay as Record<string, unknown> | undefined),
    ...effectiveLists(note, overlay),
    ...(md?.trim() ? { markdown: applyTextFixes(md, overlay?.textFixes) } : {}),
    ...(Object.keys(guesses).length ? { guesses } : {}),
  };
}

const NOTE_LISTS = ['summary', 'decisions', 'actions'] as const;

/**
 * What a merge of `group` (in time order, none of them merged already) into
 * `target` does with the parts' edits. Reads only.
 */
export function planCarry(input: {
  group: ReadonlyArray<{ take: CarryTake; transcript: string }>;
  target: { eventId: string };
  /** The take whose note an event id shows: its overlay belongs to that take alone. */
  shownTake: (eventId: string) => string | null;
  /** The merged transcript for a set of labels to prefix. */
  build: (split: ReadonlySet<string>) => string;
  notes: NotesPort;
}): CarryPlan {
  const { group, target, notes } = input;
  const lines: string[] = [];
  const words: Array<{ resolved: string[]; open: string[] }> = [];
  const sources: NoteOverlay[] = [];
  const current = notes.overlay(target.eventId);
  let refused: string | null = null;

  const parts = group.map(({ take, transcript }) => {
    const shape = shapeOf(take.key, transcript);
    const shown = input.shownTake(take.eventId);
    const entry = notes.overlay(take.eventId);
    // Two takes of one event share an entry: edits of one that is not being
    // merged would vanish under the merged note without a word.
    if (shown !== take.key && !group.some((g) => g.take.key === shown) && !same(entry, null)) {
      refused = `the edits on ${take.eventId} belong to another recording of the same event (${shown}) — include that one too`;
    }
    const mine = shown === take.key ? entry : undefined;
    const own = editsFromOverlay(mine, shape);
    if (own.dropped.length) lines.push(`not kept  ${take.eventId}: ${own.dropped.join(', ')} — match nothing in its transcript`);
    if (mine) sources.push(mine);
    // Every part, edited or not: a word nobody confirmed there stays open.
    words.push(termsByState(flaggedTerms(`${take.base}.note.json`, transcript, notes.glossary(take.eventId)), mine?.resolvedTermIds));
    return { take, transcript, shape, edits: own.edits, note: partNote(take, mine, shape) };
  });

  const split = new Set(labelsToSplit(parts));
  const composed = composeOverlay(parts, split);
  if (composed.dropped.length) lines.push(`not kept  ${composed.dropped.join('; ')}`);
  const settled = settledWords(words);

  // The merged note's overlay starts from its title. The parts' lists never
  // go in (see the header), nor term ids before the merged summary has terms.
  const after: NoteOverlay = current?.title ? { title: current.title } : {};
  Object.assign(after, Object.fromEntries(Object.entries(composed.fields).filter(([, v]) => v)));
  const touched = Math.max(0, ...sources.map((s) => s.transcriptTouchedAt ?? 0));
  if (touched) after.transcriptTouchedAt = touched;
  const context = [...new Set(sources.map((s) => s.reprocessContext?.trim()).filter((x): x is string => !!x))];
  if (context.length) after.reprocessContext = context.join('\n');
  const done = Object.assign({}, ...sources.map((s) => s.actionDone ?? {})) as Record<string, boolean>;
  if (Object.keys(done).length) after.actionDone = done;
  // By the words too, so they fit the merged summary as well.
  const fixes = addTextFixes(undefined, sources.flatMap((s) => s.textFixes ?? []));
  if (fixes.length) after.textFixes = fixes;

  const kept: MergeKept[] = [];
  for (const p of parts) {
    const n = { names: Object.keys(p.edits.names).length, lines: Object.keys(p.edits.html).length, who: Object.keys(p.edits.speakers).length + Object.keys(p.edits.added).length };
    const noteEdited = p.note.edited.filter((f) => (NOTE_LISTS as readonly string[]).includes(f));
    const bits = [
      n.names ? `${n.names} speaker name${n.names === 1 ? '' : 's'}` : '',
      n.lines ? `${n.lines} edited line${n.lines === 1 ? '' : 's'}` : '',
      n.who ? `${n.who} reassigned line${n.who === 1 ? '' : 's'}` : '',
      noteEdited.length ? `edited ${noteEdited.join(' / ')} (given to the new summary)` : '',
    ].filter(Boolean);
    if (bits.length) {
      lines.push(`keeps     ${p.take.eventId}: ${bits.join(', ')}`);
      kept.push({ key: p.take.key, text: bits.join(', ') });
    }
  }
  if (settled.length) lines.push(`keeps     ${settled.length} confirmed term${settled.length === 1 ? '' : 's'}`);
  if (split.size) lines.push(`speakers  ${[...split].join(', ')}: named differently from part to part — kept apart per part`);

  const hasEdits = parts.some((p) => Object.keys(p.edits.html).length || Object.keys(p.edits.speakers).length || Object.keys(p.edits.added).length || Object.keys(p.edits.names).length);
  const problem = hasEdits ? alignmentProblem(input.build(split), parts.map((p) => ({ key: p.take.key, text: p.transcript })), split) : null;
  refused ??= problem && `the hand edits can't be placed safely: ${problem}`;
  return {
    ok: refused === null,
    refused,
    file: {
      version: 1, eventId: target.eventId, applied: false, before: current ?? null, after,
      shape: { parts: parts.map((p) => p.shape), split: [...split] },
      parts: parts.map((p) => p.note),
      settled,
    },
    split, lines, kept,
  };
}

/** Before the merge's other files: the record, with the overlay to go back to. */
export function writeCarry(base: string, plan: CarryPlan): void {
  write(base, plan.file);
}

/**
 * The record with one more part: a recording of the merged note's own event,
 * put at the end. It brings its note and its open words; the overlay (before,
 * after and now) has nothing to change. The words confirmed on the note are
 * read now, while the terms their ids stand for (`was` = its transcript so
 * far) are still the ones shown. `keys` = the parts merge.json lists —
 * one an interrupted add left here only is replaced.
 */
export function withPart(base: string, f: MergeEditsFile, keys: readonly string[], take: CarryTake, transcript: string, was: string, notes: NotesPort): MergeEditsFile {
  const shape: PartShape = { ...shapeOf(take.key, transcript), added: true };
  const { open } = termsByState(flaggedTerms(`${take.base}.note.json`, transcript, notes.glossary(take.eventId)), undefined);
  const overlay = notes.overlay(f.eventId);
  const confirmed = confirmedWords(f, shownTerms(base, f.eventId, notes, was), overlay).filter((w) => !open.includes(w));
  return {
    ...f,
    // Also when no id is left: a word the last summary no longer flags is still in `f.confirmed`.
    ...(confirmed.length || f.confirmed ? { confirmed } : {}),
    ...(overlay?.resolvedTermIds?.length ? { counted: overlay.resolvedTermIds } : {}),
    shape: { ...f.shape, parts: [...f.shape.parts.filter((p) => keys.includes(p.key)), shape] },
    parts: [...f.parts.filter((p) => keys.includes(p.key)), partNote(take, undefined, shape)],
    settled: f.settled.filter((w) => !open.includes(w)),
  };
}
export const writeMergeEdits = write;

/** After them: the overlay, then the record says so. */
export function applyCarry(base: string, plan: CarryPlan, notes: NotesPort): void {
  putOverlay(notes, plan.file.eventId, plan.file.after);
  write(base, { ...plan.file, applied: true });
}

function putOverlay(notes: NotesPort, eventId: string, want: NoteOverlay | null): void {
  const ops = diffNoteOverlay(content(notes.overlay(eventId)), content(want));
  if (ops.length) notes.apply(eventId, ops);
}

// Bookkeeping, not something the user wrote.
// (`…Own` only goes with its list, which counts.)
const NOT_EDITS = new Set(['noteAt', 'transcriptTouchedAt', 'summaryOwn', 'decisionsOwn', 'actionsOwn']);

/**
 * Before an unmerge: is the record readable, and what did the user change on
 * the merged note since the merge (overlay fields)? Those edits belong to no
 * single recording, so unmerge asks first and keeps a copy. Writes nothing.
 */
export function editedSinceMerge(base: string, notes: NotesPort): { problem: string | null; fields: string[]; overlay: NoteOverlay | null } {
  const none = { problem: null, fields: [], overlay: null };
  if (!hasMergeEdits(base)) return none;
  if (!notes.readable()) return { ...none, problem: UNREADABLE };
  const f = readMergeEdits(base, notes);
  if (!f) return { ...none, problem: 'the record of the edits this merge took over can’t be read — nothing was changed' };
  const cur = notes.overlay(f.eventId);
  // Already back to what it was: a quit during an earlier unmerge.
  if (same(cur, f.before)) return none;
  // Never applied (a quit first): the entry should still be as before.
  const from = f.applied ? f.after : f.before;
  const fields = [...new Set(diffNoteOverlay(content(from), content(cur)).map((op) => op.field as string))].filter((x) => !NOT_EDITS.has(x));
  return { ...none, fields, overlay: fields.length ? cur ?? null : null };
}

// Fields of a merged note's entry that mean nothing on its first recording.
// Not `actionDone` or `textFixes`: a tick goes by the to-do's own words, so one that is not
// that recording's matches nothing there, and one made before the merge is its own.
const MERGED_ONLY = ['summary', 'decisions', 'actions', 'speakerNames', 'segSpeakers', 'segHtml', 'resolvedTermIds'];

/**
 * The same question for a merge WITHOUT a record (automatic, or an older
 * build's): nothing says what was there before, so every hand edit in its
 * entry counts. A `--into` entry is the merge's alone; a plain one is also
 * the first recording's, whose title, status and context stay.
 */
export function editedLegacyMerge(eventId: string, into: boolean, notes: NotesPort): { problem: string | null; fields: string[]; overlay: NoteOverlay | null } {
  if (!notes.readable()) return { problem: UNREADABLE, fields: [], overlay: null };
  const cur = notes.overlay(eventId);
  const fields = [...new Set(diffNoteOverlay({}, content(cur)).map((op) => op.field as string))].filter((x) => (into ? !NOT_EDITS.has(x) : MERGED_ONLY.includes(x)));
  return { problem: null, fields, overlay: fields.length ? cur ?? null : null };
}

/** …and those edits taken out of the entry, once a copy is kept. */
export function clearLegacyEdits(eventId: string, into: boolean, notes: NotesPort): void {
  const keep = into ? {} : Object.fromEntries(Object.entries(content(notes.overlay(eventId))).filter(([k]) => !MERGED_ONLY.includes(k) && !NOT_EDITS.has(k)));
  putOverlay(notes, eventId, keep);
}

/**
 * Unmerge: the merged note's overlay entry goes back to what it was. The record
 * stays until the merge itself is gone (dropMergeEdits): an unmerge cut short
 * is run again, and without it that run would take the restored edits for ones
 * made on the merged note.
 */
export function undoCarry(base: string, notes: NotesPort): void {
  const f = readMergeEdits(base, notes);
  if (!f) return;
  putOverlay(notes, f.eventId, f.before);
}

/** After its merge.json is gone nothing reads the record any more. */
export function dropMergeEdits(base: string): void {
  fs.rmSync(editsPath(base), { force: true });
}

const contextPath = (base: string): string => `${base}.merge-context.txt`;
const correctedPath = (base: string): string => `${base}.corrected-transcript.txt`;
const handLinesPath = (base: string): string => `${base}.corrected-lines.txt`;

/** The flagged terms Notes shows on a merged note: none of its own until the merged summary lands (getNote). */
function shownTerms(base: string, eventId: string, notes: NotesPort, merged = readText(`${base}.transcript.txt`) ?? ''): Array<{ id: string; heard: string }> {
  const done = readJson<{ summarized?: boolean }>(`${base}.merge.json`)?.summarized === true;
  return done ? flaggedTerms(`${base}.note.json`, merged, notes.glossary(eventId)) : deriveTermsFromGlossary(merged, notes.glossary(eventId));
}

/** Words confirmed on the merged note so far: ids neither set by the merge itself nor `counted` already, read against the terms they were given for. */
function confirmedWords(f: MergeEditsFile, terms: ReadonlyArray<{ id: string; heard: string }>, overlay: NoteOverlay | undefined): string[] {
  const mine = new Set([...(f.after.resolvedTermIds ?? []), ...(f.counted ?? [])]);
  const added = (overlay?.resolvedTermIds ?? []).filter((id) => !mine.has(id));
  return [...new Set([...(f.confirmed ?? []), ...termsByState(terms, added).resolved])];
}

/**
 * Every summary run of a merged record (the first, a retry, Re-summarize)
 * reads the transcript with the user's corrections in it, the names they
 * confirmed and the parts' notes as they left them. null = this merge has no
 * edits record (automatic, or made by an older build): summarized as before.
 * Throws when the edits can't be read: a summary without them would pass for
 * one with them, and the run is retried.
 */
export function prepareMergedSummary(base: string, notes: NotesPort, tzOffsetMin = -new Date().getTimezoneOffset()): { transcript: string; handLines: string; context: string } | null {
  if (!hasMergeEdits(base)) return null;
  if (!notes.readable()) throw new Error(UNREADABLE);
  const merged = readText(`${base}.transcript.txt`);
  if (!merged?.startsWith('[merged transcript of ')) return null;
  const f = readMergeEdits(base, notes);
  if (!f?.applied) throw new Error('this merge was interrupted before your edits were moved over; they are safe. Run `ycal recordings unmerge` on it, then merge again');
  const overlay = notes.overlay(f.eventId);
  // The ids confirmed on the note die with the note.json this run replaces.
  const shown = shownTerms(base, f.eventId, notes);
  write(base, { ...f, shown, confirmed: confirmedWords(f, shown, overlay) });
  const hm = (ms: number): string => new Date(ms + tzOffsetMin * 60_000).toISOString().slice(11, 16);
  const corrected = correctedTranscript(merged, overlay);
  fs.writeFileSync(correctedPath(base), corrected.text);
  // The dictionary is applied to the rest of it (post-meet.sh): these lines are the user's words.
  fs.writeFileSync(handLinesPath(base), corrected.byHand.join('\n'));
  fs.writeFileSync(contextPath(base), mergeContextText({ parts: f.parts, shape: f.shape, overlay, hm }));
  return { transcript: correctedPath(base), handLines: handLinesPath(base), context: contextPath(base) };
}

/** Re-summarize of an ordinary note with speakers the user added (@shared/mergeEdits editedSummaryInput); null = transcript.txt as it is. */
export function prepareEditedSummary(base: string, eventId: string, notes: NotesPort, log: (line: string) => void = () => {}): { transcript: string; handLines: string; context: string } | null {
  // Not refused, as a merged note's is: that would stop every ordinary
  // Re-summarize for edits most notes don't have. But it is said.
  if (!notes.readable()) {
    log(`summary(${eventId}) note edits can't be read right now — summarized from transcript.txt as it is`);
    return null;
  }
  const got = editedSummaryInput(readText(`${base}.transcript.txt`) ?? '', notes.overlay(eventId));
  if (!got) return null;
  fs.writeFileSync(correctedPath(base), got.text);
  fs.writeFileSync(handLinesPath(base), got.byHand.join('\n'));
  fs.writeFileSync(contextPath(base), got.context);
  return { transcript: correctedPath(base), handLines: handLinesPath(base), context: contextPath(base) };
}

export function clearMergedSummaryInput(base: string): void {
  for (const p of [contextPath(base), correctedPath(base), handLinesPath(base)]) fs.rmSync(p, { force: true });
}

/** The merged summary landed: its flagged terms are new, so the confirmed ones are matched again by word. */
export function finishMergedSummary(base: string, notes: NotesPort, now = Date.now()): void {
  if (!hasMergeEdits(base) || !notes.readable()) return;
  const f = readMergeEdits(base, notes);
  if (!f?.applied) return;
  const cur = content(notes.overlay(f.eventId));
  const confirmed = confirmedWords(f, f.shown ?? [], cur);
  const terms = flaggedTerms(`${base}.note.json`, readText(`${base}.transcript.txt`) ?? '', notes.glossary(f.eventId));
  const list = (words: string[]): string[] | undefined => { const ids = resolvedIdsFor(terms, words); return ids.length ? ids : undefined; };
  // `after` keeps only the merge's own ids, so a term the user confirmed on
  // the merged note still counts as their edit when it is unmerged.
  const { shown: _s, counted: _c, ...rest } = f;
  write(base, { ...rest, confirmed, after: { ...f.after, resolvedTermIds: list(f.settled) } });
  const next: NoteOverlay = { ...cur, resolvedTermIds: list([...f.settled, ...confirmed]), ...(cur.transcriptTouchedAt ? { noteAt: now } : {}) };
  const ops = diffNoteOverlay(cur, next);
  if (ops.length) notes.apply(f.eventId, ops);
}

/** The recordings behind a merged note, for the note itself to show; null = not a merged note. */
export function mergedParts(base: string): MergedPart[] | null {
  const info = readJson<{ segments?: Array<{ key?: string; startedAt?: number; endedAt?: number }> }>(`${base}.merge.json`);
  if (!info) return null;
  const notes = new Map((readJson<MergeEditsFile>(editsPath(base))?.parts ?? []).map((p) => [p.key, p] as const));
  return (info.segments ?? []).map((s) => {
    const p = notes.get(s.key ?? '');
    return {
      startedAt: s.startedAt ?? 0, endedAt: s.endedAt ?? 0,
      edited: p?.edited ?? [], summary: p?.summary ?? [], decisions: p?.decisions ?? [],
      actions: (p?.actions ?? []).map((a) => ({ text: a.text, owner: a.owner, done: a.done })),
    };
  });
}
