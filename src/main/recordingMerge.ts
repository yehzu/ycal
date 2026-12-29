// Merging the segments of one Meet (D) — Electron-free so the CLI path, the
// recorder hook and tests/continuous/merge.mjs all run the same code. The
// rules (which segments, the merged timeline, what counts as hand-edited)
// are pure, in @shared/continuousRecording; this file reads and writes the
// files next to the audio.
//
// Layout, all in the recordings dir (audio files stay separate):
//   <base>.segment.json          written at every stop: event id, title, room
//                                code, start/stop ms, stop reason, manual.
//                                Older recordings fall back to context.json
//                                (start, title) and the audio's mtime (end).
//   <primary>.transcript.txt     the MERGED transcript (primary = earliest
//                                segment); its own transcript is kept once as
//   <primary>.segment-transcript.txt  — every (re-)merge reads originals.
//   <primary>.segment-summary.md / .segment-note.json  its own summary and
//                                note, kept the same way; unmerge restores them.
//   <primary>.merge.json         the segments and gaps the merge was built from.
//   <other>.merged-into.json     points a later segment at the primary.
//   <primary>.merge-edits.json   what the merge did with hand edits
//                                (mergeEditsStore.ts): chosen segments keep
//                                them; an automatic merge refuses them. A
//                                merge with this file is made once: nothing
//                                rebuilds, absorbs or re-processes it, it
//                                is unmerged first (`lockedMergeOf`). Only a
//                                later recording of its own event can still
//                                be put at its end (`addToMerge`).
//   <first>.unmerged-edits-<ms>.json  edits made on a merged note itself,
//                                kept when it was unmerged anyway.
// The merged summary is one summary-only post-meet.sh run on the primary
// (YCAL_SUMMARY_ONLY=1) — the caller does that; one extra claude call.
//
// B2 (why `silence-timeout` latches instead of probing for sound): a
// "level only, write nothing" probe would have to re-open the microphone AND
// the system-audio tap (ScreenCaptureKit) once a minute after the stop —
// macOS shows the capture indicator each time, the tap's start-up is the
// least stable part of record-meet.sh, and none of it can be exercised on a
// machine without audio devices. Latched, a Meet that falls silent stops
// once and starts again on the next leave + rejoin; D still joins those
// segments when the gap is short.

import fs from 'node:fs';
import path from 'node:path';
import {
  type IntentEntry, type IntoRemote, type TargetSeries, segKey, type SegmentInfo, MERGED_SPEAKER_NOTE, describeGroup, describeIntentCarry, gapLine, isAdHocId, transcriptPart, judgeIntoRemote, localDay, sameMeet, planIntentCarry, mergeTranscripts, overlayHasEdits, planMergeGroup,
} from '@shared/continuousRecording';
import type { MergeCandidate, OutsideTake } from '@shared/types';
import { additionProblem, firstLines } from '@shared/mergeEdits';
import { mergeIdOf } from '@shared/noteMerge';
import { eventIdInName, eventIdSeparator } from '@shared/recordingName';
import { textHash } from './textHash';
import type { SummaryPendingMarker } from '@shared/summaryRetry';
import { isMeetImportTake } from './meetImport';
import { summaryPendingPath } from './summaryRetrySweep';
import { type CarryPlan, type NotesPort, UNREADABLE, applyCarry, clearLegacyEdits, dropMergeEdits, editedLegacyMerge, editedSinceMerge, hasMergeEdits, planCarry, readMergeEdits, undoCarry, withPart, writeCarry, writeMergeEdits } from './mergeEditsStore';

export interface SegmentFile extends SegmentInfo {
  /** The audio file's stem — unique per take, unlike eventId. */
  key: string;
  audioFile: string;
  base: string;
  hasTranscript: boolean;
}

export function writeSegmentInfo(audioFile: string, info: SegmentInfo & { reason: string }): void {
  const base = audioFile.replace(/\.m4a$/, '');
  fs.writeFileSync(`${base}.segment.json`, JSON.stringify({ version: 1, ...info }, null, 2));
}

function readJson(file: string): Record<string, unknown> | null {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>; } catch { return null; }
}

function stampMs(name: string): number | null {
  const m = name.match(/^(\d{4})-(\d{2})-(\d{2})_(\d{2})(\d{2})__/);
  if (!m) return null;
  const dt = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  return Number.isNaN(dt.getTime()) ? null : dt.getTime();
}

/** Every local recording that can take part in a merge, with what is known about it. */
export function loadSegments(dir: string): SegmentFile[] {
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out: SegmentFile[] = [];
  for (const name of names) {
    if (!name.endsWith('.m4a')) continue;
    const sep = eventIdSeparator(name);
    if (sep < 0) continue;
    const audioFile = path.join(dir, name);
    const base = audioFile.replace(/\.m4a$/, '');
    const eventId = name.slice(sep + 2).replace(/\.m4a$/, '');
    const seg = readJson(`${base}.segment.json`);
    const ctx = readJson(`${base}.context.json`);
    let mtime = 0;
    try { mtime = fs.statSync(audioFile).mtimeMs; } catch { continue; }
    const startedAt = typeof seg?.startedAt === 'number' ? seg.startedAt
      : typeof ctx?.startedAt === 'string' && Number.isFinite(Date.parse(ctx.startedAt)) ? Date.parse(ctx.startedAt)
      : stampMs(name) ?? mtime;
    const endedAt = typeof seg?.endedAt === 'number' ? seg.endedAt : Math.max(startedAt, mtime);
    const title = typeof seg?.title === 'string' ? seg.title : typeof ctx?.title === 'string' ? ctx.title : name.slice(name.indexOf('__') + 2, sep);
    out.push({
      eventId,
      title,
      meetCode: typeof seg?.meetCode === 'string' && seg.meetCode ? seg.meetCode : null,
      startedAt,
      endedAt,
      manual: seg?.manual === true,
      key: path.basename(base),
      audioFile,
      base,
      hasTranscript: fs.existsSync(`${base}.transcript.txt`),
    });
  }
  return out;
}

function segmentRecord(s: SegmentFile): Record<string, unknown> {
  return { key: s.key, eventId: s.eventId, audio: path.basename(s.audioFile), startedAt: s.startedAt, endedAt: s.endedAt };
}

function previousMemberKeys(previous: Record<string, unknown> | null): string[] {
  if (!previous || !Array.isArray(previous.segments)) return [];
  return (previous.segments as Array<{ key?: string; audio?: string }>)
    .map((x) => x.key ?? (typeof x.audio === 'string' ? x.audio.replace(/\.m4a$/, '') : undefined))
    .filter((x): x is string => !!x);
}

/**
 * The merge a take's `merged-into` marker points at — only while that
 * merge's record still lists the take (a stale marker owns nothing).
 */
function markerOwner(seg: SegmentFile, everything: SegmentFile[]): SegmentFile | null {
  const m = readJson(`${seg.base}.merged-into.json`);
  if (!m) return null;
  const owner = everything.find((x) => x !== seg && (typeof m.primaryKey === 'string' ? x.key === m.primaryKey : x.eventId === m.primary)
    && previousMemberKeys(readJson(`${x.base}.merge.json`)).includes(seg.key));
  return owner ?? null;
}

/** Whose is this take's marker: none, this primary's, or another merge's (by its event id). */
function markerOwnership(seg: SegmentFile, primary: { key: string; eventId: string }): 'none' | 'mine' | string {
  const m = readJson(`${seg.base}.merged-into.json`);
  if (!m) return 'none';
  const mine = typeof m.primaryKey === 'string' ? m.primaryKey === primary.key : m.primary === primary.eventId;
  return mine ? 'mine' : String(m.primary ?? m.primaryKey ?? 'another merge');
}

/**
 * CLI / auto selectors → takes. A selector is a take's file stem, or an
 * event id; an event id that more than one local take carries (a calendar
 * meeting that stopped and recorded again) is ambiguous and refused with
 * the candidates' stems.
 */
export function resolveSelectors(selectors: string[], all: SegmentFile[]): { segments: SegmentFile[] } | { refused: string } {
  const out: SegmentFile[] = [];
  const problems: string[] = [];
  for (const sel of selectors) {
    const byKey = all.find((s) => s.key === sel);
    if (byKey) { if (!out.includes(byKey)) out.push(byKey); continue; }
    const byId = all.filter((s) => s.eventId === sel);
    if (byId.length === 1) { if (!out.includes(byId[0])) out.push(byId[0]); continue; }
    if (byId.length === 0) problems.push(`no local recording for: ${sel}`);
    else problems.push(`${sel} is ambiguous — ${byId.length} takes carry it; name one by its file stem: ${byId.map((s) => s.key).join(', ')}`);
  }
  return problems.length ? { refused: problems.join('; ') } : { segments: out };
}

// A plain-merge primary's own files, and where the merge keeps them.
const OWN_FILES: ReadonlyArray<readonly [live: string, kept: string]> = [
  ['transcript.txt', 'segment-transcript.txt'],
  ['summary.md', 'segment-summary.md'],
  ['note.json', 'segment-note.json'],
];
// The primary's own "Reprocess with context" text: the merged summary's run
// writes the merged note's there. merge.json `contextKept` = the merge kept it
// (one made by an older build did not, and its file is left as it is).
const CONTEXT = { live: 'extra-context.txt', kept: 'segment-extra-context.txt' } as const;

function copyOrRemove(from: string, to: string): void {
  if (fs.existsSync(from)) fs.copyFileSync(from, to);
  else fs.rmSync(to, { force: true });
}

/**
 * Keep the primary's own transcript / summary / note before the merge
 * writes over them. `fresh` (no earlier merge on this primary): its files
 * are its own, copied as they are now (a stale copy from an interrupted
 * run is replaced). Otherwise the live files are the merged ones: the
 * copies stay; only a missing transcript copy is made (as before).
 */
function backupOwnFiles(base: string, fresh: boolean): void {
  for (const [live, kept] of OWN_FILES) {
    const k = `${base}.${kept}`;
    if (!fresh && (fs.existsSync(k) || live !== 'transcript.txt')) continue;
    copyOrRemove(`${base}.${live}`, k);
  }
  if (fresh) copyOrRemove(`${base}.${CONTEXT.live}`, `${base}.${CONTEXT.kept}`);
}

/**
 * Put the primary's own files back. The summary is restored only with its
 * note: a note.json the merge's summary wrote, where the primary had none,
 * goes. Returns which were restored. The copies stay until merge.json is gone
 * (dropOwnCopies), so an undo cut short finds them all when it is run again;
 * without a merge.json nothing reads them.
 */
function restoreOwnFiles(base: string, doIt: boolean, info: Record<string, unknown>): { transcript: boolean; summary: boolean } {
  const has = (kept: string): boolean => fs.existsSync(`${base}.${kept}`);
  const out = { transcript: has('segment-transcript.txt'), summary: has('segment-summary.md') };
  if (!doIt) return out;
  for (const [live, kept] of OWN_FILES) {
    if (kept !== 'segment-transcript.txt' && !out.summary) continue;
    const k = `${base}.${kept}`;
    if (fs.existsSync(k)) fs.copyFileSync(k, `${base}.${live}`);
    else if (live === 'note.json') fs.rmSync(`${base}.${live}`, { force: true });
  }
  if (info.contextKept === true) copyOrRemove(`${base}.${CONTEXT.kept}`, `${base}.${CONTEXT.live}`);
  return out;
}

function dropOwnCopies(base: string): void {
  for (const kept of [...OWN_FILES.map(([, k]) => k), CONTEXT.kept]) fs.rmSync(`${base}.${kept}`, { force: true });
}

/**
 * The selectors (`ycal recordings merge <id...>`) that name a take still in
 * the pipeline. The recorder's statuses are keyed by event id while a
 * selector may be a file stem, and an event id may stand for one of several
 * takes: resolve each to its takes first, then match a busy status by its
 * audio file (by event id when it has none). A selector no take resolves to
 * is matched by event id (the merge refuses it anyway).
 */
