// Cutting one recording that holds two meetings into two — Electron-free, so
// the CLI path, the app's button and tests/split-recording run the same code.
// The rules are pure, in @shared/splitRecording; this file moves the files.
//
// Layout, inside the recordings dir:
//   split-originals/<key>/            every file of the recording as it was, for good
//   split-originals/<key>/split.json  what was cut, where, the user's edits before, how far it got
//   split-originals/<key>/new/        the two parts while they are made; gone once they are in place
//   split-originals/<key>.undone-<ms>/  the same folder after an undo: the parts in
//                                       undone-<ms>/, the edits made on them in edits-<ms>.json
//
// The original is never written to and never deleted. Everything is made in
// new/ first: until split.json says `moving`, nothing the app reads has
// changed, and what is there is thrown away and made again. From `moving` on
// it is only finished, never turned back halfway: every step can be repeated
// (finishSplits, at launch).

import fs from 'node:fs';
import path from 'node:path';
import { resolvedIdsFor, termsByState } from '@shared/mergeEdits';
import { type CarriedLine, overlayOps, placeCarried, splitEdits, splitProblem, transcriptUntil, withWordsOf } from '@shared/splitRecording';
import { parseTranscript } from '@shared/noteTranscript';
import type { AudioGap } from '@shared/systemAudioGap';
import type { NoteOverlay, NoteOverlayOp } from '@shared/types';
import { dismissHint } from './splitHints';
import { type NotesPort, UNREADABLE, flaggedTerms } from './mergeEditsStore';
import { type SegmentFile, loadSegments, resolveSelectors, uploadPendingPath } from './recordingMerge';

export const ORIGINALS = 'split-originals';
const UNDONE = '.undone-';
/** In a split's folder: the md5 of every file it put on Drive, or found there of the recording itself. One a line. */
const LEDGER = 'on-drive.txt';
/** …and, in the folder of one that was undone: the whole recording is up again, and an ordinary one. */
const SETTLED = 'on-drive.settled';

export interface AudioPort {
  /** Copies [from, to) of the sound without encoding it again. */
  cut(input: string, fromSec: number, toSec: number, output: string): Promise<void>;
  /** Length in seconds, and whether the packets run on without a hole. */
  probe(file: string): Promise<{ durationSec: number; whole: boolean } | null>;
}

export interface SplitInto { eventId: string; title: string; context: Record<string, unknown> | null; accountId: string | null; endsAt: number | null }

type State = 'making' | 'moving' | 'placed' | 'done' | 'undoing';
export interface SplitRecord {
  version: 1;
  state: State;
  at: string;
  key: string; eventId: string; title: string; accountId: string | null; startedAt: number; endsAt: number | null;
  cutSec: number; untilSec: number;
  second: { key: string; eventId: string; title: string; accountId: string | null; startedAt: number };
  /** The original's files, by name. */
  files: string[];
  /** The parts' files, by name, in the order they go in. */
  parts: string[];
  /** Both entries as they were, and as the split left them. */
  before: { first: NoteOverlay | null; second: NoteOverlay | null };
  after: { first: NoteOverlay; second: NoteOverlay };
  carried: CarriedLine[];
  /** Words the user confirmed on the old note, by the word. */
  confirmed: string[];
  /** Corrections found nowhere in the second part's transcript. */
  left?: CarriedLine[];
  /** `lines`: without a summary for good, so its confirmed words are still to come should one be made after all. */
  settled?: { first?: boolean | 'lines'; second?: boolean | 'lines' };
  /** Both entries as the undo found them: what differs from this later was typed since. */
  undoFrom?: { first: NoteOverlay | null; second: NoteOverlay | null };
  /** Parts the user deleted for good. */
  deleted?: { first?: boolean; second?: boolean };
  /** Events whose stored voices the undo makes wrong. */
  dropVoices?: string[];
}

const readJson = <T = Record<string, unknown>>(f: string): T | null => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) as T; } catch { return null; } };
const readText = (f: string): string => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
function writeJson(f: string, v: unknown): void {
  fs.writeFileSync(`${f}.tmp`, JSON.stringify(v, null, 2));
  fs.renameSync(`${f}.tmp`, f);
}
const home = (dir: string, key: string): string => path.join(dir, ORIGINALS, key);
const recordPath = (dir: string, key: string): string => path.join(home(dir, key), 'split.json');
const save = (dir: string, r: SplitRecord): void => writeJson(recordPath(dir, r.key), r);
/** Moves a file; what is in its way is put aside, never written over. */
function put(from: string, to: string, aside: string): void {
  if (fs.existsSync(to)) {
    fs.mkdirSync(aside, { recursive: true });
    fs.renameSync(to, path.join(aside, `${Date.now()}-${path.basename(to)}`));
  }
  fs.renameSync(from, to);
}
/**
 * What there is of an event on this Mac besides `mine` (stems): a recording, or
 * what one left behind. Not the bare list of who was invited.
 */
