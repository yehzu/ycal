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

import fs from 'node:fs';
import type { GlossaryEntry, MergedPart, MergeKept, NoteOverlay, NoteOverlayOp } from '@shared/types';
import { overlayHasEdits } from '@shared/continuousRecording';
import { diffNoteOverlay, stableStringify } from '@shared/notesOverlayMerge';
import { deriveTermsFromGlossary, termsFromNoteJson } from '@shared/noteTranscript';
import {
  type MergeShape, type PartEdits, type PartNote, type PartShape,
  alignmentProblem, composeOverlay, correctedTranscript, editsFromOverlay, effectiveLists, labelsToSplit,
  mergeContextText, resolvedIdsFor, settledWords, shapeOf, splitMergedOverlay, termsByState,
} from '@shared/mergeEdits';

export interface NotesPort {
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
  settled: string[];
  /** A rebuild in progress: the state to fall back to until it is applied. */
  prior?: MergeEditsFile;
}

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
  if (!f || f.version !== 1 || !f.shape) return null;
  if (f.applied || same(notes.overlay(f.eventId), f.after)) return { ...f, applied: true };
  return f.prior ?? f;
}

const write = (base: string, f: MergeEditsFile): void => fs.writeFileSync(editsPath(base), JSON.stringify(f, null, 2));

/** A take as this module needs it. */
export interface CarryTake { key: string; eventId: string; title: string; base: string; startedAt: number; endedAt: number }

/** An earlier merge taking part in this one: the target being rebuilt, or a primary this merge absorbs. */
export interface CarryHolder { take: CarryTake; members: string[]; summarized: boolean }

export interface CarryPlan {
  ok: boolean;
  refused: string | null;
  file: MergeEditsFile;
  /** Absorbed merges' events whose overlay goes back to what it was before that merge. */
  restores: Array<{ eventId: string; before: NoteOverlay | null }>;
  split: ReadonlySet<string>;
  /** One line each for the CLI plan. */
  lines: string[];
  kept: MergeKept[];
}

interface NoteFile { summary?: string[]; decisions?: string[]; actions?: Array<{ text?: string; owner?: string | null }>; speakerMap?: Record<string, string>; terms?: Array<{ heard?: string }> }

function flaggedTerms(noteFile: string, transcript: string, glossary: GlossaryEntry[]): Array<{ id: string; heard: string }> {
  const note = readJson<NoteFile>(noteFile);
  return note ? termsFromNoteJson(note.terms) : deriveTermsFromGlossary(transcript, glossary);
}

/** A take's own note as the user left it. `holds` = its live files are a merge's; its own are the kept copies. */
function partNote(take: CarryTake, overlay: NoteOverlay | undefined, shape: PartShape, holds: boolean): PartNote {
  const file = (live: string): string => `${take.base}.${holds ? 'segment-' : ''}${live}`;
  const note = readJson<NoteFile>(file('note.json'));
  const md = note ? null : readText(file('summary.md'));
  const guesses = Object.fromEntries(Object.entries(note?.speakerMap ?? {}).filter(([l, n]) => shape.labels.includes(l) && typeof n === 'string' && n.trim()));
  return {
    key: take.key, title: overlay?.title ?? take.title, startedAt: take.startedAt, endedAt: take.endedAt,
    edited: overlayHasEdits(overlay as Record<string, unknown> | undefined),
    ...effectiveLists(note, overlay),
    ...(md?.trim() ? { markdown: md } : {}),
    ...(Object.keys(guesses).length ? { guesses } : {}),
  };
}

const NOTE_LISTS = ['summary', 'decisions', 'actions'] as const;

/**
 * What a merge of `group` (in time order) into `target` does with the parts'
 * edits. Reads only.
 */