export function busySelectors(
  selectors: string[], dir: string, statuses: Array<{ eventId: string; audioFile?: string; state: string }>,
): string[] {
  const busy = statuses.filter((r) => r.state === 'recording' || r.state === 'processing' || r.state === 'uploading');
  if (busy.length === 0) return [];
  const all = loadSegments(dir);
  const holds = (t: SegmentFile, r: { eventId: string; audioFile?: string }): boolean =>
    r.audioFile ? path.resolve(r.audioFile) === path.resolve(t.audioFile) : r.eventId === t.eventId;
  return selectors.filter((sel) => {
    const takes = all.filter((s) => s.key === sel || s.eventId === sel);
    if (takes.length === 0) return busy.some((r) => r.eventId === sel);
    return takes.some((t) => busy.some((r) => holds(t, r)));
  });
}

function originalTranscript(seg: SegmentFile): string | null {
  // The kept copy counts only while there is a merge on this take.
  const kept = readJson(`${seg.base}.merge.json`) ? [`${seg.base}.segment-transcript.txt`] : [];
  for (const f of [...kept, `${seg.base}.transcript.txt`]) {
    try { return fs.readFileSync(f, 'utf8'); } catch { /* next */ }
  }
  return null;
}

export interface MergePlan {
  ok: boolean;
  /** Why nothing was (or would be) written; null when the merge can go ahead. */
  refused: string | null;
  /** The merge would be refused for hand-edited notes, unless forced. */
  editedNotes: Array<{ eventId: string; fields: string[] }>;
  segments: SegmentFile[];
  gaps: Array<{ from: number; to: number; ms: number }>;
  primary: SegmentFile | null;
  merged: string;
  /** What happens to the hand edits (a merge of chosen segments with a NotesPort). */
  carry?: CarryPlan;
  /** Nothing new: the primary already holds exactly this merge. */
  upToDate: boolean;
  /** Segments of the run left out because they have no transcript (yet): inside a gap. */
  skipped: SegmentFile[];
  /** Keys of segments an earlier merge of this primary held that this one no longer does (shown again). */
  released: string[];
  written: boolean;
  /**
   * rebuildMergeAfterReprocess only: the take that was re-processed, when the
   * merge was left as it is for it (reprocessFollowUp holds its upload).
   */
  reprocessed?: SegmentFile;
}

export interface MergeOptions {
  dir: string;
  /** Auto mode: the take that just finished (its file stem, or an unambiguous event id). */
  targetId?: string;
  /**
   * CLI mode: exactly these segments (any order). Each is a file stem, or an
   * event id that only one local take has; an id two takes share is refused
   * with the candidates.
   */
  eventIds?: string[];
  gapMinutes: number;
  /** The Notes overlay's notes map (meeting-notes.json → notes). */
  overlayNotes: Record<string, Record<string, unknown>>;
  tzOffsetMin?: number;
  dryRun?: boolean;
  force?: boolean;
  /**
   * `--into <calendarEventId>`: the merged transcript + note belong to that
   * calendar event instead of the earliest segment. A new record is made for
   * it (`<stamp>__<title>__<calendarEventId>`, audio = a hard link to the
   * first segment's file, no copy), and every segment is marked
   * `merged-into` with `hidden: true` — the Notes list hides them; their files
   * stay, and `unmergeSegments` brings them back.
   */
  into?: { eventId: string; title?: string };
  /**
   * The Notes overlay to carry hand edits through. With it, a merge of chosen
   * segments (`eventIds`) keeps them; without it — and in auto mode, where
   * nobody is asked — a hand-edited note refuses the merge.
   */
  notes?: NotesPort;
  /** A plain merge also hides its other segments' rows (the app: one note remains). */
  hideSegments?: boolean;
}

/**
 * The merge holding this take (as its primary or a member) when it took over
 * hand edits: its merged note, its record and the takes' own entries only fit
 * together as they are, so such a merge is unmerged before anything else
 * happens to its takes. null = none, or a merge without that record.
 */
function lockedMergeOf(seg: SegmentFile, everything: SegmentFile[]): SegmentFile | null {
  const owner = readJson(`${seg.base}.merge.json`) ? seg : markerOwner(seg, everything);
  // Records with no audio beside them are what an interrupted unmerge left.
  return owner && fs.existsSync(owner.audioFile) && hasMergeEdits(owner.base) ? owner : null;
}

/** Another take of the same event already holds a merge: their notes would share one entry. */
function otherMergeOf(eventId: string, exceptKey: string, everything: SegmentFile[]): SegmentFile | null {
  return everything.find((x) => x.eventId === eventId && x.key !== exceptKey && readJson(`${x.base}.merge.json`)) ?? null;
}

/**
 * A take whose event's note is a merge it is part of: uploading it alone
 * would replace the merged note on Drive with one part of it.
 */
export function heldByMerge(audioFile: string): boolean {
  if (!fs.existsSync(`${audioFile.replace(/\.m4a$/, '')}.merged-into.json`)) return false;
  const everything = loadSegments(path.dirname(audioFile));
  const self = everything.find((x) => path.resolve(x.audioFile) === path.resolve(audioFile));
  return !!self && markerOwner(self, everything)?.eventId === self.eventId;
}

/**
 * A take recorded beside a merged note of its own event — after the merge, or
 * left out of it: that note is the event's on Drive, so this one waits here
 * until it is added (addToMerge) or the note is unmerged. False on a Mac with
 * no merges, without looking further.
 */
export function besideMerge(audioFile: string): boolean {
  const dir = path.dirname(audioFile);
  if (!hasMergeRecords(dir)) return false;
  const everything = loadSegments(dir);
  const self = everything.find((x) => path.resolve(x.audioFile) === path.resolve(audioFile));
  return !!self && !readJson(`${self.base}.merge.json`) && !!otherMergeOf(self.eventId, self.key, everything);
}

/** …and what the user can do about it: null = it isn't beside one (added already, or never was). */
export function outsideTake(audioFile: string): OutsideTake | null {
  if (!besideMerge(audioFile) || heldByMerge(audioFile)) return null;
  const everything = loadSegments(path.dirname(audioFile));
  const self = everything.find((x) => path.resolve(x.audioFile) === path.resolve(audioFile));
  const merged = self && otherMergeOf(self.eventId, self.key, everything);
  return (merged && takesOutside(merged.audioFile).find((x) => x.key === self.key)) ?? null;
}

/** The recordings of a merged note's event that are not in it, in time order; `blocked` = why one can't be added. */
export function takesOutside(mergedAudio: string): OutsideTake[] {
  const everything = loadSegments(path.dirname(mergedAudio));
  const primary = everything.find((x) => path.resolve(x.audioFile) === path.resolve(mergedAudio));
  const info = primary && readJson(`${primary.base}.merge.json`);
  if (!primary || !info) return [];
  const members = previousMemberKeys(info);
  const end = Math.max(...(info.segments as Array<{ endedAt?: number }>).map((s) => s.endedAt ?? Infinity));
  // An add yCal quit in the middle of: its lines may show in the note already,
  // edited even. Another recording's must not take their place.
  const adding = typeof info.adding === 'string' ? info.adding : null;
  const unfinished = adding && (everything.some((s) => s.key === adding)
    ? 'another recording was being added when yCal quit — add that one first'
    : 'a recording that is gone now was being added when yCal quit — unmerge the note first');
  return everything
    .filter((s) => s !== primary && s.eventId === primary.eventId && !members.includes(s.key) && !markerOwner(s, everything))
    .sort((a, b) => a.startedAt - b.startedAt)
    .map((s) => ({
      key: s.key, startedAt: s.startedAt, endedAt: s.endedAt,
      blocked: unfinished && s.key !== adding ? unfinished
        : !s.hasTranscript ? 'it has no transcript yet'
        : s.manual ? 'recordings started by hand are never merged'
          : isMeetImportTake(s.audioFile) ? 'it was made from a Meet recording'
            : !hasMergeEdits(primary.base) ? 'the note was merged by an older version — unmerge it first'
              : s.startedAt < end ? 'it overlaps the recordings in the note' : null,
    }));
}

/**
 * Add a later recording of a merged note's event to the note: its transcript
 * goes to the end, so every line, name and edit already there stays where it
 * is, and its speakers get labels of their own (`S4·Me`) — a name given in the
 * note never lands on them. The caller runs the merged summary again.
 * Written so that a quit anywhere is made good by adding it again: merge.json
 * says first which one is being added (until it is, no other can be:
 * takesOutside); the lines the record does not know yet are cut off; merge.json,
 * which makes it a part, comes after both, once the new summary is asked for;
 * its marker last (without one it is merely not hidden by name, and still held
 * from Drive).
 */
export function addToMerge(dir: string, noteId: string, takeKey: string, opts: { notes: NotesPort; tzOffsetMin?: number; dryRun?: boolean }): { ok: boolean; refused: string | null; primary: SegmentFile | null; frozen: string[] } {
  const no = (refused: string): { ok: false; refused: string; primary: null; frozen: string[] } => ({ ok: false, refused, primary: null, frozen: [] });
  const everything = loadSegments(dir);
  const primaries = everything.filter((s) => (s.key === noteId || s.eventId === noteId) && readJson(`${s.base}.merge.json`));
  if (primaries.length !== 1) return no(`no merged note for ${noteId}`);
  const primary = primaries[0];
  const info = readJson(`${primary.base}.merge.json`)!;
  if (info.unmerging === true) return no(UNMERGE_CUT_SHORT);
  const take = everything.find((s) => s.key === takeKey);
  const outside = takesOutside(primary.audioFile).find((x) => x.key === takeKey);
  if (!take || !outside) return no(`${takeKey} is not a recording of this event outside its merged note`);
  if (outside.blocked) return no(`this recording can't be added: ${outside.blocked}`);
  if (fs.existsSync(`${take.base}.post-pending.json`)) return no('this recording is still waiting to be processed — try again when it is done');
  if (!opts.notes.readable()) return no(UNREADABLE);
  const record = readMergeEdits(primary.base, opts.notes);
  if (!record?.applied) return no('this merge was interrupted before it was finished — unmerge it, then merge again');

  const segments = info.segments as Array<Record<string, unknown>>;
  const keys = previousMemberKeys(info);
  const known = record.shape.parts.filter((p) => keys.includes(p.key));
  const t0 = segments[0]?.startedAt, last = segments[segments.length - 1]?.endedAt;
  let live = '', own = '';
  try { live = fs.readFileSync(`${primary.base}.transcript.txt`, 'utf8'); own = fs.readFileSync(`${take.base}.transcript.txt`, 'utf8'); } catch { /* below */ }
  if (known.length !== keys.length || typeof t0 !== 'number' || typeof last !== 'number' || !live.startsWith('[merged transcript of ') || !own) {
    return no('the merged note\'s files are not as the merge left them — unmerge it, then merge again');
  }
  const k = keys.length + 1;
  const before = firstLines(live, known.reduce((n, p) => n + p.lines, 0));
  const tz = opts.tzOffsetMin ?? -new Date().getTimezoneOffset();
  const merged = [
    MERGED_SPEAKER_NOTE(k), ...before.split('\n').slice(1), gapLine(last, take.startedAt, tz),
    ...transcriptPart(own, (take.startedAt - t0) / 1000, (take.endedAt - t0) / 1000 >= 3600, (rest) => `S${k}·${rest}`),
  ].join('\n') + '\n';
  const problem = additionProblem(before, merged, own, k);
  if (problem) return no(`this recording can't be placed safely: ${problem}`);
  const overlay = opts.notes.overlay(primary.eventId);
  const plan = {
    ok: true, refused: null, primary,
    // Lists edited on the merged note win over any new summary (as always).
    frozen: (['summary', 'decisions', 'actions'] as const).filter((x) => overlay?.[x]?.length || (overlay?.[x] && overlay[`${x}Own`])),
  };
  if (opts.dryRun) return plan;

  const edits = withPart(primary.base, record, keys, take, own, before, opts.notes);
  const file = `${primary.base}.merge.json`;
  const { adding, ...rest } = info;
  if (adding !== take.key) {
    fs.writeFileSync(`${file}.tmp`, JSON.stringify({ ...rest, adding: take.key }, null, 2));
    fs.renameSync(`${file}.tmp`, file);
  }
  fs.writeFileSync(`${primary.base}.transcript.txt.tmp`, merged);
  fs.renameSync(`${primary.base}.transcript.txt.tmp`, `${primary.base}.transcript.txt`);
  writeMergeEdits(primary.base, edits);
  markSummaryDue(primary, 'a recording was added: the merged summary is made again');
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({
    ...rest, summarized: false, segments: [...segments, segmentRecord(take)],
    gaps: [...(Array.isArray(info.gaps) ? info.gaps : []), { from: last, to: take.startedAt, ms: take.startedAt - last }],
  }, null, 2));
  fs.renameSync(`${file}.tmp`, file);
  fs.writeFileSync(`${take.base}.merged-into.json`, JSON.stringify({
    version: 1, primary: primary.eventId, primaryKey: primary.key, audio: path.basename(primary.audioFile), hidden: true, ...(info.into === true ? {} : { replaced: true }),
  }, null, 2));
  return plan;
}