export function othersHere(dir: string, eventId: string, mine: readonly string[] = []): string[] {
  const named = fs.readdirSync(dir).filter((n) => n.includes(`__${eventId}.`) && !n.endsWith('.context.json') && !mine.some((k) => n.startsWith(`${k}.`)));
  return [...new Set([...named, ...loadSegments(dir).filter((s) => s.eventId === eventId && !mine.includes(s.key)).map((s) => path.basename(s.audioFile))])];
}

/** The record of what the split this recording is a part of, or was before an undo, put on Drive. Null = an ordinary recording. */
export function splitLedger(dir: string, key: string): { has: (md5: string) => boolean; add: (md5: string) => void; settle: () => void } | null {
  const now = splitOf(dir, key)?.record.key;
  let names: string[] = [];
  try { names = fs.readdirSync(path.join(dir, ORIGINALS)); } catch { return null; }
  // The second part of an undone one is not in the recordings folder any more; the first's name is the whole's.
  const of = names.filter((n) => (now ? n === now : n.startsWith(`${key}${UNDONE}`) && !fs.existsSync(path.join(home(dir, n), SETTLED)))).sort();
  if (!of.length) return null;
  const files = of.map((n) => path.join(home(dir, n), LEDGER));
  return {
    has: (md5) => files.some((f) => readText(f).split('\n').includes(md5)),
    add: (md5) => fs.appendFileSync(files[files.length - 1], `${md5}\n`),
    settle: () => { if (!now) for (const n of of) fs.writeFileSync(path.join(home(dir, n), SETTLED), ''); },
  };
}

const filesOf = (dir: string, key: string): string[] => { try { return fs.readdirSync(dir).filter((n) => n.startsWith(`${key}.`)).sort(); } catch { return []; } };

/** A folder under another name than its record's is a copy somebody made in Finder: not a split. */
export function splitRecords(dir: string): SplitRecord[] {
  let names: string[] = [];
  try { names = fs.readdirSync(path.join(dir, ORIGINALS)); } catch { return []; }
  return names.filter((n) => !n.includes(UNDONE)).map((n) => { const r = readJson<SplitRecord>(recordPath(dir, n)); return r?.version === 1 && r.key === n ? r : null; }).filter((r): r is SplitRecord => r !== null);
}

const at_ = (o: NoteOverlayOp): string => `${o.field}|${o.key ?? ''}`;
/**
 * Takes a note's entry from `was` to `to`, and leaves alone what is no longer
 * as it was: written by an earlier try of the same, or typed by the user since.
 */
function carryOver(notes: NotesPort, eventId: string, was: NoteOverlay | null, to: NoteOverlay | null): void {
  const since = new Set(overlayOps(was ?? undefined, notes.overlay(eventId)).map(at_));
  const ops = overlayOps(was ?? undefined, to ?? undefined).filter((o) => !since.has(at_(o)));
  if (ops.length) notes.apply(eventId, ops);
}

/**
 * Deletes what yCal itself puts into a split's folder, by name, and then the
 * folder if that was all. What anybody else put there is not looked into: it
 * stays, and so does the folder. False = something stays.
 */
function clearOwn(keep: string, names: readonly string[]): boolean {
  const own = (n: string): boolean => names.includes(n) || /^(from-drive(-\d+)?|edits-\d+\.json|split\.json(\.tmp)?|on-drive\.(txt|settled))$/.test(n);
  // split.json last: until then the next look goes on with it.
  for (const n of fs.readdirSync(keep).filter(own).sort((a, b) => Number(a === 'split.json') - Number(b === 'split.json'))) fs.rmSync(path.join(keep, n), { recursive: true, force: true });
  if (fs.readdirSync(keep).length) return false;
  fs.rmdirSync(keep);
  return true;
}

/**
 * Clears away what a split left that never got as far as `moving`: nothing of
 * the recording is in there yet. Only a folder whose split.json says so, or
 * one a quit left before there was any: nothing in it but an empty `new`. A
 * folder that does hold a sound file of its own is somebody's original,
 * whatever its split.json says, and stays; so does one with the parts or the
 * edits of a split that was undone.
 */
function dropUnbegun(dir: string): string[] {
  let names: string[] = [];
  try { names = fs.readdirSync(path.join(dir, ORIGINALS)); } catch { return []; }
  return names.filter((n) => {
    if (!fs.statSync(home(dir, n), { throwIfNoEntry: false })?.isDirectory()) return false;   // Finder's .DS_Store
    const state = readJson<SplitRecord>(recordPath(dir, n))?.state;
    const inside = fs.readdirSync(home(dir, n)).filter((f) => f !== '.DS_Store'), fresh = path.join(home(dir, n), 'new');
    const barely = state === undefined && inside.includes('new') && inside.every((f) => f === 'new' || f === 'split.json.tmp') && fs.statSync(fresh).isDirectory() && !fs.readdirSync(fresh).length;
    if ((state !== 'making' && !barely) || n.includes(UNDONE) || filesOf(home(dir, n), n).length || inside.some((f) => /^(undone|edits)-/.test(f))) return false;
    return clearOwn(home(dir, n), ['new']);
  });
}

