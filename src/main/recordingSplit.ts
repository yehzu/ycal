// Cutting one recording that holds two meetings into two — Electron-free, so
// the CLI path, the app's button and tests/split-recording run the same code.
// The rules are pure, in @shared/splitRecording; this file moves the files.
//
// Layout, inside the recordings dir:
//   split-originals/<key>/            every file of the recording as it was, for good
//   split-originals/<key>/split.json  what was cut, where, the user's edits before, how far it got
//   split-originals/<key>/new/        the two parts while they are made; gone once they are in place
//   split-originals/<key>/undone-<ms>/  the parts of a split that was undone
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
import type { NoteOverlay } from '@shared/types';
import { type NotesPort, UNREADABLE, flaggedTerms } from './mergeEditsStore';
import { type SegmentFile, loadSegments, resolveSelectors, uploadPendingPath } from './recordingMerge';

export const ORIGINALS = 'split-originals';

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
  settled?: { first?: boolean; second?: boolean };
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
const filesOf = (dir: string, key: string): string[] => { try { return fs.readdirSync(dir).filter((n) => n.startsWith(`${key}.`)).sort(); } catch { return []; } };

export function splitRecords(dir: string): SplitRecord[] {
  let names: string[] = [];
  try { names = fs.readdirSync(path.join(dir, ORIGINALS)); } catch { return []; }
  return names.map((n) => readJson<SplitRecord>(recordPath(dir, n))).filter((r): r is SplitRecord => r?.version === 1);
}

/**
 * Clears away what a split left that never got as far as `moving`: nothing of
 * the recording is in there yet. A folder that does hold a sound file of its
 * own is somebody's original, whatever its split.json says, and stays.
 */