const UNMERGE_CUT_SHORT = 'unmerging this note was cut short — unmerge it again to finish first';

/** Write fields into a merge's record, whole or not at all. */
function stampMerge(base: string, fields: Record<string, unknown>): void {
  const file = `${base}.merge.json`;
  const info = readJson(file);
  if (!info) return;
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ ...info, ...fields }, null, 2));
  fs.renameSync(`${file}.tmp`, file);
}

/**
 * Is this recording a merged note yCal quit in the middle of unmerging? Its
 * edits may be the first recording's again: a new merged summary, or one more
 * recording, would change them, and the next unmerge would take that for the
 * user's own work. Why it can't be done now, null = it can.
 */
export function unmergeCutShort(audioFile: string): string | null {
  return readJson(`${audioFile.replace(/\.m4a$/, '')}.merge.json`)?.unmerging === true ? UNMERGE_CUT_SHORT : null;
}

/** The accounts whose archive an unmerge began to empty, each with the time Drive had for its newest file then (noteRemoving, before each delete). */
export function removingFrom(base: string): Record<string, string> {
  const x = readJson(`${base}.merge.json`)?.removing;
  return x && typeof x === 'object' && !Array.isArray(x) ? x as Record<string, string> : {};
}
/** The merged note is whole on Drive (again): what it was to replace is replaced. */
export function mergedNoteIsUp(base: string): void {
  stampMerge(base, { removing: undefined, replaces: undefined, upAt: Date.now() });
}
/** The account a merged note goes to. */
export function noteMergeAccount(base: string, accountId: string): void {
  if (readJson(`${base}.merge.json`)?.account !== accountId) stampMerge(base, { account: accountId });
}
export function noteRemoving(base: string, accountId: string, modifiedAt: string): void {
  stampMerge(base, { removing: { ...removingFrom(base), [accountId]: modifiedAt } });
}

/** Why a take can't be transcribed again, null = it can (reprocessRecording asks first). */
export function reprocessBlocked(audioFile: string): string | null {
  if (unmergeCutShort(audioFile)) return UNMERGE_CUT_SHORT;
  const everything = loadSegments(path.dirname(audioFile));
  const self = everything.find((x) => path.resolve(x.audioFile) === path.resolve(audioFile));
  if (self && everything.some((x) => x.eventId === self.eventId && readJson(`${x.base}.merge.json`)?.adding === self.key)) {
    return 'this recording was being added to the merged note when yCal quit — choose “Add to this note” again first';
  }
  return self && lockedMergeOf(self, everything)
    ? `this recording is part of a merged note that keeps your edits, so it can't be reprocessed. Unmerge that note first.`
    : null;
}

/** The take whose note Notes shows for an event id (notesStore's rule): the overlay is about that one. */
function shownTakeOf(eventId: string, all: SegmentFile[], hidden: ReadonlySet<string>): string | null {
  const size = (s: SegmentFile): number => { try { return fs.statSync(s.audioFile).size; } catch { return 0; } };
  const takes = all.filter((s) => s.eventId === eventId);
  // Every take hidden (a retired primary): it is still the one the overlay is about.
  const rows = takes.some((s) => !hidden.has(s.key)) ? takes.filter((s) => !hidden.has(s.key)) : takes;
  let best: { key: string; audioFile: string; sizeBytes: number } | null = null;
  for (const s of rows) {
    const r = { key: s.key, audioFile: s.audioFile, sizeBytes: size(s) };
    if (!best || betterNoteTake(r, best, true)) best = r;
  }
  return best?.key ?? null;
}