export function planCarry(input: {
  group: ReadonlyArray<{ take: CarryTake; transcript: string }>;
  target: { eventId: string; base: string };
  holders: readonly CarryHolder[];
  /** The take whose note an event id shows: its overlay belongs to that take alone. */
  shownTake: (eventId: string) => string | null;
  transcriptOf: (key: string) => string | null;
  /** The merged transcript for a set of labels to prefix. */
  build: (split: ReadonlySet<string>) => string;
  /** Rebuilt after a re-process: edits of the merged summary stay where they are. */
  keepMergedNote?: boolean;
  notes: NotesPort;
}): CarryPlan {
  const { group, target, notes } = input;
  const lines: string[] = [];
  const edits = new Map<string, PartEdits>();
  const partNotes = new Map<string, PartNote>();
  const earlier: PartNote[] = [];
  const words: Array<{ resolved: string[]; open: string[] }> = [];
  const sources: NoteOverlay[] = [];
  const restores: CarryPlan['restores'] = [];
  const heldEvents = new Set<string>();
  const current = notes.overlay(target.eventId);
  let before: NoteOverlay | null = current ?? null;
  let rebuilt: NoteOverlay | null = null;
  let prior: MergeEditsFile | undefined;

  for (const h of input.holders) {
    const rec = readMergeEdits(h.take.base, notes);
    if (rec && !rec.applied) continue;        // its overlay was never touched: plain takes
    const overlay = notes.overlay(h.take.eventId);
    const shape: MergeShape = rec?.shape
      ?? { split: [], parts: h.members.map((k) => shapeOf(k, input.transcriptOf(k) ?? '')) };
    const taken = splitMergedOverlay(overlay, shape);
    for (const [k, e] of taken.edits) edits.set(k, e);
    if (taken.dropped.length) lines.push(`not kept  ${h.take.eventId}: ${taken.dropped.join(', ')} — match nothing in its transcript`);
    for (const p of rec?.parts ?? []) { if (p.key) partNotes.set(p.key, p); else earlier.push(p); }
    heldEvents.add(h.take.eventId);
    if (overlay) sources.push(overlay);
    // The live note.json is the merge's only once its summary has run.
    const live = h.summarized
      ? termsByState(flaggedTerms(`${h.take.base}.note.json`, readText(`${h.take.base}.transcript.txt`) ?? '', notes.glossary(h.take.eventId)), overlay?.resolvedTermIds)
      : { resolved: [], open: [] };
    words.push({ resolved: [...new Set([...(rec?.settled ?? []), ...live.resolved])], open: live.open });
    if (!input.keepMergedNote && overlay && NOTE_LISTS.some((f) => overlay[f]?.length)) {
      earlier.push({
        key: '', title: overlay.title ?? h.take.title, startedAt: h.take.startedAt, endedAt: h.take.endedAt,
        edited: overlayHasEdits(overlay as Record<string, unknown>), ...effectiveLists(readJson<NoteFile>(`${h.take.base}.note.json`), overlay),
      });
    }
    if (h.take.base === target.base) { rebuilt = overlay ?? {}; prior = rec ?? undefined; if (rec) before = rec.before; }
    else if (rec && h.take.eventId === target.eventId) before = rec.before;
    else if (rec) restores.push({ eventId: h.take.eventId, before: rec.before });
  }

  const holderBases = new Set(input.holders.map((h) => h.take.base));
  const parts = group.map(({ take, transcript }) => {
    const shape = shapeOf(take.key, transcript);
    const mine = !heldEvents.has(take.eventId) && input.shownTake(take.eventId) === take.key ? notes.overlay(take.eventId) : undefined;
    if (mine) {
      const own = editsFromOverlay(mine, shape);
      if (!edits.has(take.key)) edits.set(take.key, own.edits);
      if (own.dropped.length) lines.push(`not kept  ${take.eventId}: ${own.dropped.join(', ')} — match nothing in its transcript`);
      sources.push(mine);
      if (mine.resolvedTermIds?.length || overlayHasEdits(mine as Record<string, unknown>).length) {
        words.push(termsByState(flaggedTerms(`${take.base}.note.json`, transcript, notes.glossary(take.eventId)), mine.resolvedTermIds));
      }
    }
    if (!partNotes.has(take.key)) partNotes.set(take.key, partNote(take, mine, shape, holderBases.has(take.base)));
    return { take, transcript, shape, edits: edits.get(take.key) ?? { names: {}, html: {}, speakers: {} } };
  });

  const split = new Set(labelsToSplit(parts));
  const composed = composeOverlay(parts, split);
  if (composed.dropped.length) lines.push(`not kept  ${composed.dropped.join('; ')}`);
  const settled = settledWords(words);

  // The merged note's overlay. A rebuilt one keeps its own fields; a new one
  // starts from its title. The parts' lists never go in (see the header).
  const after: NoteOverlay = content(rebuilt ?? (current?.title ? { title: current.title } : {}));
  if (!input.keepMergedNote) for (const f of NOTE_LISTS) delete after[f];
  delete after.speakerNames; delete after.segSpeakers; delete after.segHtml;
  Object.assign(after, Object.fromEntries(Object.entries(composed.fields).filter(([, v]) => v)));
  // Until the merged summary lands, a plain merge still shows the first
  // part's own terms: their ids hold until then (finishMergedSummary).
  if (!rebuilt && current?.resolvedTermIds?.length && target.base === group[0].take.base && input.shownTake(target.eventId) === group[0].take.key) {
    after.resolvedTermIds = current.resolvedTermIds;
  }
  const touched = Math.max(0, ...sources.map((s) => s.transcriptTouchedAt ?? 0));
  if (touched) after.transcriptTouchedAt = touched;
  const context = [...new Set(sources.map((s) => s.reprocessContext?.trim()).filter((x): x is string => !!x))];
  if (context.length) after.reprocessContext = context.join('\n');
  const done = Object.assign({}, ...sources.map((s) => s.actionDone ?? {})) as Record<string, boolean>;
  if (Object.keys(done).length) after.actionDone = done;

  const kept: MergeKept[] = [];
  for (const p of parts) {
    const n = { names: Object.keys(p.edits.names).length, lines: Object.keys(p.edits.html).length, who: Object.keys(p.edits.speakers).length };
    const noteEdited = (partNotes.get(p.take.key)?.edited ?? []).filter((f) => (NOTE_LISTS as readonly string[]).includes(f));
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

  const hasEdits = parts.some((p) => Object.keys(p.edits.html).length || Object.keys(p.edits.speakers).length || Object.keys(p.edits.names).length);
  const problem = hasEdits ? alignmentProblem(input.build(split), parts.map((p) => ({ key: p.take.key, text: p.transcript })), split) : null;
  return {
    ok: problem === null,
    refused: problem && `the hand edits can't be placed safely: ${problem}`,
    file: {
      version: 1, eventId: target.eventId, applied: false, before, after,
      shape: { parts: parts.map((p) => p.shape), split: [...split] },
      parts: [...parts.map((p) => partNotes.get(p.take.key)!), ...earlier],
      settled,
      ...(prior ? { prior: { ...prior, prior: undefined } } : {}),
    },
    restores, split, lines, kept,
  };
}

/** Before the merge's other files: the record, with the overlay to go back to. */
export function writeCarry(base: string, plan: CarryPlan): void {
  write(base, plan.file);
}

/** After them: the overlays, then the record says so. */
export function applyCarry(base: string, plan: CarryPlan, notes: NotesPort): void {
  for (const r of plan.restores) putOverlay(notes, r.eventId, r.before);
  putOverlay(notes, plan.file.eventId, plan.file.after);
  const { prior: _p, ...file } = plan.file;
  write(base, { ...file, applied: true });
}

function putOverlay(notes: NotesPort, eventId: string, want: NoteOverlay | null): void {
  const ops = diffNoteOverlay(content(notes.overlay(eventId)), content(want));
  if (ops.length) notes.apply(eventId, ops);
}

/**
 * Unmerge: the merged note's overlay entry goes back to what it was. Edits
 * made on the merged note since are not the parts': returned, so the caller
 * can keep a copy. Call before the merge's files are removed.
 */
export function undoCarry(base: string, notes: NotesPort, dryRun: boolean): { lines: string[]; later: NoteOverlay | null } {
  const f = readMergeEdits(base, notes);
  if (!f) return { lines: [], later: null };
  const cur = notes.overlay(f.eventId);
  const edited = (o: NoteOverlay | null | undefined): string => stableStringify(
    [o?.title, o?.summary, o?.decisions, o?.actions, o?.speakerNames ?? {}, o?.segSpeakers ?? {}, o?.segHtml ?? {}]);
  const later = f.applied && edited(cur) !== edited(f.after) ? cur ?? null : null;
  if (!dryRun) {
    if (f.applied) putOverlay(notes, f.eventId, f.before);
    fs.rmSync(editsPath(base), { force: true });
  }
  return { lines: ['restore every recording\'s own edits as they were before the merge'], later };
}

const contextPath = (base: string): string => `${base}.merge-context.txt`;
const correctedPath = (base: string): string => `${base}.corrected-transcript.txt`;

/**
 * Every summary run of a merged record (the first, a retry, Re-summarize)
 * reads the transcript with the user's corrections in it, the names they
 * confirmed and the parts' notes as they left them. null = this merge has no
 * edits record (automatic, or made by an older build): summarized as before.
 */
export function prepareMergedSummary(base: string, notes: NotesPort, tzOffsetMin = -new Date().getTimezoneOffset()): { transcript: string; context: string } | null {
  const f = readMergeEdits(base, notes);
  const merged = readText(`${base}.transcript.txt`);
  if (!f?.applied || !merged?.startsWith('[merged transcript of ')) return null;
  const overlay = notes.overlay(f.eventId);
  if (readJson<{ summarized?: boolean }>(`${base}.merge.json`)?.summarized === true) {
    // The terms confirmed on the merged note itself: their ids die with the
    // note.json this run replaces.
    const now = termsByState(flaggedTerms(`${base}.note.json`, merged, notes.glossary(f.eventId)), overlay?.resolvedTermIds);
    write(base, { ...f, settled: [...new Set([...f.settled, ...now.resolved])] });
  }
  const hm = (ms: number): string => new Date(ms + tzOffsetMin * 60_000).toISOString().slice(11, 16);
  fs.writeFileSync(correctedPath(base), correctedTranscript(merged, overlay));
  fs.writeFileSync(contextPath(base), mergeContextText({ parts: f.parts, shape: f.shape, overlay, hm }));
  return { transcript: correctedPath(base), context: contextPath(base) };
}

export function clearMergedSummaryInput(base: string): void {
  for (const p of [contextPath(base), correctedPath(base)]) fs.rmSync(p, { force: true });
}

/** The merged summary landed: its flagged terms are new, so the confirmed ones are matched again by word. */
export function finishMergedSummary(base: string, notes: NotesPort, now = Date.now()): void {
  const f = readMergeEdits(base, notes);
  if (!f?.applied) return;
  const ids = resolvedIdsFor(flaggedTerms(`${base}.note.json`, readText(`${base}.transcript.txt`) ?? '', notes.glossary(f.eventId)), f.settled);
  const cur = content(notes.overlay(f.eventId));
  const next: NoteOverlay = { ...cur, resolvedTermIds: ids.length ? ids : undefined, ...(cur.transcriptTouchedAt ? { noteAt: now } : {}) };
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