/** The split a recording on show is a part of. */
export function splitOf(dir: string, key: string): { record: SplitRecord; part: 'first' | 'second' } | null {
  for (const r of splitRecords(dir)) {
    if (r.state === 'making') continue;
    if (r.key === key) return { record: r, part: 'first' };
    if (r.second.key === key) return { record: r, part: 'second' };
  }
  return null;
}

/** The events whose recordings on show are parts of a split. */
export function splitEvents(dir: string): Map<string, 'first' | 'second'> {
  return new Map(splitRecords(dir).filter((r) => r.state !== 'making').flatMap((r) => [[r.eventId, 'first'], [r.second.eventId, 'second']] as const));
}

export interface SplitRequest {
  /** File stem or event id. */
  take: string;
  cutSec: number;
  /** Where the second part ends; the rest stays in the original only. */
  untilSec?: number;
  into: SplitInto;
  accountId: string | null;
  endsAt: number | null;
  /** The recording's own files on Drive as they are now, the only ones its shorter part may replace. `body`: kept beside the original. */
  onDrive?: ReadonlyArray<{ name: string; md5: string; body?: Buffer }>;
}
export interface SplitPorts { audio: AudioPort; notes: NotesPort; busy: (seg: SegmentFile) => boolean }
/** `later` = why the split is not finished yet; finishSplits goes on with it. With `record.state` still `moving` the parts are not all in place. */
export type SplitResult = { ok: true; record: SplitRecord; lines: string[]; later?: string } | { ok: false; refused: string };

/** As record-meet.sh names a recording of that event begun then. */
function stemFor(startedAt: number, title: string, eventId: string): string {
  const d = new Date(startedAt), two = (n: number): string => String(n).padStart(2, '0');
  const safe = title.replace(/[^A-Za-z0-9_-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '') || 'meeting';
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}_${two(d.getHours())}${two(d.getMinutes())}__${safe}__${eventId}`;
}

/** The stretches without sound from one side that fall into a part. */
function gapsWithin(file: string, from: number, to: number): Record<string, unknown> | null {
  const d = readJson<{ gaps?: AudioGap[]; micGaps?: AudioGap[] }>(file);
  const within = (gs?: AudioGap[]): AudioGap[] => (Array.isArray(gs) ? gs : []).map((g) => ({ from: Math.max(g.from, from), to: Math.min(g.to, to) })).filter((g) => g.to > g.from);
  const gaps = within(d?.gaps), micGaps = within(d?.micGaps);
  return gaps.length + micGaps.length ? { version: 1, startedAt: from, gaps, ...(micGaps.length ? { micGaps } : {}) } : null;
}

const clock = (sec: number): string => `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, '0')}`;

/** The second meeting has a recording of its own, or is being recorded right now. */
const secondIsThere = (dir: string, eventId: string, seg: SegmentFile, busy: SplitPorts['busy']): boolean => othersHere(dir, eventId).length > 0
  || busy({ ...seg, key: '', eventId, audioFile: '' });

/** What of the files alone says that this recording can't be cut in two. */
export function whyNotSplit(dir: string, seg: SegmentFile, into: { eventId: string; title: string }, busy: SplitPorts['busy']): string | null {
  const has = (ext: string): boolean => fs.existsSync(`${seg.base}.${ext}`);
  if (has('merge.json') || has('merged-into.json')) return 'it is part of a merged note — unmerge that first';
  if (has('meet-import.json')) return 'it was made from a Google Meet recording; only yCal\'s own recordings can be split';
  if (busy(seg) || has('post-pending.json')) return 'it is still being recorded or processed — try again when it is done';
  if (holdsSomething(dir, seg.key)) return 'it was split before';
  if (splitOf(dir, seg.key)) return 'it is itself a part of a split recording';
  if (!seg.hasTranscript) return 'it has no transcript yet';
  if (into.eventId === seg.eventId) return 'the second part needs another event than the first';
  // Corrections are kept by event and line, and are of the take Notes shows.
  if (othersHere(dir, seg.eventId, [seg.key]).length) return `"${seg.title}" has more than one recording on this Mac, or something left of one, and its corrections can't be told apart`;
  return secondIsThere(dir, into.eventId, seg, busy) ? `there already is a recording of "${into.title}" on this Mac, or something left of one` : null;
}

/**
 * Not an empty folder, nor one with only what Finder leaves in it. One that the
 * disk finds under this name but calls by another (its case) is not used either:
 * the split in it would not be found again.
 */