export function mergeSegmentsFor(opts: MergeOptions): MergePlan {
  const tz = opts.tzOffsetMin ?? -new Date().getTimezoneOffset();
  const everything = loadSegments(opts.dir);
  // A `--into` record is a merge result, never a segment; a segment already
  // merged into a calendar event is left out of automatic plans. A retired
  // plain-merge primary (hidden, `replaced`) is not: only its Notes row was
  // redundant — its transcript is still part of the run, and leaving it out
  // would rebuild the merge without it.
  const isInto = (x: SegmentFile): boolean => readJson(`${x.base}.merge.json`)?.into === true;
  const hidden = hiddenMergedSegments(opts.dir, { retired: false });
  const all = everything.filter((x) => !isInto(x) && (opts.eventIds?.length || !hidden.has(x.key)));
  const empty: MergePlan = {
    ok: false, refused: null, editedNotes: [], segments: [], gaps: [], primary: null, merged: '', upToDate: false, written: false, skipped: [], released: [],
  };
  let group: SegmentFile[];
  if (opts.eventIds && opts.eventIds.length > 0) {
    const r = resolveSelectors(opts.eventIds, all);
    if ('refused' in r) return { ...empty, refused: r.refused };
    group = r.segments.sort((a, b) => a.startedAt - b.startedAt);
  } else if (opts.targetId) {
    const r = resolveSelectors([opts.targetId], all);
    if ('refused' in r) return { ...empty, refused: r.refused };
    const picked = planMergeGroup(r.segments[0].key, all, opts.gapMinutes * 60_000, tz);
    group = picked.map((p) => all.find((s) => s.key === segKey(p))!).filter(Boolean);
  } else {
    return { ...empty, refused: 'no segment given' };
  }
  if (group.length < 2) return { ...empty, segments: group, refused: 'only one segment — nothing to merge' };
  const manual = group.filter((s) => s.manual);
  if (manual.length > 0) return { ...empty, segments: group, refused: `manual recording(s) never merge: ${manual.map((s) => s.eventId).join(', ')}` };
  // A segment with no transcript (still in the pipeline, or its post-process
  // failed) is left out — its time falls inside a gap — and the rest merge.
  // A later merge, once it has one, picks it up (the segment list differs).
  const skipped = group.filter((s) => !s.hasTranscript && !fs.existsSync(`${s.base}.segment-transcript.txt`));
  group = group.filter((s) => !skipped.includes(s));
  if (group.length < 2) {
    return { ...empty, segments: group, skipped, refused: `fewer than two segments with a transcript${skipped.length ? ` (no transcript yet: ${skipped.map((s) => s.eventId).join(', ')})` : ''}` };
  }
  const calendarIds = [...new Set(group.filter((s) => !isAdHocId(s.eventId)).map((s) => s.eventId))];
  if (calendarIds.length > 1) {
    return { ...empty, segments: group, skipped, refused: `a merge never holds two different calendar events (${calendarIds.join(', ')})` };
  }
  const { gaps } = describeGroup(group);
  if (opts.into && group.some((s) => s.eventId === opts.into!.eventId)) {
    return { ...empty, segments: group, refused: `--into ${opts.into.eventId} is one of the segments` };
  }
  let primary: SegmentFile = group[0];
  if (opts.into) {
    const existing = everything.find((s) => s.eventId === opts.into!.eventId);
    if (existing && !readJson(`${existing.base}.merge.json`)?.into) {
      return { ...empty, segments: group, refused: `${opts.into.eventId} already has its own local recording (${path.basename(existing.audioFile)}) — merge it as a segment instead` };
    }
    const title = opts.into.title?.trim() || group[0].title;
    const safe = title.replace(/[^A-Za-z0-9_-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '') || 'meeting';
    const stamp = path.basename(group[0].audioFile).split('__')[0];
    const base = existing?.base ?? path.join(opts.dir, `${stamp}__${safe}__${opts.into.eventId}`);
    primary = {
      eventId: opts.into.eventId, title, meetCode: group[0].meetCode, startedAt: group[0].startedAt,
      endedAt: group[group.length - 1].endedAt, audioFile: `${base}.m4a`, base, key: path.basename(base), hasTranscript: false,
    };
  }
  // One take, one merge: a segment another merge still lists is not taken
  // into this one (its marker would be repointed while that merge still
  // holds it, and undoing either would expose it). The primary of an
  // earlier merge being absorbed here (in the group) is not a conflict.
  const taken = group
    .map((s) => ({ s, owner: markerOwner(s, everything) }))
    .filter((x) => x.owner && x.owner.key !== primary.key && !group.includes(x.owner));
  if (taken.length > 0) {
    return { ...empty, segments: group, skipped, refused: taken.map((x) => `${x.s.eventId} (${x.s.key}) already belongs to the merge of ${x.owner!.eventId} — unmerge ${x.owner!.eventId} first, or merge into it`).join('; ') };
  }
  const parts = group.map((segment) => ({ segment, text: originalTranscript(segment) ?? '' }));
  // A record with no audio beside it is what an interrupted unmerge left.
  const previous = opts.into && !fs.existsSync(primary.audioFile) ? null : readJson(`${primary.base}.merge.json`);
  const involved = [primary, ...group.filter((s) => s.key !== primary.key)];
  const locked = involved.map((s) => lockedMergeOf(s, everything)).find((x) => x);
  const same = previousMemberKeys(previous).join(',') === group.map((s) => s.key).join(',');
  if (locked) {
    // Merged already, exactly these: nothing to do (its summary may be on its way).
    if (same && locked.key === primary.key && !opts.force) return { ...empty, ok: true, upToDate: true, segments: group, gaps, primary, skipped };
    return { ...empty, segments: group, skipped, refused: `${locked.eventId} is already a merged note that keeps hand edits — unmerge it first, then merge again` };
  }
  let carry: CarryPlan | undefined;
  if (opts.notes && opts.eventIds?.length) {
    const { notes } = opts;
    // The importer deletes its takes once they are uploaded, a merge on one included.
    const imported = group.find((s) => isMeetImportTake(s.audioFile));
    if (imported) return { ...empty, segments: group, skipped, refused: `${imported.eventId} was made from a Meet recording — its audio is not kept on this Mac, so it can't be merged` };
    const other = involved.map((s) => otherMergeOf(s.eventId, s.key, everything)).find((x) => x && x.key !== primary.key && !group.includes(x));
    if (other) return { ...empty, segments: group, skipped, refused: `${other.eventId} already has a merged note (${other.key}) — unmerge that one first` };
    if (!notes.readable()) return { ...empty, segments: group, skipped, refused: UNREADABLE };
    if (previous || group.some((s) => readJson(`${s.base}.merge.json`))) {
      // A merge with no record of edits (automatic, or an older build's) is
      // rebuilt as it always was — unless there are edits to misplace.
      const edited = involved.filter((s) => overlayHasEdits(notes.overlay(s.eventId) as Record<string, unknown> | undefined).length > 0);
      if (edited.length) return { ...empty, segments: group, skipped, refused: `already merged, and edited by hand since (${edited.map((s) => s.eventId).join(', ')}) — unmerge it first, then merge again` };
    } else {
      const pending = group.find((s) => fs.existsSync(`${s.base}.post-pending.json`));
      if (pending) return { ...empty, segments: group, skipped, refused: `${pending.eventId} is still waiting to be processed — try again when it is done` };
      if (opts.hideSegments && !opts.into && calendarIds.length && primary.eventId !== calendarIds[0]) {
        return { ...empty, segments: group, skipped, refused: 'the first of these recordings is not the calendar event\'s own — the merged note would be filed under it and not under the event. This can\'t be merged in the app yet' };
      }
      const hiddenRows = supersededTakes(opts.dir);
      carry = planCarry({
        group: parts.map((p) => ({ take: p.segment, transcript: p.text })),
        target: primary,
        shownTake: (id) => shownTakeOf(id, everything, hiddenRows),
        build: (split) => mergeTranscripts(parts, tz, split),
        notes,
      });
    }
  }
  const merged = mergeTranscripts(parts, tz, carry?.split);
  const editedNotes = (opts.into ? [...group, primary] : group)
    .map((s) => ({ eventId: s.eventId, fields: overlayHasEdits(opts.overlayNotes[s.eventId]) }))
    .filter((e) => e.fields.length > 0);
  const prevIds = Array.isArray(previous?.segments)
    ? (previous!.segments as Array<{ key?: string; eventId?: string }>).map((x) => x.key ?? x.eventId).join(',')
    : null;
  // A merge whose summary never completed (summarized: false) is not done.
  const upToDate = prevIds === group.map((s) => s.key).join(',') && previous?.summarized !== false;
  const plan: MergePlan = {
    ok: true, refused: null, editedNotes, segments: group, gaps, primary, merged, upToDate, written: false, skipped, released: [],
    ...(carry ? { carry } : {}),
  };
  // Carried edits refuse nothing. A calendar event whose own note was edited
  // is not one of the segments: those edits are about another note.
  const ownNote = carry && opts.into && !previous ? editedNotes.filter((e) => e.eventId === primary.eventId) : [];
  if (carry && !carry.ok) {
    plan.ok = false;
    plan.refused = carry.refused;
  } else if (ownNote.length > 0 && !opts.force) {
    plan.ok = false;
    plan.refused = `${primary.eventId} already has a note edited by hand (${ownNote[0].fields.join(', ')}) — merging into it would replace those edits (use --force to set them aside; unmerge brings them back)`;
  } else if (!carry && editedNotes.length > 0 && !opts.force) {
    plan.ok = false;
    plan.refused = `note edited by hand: ${editedNotes.map((e) => `${e.eventId} (${e.fields.join(', ')})`).join('; ')} — a merged summary would orphan those edits (use --force to merge anyway)`;
  }
  if (opts.dryRun || !plan.ok || (upToDate && !opts.force)) return plan;

  // Write order: the merge record first, so a quit at any later point
  // leaves a record — never a merged transcript (or a `--into` audio link)
  // with nothing that says it was a merge, which unmerge would refuse and a
  // re-run would read as somebody's own recording. Before it, how the hand
  // edits go back; after everything, the overlay itself.
  if (carry) writeCarry(primary.base, carry);
  // A record left by a merge that stopped before its merge.json: not this one's.
  else if (!previous) fs.rmSync(`${primary.base}.merge-edits.json`, { force: true });
  if (opts.into) {
    fs.writeFileSync(`${primary.base}.merge.json`, JSON.stringify({
      version: 1, into: true, mergedAt: Date.now(), summarized: false, skipped: skipped.map((x) => x.eventId),
      segments: group.map(segmentRecord),
      gaps,
      // A rebuild keeps what an earlier --into did to the target's intent
      // (carryIntentInto decides whether it still holds).
      ...(previous?.intentCarry ? { intentCarry: previous.intentCarry } : {}),
      ...(previous?.driveNote ? { driveNote: previous.driveNote } : {}),
    }, null, 2));
    if (!fs.existsSync(primary.audioFile)) {
      try { fs.linkSync(group[0].audioFile, primary.audioFile); }
      catch { fs.symlinkSync(path.basename(group[0].audioFile), primary.audioFile); }
    }
    const ctx = readJson(`${group[0].base}.context.json`) ?? {};
    fs.writeFileSync(`${primary.base}.context.json`, JSON.stringify({ ...ctx, title: primary.title }, null, 2));
    writeSegmentInfo(primary.audioFile, {
      eventId: primary.eventId, title: primary.title, meetCode: primary.meetCode, startedAt: primary.startedAt,
      endedAt: primary.endedAt, reason: 'merged-into',
    });
    fs.writeFileSync(`${primary.base}.transcript.txt`, merged);
    // Segments the earlier --into held that this rebuild leaves out are
    // shown again — otherwise they stay hidden with no merge to undo.
    for (const k of previousMemberKeys(previous)) {
      if (group.some((g) => g.key === k)) continue;
      const gone = everything.find((x) => x.key === k);
      if (gone && !releaseMarker(gone, primary)) continue;
      plan.released.push(k);
    }
    for (const s of group) {
      plan.released.push(...retireEarlierMerge(s, group, everything).released);
      fs.writeFileSync(`${s.base}.merged-into.json`, JSON.stringify({ version: 1, primary: primary.eventId, primaryKey: path.basename(primary.base), audio: path.basename(primary.audioFile), hidden: true }, null, 2));
    }
    if (carry && opts.notes) applyCarry(primary.base, carry, opts.notes);
    plan.written = true;
    return plan;
  }

  // Own files kept, then the record, then the merged transcript (see above).
  const ownFiles = OWN_FILES.map(([live]) => live).filter((live) => fs.existsSync(`${primary.base}.${live}`));
  backupOwnFiles(primary.base, !previous);
  fs.writeFileSync(`${primary.base}.merge.json`, JSON.stringify({
    version: 1,
    mergedAt: Date.now(),
    summarized: false,
    skipped: skipped.map((x) => x.eventId),
    segments: group.map(segmentRecord),
    gaps,
    // What the first recording had of its own: anything else is the merge's.
    ...(carry ? { ownFiles } : {}),
    ...(!previous || previous.contextKept === true ? { contextKept: true } : {}),
  }, null, 2));
  fs.writeFileSync(`${primary.base}.transcript.txt`, merged);
  for (const k of previousMemberKeys(previous)) {
    if (group.some((g) => g.key === k)) continue;
    const gone = everything.find((x) => x.key === k);
    if (gone && !releaseMarker(gone, primary)) continue;
    plan.released.push(k);
  }
  for (const s of group.slice(1)) {
    // A segment that was the primary of an earlier, smaller merge holds that
    // merge's note: it is replaced by this one, not shown beside it.
    // A take retired by an earlier re-merge keeps its hidden row.
    const earlier = retireEarlierMerge(s, group, everything);
    plan.released.push(...earlier.released);
    const retired = opts.hideSegments === true || earlier.retired || readJson(`${s.base}.merged-into.json`)?.replaced === true;
    fs.writeFileSync(`${s.base}.merged-into.json`, JSON.stringify({
      version: 1, primary: primary.eventId, primaryKey: path.basename(primary.base), audio: path.basename(primary.audioFile), ...(retired ? { hidden: true, replaced: true } : {}),
    }, null, 2));
  }
  if (carry && opts.notes) applyCarry(primary.base, carry, opts.notes);
  plan.written = true;
  return plan;
}

/** Drop a take's marker unless another merge owns it. false = left (another merge's). */
function releaseMarker(seg: SegmentFile, primary: { key: string; eventId: string }): boolean {
  const owner = markerOwnership(seg, primary);
  if (owner !== 'none' && owner !== 'mine') return false;
  fs.rmSync(`${seg.base}.merged-into.json`, { force: true });
  return true;
}

/**
 * A re-merge that takes in the primary of an earlier merge undoes that
 * merge's files on it (its own transcript, summary and note back, merge.json
 * gone) so only the new merge's note remains. `retired` = there was one. The
 * caller hides it: its row is replaced by the new merge's (and a merge made
 * before summaries were kept still carries the old merged summary).
 * That merge's other members: those in the new `group` get the new merge's
 * marker from the caller; the rest are released — their marker would point
 * at a merge that no longer exists (a same-event take would stay hidden with
 * no unmerge path) — unless another merge owns it. `released` = their keys.
 */
function retireEarlierMerge(seg: SegmentFile, group: SegmentFile[], everything: SegmentFile[]): { retired: boolean; released: string[] } {
  const info = readJson(`${seg.base}.merge.json`);
  if (!info || info.into === true) return { retired: false, released: [] };
  const released: string[] = [];
  for (const k of previousMemberKeys(info)) {
    if (k === seg.key || group.some((g) => g.key === k)) continue;
    const member = everything.find((x) => x.key === k);
    if (member && markerOwnership(member, seg) === 'mine' && releaseMarker(member, seg)) released.push(k);
  }
  restoreOwnFiles(seg.base, true, info);
  fs.rmSync(`${seg.base}.merge.json`, { force: true });
  dropOwnCopies(seg.base);
  return { retired: true, released };
}

/** Human-readable plan for the CLI and the log. */
export function formatMergePlan(plan: MergePlan, opts: { previewLines?: number; tzOffsetMin?: number } = {}): string {
  const tz = opts.tzOffsetMin ?? -new Date().getTimezoneOffset();
  const hm = (ms: number): string => new Date(ms + tz * 60_000).toISOString().slice(11, 16);
  const lines: string[] = [];
  for (const [k, s] of plan.segments.entries()) {
    lines.push(`${k === 0 ? 'primary ' : 'segment '} ${s.eventId}  [${s.key}]  ${hm(s.startedAt)}–${hm(s.endedAt)}  "${s.title}"  code=${s.meetCode ?? 'none'}  ${path.basename(s.audioFile)}`);
  }
  for (const g of plan.gaps) lines.push(`gap      ${hm(g.from)}–${hm(g.to)} (${Math.round(g.ms / 60_000)} min)`);
  for (const x of plan.skipped) lines.push(`skipped  ${x.eventId}: no transcript yet — its time is inside a gap`);
  for (const e of plan.editedNotes) lines.push(`edited   ${e.eventId}: ${e.fields.join(', ')}`);
  if (plan.carry?.ok) lines.push(...plan.carry.lines);
  if (plan.refused) lines.push(`REFUSED: ${plan.refused}`);
  else if (plan.upToDate) lines.push('already merged — nothing to do (use --force to rebuild)');
  if (plan.merged) {
    const n = opts.previewLines ?? 40;
    const body = plan.merged.trimEnd().split('\n');
    lines.push('', `--- merged transcript (${body.length} lines${body.length > n ? `, first ${n}` : ''}) ---`, ...body.slice(0, n));
  }
  return lines.join('\n') + '\n';
}

/**
 * Any merge on this Mac at all? Without one, every merge-aware path in the
 * Notes list returns exactly what 0.8.62 / main computed.
 */
export function hasMergeRecords(dir: string): boolean {
  try { return fs.readdirSync(dir).some((n) => n.endsWith('.merge.json') || n.endsWith('.merged-into.json')); }
  catch { return false; }
}

/** Shown on every `ycal recordings merge` run, dry-run included. */
export const EXPERIMENTAL_LINE = 'Experimental feature — run with --dry-run first.';

/** A marker whose merge is gone (its record or its audio was deleted, so Notes can't list it): it hides nothing, or its take could never be seen again. */
const orphaned = (m: Record<string, unknown>, dir: string): boolean =>
  typeof m.primaryKey === 'string' && !(['merge.json', 'm4a'].every((x) => fs.existsSync(path.join(dir, `${m.primaryKey}.${x}`))));   // follows links: one to deleted audio is no audio

/**
 * Is this take one of the recordings the user chose for a merge that keeps
 * their edits? The merged note holds all of it, so its own row is one too
 * many. The app's marker says `hidden`; the CLI's never did. Not a calendar
 * event's own take under an ad-hoc one: that event would show no note at all.
 */
const inChosenMerge = (key: string, m: Record<string, unknown>, dir: string): boolean =>
  typeof m.primaryKey === 'string' && isAdHocId(eventIdInName(key) ?? '')
    && hasMergeEdits(path.join(dir, m.primaryKey)) && previousMemberKeys(readJson(path.join(dir, `${m.primaryKey}.merge.json`))).includes(key);

/**
 * File stems of takes a merge hid (`--into` members, retired primaries, the
 * other recordings of a chosen merge). `retired: false` leaves out those of a
 * plain merge (`replaced`).
 */
export function hiddenMergedSegments(dir: string, opts: { retired?: boolean } = {}): Set<string> {
  const out = new Set<string>();
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return out; }
  for (const n of names) {
    if (!n.endsWith('.merged-into.json')) continue;
    const m = readJson(path.join(dir, n)), key = n.replace(/\.merged-into\.json$/, '');
    if (!m || (m.hidden !== true && (opts.retired === false || !inChosenMerge(key, m, dir)))) continue;
    if (opts.retired === false && m.replaced === true) continue;
    if (orphaned(m, dir)) continue;
    out.add(key);
  }
  return out;
}