function dropUnbegun(dir: string): string[] {
  let names: string[] = [];
  try { names = fs.readdirSync(path.join(dir, ORIGINALS)); } catch { return []; }
  return names.filter((n) => {
    const state = readJson<SplitRecord>(recordPath(dir, n))?.state;
    if ((state !== undefined && state !== 'making') || n.includes('.undone-') || filesOf(home(dir, n), n).length) return false;
    fs.rmSync(home(dir, n), { recursive: true, force: true });
    return true;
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

export interface SplitRequest {
  /** File stem or event id. */
  take: string;
  cutSec: number;
  /** Where the second part ends; the rest stays in the original only. */
  untilSec?: number;
  into: SplitInto;
  accountId: string | null;
  endsAt: number | null;
}
export interface SplitPorts { audio: AudioPort; notes: NotesPort; busy: (seg: SegmentFile) => boolean }
export type SplitResult = { ok: true; record: SplitRecord; lines: string[] } | { ok: false; refused: string };

/** As record-meet.sh names a recording of that event begun then. */
function stemFor(startedAt: number, title: string, eventId: string): string {
  const d = new Date(startedAt), two = (n: number): string => String(n).padStart(2, '0');
  const safe = title.replace(/[^A-Za-z0-9_-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '') || 'meeting';
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}_${two(d.getHours())}${two(d.getMinutes())}__${safe}__${eventId}`;
}

const clock = (sec: number): string => `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, '0')}`;

/** Everything that can be known before anything is written. */
async function plan(dir: string, q: SplitRequest, p: SplitPorts): Promise<{ refused: string } | { seg: SegmentFile; untilSec: number }> {
  const all = loadSegments(dir);
  const found = resolveSelectors([q.take], all);
  if ('refused' in found) return found;
  const seg = found.segments[0];
  const has = (ext: string): boolean => fs.existsSync(`${seg.base}.${ext}`);
  if (has('merge.json') || has('merged-into.json')) return { refused: 'it is part of a merged note — unmerge that first' };
  if (has('meet-import.json')) return { refused: 'it was made from a Google Meet recording; only yCal\'s own recordings can be split' };
  if (p.busy(seg) || has('post-pending.json')) return { refused: 'it is still being recorded or processed — try again when it is done' };
  if (fs.existsSync(home(dir, seg.key))) return { refused: 'it was split before' };
  if (splitOf(dir, seg.key)) return { refused: 'it is itself a part of a split recording' };
  if (!seg.hasTranscript) return { refused: 'it has no transcript yet' };
  if (q.into.eventId === seg.eventId) return { refused: 'the second part needs another event than the first' };
  if (all.some((s) => s.eventId === q.into.eventId)) return { refused: `there already is a recording of "${q.into.title}" on this Mac` };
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
  dropUnbegun(dir);   // one split at a time (splitRecordingCli), so none is under way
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
    ...(edits.carried.length ? [`${edits.carried.length} corrected line(s) after the cut are looked for in the new transcript`] : []),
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
    if (q.into.context) writeJson(out(key, 'context.json'), { ...q.into.context, startedAt: new Date(startedAt).toISOString() });
    // Each owes its work on disk before anything is in place, so a quit forgets none of it.
    const late = '2000-01-01T00:00:00.000Z';
    writeJson(out(seg.key, 'summary-pending.json'), { eventId: seg.eventId, title: seg.title, accountId: q.accountId, attempts: 1, firstFailedAt: late, lastAttemptAt: late, error: 'split: the first part has no summary yet' });
    // Shorter than what Drive has, and meant to replace it.
    writeJson(out(seg.key, 'upload-pending.json'), { eventId: seg.eventId, title: seg.title, accountId: q.accountId, startedAt: seg.startedAt, endsAt: q.endsAt, force: true, asked: at, error: 'split: the first part is not on Drive yet', failedAt: at });
    writeJson(out(key, 'post-pending.json'), { eventId: q.into.eventId, title: q.into.title, accountId: q.into.accountId, summaryOnly: false, explicit: true, mergeRun: false });
    // The sound before the markers: a marker without its recording is swept away.
    const rank = (n: string): number => (n.endsWith('-pending.json') ? 2 : n.endsWith('.m4a') ? 1 : 0);
    record.parts = fs.readdirSync(fresh).sort((a, b) => rank(a) - rank(b));
  } catch (e) {
    return drop(e instanceof Error ? e.message : String(e));
  }
  // It was not alone while the sound was cut.
  const same = JSON.stringify(filesOf(dir, seg.key)) === JSON.stringify(record.files) && readText(`${seg.base}.transcript.txt`) === transcript;
  if (p.busy(seg) || !same || overlayOps(before.first ?? undefined, p.notes.overlay(seg.eventId)).length) return drop('the note changed meanwhile, try again');
  record.state = 'moving';
  save(dir, record);
  finish(dir, record, p.notes);
  return { ok: true, record, lines };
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
    for (const n of r.parts) if (fs.existsSync(path.join(fresh, n))) fs.renameSync(path.join(fresh, n), path.join(dir, n));
    r.state = 'placed';
    save(dir, r);
  }
  if (r.state === 'placed') {
    if (!notes.readable()) return false;
    for (const [id, was, now] of [[r.eventId, r.before.first, r.after.first], [r.second.eventId, r.before.second, r.after.second]] as const) {
      const ops = overlayOps(was ?? undefined, now);
      if (ops.length) notes.apply(id, ops);
    }
    fs.rmSync(fresh, { recursive: true, force: true });
    r.state = 'done';
    save(dir, r);
  }
  return r.state === 'done';
}

/** At launch: what a quit left in the middle. Returns one line per split it went on with. */
export function finishSplits(dir: string, notes: NotesPort): string[] {
  const said = dropUnbegun(dir).map((k) => `${k}: a split that had not begun to change anything was dropped`);
  for (const r of splitRecords(dir)) {
    if (r.state === 'moving' || r.state === 'placed') said.push(`${r.key}: ${finish(dir, r, notes) ? 'split finished' : 'split waits for the note edits to be readable'}`);
    if (r.state === 'undoing') { undo(dir, r, notes, r.at); said.push(`${r.key}: undoing the split finished`); }
  }
  return said;
}

/** A part has its new summary: the words confirmed before are confirmed again, and the second's corrections go on its lines. */
export function settleSplitEdits(dir: string, audioFile: string, notes: NotesPort): string | null {
  const key = path.basename(audioFile, '.m4a');
  const hit = splitOf(dir, key);
  if (!hit || hit.record.state !== 'done' || hit.record.settled?.[hit.part] || !notes.readable()) return null;
  const { record: r, part } = hit;
  const eventId = part === 'first' ? r.eventId : r.second.eventId;
  const base = path.join(dir, key), text = readText(`${base}.transcript.txt`);
  if (!text) return null;
  const cur = notes.overlay(eventId) ?? {};
  const next: NoteOverlay = { ...cur };
  const ids = resolvedIdsFor(flaggedTerms(`${base}.note.json`, text, notes.glossary(eventId)), r.confirmed);
  if (ids.length) next.resolvedTermIds = [...new Set([...(cur.resolvedTermIds ?? []), ...ids])];
  let line = '';
  if (part === 'second' && r.carried.length) {
    const placed = placeCarried(r.carried, parseTranscript(text).lines);
    if (Object.keys(placed.html).length) next.segHtml = { ...placed.html, ...(cur.segHtml ?? {}) };
    r.left = placed.left;
    line = `; ${placed.done} of ${r.carried.length} corrected line(s) found again${placed.left.length ? `, ${placed.left.length} kept in ${ORIGINALS}/${r.key}/split.json` : ''}`;
  }
  const ops = overlayOps(cur, next);
  if (ops.length) notes.apply(eventId, ops);
  r.after[part] = notes.overlay(eventId) ?? next;
  r.settled = { ...r.settled, [part]: true };
  save(dir, r);
  return `split: ${part} part of ${r.key} has its note${line}`;
}

export type UnsplitPlan = { ok: true; record: SplitRecord; lines: string[] } | { ok: false; refused: string; edited?: string[] };

/** Can this split be undone, and what would that do? `id` = either part's stem or event id. */
export function planUnsplit(dir: string, id: string, p: { notes: NotesPort; busy: (seg: SegmentFile) => boolean }, force = false): UnsplitPlan {
  const hits = splitRecords(dir).filter((r) => r.state !== 'making' && [r.key, r.eventId, r.second.key, r.second.eventId].includes(id));
  if (hits.length !== 1) return { ok: false, refused: hits.length ? `${id} is part of more than one split — name it by its file stem` : `${id} is not part of a split recording` };
  const r = hits[0];
  if (r.state !== 'done') return { ok: false, refused: 'the split is not finished yet — open yCal again and try once more' };
  if (!p.notes.readable()) return { ok: false, refused: UNREADABLE };
  const segs = loadSegments(dir).filter((s) => s.key === r.key || s.key === r.second.key);
  if (segs.some((s) => p.busy(s) || fs.existsSync(`${s.base}.post-pending.json`))) return { ok: false, refused: 'one of the parts is still being processed — try again when it is done' };
  if (segs.some((s) => fs.existsSync(`${s.base}.merge.json`) || fs.existsSync(`${s.base}.merged-into.json`))) return { ok: false, refused: 'one of the parts is in a merged note — unmerge that first' };
  const gone = r.files.filter((n) => n.endsWith('.m4a') && !fs.existsSync(path.join(home(dir, r.key), n)));
  if (gone.length) return { ok: false, refused: `the original is not there any more: ${gone.join(', ')}` };
  const edited = ([[r.eventId, r.after.first], [r.second.eventId, r.after.second]] as const)
    .flatMap(([ev, was]) => overlayOps(was, p.notes.overlay(ev)).map((o) => String(o.field)));
  if (edited.length && !force) return { ok: false, edited: [...new Set(edited)], refused: `the two notes were edited since (${[...new Set(edited)].join(', ')}); those edits don't fit the one recording — use --force to undo the split anyway, a copy of them is kept` };
  return { ok: true, record: r, lines: [`"${r.title}" is one recording again, with its own transcript, summary and edits`, `the note of "${r.second.title}" goes`, `both parts are kept in ${ORIGINALS}/${r.key}`] };
}

export function unsplitRecording(dir: string, r: SplitRecord, notes: NotesPort, now = Date.now()): void {
  const at = new Date(now).toISOString();
  writeJson(path.join(home(dir, r.key), `edits-${now}.json`), { at, first: notes.overlay(r.eventId) ?? null, second: notes.overlay(r.second.eventId) ?? null });
  r.state = 'undoing'; r.at = at;
  save(dir, r);
  undo(dir, r, notes, at);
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
  for (const n of [...r.files.filter((x) => !audio.includes(x)), ...audio]) if (fs.existsSync(path.join(keep, n))) fs.renameSync(path.join(keep, n), path.join(dir, n));
  const file = path.join(dir, `${r.key}.m4a`);
  // Drive has the short one; the whole one is owed again.
  if (!fs.existsSync(uploadPendingPath(file))) writeJson(uploadPendingPath(file), { eventId: r.eventId, title: r.title, accountId: r.accountId, startedAt: r.startedAt, endsAt: r.endsAt, force: true, asked: at, error: 'split undone: the whole recording is not on Drive yet', failedAt: at });
  for (const [id, was] of [[r.eventId, r.before.first], [r.second.eventId, r.before.second]] as const) {
    const ops = overlayOps(notes.overlay(id), was ?? undefined);
    if (ops.length) notes.apply(id, ops);
  }
  // Out of the way of another split of the same recording; what is left in it stays.
  fs.renameSync(recordPath(dir, r.key), path.join(aside, 'split.json'));
  fs.renameSync(keep, `${keep}.undone-${Date.parse(at)}`);
}