function holdsSomething(dir: string, key: string): boolean {
  if (!fs.existsSync(home(dir, key))) return false;
  try { return !fs.readdirSync(path.join(dir, ORIGINALS)).includes(key) || fs.readdirSync(home(dir, key)).some((n) => n !== '.DS_Store'); } catch { return true; }
}

/** Everything that can be known before anything is written. */
async function plan(dir: string, q: SplitRequest, p: SplitPorts): Promise<{ refused: string } | { seg: SegmentFile; untilSec: number }> {
  const found = resolveSelectors([q.take], loadSegments(dir));
  if ('refused' in found) return found;
  const seg = found.segments[0];
  const why = whyNotSplit(dir, seg, q.into, p.busy);
  if (why) return { refused: why };
  if (!p.notes.readable()) return { refused: UNREADABLE };
  const sound = await p.audio.probe(seg.audioFile);
  if (!sound) return { refused: 'its sound can\'t be read' };
  // Times in its transcript and in its sound are then not the same (0.8.80 and before).
  if (!sound.whole) return { refused: 'its sound has holes in it, so the times don\'t say where to cut' };
  const untilSec = q.untilSec ?? sound.durationSec;
  const problem = splitProblem({ atSec: q.cutSec, untilSec, durationSec: sound.durationSec });
  return problem ? { refused: problem } : { seg, untilSec: Math.min(untilSec, sound.durationSec) };
}