/**
 * Takes the Notes list must not show as their own row: hidden ones, and a
 * take merged into a primary of the SAME event id (two takes of one calendar
 * meeting — the row is the primary's, whatever the takes' sizes).
 */
export function supersededTakes(dir: string): Set<string> {
  if (!hasMergeRecords(dir)) return new Set();
  const out = hiddenMergedSegments(dir);
  for (const s of loadSegments(dir)) {
    const m = readJson(`${s.base}.merged-into.json`);
    if (m && !orphaned(m, dir) && m.primary === s.eventId && m.primaryKey !== s.key) out.add(s.key);
  }
  return out;
}

/**
 * Does take `a` carry its event's note rather than `b` (notesStore: the
 * Notes row and the opened note)? The larger wins (2026-06-05: a short
 * re-record must not hide the real capture) — except that a take holding a
 * merge (its primary) beats the event's other takes: a larger take the merge
 * left out (no transcript) must not hide the merged note. `merges` =
 * hasMergeRecords; without any, exactly the size rule.
 */
export function betterNoteTake(a: { audioFile: string; sizeBytes: number }, b: { audioFile: string; sizeBytes: number }, merges: boolean): boolean {
  if (merges) {
    const ma = isMergedRecord(a.audioFile);
    if (ma !== isMergedRecord(b.audioFile)) return ma;
  }
  return a.sizeBytes > b.sizeBytes;
}

/** A merge made on this Mac, as the other Macs need to know it (mergeSync.ts). */
export interface LocalMerge {
  eventId: string;
  mergeId: string;
  /** Where its note goes, null = not known yet (a merge of an earlier version says so by its note being there). */
  accountId: string | null;
  /** Its summary is still to be made, or something of it to go to Drive. */
  owes: boolean;
  /** Being unmerged, or stopped half-way at it: nothing is hidden for it. */
  ending: boolean;
  /** Uploaded just now: Drive may not list it yet. */
  fresh: boolean;
  /** The merged transcript as it is here (hash), null = can't be read. */
  hash(): string | null;
  /** The hidden recordings with an event of their own, and the transcripts (hashes) that are theirs. */
  parts: Array<{ eventId: string; hashes(): string[] }>;
}

const FRESH_MS = 10 * 60_000;

/** Every merge on this Mac, those of earlier versions too. One being undone is still one. */
export function localMerges(dir: string): LocalMerge[] {
  if (!hasMergeRecords(dir)) return [];
  const all = loadSegments(dir), hidden = hiddenMergedSegments(dir);
  const out: LocalMerge[] = [];
  for (const p of all) {
    const info = readJson(`${p.base}.merge.json`);
    if (!info || typeof info.mergedAt !== 'number') continue;
    const members = new Set(previousMemberKeys(info)), pending = readJson(uploadPendingPath(p.audioFile));
    const account = [info.account, pending?.accountId].find((x): x is string => typeof x === 'string' && x !== '');
    out.push({
      eventId: p.eventId, mergeId: mergeIdOf(p.key, info.mergedAt), accountId: account ?? null,
      owes: info.summarized !== true || fs.existsSync(uploadPendingPath(p.audioFile)), ending: info.unmerging === true || !!info.removing,
      fresh: typeof info.upAt === 'number' && Math.abs(Date.now() - info.upAt) < FRESH_MS,
      hash: () => { try { return textHash(fs.readFileSync(`${p.base}.transcript.txt`, 'utf8')); } catch { return null; } },
      parts: all.filter((s) => s !== p && members.has(s.key) && hidden.has(s.key) && s.eventId !== p.eventId).map((s) => ({ eventId: s.eventId, hashes: () => hashesOf(s.base) })),
    });
  }
  return out;
}

/** Event ids whose every local take is hidden (their Drive row is hidden too). */
export function hiddenEventIds(dir: string): Set<string> {
  if (!hasMergeRecords(dir)) return new Set();
  const hidden = hiddenMergedSegments(dir);
  const byId = new Map<string, boolean>();
  for (const s of loadSegments(dir)) byId.set(s.eventId, (byId.get(s.eventId) ?? true) && hidden.has(s.key));
  return new Set([...byId].filter(([, all]) => all).map(([id]) => id));
}

export interface UnmergePlan {
  ok: boolean; refused: string | null; lines: string[];
  /** Refused because of these: overlay fields the user changed on the merged note since the merge. */
  edited?: string[];
  // A plain merge undone: the event's note is a recording's own again — the one
  // Notes shows for it, not always the merge's first (two takes of one event).
  /** …that recording, when it has no summary of its own: summarize it. */
  resummarize: SegmentFile | null;
  /** …when it has one: upload it (no claude run). */
  reupload: SegmentFile | null;
  /** The merged note's Drive archive, made by this merge where there was none: goes with it. */
  dropArchive: string | null;
  /** The record being undone; `into`: it was the merge's own, and goes. */
  primary?: SegmentFile;
  into?: boolean;
  /** …and the event was recorded here too: that recording's note takes its place on Drive. */
  own?: SegmentFile | null;
  /** The merged transcript, to recognise that archive by. */
  mergedTranscript?: string | null;
}

/**
 * Undo a merge, given its primary's event id (the earliest segment, or the
 * `--into` calendar event). Segments lose their `merged-into` marker (shown
 * again). A `--into` record is removed — only files under its own name, made
 * by the merge (its audio is a link; the segments' audio is untouched). A
 * plain merge gets its own transcript and summary back; `reupload` /
 * `resummarize` say which recording's note goes to Drive in the merged one's
 * place. merge.json goes before what an undo reads: while it is there, running
 * this again finishes what was cut short, with the same result. Between the two
 * nothing else may touch these files: what the merge still had to do (its
 * summary, its upload) is called off before the first of them changes, and
 * what Drive is owed afterwards is on disk by then (settleUnmerge).
 * Refuses, changing nothing, when the merged note was edited since the merge
 * (`edited`): with `force` those edits are first kept in a file of their own.
 * Not undone here: whatever was uploaded to Drive (removeMergedArchive).
 */
export function unmergeSegments(dir: string, primaryId: string, opts: { dryRun?: boolean; force?: boolean; intents?: IntentsPort; notes?: NotesPort } = {}): UnmergePlan {
  const all = loadSegments(dir);
  const doIt = !opts.dryRun;
  // The primary is the take holding a merge.json: by file stem, or by an
  // event id when only one such take carries it.
  const primaries = all.filter((s) => (s.key === primaryId || s.eventId === primaryId) && readJson(`${s.base}.merge.json`));
  if (primaries.length > 1) return { ok: false, refused: `${primaryId} is ambiguous — name the primary by its file stem: ${primaries.map((s) => s.key).join(', ')}`, lines: [], resummarize: null, reupload: null, dropArchive: null };
  const primary = primaries[0];
  const info = primary ? readJson(`${primary.base}.merge.json`) : null;
  if (!primary || !info) return { ok: false, refused: `no merge recorded for ${primaryId} (give the primary's id: the earliest segment, or the --into event)`, lines: [], resummarize: null, reupload: null, dropArchive: null };
  const lines: string[] = [];
  const into = info.into === true;
  // The recording whose note is the event's afterwards (--into: if it was recorded here too).
  const next = into
    ? largest(all.filter((s) => s !== primary && s.eventId === primary.eventId && s.hasTranscript && !readJson(`${s.base}.merge.json`)))
    : noteTakeAfterUnmerge(primary, previousMemberKeys(info), all, supersededTakes(dir));
  const summarized = next === primary ? restoreOwnFiles(primary.base, false, info).summary : !!next && fs.existsSync(`${next.base}.summary.md`);
  const settle = (): void => {
    if (next) for (const s of all) if (s !== next && s !== primary && s.eventId === primary.eventId && fs.existsSync(uploadPendingPath(s.audioFile))) lines.push(`recording ${s.key}: stays on this Mac (Drive keeps one recording's note per event)`);
    if (doIt) settleUnmerge(primary, into, next, summarized, all);
  };
  if (opts.notes) {
    const recorded = hasMergeEdits(primary.base);
    const since = recorded ? editedSinceMerge(primary.base, opts.notes) : editedLegacyMerge(primary.eventId, into, opts.notes);
    const no = { ok: false, lines: [], resummarize: null, reupload: null, dropArchive: null };
    if (since.problem) return { ...no, refused: since.problem };
    if (since.overlay) {
      if (!opts.force) {
        return { ...no, edited: since.fields, refused: `the merged note was edited after the merge (${since.fields.join(', ')}); those edits belong to no single recording — use --force to unmerge anyway, a copy of them is kept in a file` };
      }
      // Beside a recording that is there, else beside the record (its removal
      // below leaves copies alone). Written before anything is undone, never
      // over an earlier copy.
      const beside = previousMemberKeys(info).map((k) => all.find((s) => s.key === k)).find((x) => x) ?? primary;
      const copy = `${beside.base}.unmerged-edits-${Date.now()}.json`;
      lines.push(`edits made on the merged note itself kept in ${path.basename(copy)}`);
      if (doIt) fs.writeFileSync(copy, JSON.stringify({ version: 1, unmergedAt: Date.now(), eventId: primary.eventId, overlay: since.overlay }, null, 2), { flag: 'wx' });
    }
    settle();
    if (recorded) lines.push('restore every recording\'s own edits as they were before the merge');
    if (doIt && recorded) undoCarry(primary.base, opts.notes);
    else if (doIt && since.overlay) clearLegacyEdits(primary.eventId, into, opts.notes);
  } else settle();
  for (const k of previousMemberKeys(info)) {
    const seg = all.find((s) => s.key === k);
    if (!seg) { lines.push(`segment ${k}: no local file (skipped)`); continue; }
    if (seg === primary) continue;
    const owner = markerOwnership(seg, primary);
    if (owner !== 'none' && owner !== 'mine') { lines.push(`segment ${seg.eventId} (${k}): its marker belongs to ${owner} — left as it is`); continue; }
    lines.push(`segment ${seg.eventId} (${k}): unmark merged-into (shown again)`);
    if (doIt) fs.rmSync(`${seg.base}.merged-into.json`, { force: true });
  }
  if (into) {
    const undo = undoIntentCarry(opts.intents, primaryId, info, !doIt);
    if (undo) lines.push(undo);
    let mergedTranscript: string | null = null;
    try { mergedTranscript = fs.readFileSync(`${primary.base}.transcript.txt`, 'utf8'); } catch { /* never written */ }
    const prefix = path.basename(primary.base) + '.';
    // The merge record goes last, the audio just before it: cut short, this
    // still reads as a merge to undo and never as a recording of the event.
    // The record of the edits outlives the audio, or a second run would take
    // the restored entry for edits made on the merged note.
    const late = (n: string): number => ['.m4a', '.merge-edits.json', '.merge.json'].findIndex((x) => n.endsWith(x));
    const mine = fs.readdirSync(dir).filter((n) => n.startsWith(prefix) && !/\.unmerged-edits-\d+\.json$/.test(n)).sort((a, b) => late(a) - late(b));
    lines.push(`remove --into record ${primaryId}: ${mine.join(', ')}`);
    if (doIt) for (const n of mine) fs.rmSync(path.join(dir, n), { force: true });
    const dropArchive = info.driveNote === 'none-before' ? primary.eventId : null;
    lines.push(dropArchive
      ? 'remove the merged note uploaded to Drive for this event (there was none before the merge; a recording of it made since stays)'
      : 'note: the merged note already uploaded to Drive for this event is not deleted');
    return { ok: true, refused: null, lines, resummarize: null, reupload: null, dropArchive, mergedTranscript, primary, into: true, own: next };
  }
  const restored = restoreOwnFiles(primary.base, doIt, info);
  // A summary or note the first recording never had is the whole meeting's.
  if (doIt && Array.isArray(info.ownFiles)) {
    for (const [live] of OWN_FILES) if (!info.ownFiles.includes(live)) fs.rmSync(`${primary.base}.${live}`, { force: true });
  }
  if (restored.transcript) lines.push(`restore ${primaryId}'s own transcript`);
  if (restored.summary) lines.push(`restore ${primaryId}'s own summary and note`);
  const shown = next ?? primary;
  const what = shown === primary ? `${primaryId}'s` : `${shown.key}'s (the recording Notes shows for ${primaryId})`;
  lines.push(`remove ${path.basename(primary.base)}.merge.json; ${summarized ? `upload ${what} own note again` : `summarize ${what} own transcript`}`);
  if (doIt) {
    fs.rmSync(`${primary.base}.merge.json`, { force: true });
    dropOwnCopies(primary.base);
    dropMergeEdits(primary.base);
  }
  return { ok: true, refused: null, lines, resummarize: summarized ? null : shown, reupload: summarized ? shown : null, dropArchive: null, primary };
}

