// One recording that holds two meetings, cut in two (src/main/recordingSplit.ts).
// Pure: what of the transcript and of the user's corrections goes where.
//
// The first part keeps its lines as they are. Nothing is transcribed again, so
// a line's number and a speaker's label still mean the same and every
// correction on them stays right. The second is transcribed afresh: it is
// another meeting, often in the room and not on the call, and what was
// transcribed as the call's own may have none of it. Its lines are new, so a
// correction moves there only where the same words are found at the same time.

import { lineText } from './mergeEdits';
import { diffNoteOverlay } from './notesOverlayMerge';
import { addTextFixes } from './noteMarkdown';
import { type RawLine, parseTranscript, segIdOf, segNumber } from './noteTranscript';
import type { NoteOverlay, NoteOverlayOp } from './types';
import { speakerIdOf } from './voiceprint';

/** Neither part may be shorter than this. */
export const MIN_PART_SEC = 60;
/** How far a line may have moved in the new transcript. */
const NEAR_SEC = 20;
/** How alike the words must be for a correction to be put on a line. */
const ALIKE = 0.8;

const STAMP = /^\[(\d+):(\d+)(?::(\d+))?\]/;
const stampOf = (line: string): number | null => {
  const m = STAMP.exec(line);
  return m ? (m[3] ? +m[1] * 3600 + +m[2] * 60 + +m[3] : +m[1] * 60 + +m[2]) : null;
};

/** The transcript up to the first line spoken at or after `atSec`. */
export function transcriptUntil(text: string, atSec: number): string {
  const lines = text.split('\n');
  const end = lines.findIndex((l) => { const t = stampOf(l); return t !== null && t >= atSec; });
  if (end < 0) return text;
  // A mark of missing audio stands above the first line spoken after it began: it goes with that line.
  let n = end;
  while (n > 0 && lines[n - 1].startsWith('[gap ')) n--;
  return n === 0 ? '' : `${lines.slice(0, n).join('\n')}\n`;
}

export function splitProblem(o: { atSec: number; untilSec: number; durationSec: number }): string | null {
  if (![o.atSec, o.untilSec, o.durationSec].every(Number.isFinite)) return 'the times are not numbers';
  if (o.untilSec > o.durationSec + 1) return `the recording is only ${Math.round(o.durationSec)} s long`;
  if (o.atSec < MIN_PART_SEC) return `the first part would be under ${MIN_PART_SEC} s`;
  if (o.untilSec - o.atSec < MIN_PART_SEC) return `the second part would be under ${MIN_PART_SEC} s`;
  return null;
}

/** A line the user corrected after the cut, on the second part's own clock. */
export interface CarriedLine { t: number; was: string; html?: string; speaker?: string }

export interface SplitEdits {
  /** The first event's entry afterwards. */
  first: NoteOverlay;
  /** What the second part's lines may still get, once it is transcribed. */
  carried: CarriedLine[];
  /** Lists the user wrote for the whole recording: they stay on the first note as they are. */
  ownLists: string[];
  /** Names the user gave to speakers heard only after the cut: labels of the old transcript, so they can't move. */
  namesAfter: number;
}

export function splitEdits(overlay: NoteOverlay | undefined, transcript: string, atSec: number): SplitEdits {
  const all = parseTranscript(transcript).lines;
  const keep = parseTranscript(transcriptUntil(transcript, atSec)).lines.length;
  const first: NoteOverlay = { ...(overlay ?? {}) };
  const carried = new Map<number, CarriedLine>();
  const move = (field: 'segHtml' | 'segSpeakers', put: (c: CarriedLine, v: string) => void): void => {
    const own: Record<string, string> = {};
    for (const [id, v] of Object.entries(overlay?.[field] ?? {})) {
      const n = segNumber(id);
      if (n === null || n <= keep) { own[id] = v; continue; }
      const line = all[n - 1];
      if (!line) continue;   // matched nothing before either
      const c = carried.get(n) ?? { t: Math.max(0, line.t - atSec), was: line.text };
      put(c, v); carried.set(n, c);
    }
    if (Object.keys(own).length) first[field] = own; else delete first[field];
  };
  move('segHtml', (c, v) => { c.html = v; });
  move('segSpeakers', (c, v) => { c.speaker = v; });
  const heard = new Set(all.slice(0, keep).map((l) => speakerIdOf(l.label)));
  const after = new Set(all.slice(keep).map((l) => speakerIdOf(l.label)));
  // Positions in the old note's list of flagged words: the new one has its own.
  delete first.resolvedTermIds;
  return { first, carried: [...carried.values()].sort((a, b) => a.t - b.t),
    ownLists: (['summary', 'decisions', 'actions'] as const).filter((k) => overlay?.[k] !== undefined),
    namesAfter: Object.keys(overlay?.speakerNames ?? {}).filter((id) => after.has(id) && !heard.has(id)).length };
}

/** The second event's entry with the words corrected in the first: they are the same people's. */
export function withWordsOf(second: NoteOverlay | undefined, first: NoteOverlay | undefined): NoteOverlay {
  const fixes = addTextFixes(second?.textFixes, first?.textFixes ?? []);
  return { ...(second ?? {}), ...(fixes.length ? { textFixes: fixes } : {}) };
}

const norm = (s: string): string => s.toLowerCase().replace(/[\s\p{P}]/gu, '');

/** 0…1: pairs of neighbouring characters two lines share. */
export function alike(a: string, b: string): number {
  const x = norm(a), y = norm(b);
  if (x === y) return x ? 1 : 0;
  if (x.length < 2 || y.length < 2) return 0;
  const pairs = new Map<string, number>();
  for (let i = 0; i < x.length - 1; i++) { const p = x.slice(i, i + 2); pairs.set(p, (pairs.get(p) ?? 0) + 1); }
  let same = 0;
  for (let i = 0; i < y.length - 1; i++) { const p = y.slice(i, i + 2), n = pairs.get(p) ?? 0; if (n > 0) { same++; pairs.set(p, n - 1); } }
  return (2 * same) / (x.length + y.length - 2);
}

/** Where the carried corrections go in the new transcript; `left` = found nowhere, kept for the user. */
export function placeCarried(carried: readonly CarriedLine[], lines: readonly RawLine[]): { html: Record<string, string>; done: number; left: CarriedLine[] } {
  const html: Record<string, string> = {};
  const left: CarriedLine[] = [];
  let done = 0;
  for (const c of carried) {
    // Who said it is a label of the old transcript, and means nobody in this one.
    if (c.html === undefined) { left.push(c); continue; }
    const want = lineText(c.html);
    let best = -1, score = 0;
    lines.forEach((l, i) => {
      if (Math.abs(l.t - c.t) > NEAR_SEC || html[segIdOf(i + 1)] !== undefined) return;
      const s = Math.max(alike(l.text, c.was), alike(l.text, want));
      if (s > score) { score = s; best = i; }
    });
    if (best < 0 || score < ALIKE) { left.push(c); continue; }
    // Often right already: a corrected word is in the dictionary by now.
    if (norm(lines[best].text) !== norm(want)) html[segIdOf(best + 1)] = c.html;
    done++;
    if (c.speaker !== undefined) left.push({ t: c.t, was: c.was, speaker: c.speaker });
  }
  return { html, done, left };
}

export const overlayOps = (from: NoteOverlay | undefined, to: NoteOverlay | undefined): NoteOverlayOp[] => diffNoteOverlay(from ?? {}, to ?? {});