export async function splitRecording(dir: string, q: SplitRequest, p: SplitPorts, opts: { dryRun?: boolean; now?: number } = {}): Promise<SplitResult> {
  if (!opts.dryRun) dropUnbegun(dir);   // one split at a time (splitRecordingCli), so none is under way
  const pl = await plan(dir, q, p);
  if ('refused' in pl) return { ok: false, refused: pl.refused };
  const { seg, untilSec } = pl;
  const startedAt = seg.startedAt + Math.round(q.cutSec * 1000);
  const key = stemFor(startedAt, q.into.title, q.into.eventId);
  if (filesOf(dir, key).length) return { ok: false, refused: `files named ${key} are there already` };
  const transcript = readText(`${seg.base}.transcript.txt`);
  const before = { first: p.notes.overlay(seg.eventId) ?? null, second: p.notes.overlay(q.into.eventId) ?? null };
  const edits = splitEdits(before.first ?? undefined, transcript, q.cutSec);
  const firstText = transcriptUntil(transcript, q.cutSec);
  if (!parseTranscript(firstText).lines.length) return { ok: false, refused: 'nobody speaks before that time' };
  const lines = [
    `"${seg.title}" keeps 0:00–${clock(q.cutSec)}, with its transcript as it is; its summary is made again`,
    `"${q.into.title}" gets ${clock(q.cutSec)}–${clock(untilSec)}, transcribed afresh`,
    `the recording as it is now stays in ${ORIGINALS}/${seg.key}`,
    ...(edits.carried.length ? [`${edits.carried.length} corrected line(s) after the cut are looked for in the new transcript; those that fit no line of it are not carried over, a copy of them is kept`] : []),
    ...(edits.namesAfter ? [`${edits.namesAfter} name(s) given to people heard only after the cut stay on "${seg.title}"; give them again in the second note`] : []),
    ...(edits.ownLists.length ? [`the ${edits.ownLists.join(' and ')} you wrote stay on "${seg.title}" as they are, for both meetings`] : []),
  ];
  const at = new Date(opts.now ?? Date.now()).toISOString();
  const record: SplitRecord = {
    version: 1, state: 'making', at, key: seg.key, eventId: seg.eventId, title: seg.title, accountId: q.accountId, startedAt: seg.startedAt, endsAt: q.endsAt,
    cutSec: q.cutSec, untilSec, second: { key, eventId: q.into.eventId, title: q.into.title, accountId: q.into.accountId, startedAt },
    files: filesOf(dir, seg.key), parts: [], before, after: { first: edits.first, second: withWordsOf(before.second ?? undefined, before.first ?? undefined) },
    carried: edits.carried,
    confirmed: termsByState(flaggedTerms(`${seg.base}.note.json`, transcript, p.notes.glossary(seg.eventId)), before.first?.resolvedTermIds).resolved,
  };
  if (opts.dryRun) return { ok: true, record, lines };

  const fresh = path.join(home(dir, seg.key), 'new');
  fs.mkdirSync(fresh, { recursive: true });
  save(dir, record);
  fs.writeFileSync(path.join(home(dir, seg.key), LEDGER), (q.onDrive ?? []).map((f) => `${f.md5}\n`).join(''));
  for (const f of q.onDrive ?? []) {
    if (!f.body) continue;
    fs.mkdirSync(path.join(home(dir, seg.key), 'from-drive'), { recursive: true });
    fs.writeFileSync(path.join(home(dir, seg.key), 'from-drive', f.name), f.body);
  }
  const drop = (why: string): SplitResult => { dropUnbegun(dir); return { ok: false, refused: `${why} — nothing was changed` }; };
  try {
    const out = (k: string, ext: string): string => path.join(fresh, `${k}.${ext}`);
    for (const [k, from, to] of [[seg.key, 0, q.cutSec], [key, q.cutSec, untilSec]] as const) {
      await p.audio.cut(seg.audioFile, from, to, out(k, 'm4a'));
      const made = await p.audio.probe(out(k, 'm4a'));
      if (!made || Math.abs(made.durationSec - (to - from)) > 1) return drop(`the cut of ${clock(from)}–${clock(to)} came out ${made ? `${Math.round(made.durationSec)} s long` : 'unreadable'}`);
    }
    const info = readJson(`${seg.base}.segment.json`) ?? { version: 1, eventId: seg.eventId, title: seg.title, meetCode: seg.meetCode, manual: seg.manual, reason: 'split' };
    writeJson(out(seg.key, 'segment.json'), { ...info, startedAt: seg.startedAt, endedAt: startedAt });
    writeJson(out(key, 'segment.json'), { ...info, eventId: q.into.eventId, title: q.into.title, meetCode: null, startedAt, endedAt: seg.startedAt + Math.round(untilSec * 1000) });
    fs.writeFileSync(out(seg.key, 'transcript.txt'), firstText);
    // What still holds for the first part. Not its summary, nor what was made with it.
    for (const ext of ['context.json', 'speakers.json', 'speakers.log', 'sent.json', 'extra-context.txt']) {
      if (fs.existsSync(`${seg.base}.${ext}`)) fs.copyFileSync(`${seg.base}.${ext}`, out(seg.key, ext));
    }
    for (const [k, from, to] of [[seg.key, seg.startedAt, startedAt], [key, startedAt, seg.startedAt + Math.round(untilSec * 1000)]] as const) {
      const gaps = gapsWithin(`${seg.base}.system-audio.json`, from, to);
      if (gaps) writeJson(out(k, 'system-audio.json'), gaps);
    }
    if (q.into.context) writeJson(out(key, 'context.json'), { ...q.into.context, startedAt: new Date(startedAt).toISOString() });
    // Each owes its work on disk before anything is in place, so a quit forgets none of it.
    const late = '2000-01-01T00:00:00.000Z';
    // `unmerged`: until then the summary Drive holds is of both meetings, and goes.
    writeJson(out(seg.key, 'summary-pending.json'), { unmerged: true, eventId: seg.eventId, title: seg.title, accountId: q.accountId, attempts: 1, firstFailedAt: late, lastAttemptAt: late, error: 'split: the first part has no summary yet' });
    // Shorter than what Drive has, and meant to replace it.
    writeJson(out(seg.key, 'upload-pending.json'), { eventId: seg.eventId, title: seg.title, accountId: q.accountId, startedAt: seg.startedAt, endsAt: q.endsAt, force: true, asked: at, error: 'split: the first part is not on Drive yet', failedAt: at });
    writeJson(out(key, 'post-pending.json'), { eventId: q.into.eventId, title: q.into.title, accountId: q.into.accountId, summaryOnly: false, explicit: false, mergeRun: false });
    // The sound before the markers: a marker without its recording is swept away.
    const rank = (n: string): number => (n.endsWith('-pending.json') ? 2 : n.endsWith('.m4a') ? 1 : 0);
    record.parts = fs.readdirSync(fresh).sort((a, b) => rank(a) - rank(b));
  } catch (e) {
    return drop(e instanceof Error ? e.message : String(e));
  }
  // It was not alone while the sound was cut.
  const same = JSON.stringify(filesOf(dir, seg.key)) === JSON.stringify(record.files) && readText(`${seg.base}.transcript.txt`) === transcript;
  if (p.busy(seg) || !same || !p.notes.readable() || overlayOps(before.first ?? undefined, p.notes.overlay(seg.eventId)).length
    || overlayOps(before.second ?? undefined, p.notes.overlay(q.into.eventId)).length) return drop('the note changed meanwhile, try again');
  if (secondIsThere(dir, q.into.eventId, seg, p.busy)) return drop(`a recording of "${q.into.title}" began meanwhile`);
  record.state = 'moving';
  save(dir, record);
  // From here on there is no "refused": what is left undone now is done later.
  try {
    return finish(dir, record, p.notes) ? { ok: true, record, lines } : { ok: true, record, lines, later: UNREADABLE };
  } catch (e) { return { ok: true, record, lines, later: e instanceof Error ? e.message : String(e) }; }
}