const largest = (takes: SegmentFile[]): SegmentFile | null => {
  const size = (s: SegmentFile): number => { try { return fs.statSync(s.audioFile).size; } catch { return 0; } };
  return takes.reduce<SegmentFile | null>((best, s) => (best && size(best) >= size(s) ? best : s), null);
};

export const uploadPendingPath = (audioFile: string): string => audioFile.replace(/\.m4a$/, '.upload-pending.json');

/**
 * The first thing an unmerge writes, after its mark that it began
 * (unmergeCutShort). The merge's own work still to do is called off: a summary retry or a run resumed at launch would write the
 * merged meeting's summary over the one just restored, or change the entry a
 * second run compares. Then `next`, the recording whose note is the event's
 * from here on, is what Drive is owed (its marker waits for merge.json to be
 * gone: `after`), and no other recording of the event is: one held beside the
 * merged note would go up later, over `next`'s. Without a `next` (none has a
 * transcript) there is nothing to protect: what waited still goes up.
 */
function settleUnmerge(primary: SegmentFile, into: boolean, next: SegmentFile | null, summarized: boolean, all: SegmentFile[]): void {
  stampMerge(primary.base, { unmerging: true });
  const takes = all.filter((s) => s.eventId === primary.eventId);
  // The account one of them already knew: a cancelled event has none to be found by.
  const known = [...(next ? [next] : []), ...takes].flatMap((s) => [uploadPendingPath(s.audioFile), summaryPendingPath(s.audioFile)])
    .map((f) => readJson(f)?.accountId).find((x): x is string => typeof x === 'string' && !!x) ?? null;
  fs.rmSync(summaryPendingPath(primary.audioFile), { force: true });
  // A full run waiting there is a Reprocess of its own audio: still wanted.
  const post = `${primary.base}.post-pending.json`;
  if (into || readJson(post)?.summaryOnly !== false) fs.rmSync(post, { force: true });
  if (next) {
    // Before the merge is gone: a quit from here on still gets it summarized,
    // and nobody takes the merged summary on Drive for its own meanwhile.
    if (!summarized) markUnmergedSummary(next, primary.key, known);
    fs.writeFileSync(uploadPendingPath(next.audioFile), JSON.stringify({
      ...(readJson(uploadPendingPath(next.audioFile)) ?? {}), eventId: next.eventId, title: next.title, accountId: known,
      // A plain merge's note on Drive is this event's own, whatever its size.
      // An --into one may have been put over another Mac's: a longer one stays.
      ...(into ? {} : { force: true }),
      after: primary.key, error: 'unmerged: its own note is not on Drive yet', failedAt: new Date().toISOString(),
    }, null, 2));
  }
  for (const s of takes) if (s !== next && (next || s === primary)) fs.rmSync(uploadPendingPath(s.audioFile), { force: true });
}

/**
 * Is this recording (still) the one whose note its event shows? Asked when an
 * upload an unmerge left owing goes up, not when it was written down: the event
 * may have been recorded again since, longer, and that one is on Drive by then.
 */
export function carriesEventNote(audioFile: string): boolean {
  return noteCarrier(audioFile) === 'self';
}
/** Does another recording on this Mac carry it, for certain (one it can't place: no)? */
export function outrankedTake(audioFile: string): boolean {
  return noteCarrier(audioFile) === 'other';
}
function noteCarrier(audioFile: string): 'self' | 'other' | null {
  const dir = path.dirname(audioFile);
  const all = loadSegments(dir);
  const self = all.find((x) => path.resolve(x.audioFile) === path.resolve(audioFile));
  if (!self) return null;
  if (readJson(`${self.base}.merge.json`)) return 'self';
  return noteTakeAfterUnmerge(self, [], all, supersededTakes(dir)) === self ? 'self' : 'other';
}

/** The recording whose note an event shows once its plain merge is undone (the size rule of betterNoteTake). */
function noteTakeAfterUnmerge(primary: SegmentFile, members: readonly string[], all: SegmentFile[], hidden: ReadonlySet<string>): SegmentFile {
  return largest(all.filter((s) => s === primary || (s.eventId === primary.eventId && s.hasTranscript && (members.includes(s.key) || !hidden.has(s.key))))) ?? primary;
}

/** The summary-retry marker (@shared/summaryRetry): no attempt failed yet, but a quit must not lose it. */
function markSummaryDue(seg: SegmentFile, why: string, more: Partial<SummaryPendingMarker> = {}): void {
  const now = new Date().toISOString();
  const account = readJson(summaryPendingPath(seg.audioFile))?.accountId;
  const marker: SummaryPendingMarker = {
    eventId: seg.eventId, title: seg.title, accountId: typeof account === 'string' ? account : null, attempts: 0, firstFailedAt: now, lastAttemptAt: now, error: why, ...more,
  };
  fs.writeFileSync(summaryPendingPath(seg.audioFile), JSON.stringify(marker, null, 2));
}

/** …for a recording an unmerge left without a summary; one it was already waiting for goes on as it was. */
function markUnmergedSummary(seg: SegmentFile, after: string, accountId: string | null): void {
  markSummaryDue(seg, 'unmerged: it has no summary of its own yet', { ...(readJson(summaryPendingPath(seg.audioFile)) ?? {}), unmerged: true, after, accountId });
}

/**
 * Re-process (a full post-meet.sh run) of a take that is part of a merge
 * transcribes its own audio only — and, when the summary step also ran
 * (`summaryOk`), summarizes that alone.
 *  - a plain merge's primary: that lands over the merged transcript.txt.
 *    Those are its new originals: they replace the kept copies (.segment-*),
 *    so the rebuild below and an unmerge use them;
 *  - a `--into` record: its audio is the first segment's; nothing of its own;
 *  - a member (marker → a merge that still lists it): its own files changed,
 *    so the merge holding it is stale.
 * Then that merge is rebuilt from the members' originals (merge.json
 * `summarized: false`) and the caller runs the merged summary again. Forced:
 * the members and the merge are the ones the user already made.
 * null = nothing to do: not part of a merge, or no fresh transcription
 * (transcript.txt not written since `since`, or still a merged one).
 */
export function rebuildMergeAfterReprocess(
  audioFile: string,
  opts: { since: number; summaryOk: boolean; overlayNotes: Record<string, Record<string, unknown>>; tzOffsetMin?: number },
): MergePlan | null {
  const base = audioFile.replace(/\.m4a$/, '');
  const tPath = `${base}.transcript.txt`;
  let fresh = false;
  try { fresh = fs.statSync(tPath).mtimeMs >= opts.since && !fs.readFileSync(tPath, 'utf8').startsWith('[merged transcript of '); } catch { /* none */ }
  if (!fresh) return null;
  const dir = path.dirname(audioFile);
  const all = loadSegments(dir);
  const self = all.find((x) => x.base === base);
  if (!self) return null;
  const own = readJson(`${base}.merge.json`);
  const owner = own ? self : markerOwner(self, all);
  if (!owner) return null;
  const info = own ?? readJson(`${owner.base}.merge.json`);
  if (!info) return null;
  // Never expected (reprocessBlocked refuses first): the merge stays as it is
  // and this take's upload is held.
  if (hasMergeEdits(owner.base)) {
    return {
      ok: false, editedNotes: [{ eventId: owner.eventId, fields: ['merge-edits'] }], segments: [], gaps: [], primary: owner, merged: '',
      upToDate: false, skipped: [], released: [], written: false, reprocessed: self,
      refused: `${owner.eventId} is a merged note that keeps hand edits — merge left as it is; unmerge it first`,
    };
  }
  // A member re-processed: the merged note's per-line edits (keyed by line
  // number) would land on other lines once the member's part changes length.
  // Those edits win: the merge stays as it is (its other edits — title,
  // summary, decisions, actions — are not per line, and rebuild as before).
  // The primary itself re-processed: its transcript.txt was already rewritten
  // under them, as for any re-processed note — rebuilt, or the other
  // segments' speech would be missing from the merged note.
  if (!own) {
    const lineEdits = perLineEdits(opts.overlayNotes[owner.eventId]);
    if (lineEdits.length > 0) {
      return {
        ok: false, editedNotes: [{ eventId: owner.eventId, fields: lineEdits }], segments: [], gaps: [], primary: owner, merged: '',
        upToDate: false, skipped: [], released: [], written: false, reprocessed: self,
        refused: `the merged note ${owner.eventId} has per-line transcript edits (${lineEdits.join(', ')}) — merge left as it is; unmerge and merge again to take in the new transcription`,
      };
    }
  }
  if (own && info.into !== true) {
    // The new originals. A live summary / note the successful run did not
    // write (post-meet.sh's markdown-only fallback removes note.json) takes
    // its kept copy with it — unmerge would restore a stale structured note.
    for (const [live, kept] of OWN_FILES) {
      if (live !== 'transcript.txt' && !opts.summaryOk) continue;
      if (fs.existsSync(`${base}.${live}`)) fs.copyFileSync(`${base}.${live}`, `${base}.${kept}`);
      else fs.rmSync(`${base}.${kept}`, { force: true });
    }
    if (info.contextKept === true) copyOrRemove(`${base}.${CONTEXT.live}`, `${base}.${CONTEXT.kept}`);
  }
  return mergeSegmentsFor({
    dir, eventIds: previousMemberKeys(info), gapMinutes: Number.MAX_SAFE_INTEGER, overlayNotes: opts.overlayNotes,
    tzOffsetMin: opts.tzOffsetMin, force: true,
    ...(info.into === true ? { into: { eventId: owner.eventId, title: owner.title } } : {}),
  });
}

/** The merged summary finished: the merge counts as done (upToDate). */
export function markMergeSummarized(primaryBase: string): void {
  const file = `${primaryBase}.merge.json`;
  const info = readJson(file);
  if (!info) return;
  fs.writeFileSync(file, JSON.stringify({ ...info, summarized: true }, null, 2));
}

/**
 * A summary-only run that succeeded on a merged record summarized the merged
 * transcript: that is the merged summary (an automatic retry of a failed one,
 * or a Re-summarize). Only when transcript.txt really is the merged one — a
 * record whose merged transcript was never written stays unsummarized, so the
 * next merge redoes it. true = marked.
 */
export function markMergeSummarizedIfMerged(primaryBase: string): boolean {
  const info = readJson(`${primaryBase}.merge.json`);
  if (!info) return false;
  let merged = false;
  try { merged = fs.readFileSync(`${primaryBase}.transcript.txt`, 'utf8').startsWith('[merged transcript of '); } catch { /* none */ }
  if (!merged) return false;
  if (info.summarized !== true) markMergeSummarized(primaryBase);
  return true;
}

/**
 * What postProcess does after a re-process that rebuilt a merge
 * (rebuildMergeAfterReprocess): the merged summary runs again — whether the
 * take's own summary step worked or not (its own failure is retried by the
 * summary-pending marker; the merge's by the marker its run leaves) — and
 * when the re-processed take holds the merge, its own upload (merged
 * transcript + a one-segment summary) is left to that run, which uploads the
 * merged transcript with the merged summary.
 */
export function reprocessFollowUp(
  rebuilt: MergePlan | null,
  audioFile: string,
  accountId?: string,
): { mergedSummary: SegmentFile | null; uploadNow: boolean; mergedAccountId: string | undefined; heldForEdits: boolean } {
  // A member of the same event re-processed while the merged note has
  // per-line edits: the merge is left as it is (rebuildMergeAfterReprocess),
  // so Drive — and the other Macs — keep the merged note. Uploading this
  // segment alone under that event id would replace it there with one part.
  if (rebuilt && !rebuilt.written && rebuilt.primary && rebuilt.reprocessed
    && rebuilt.editedNotes.length > 0 && rebuilt.reprocessed.eventId === rebuilt.primary.eventId) {
    return { mergedSummary: null, uploadNow: false, mergedAccountId: undefined, heldForEdits: true };
  }
  if (!rebuilt?.written || !rebuilt.primary) return { mergedSummary: null, uploadNow: true, mergedAccountId: undefined, heldForEdits: false };
  const self = rebuilt.primary.base === audioFile.replace(/\.m4a$/, '');
  // The upload this run skips (uploadNow false) goes out with the merged
  // summary: it keeps the account this run already knows. Without it the
  // upload looks the event up, and a cancelled or deleted event has no
  // account to find — the note would never reach Drive, retries included.
  return { mergedSummary: rebuilt.primary, uploadNow: !self, mergedAccountId: self ? accountId : undefined, heldForEdits: false };
}

/**
 * A merged record whose merged summary has not been written: merge.json says
 * `summarized: false` and transcript.txt is the merged one. Until a summary
 * lands, Drive holds the merged transcript beside one segment's summary.
 */
export function mergedSummaryMissing(audioFile: string): boolean {
  const base = audioFile.replace(/\.m4a$/, '');
  const info = readJson(`${base}.merge.json`);
  if (!info || info.summarized === true) return false;
  try { return fs.readFileSync(`${base}.transcript.txt`, 'utf8').startsWith('[merged transcript of '); } catch { return false; }
}

/**
 * What the user is told when the last automatic summary attempt failed. A
 * merged record says it is the MERGED summary that is missing — the note
 * shows the joined transcript and no summary until then.
 */
export function summaryGaveUpNotice(title: string, attempts: number, merged: boolean): { title: string; body: string } {
  const name = title || 'Meeting';
  return merged
    ? { title: 'yCal · merged summary failed',
      body: `${name} — the merged transcript is saved, but its summary failed ${attempts} times, so the note has no summary yet. Open the note and choose Re-summarize.` }
    : { title: 'yCal · summary failed',
      body: `${name} — the transcript is saved, but the summary failed ${attempts} times. Open the note and choose Re-summarize.` };
}

/** The per-line hand edits of a note (keyed by line number: a changed transcript moves them). */
export function perLineEdits(overlay: Record<string, unknown> | undefined): string[] {
  return overlayHasEdits(overlay).filter((f) => f === 'segHtml' || f === 'segSpeakers' || f === 'transcriptTouchedAt');
}

/**
 * `ycal recordings unmerge`: the takes of that merge (its primary, its
 * members) still in the pipeline, and its merged summary if one is running
 * (`summarizing`: primaries' file stems) — unmerge would restore the
 * primary's own summary and drop the kept copy, and the merged summary
 * would land over it afterwards. Empty = go ahead (an unknown merge is
 * refused by unmergeSegments itself).
 */
export function unmergeBusy(
  dir: string, primaryId: string, statuses: Array<{ eventId: string; audioFile?: string; state: string }>, summarizing: ReadonlySet<string>,
): string[] {
  const all = loadSegments(dir);
  const primaries = all.filter((s) => (s.key === primaryId || s.eventId === primaryId) && readJson(`${s.base}.merge.json`));
  if (primaries.length !== 1) return [];
  const primary = primaries[0];
  // Any other recording of the event too: it shares the event's status row, and its note's place on Drive.
  const keys = [...new Set([primary.key, ...previousMemberKeys(readJson(`${primary.base}.merge.json`)), ...all.filter((s) => s.eventId === primary.eventId).map((s) => s.key)])];
  const out = busySelectors(keys, dir, statuses);
  if (summarizing.has(primary.key)) out.push(`the merged summary of ${primary.eventId}`);
  return out;
}

/** Does this Mac hold a `--into` record (made by its own earlier merge) for that event? */
export function intoRecordIsOurs(dir: string, eventId: string): boolean {
  return loadSegments(dir).some((x) => x.eventId === eventId && readJson(`${x.base}.merge.json`)?.into === true);
}

/** What `--into` needs from Drive; meetRecorder wires the real one, tests a fake. */
export interface IntoDrive {
  accountIds(): string[];
  /** The archive for this event in that account's appdata, null if none. Throws when Drive can't be asked. */
  archive(eventId: string, accountId: string): Promise<{
    has: { transcript: boolean; summary: boolean; audio?: boolean };
    meta: { hostname?: string; deviceId?: string; uploadedAt?: string } | null;
    /** Drive's own time (ISO) for the newest of its files. */
    modifiedAt?: string | null;
  } | null>;
}

/**
 * Ask every account. "Checked, nothing there" only when every account
 * answered; one account that could not be asked (offline, expired token)
 * makes it "couldn't check" — the note could be in exactly that account.
 */