/** From `moving` to `done`. Every step looks at what is there, so it can be run again after a quit anywhere. */
function finish(dir: string, r: SplitRecord, notes: NotesPort): boolean {
  const keep = home(dir, r.key), fresh = path.join(keep, 'new');
  if (r.state === 'moving') {
    // The marks of work on the whole recording first: called off.
    const first = r.files.filter((n) => n.endsWith('-pending.json'));
    for (const n of [...first, ...r.files.filter((x) => !first.includes(x))]) {
      if (!fs.existsSync(path.join(keep, n)) && fs.existsSync(path.join(dir, n))) fs.renameSync(path.join(dir, n), path.join(keep, n));
    }
    for (const n of r.parts) if (fs.existsSync(path.join(fresh, n))) put(path.join(fresh, n), path.join(dir, n), path.join(keep, 'in-the-way'));
    r.state = 'placed';
    save(dir, r);
  }
  if (r.state === 'placed') {
    if (!notes.readable()) return false;
    carryOver(notes, r.eventId, r.before.first, r.after.first);
    carryOver(notes, r.second.eventId, r.before.second, r.after.second);
    fs.rmSync(fresh, { recursive: true, force: true });
    r.state = 'done';
    save(dir, r);
  }
  return r.state === 'done';
}

/**
 * At launch, and now and then: what a quit or a failed write left in the
 * middle. `said` = one line per split it went on with, `tell` = what the user
 * should know, `placed` = the parts' work can begin, `voices` = events whose
 * stored voices go with an undo that is done now.
 */
export function finishSplits(dir: string, notes: NotesPort): { said: string[]; tell: string[]; placed: boolean; voices: string[] } {
  const said = dropUnbegun(dir).map((k) => `${k}: a split that had not begun to change anything was dropped`), tell: string[] = [], voices: string[] = [];
  let placed = false;
  for (const r of splitRecords(dir)) {
    try {
      if (r.state === 'moving' || r.state === 'placed') {
        const wasMoving = r.state === 'moving';
        try { said.push(`${r.key}: ${finish(dir, r, notes) ? 'split finished' : 'split waits for the note edits to be readable'}`); }
        finally { placed ||= wasMoving && (r.state as State) !== 'moving'; }
      }
      // An edits file that can't be read looks empty, and would be written over as such.
      if (r.state === 'undoing') {
        if (notes.readable()) { undo(dir, r, notes, r.at); voices.push(...(r.dropVoices ?? [])); said.push(`${r.key}: undoing the split finished`); } else said.push(`${r.key}: undoing the split waits for the note edits to be readable`);
      }
      if (dropDeleted(dir, r)) said.push(`${r.key}: both parts were deleted, and now the original is, too`);
      else if (r.state === 'done') {
        for (const key of [r.key, r.second.key]) {
          const has = (ext: string): boolean => fs.existsSync(path.join(dir, `${key}.${ext}`));
          // Without a summary for good, the corrections still go on its lines.
          const gaveUp = readJson<{ gaveUp?: boolean }>(path.join(dir, `${key}.summary-pending.json`))?.gaveUp === true;
          if (has('post-pending.json') || (!gaveUp && (!has('summary.md') || has('summary-pending.json')))) continue;
          const s = settleSplitEdits(dir, path.join(dir, `${key}.m4a`), notes);
          if (s) { said.push(s.line); if (s.tell) tell.push(s.tell); }
        }
      }
    } catch (e) { said.push(`${r.key}: not finished yet: ${e instanceof Error ? e.message : String(e)}`); }
  }
  return { said, tell, placed, voices };
}

/** Events of splits whose undo has begun: nothing of theirs goes to Drive until it is done. */
export const undoingEvents = (dir: string): Set<string> => new Set(splitRecords(dir).filter((r) => r.state === 'undoing').flatMap((r) => [r.eventId, r.second.eventId]));

/** Is any split still to be gone on with? */
export const splitsUnfinished = (dir: string): boolean => splitRecords(dir).some((r) => r.state === 'moving' || r.state === 'placed' || r.state === 'undoing');

/**
 * A part has its new summary: the words confirmed before are confirmed again,
 * and the second's corrections go on its lines. `line` is for the log, `tell`
 * for the user: corrections that fit nowhere.
 */