export async function checkIntoRemote(eventId: string, drive: IntoDrive): Promise<IntoRemote> {
  let ids: string[];
  try { ids = drive.accountIds(); } catch (e) { return { state: 'error', error: e instanceof Error ? e.message : String(e) }; }
  if (ids.length === 0) return { state: 'error', error: 'no Google account signed in' };
  const errors: string[] = [];
  for (const id of ids) {
    try {
      const arch = await drive.archive(eventId, id);
      if (arch && (arch.has.transcript || arch.has.summary)) {
        return { state: 'exists', hostname: arch.meta?.hostname ?? null, uploadedAt: arch.meta?.uploadedAt ?? null };
      }
    } catch (e) {
      errors.push(`${id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return errors.length > 0 ? { state: 'error', error: errors.join('; ') } : { state: 'none' };
}

/**
 * Everything `ycal recordings merge` does short of the summary run: the
 * Drive pre-check for `--into` (refuses on "exists" and on "couldn't check"
 * unless --force; --dry-run shows the answer), then mergeSegmentsFor. A merge
 * without `--into` is refused for any note that can't be told to be this Mac's
 * (`othersNote`); when Drive can't be asked it goes on, and its upload asks again.
 */
export async function mergeForCli(
  opts: Omit<MergeOptions, 'gapMinutes'> & { eventIds: string[] },
  deps: {
    drive: IntoDrive; localHostname: string; log?: (line: string) => void; intents?: IntentsPort;
    othersNote?: (primary: SegmentFile) => Promise<{ hostname: string | null; uploadedAt: string | null } | null>;
  },
): Promise<{ ok: boolean; text: string; plan: MergePlan | null }> {
  const head = `${EXPERIMENTAL_LINE}\n` + (opts.dryRun ? 'DRY RUN — nothing written\n' : '');
  let remoteLine = '';
  let driveEmpty = false, replaces = false;
  if (opts.into) {
    const remote = await checkIntoRemote(opts.into.eventId, deps.drive);
    driveEmpty = remote.state === 'none';
    replaces = opts.force === true && !driveEmpty;
    const verdict = judgeIntoRemote({
      remote,
      localHostname: deps.localHostname,
      ownLocalInto: intoRecordIsOurs(opts.dir, opts.into.eventId),
      force: opts.force === true,
    });
    remoteLine = `drive    ${verdict.detail}\n`;
    if (!verdict.ok) {
      if (!opts.dryRun) deps.log?.(`merge(cli) --into ${opts.into.eventId} refused — ${verdict.detail}`);
      return { ok: false, text: head + remoteLine + `REFUSED: ${verdict.detail}\n`, plan: null };
    }
  }
  if (!opts.into && deps.othersNote) {
    const ahead = mergeSegmentsFor({ ...opts, gapMinutes: Number.MAX_SAFE_INTEGER, dryRun: true });
    const other = ahead.ok && ahead.primary && (!ahead.upToDate || opts.force) ? await deps.othersNote(ahead.primary) : null;
    if (other) {
      const detail = `Drive already holds a note for this event from ${other.hostname ? `another Mac (${other.hostname}${other.uploadedAt ? `, uploaded ${other.uploadedAt}` : ''})` : 'a Mac it does not name'}, and the merged note would replace it. To use this Mac's recordings instead, Re-summarize the event's own recording here first, then merge`;
      if (!opts.force) {
        if (!opts.dryRun) deps.log?.(`merge(cli) ${ahead.primary!.eventId} refused — ${detail}`);
        const refused = `${detail} — use --force to merge on this Mac only`;
        return { ok: false, text: head + `REFUSED: ${refused}\n`, plan: null };
      }
      remoteLine = `drive    another Mac's note stays on Drive — --force given, merging on this Mac only\n`;
    }
  }
  const plan = mergeSegmentsFor({ ...opts, gapMinutes: Number.MAX_SAFE_INTEGER });
  if (!opts.dryRun && plan.refused) deps.log?.(`merge(cli) not merged — ${plan.refused}`);
  if (plan.written && plan.primary) deps.log?.(`merge(cli) merged ${plan.segments.length} segments into ${plan.primary.eventId}${opts.force ? ' (--force)' : ''}`);
  if (plan.written && plan.primary && driveEmpty) noteDriveEmpty(plan.primary.base);
  if (plan.written && plan.primary && replaces) stampMerge(plan.primary.base, { replaces: true });
  let intentLine = '';
  if (opts.into && deps.intents && plan.ok && plan.segments.length > 1) {
    intentLine = carryIntentInto(deps.intents, opts.into.eventId, plan.segments.map((x) => x.eventId),
      plan.primary ? plan.primary.base : null, opts.dryRun === true || !plan.written);
    if (plan.written) deps.log?.(`merge(cli) ${intentLine.trim()}`);
  }
  return { ok: plan.ok || (opts.dryRun === true && plan.segments.length > 1), text: head + remoteLine + intentLine + formatMergePlan(plan), plan };
}

/** What removing a merged note from Drive needs; meetRecorder wires the real one, tests a fake. */
export interface ArchiveDrive extends IntoDrive {
  /** The archived transcript, null = none. Throws when Drive can't be asked. */
  transcript(eventId: string, accountId: string): Promise<string | null>;
  /** Was any of its files written after `at`? Asked right before the delete: `archive` may lag. */
  writtenSince(eventId: string, accountId: string, at: string): Promise<boolean>;
  remove(eventId: string, accountId: string): Promise<{ error?: string }>;
}

/**
 * Before an `--into` merge is undone: take the note it uploaded off Drive —
 * only an archive holding this very merged transcript (`own`), or another
 * merged one this Mac uploaded. Anything else (a recording of the event made
 * since, here or on another Mac) stays. `ok: false` = Drive couldn't be asked or the note is still
 * there: the caller undoes nothing, so it can be tried again. Every account
 * is judged before the first delete; `beforeRemoving` runs before each, so
 * that a delete cut short is made good (the note is still merged here).
 * `begun` = the accounts an earlier try began to delete in, with Drive's time
 * for the newest file then: what is left there and not written since is the
 * rest of that same note. Written since, the metadata may still be the old
 * note's (it goes up last), so this Mac's name in it proves nothing: not ok.
 * `self` = this Mac, known by its install id: two can share a name, which only
 * counts for a note from before 0.8.73, whose metadata has no id.
 */
export async function removeMergedArchive(
  eventId: string, drive: ArchiveDrive, self: { hostname: string; deviceId: string | null }, own: string | null, beforeRemoving?: (accountId: string, modifiedAt: string) => void, begun: Readonly<Record<string, string>> = {},
): Promise<{ ok: boolean; removed: number; kept: number; line: string }> {
  let started = false;
  let advice = 'try again when online';
  const unsure = (what: string): Error => {
    advice = 'if another Mac recorded this event too, open yCal there and let it finish uploading, then unmerge again; if not, unmerge again in half an hour, when yCal has put the merged note back on Drive';
    return new Error(what);
  };
  try {
    const ours: Array<{ id: string; modifiedAt: string }> = [];
    let kept = 0;
    const ids = drive.accountIds();
    if (ids.length === 0) throw new Error('no Google account signed in');
    for (const id of ids) {
      const arch = await drive.archive(eventId, id);
      const holds = !!arch && (arch.has.transcript || arch.has.summary);
      const tried = begun[id] !== undefined;
      if (!arch || (!holds && !tried)) continue;
      const at = arch.modifiedAt ?? '';
      const text = arch.has.transcript ? await drive.transcript(eventId, id) : null;
      const merged = !!text?.startsWith('[merged transcript of ');
      const by = arch.meta;
      const mine = by?.deviceId ? by.deviceId === self.deviceId : by?.hostname === self.hostname;
      const rest = tried && at !== '' && at <= begun[id];
      if (tried && !rest && !(merged && text === own) && (merged || !text) && (mine || !(by?.deviceId || by?.hostname))) {
        throw unsure('its files changed since the last try, and nothing on Drive says which Mac they are from');
      }
      if (rest || (merged && (text === own || mine))) ours.push({ id, modifiedAt: at }); else if (holds) kept++;
    }
    for (const { id, modifiedAt } of ours) {
      if (modifiedAt && await drive.writtenSince(eventId, id, modifiedAt)) throw unsure('its files changed just now');
      beforeRemoving?.(id, modifiedAt);
      started = true;
      const r = await drive.remove(eventId, id);
      if (r.error) throw new Error(r.error);
      const left = await drive.archive(eventId, id);
      if (left && (left.has.transcript || left.has.summary)) throw new Error('some of its files are still there');
    }
    return { ok: true, removed: ours.length, kept, line: [
      ours.length ? 'removed the merged note from Drive' : 'no merged note of this Mac on Drive',
      ...(kept ? ['the note Drive holds for this event is not the merged one — left as it is'] : []),
    ].join('; ') };
  } catch (e) {
    return { ok: false, removed: 0, kept: 0, line: `the merged note on Drive could not be checked or removed (${e instanceof Error ? e.message : String(e)}) — nothing was unmerged on this Mac${started ? ', and the merged note goes back up to Drive if part of it is gone' : ''}; ${advice}` };
  }
}

/** Drive held nothing for a --into target before this merge: unmerge may remove what the merge uploads. */
function noteDriveEmpty(base: string): void {
  const info = readJson(`${base}.merge.json`);
  if (info) fs.writeFileSync(`${base}.merge.json`, JSON.stringify({ ...info, driveNote: 'none-before' }, null, 2));
}

/** The recordings on this Mac from the same day as `eventId`'s, itself included, in time order. */
export function mergeCandidates(
  dir: string, eventId: string, overlayNotes: Record<string, Record<string, unknown>>, tzOffsetMin = -new Date().getTimezoneOffset(),
): MergeCandidate[] {
  const everything = loadSegments(dir);
  const hidden = supersededTakes(dir);
  const self = everything.find((s) => s.key === shownTakeOf(eventId, everything, hidden));
  if (!self) return [];
  return everything
    .filter((s) => (s === self || !hidden.has(s.key)) && localDay(s.startedAt, tzOffsetMin) === localDay(self.startedAt, tzOffsetMin))
    .sort((a, b) => a.startedAt - b.startedAt)
    .map((s) => {
      const ov = shownTakeOf(s.eventId, everything, hidden) === s.key ? overlayNotes[s.eventId] : undefined;
      const blocked = readJson(`${s.base}.merge.json`) ? 'already a merged note'
        : markerOwner(s, everything) ? 'already part of a merged note'
          : isMeetImportTake(s.audioFile) ? 'made from a Meet recording — its audio is not kept here'
          : otherMergeOf(s.eventId, s.key, everything) ? 'this event already has a merged note'
          : s.manual ? 'started by hand — manual recordings never merge'
            : !s.hasTranscript ? 'no transcript yet' : null;
      return {
        key: s.key, eventId: s.eventId, title: typeof ov?.title === 'string' ? ov.title : s.title, startedAt: s.startedAt, endedAt: s.endedAt,
        edited: overlayHasEdits(ov), sameMeet: s === self || sameMeet(self, s), blocked,
      };
    });
}

/**
 * The intents store as `--into` sees it: an event's own entry, and the two
 * writes it may make — through the store's own commands (assign / clear), so
 * clocks, history and cross-Mac sync work as for any edit.
 */
export interface IntentsPort {
  entry(eventId: string): IntentEntry;
  /** The event's series and its rule, resolved as the store resolves effective intents. */
  series(eventId: string): TargetSeries;
  assign(eventId: string, ids: string[]): { ok: boolean; error?: string };
  clear(eventId: string): { ok: boolean; error?: string };
}

function sameIds(e: IntentEntry, ids: string[]): boolean {
  return !!e && 'ids' in e && [...e.ids].sort().join(',') === [...ids].sort().join(',');
}

/**
 * Carry the segments' intent to the --into calendar event (planIntentCarry)
 * and record what was done in the merge record, so unmerge can undo exactly
 * that. dryRun: the line only.
 */
export function carryIntentInto(
  intents: IntentsPort, targetId: string, segmentIds: string[], primaryBase: string | null, dryRun: boolean,
): string {
  // A rebuild of an earlier --into: an intent that merge carried, still on
  // the target exactly as written, stays recorded as carried — otherwise the
  // rebuild would read it as "the target's own" and unmerge could not undo it.
  const prior = primaryBase ? (readJson(`${primaryBase}.merge.json`)?.intentCarry as { action?: string; ids?: string[]; added?: boolean } | undefined) : undefined;
  if (prior?.action === 'carry' && prior.added === true && Array.isArray(prior.ids) && sameIds(intents.entry(targetId), prior.ids)) {
    return `intent   [${prior.ids.join(',')}] was carried to ${targetId} by the earlier merge — kept (unmerge still removes it)\n`;
  }
  const plan = planIntentCarry(intents.entry(targetId), segmentIds.map((eventId) => ({ eventId, entry: intents.entry(eventId) })), intents.series(targetId));
  let line = `intent   ${describeIntentCarry(plan, targetId)}`;
  if (dryRun || !primaryBase) return line + '\n';
  let record: Record<string, unknown> = { action: plan.action };
  if (plan.action === 'carry') {
    const r = intents.assign(targetId, plan.ids);
    if (r.ok) record = { action: 'carry', ids: plan.ids, from: plan.from, added: true };
    else { record = { action: 'carry-failed', error: r.error ?? 'unknown' }; line += ` — FAILED: ${r.error ?? 'unknown'}`; }
  }
  const file = `${primaryBase}.merge.json`;
  const info = readJson(file);
  if (info) fs.writeFileSync(file, JSON.stringify({ ...info, intentCarry: record }, null, 2));
  return line + '\n';
}

/** Undo a carry recorded in a --into merge record: only what we added, and only if it is still what we wrote. */
export function undoIntentCarry(intents: IntentsPort | undefined, targetId: string, info: Record<string, unknown>, dryRun: boolean): string | null {
  const c = info.intentCarry as { action?: string; ids?: string[]; added?: boolean } | undefined;
  if (!c || c.action !== 'carry' || c.added !== true || !Array.isArray(c.ids)) return null;
  if (!intents) return `intent: carried [${c.ids.join(',')}] on ${targetId} left in place (intents store not available)`;
  const cur = intents.entry(targetId);
  if (!sameIds(cur, c.ids)) return `intent: ${targetId} was changed after the merge — left as it is`;
  if (dryRun) return `intent: remove carried [${c.ids.join(',')}] from ${targetId}`;
  const r = intents.clear(targetId);
  return r.ok ? `intent: removed carried [${c.ids.join(',')}] from ${targetId}` : `intent: could not remove carried intent from ${targetId}: ${r.error ?? 'unknown'}`;
}

/**
 * What the Notes list's duration (#24, recordingDurationSec) should read for
 * a recording that holds a merge — its transcript.txt no longer describes
 * its own audio. Every recorded minute counts once on this Mac (the Notes
 * list, and the intent minutes read from it): a merged note stands for the
 * segments that have no row of their own — a `--into` record for all of
 * them, a plain primary for itself plus the takes the list leaves out
 * (`superseded` = supersededTakes: hidden ones, retired primaries, later
 * takes of its own event) — so two takes of one meeting, 30 + 25 min, read
 * 55 min. A plain primary's segments that are still listed (ad-hoc takes
 * with their own event ids) keep their own rows and durations; the primary
 * does not add them again. Times come from merge.json (gaps excluded).
 * A plain merge whose record has no times falls back to the primary's own
 * transcript (.segment-transcript.txt). Anything else: null, read
 * transcript.txt as before.
 */
export function mergeAwareDuration(audioFile: string, superseded?: ReadonlySet<string>): { transcriptText: string | null } | { seconds: number } | null {
  const base = audioFile.replace(/\.m4a$/, '');
  const info = readJson(`${base}.merge.json`);
  if (!info) return null;
  const segs = Array.isArray(info.segments) ? info.segments as Array<{ key?: unknown; audio?: unknown; startedAt?: unknown; endedAt?: unknown }> : [];
  const self = path.basename(base);
  const notListed = info.into === true ? null : (superseded ?? supersededTakes(path.dirname(audioFile)));
  let sum = 0;
  for (const x of segs) {
    const k = typeof x.key === 'string' ? x.key : typeof x.audio === 'string' ? x.audio.replace(/\.m4a$/, '') : null;
    if (notListed && k !== self && !(k && notListed.has(k))) continue;
    if (typeof x.startedAt === 'number' && typeof x.endedAt === 'number' && x.endedAt > x.startedAt) sum += (x.endedAt - x.startedAt) / 1000;
  }
  if (sum > 0 || info.into === true) return { seconds: Math.round(sum) };
  try { return { transcriptText: fs.readFileSync(`${base}.segment-transcript.txt`, 'utf8') }; }
  catch { return { transcriptText: null }; }
}

/** A merged note gives way to another Mac's on Drive — unless it was made with `--force` to replace that one, and hasn't yet. */
export function keepsOffOthers(audioFile: string): boolean {
  const info = readJson(`${audioFile.replace(/\.m4a$/, '')}.merge.json`);
  return info !== null && info.replaces !== true;
}

/** The merge asked with `--force` to replace the note Drive had, and hasn't yet. */
export function replacesOthers(audioFile: string): boolean {
  return readJson(`${audioFile.replace(/\.m4a$/, '')}.merge.json`)?.replaces === true;
}

// `<base>.sent.json`: which transcripts were sent to Drive for a recording,
// written before each upload. What is there after one that got only partly
// through is this Mac's then, though the text here has changed since.
const SENT_KEPT = 20;
function sentHashes(base: string): string[] {
  const x = readJson(`${base}.sent.json`)?.transcripts;
  return Array.isArray(x) ? x.filter((h): h is string => typeof h === 'string') : [];
}
export function rememberSent(audioFile: string, transcript: string): void {
  const base = audioFile.replace(/\.m4a$/, ''), hash = textHash(transcript), known = sentHashes(base);
  if (known.at(-1) === hash) return;
  fs.writeFileSync(`${base}.sent.json`, JSON.stringify({ transcripts: [...known.filter((h) => h !== hash), hash].slice(-SENT_KEPT) }));
}
/** The transcripts one recording has or had: as it is now, its own from before a merge, and what was sent. */
/** The transcripts one recording has, or sent to Drive before (hashes). */
export function hashesOf(base: string): string[] {
  const here = [`${base}.transcript.txt`, `${base}.segment-transcript.txt`].flatMap((f) => {
    try { return [textHash(fs.readFileSync(f, 'utf8'))]; } catch { return []; }
  });
  return [...here, ...sentHashes(base)];
}

/** Every transcript this Mac may have uploaded for its event, any recording's (hashes). */
export function ownTranscripts(audioFile: string): string[] {
  const bases = new Set([audioFile.replace(/\.m4a$/, '')]);
  try {
    const all = loadSegments(path.dirname(audioFile)), ev = all.find((x) => path.resolve(x.audioFile) === path.resolve(audioFile))?.eventId;
    for (const x of all) if (ev && x.eventId === ev) bases.add(x.base);
  } catch { /* this one's own, then */ }
  return [...bases].flatMap(hashesOf);
}

/** Does this recording hold a merge result (plain primary or --into record)? */
export function isMergedRecord(audioFile: string): boolean {
  return readJson(`${audioFile.replace(/\.m4a$/, '')}.merge.json`) !== null;
}