export function settleSplitEdits(dir: string, audioFile: string, notes: NotesPort): { line: string; tell: string | null } | null {
  const key = path.basename(audioFile, '.m4a');
  const hit = splitOf(dir, key);
  const had = hit?.record.settled?.[hit.part];
  if (!hit || hit.record.state !== 'done' || had === true || !notes.readable()) return null;
  const { record: r, part } = hit;
  const eventId = part === 'first' ? r.eventId : r.second.eventId;
  const base = path.join(dir, key), text = readText(`${base}.transcript.txt`);
  const summarized = fs.existsSync(`${base}.summary.md`);
  if (!text || (had === 'lines' && !summarized)) return null;
  const cur = notes.overlay(eventId) ?? {};
  const next: NoteOverlay = { ...cur };
  // What the split itself wrote. What the user typed before the summary was there is an edit, and an undo asks about it.
  const own: NoteOverlay = { ...r.after[part] };
  const ids = resolvedIdsFor(flaggedTerms(`${base}.note.json`, text, notes.glossary(eventId)), r.confirmed);
  const plus = (was?: string[]): string[] => [...new Set([...(was ?? []), ...ids])];
  if (ids.length) { next.resolvedTermIds = plus(cur.resolvedTermIds); own.resolvedTermIds = plus(own.resolvedTermIds); }
  let line = '', tell: string | null = null;
  if (part === 'second' && r.carried.length && had !== 'lines') {
    const placed = placeCarried(r.carried, parseTranscript(text).lines);
    if (Object.keys(placed.html).length) { next.segHtml = { ...placed.html, ...(cur.segHtml ?? {}) }; own.segHtml = { ...placed.html, ...(own.segHtml ?? {}) }; }
    r.left = placed.left;
    line = `; ${placed.done} of ${r.carried.length} corrected line(s) found again${placed.left.length ? `, ${placed.left.length} kept in ${ORIGINALS}/${r.key}/split.json` : ''}`;
    if (placed.left.length) tell = `${r.second.title}: ${placed.left.length} of your corrections after the cut fit no line of the new transcript, so they are not in this note.`;
  }
  const ops = overlayOps(cur, next);
  if (ops.length) notes.apply(eventId, ops);
  r.after[part] = own;
  r.settled = { ...r.settled, [part]: summarized ? true : 'lines' };
  save(dir, r);
  return { line: `split: ${part} part of ${r.key} has its note${line}`, tell };
}

export type UnsplitPlan = { ok: true; record: SplitRecord; lines: string[] } | { ok: false; refused: string; edited?: string[] };

/** Can this split be undone, and what would that do? `id` = either part's stem or event id. */
export function planUnsplit(dir: string, id: string, p: { notes: NotesPort; busy: (seg: SegmentFile) => boolean }, force = false): UnsplitPlan {
  const hits = splitRecords(dir).filter((r) => r.state !== 'making' && [r.key, r.eventId, r.second.key, r.second.eventId].includes(id));
  if (hits.length !== 1) return { ok: false, refused: hits.length ? `${id} is part of more than one split — name it by its file stem` : `${id} is not part of a split recording` };
  const r = hits[0];
  if (r.state !== 'done') return { ok: false, refused: 'yCal is still finishing it — try again in a few minutes' };
  if (!p.notes.readable()) return { ok: false, refused: UNREADABLE };
  const segs = loadSegments(dir).filter((s) => s.key === r.key || s.key === r.second.key);
  if (segs.some((s) => p.busy(s) || fs.existsSync(`${s.base}.post-pending.json`))) return { ok: false, refused: 'one of the parts is still being processed — try again when it is done' };
  if (segs.some((s) => fs.existsSync(`${s.base}.merge.json`) || fs.existsSync(`${s.base}.merged-into.json`))) return { ok: false, refused: 'one of the parts is in a merged note — unmerge that first' };
  // Whose they are is not guessed: with anything of either meeting that is not this split's, nothing is undone.
  const others = [...othersHere(dir, r.eventId, [r.key]), ...othersHere(dir, r.second.eventId, [r.second.key])];
  if (others.length) return { ok: false, refused: `there is another recording of one of the two meetings on this Mac, or something left of one, and an undo could take the wrong one: ${others.join(', ')}. Nothing was touched; the recording as it was before is in ${path.join(home(dir, r.key))}` };
  const gone = r.files.filter((n) => n.endsWith('.m4a') && !fs.existsSync(path.join(home(dir, r.key), n)));
  if (gone.length) return { ok: false, refused: `the original is not there any more: ${gone.join(', ')}` };
  const edited = ([[r.eventId, r.after.first], [r.second.eventId, r.after.second]] as const)
    .flatMap(([ev, was]) => overlayOps(was, p.notes.overlay(ev)).map((o) => String(o.field)));
  if (edited.length && !force) return { ok: false, edited: [...new Set(edited)], refused: `the two notes were edited since (${[...new Set(edited)].join(', ')}); those edits don't fit the one recording — use --force to undo the split anyway, a copy of them is kept` };
  return { ok: true, record: r, lines: [`"${r.title}" is one recording again, with its own transcript, summary and edits`, `the note of "${r.second.title}" goes`, `both parts are kept in ${ORIGINALS}, in a folder of their own`] };
}

/** Throws when it can't be finished now; it has begun all the same, and finishSplits goes on with it. */
export function unsplitRecording(dir: string, r: SplitRecord, notes: NotesPort, now = Date.now(), dropVoices: string[] = []): void {
  const at = new Date(now).toISOString();
  const found = { first: notes.overlay(r.eventId) ?? null, second: notes.overlay(r.second.eventId) ?? null };
  writeJson(path.join(home(dir, r.key), `edits-${now}.json`), { at, ...found });
  r.state = 'undoing'; r.at = at; r.undoFrom = found; r.dropVoices = dropVoices;
  save(dir, r);
  undo(dir, r, notes, at);
}

/** The first part was transcribed again since (or is gone, and nobody can say): its speakers' labels are not the original's. */
export function relabelled(dir: string, r: SplitRecord): boolean {
  const who = (t: string): string => parseTranscript(t).lines.map((l) => `${l.t} ${l.label}`).join('\n');
  const now = readText(path.join(dir, `${r.key}.transcript.txt`));
  return !now || who(now) !== who(transcriptUntil(readText(path.join(home(dir, r.key), `${r.key}.transcript.txt`)), r.cutSec));
}

function undo(dir: string, r: SplitRecord, notes: NotesPort, at: string): void {
  const keep = home(dir, r.key), aside = path.join(keep, `undone-${Date.parse(at)}`);
  fs.mkdirSync(aside, { recursive: true });
  // A part's file still in place while its original is still kept: it goes. Once the original is back, it stays.
  const back = path.join(aside, 'moved-aside');
  if (!fs.existsSync(back)) {
    const parts = [...filesOf(dir, r.key), ...filesOf(dir, r.second.key)];
    for (const n of [...parts.filter((x) => x.endsWith('-pending.json')), ...parts.filter((x) => !x.endsWith('-pending.json'))]) fs.renameSync(path.join(dir, n), path.join(aside, n));
    fs.writeFileSync(back, '');
  }
  const audio = r.files.filter((n) => n.endsWith('.m4a'));
  for (const n of [...r.files.filter((x) => !audio.includes(x)), ...audio]) if (fs.existsSync(path.join(keep, n))) put(path.join(keep, n), path.join(dir, n), path.join(keep, 'in-the-way'));
  const file = path.join(dir, `${r.key}.m4a`);
  dismissHint(file);   // a split that was undone is not proposed again
  // Drive has the short one; the whole one is owed again.
  if (!fs.existsSync(uploadPendingPath(file))) writeJson(uploadPendingPath(file), { eventId: r.eventId, title: r.title, accountId: r.accountId, startedAt: r.startedAt, endsAt: r.endsAt, force: true, asked: at, error: 'split undone: the whole recording is not on Drive yet', failedAt: at });
  carryOver(notes, r.eventId, r.undoFrom ? r.undoFrom.first : r.after.first, r.before.first);
  carryOver(notes, r.second.eventId, r.undoFrom ? r.undoFrom.second : r.after.second, r.before.second);
  // Out of the way of another split of the same recording, in one step; what is left in it stays.
  fs.renameSync(keep, `${keep}${UNDONE}${Date.parse(at)}`);
}

/**
 * "Delete permanently" on a note that is a part of a split (its files are gone
 * by now). The one place that decides what becomes of the original: it stays
 * while the other part is there, and goes with the last one (the owner's
 * decision, 2026-12-29; the dialog says so first). Only a part deleted this way
 * counts, not one that is merely missing: `sounds` = the recordings (stems)
 * whose sound this very delete took.
 */
export function originalsAfterDelete(dir: string, eventId: string, sounds: readonly string[]): { kept: string[]; gone: string[] } {
  const out = { kept: [] as string[], gone: [] as string[] };
  for (const r of splitRecords(dir)) {
    const part = r.eventId === eventId ? 'first' : r.second.eventId === eventId ? 'second' : null;
    if (!part || r.state !== 'done') continue;
    const key = part === 'first' ? r.key : r.second.key;
    if (sounds.includes(key) && !filesOf(dir, key).length) { r.deleted = { ...r.deleted, [part]: true }; save(dir, r); }
    (dropDeleted(dir, r) ? out.gone : out.kept).push(r.key);
  }
  return out;
}
/** Both parts were deleted: so is all that was kept of them. What was only in the way of a move is not theirs, and stays. */
function dropDeleted(dir: string, r: SplitRecord): boolean {
  if (r.state !== 'done' || !r.deleted?.first || !r.deleted.second) return false;
  const keep = home(dir, r.key), aside = path.join(keep, 'in-the-way');
  if (fs.existsSync(aside)) fs.renameSync(aside, `${keep}${UNDONE}in-the-way-${Date.now()}`);
  clearOwn(keep, [...r.files, 'new']);
  return true;
}
/** The events whose part is the last one left: deleting it deletes the original. */
export const lastParts = (dir: string): Set<string> => new Set(splitRecords(dir).filter((r) => r.state === 'done').flatMap((r) => [...(r.deleted?.second ? [r.eventId] : []), ...(r.deleted?.first ? [r.second.eventId] : [])]));
