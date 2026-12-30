// `ycal recordings fix-times`: the transcripts of recordings made up to 0.8.80
// put on the recording's own time (@shared/transcriptTimes has the why).
// Electron-free; Drive and ffprobe are ports.
//
// One run looks at this Mac's recordings and at every transcript on Drive. The
// copy on Drive is fixed with the sound it was made from, never with another
// Mac's recording of the same meeting: this Mac's recording when its transcript
// is the one there or the metadata names its size, else the audio on Drive when
// it has that size (`fromDrive`), else it is left for the Mac that has it. A run that writes keeps each file as it was
// in `backupDir` first, and `restoreTimes` puts one event back byte for byte.
//
// Moved times look like any others, so what says they were moved is kept in
// three places: times.json beside the transcript, the metadata on Drive, and
// the backups. It is not enough to know a moved text when one sees it (words
// change, lines go, files are renamed): where anything says a copy was moved
// before, it is only moved again when it is known to be the text from before
// that. Otherwise it is left alone and said (`doubt`).
import fs from 'node:fs';
import path from 'node:path';
import { type PacketTimes, type TimeMap, type TimesRecord, type Verdict, isRealTime, judgeTranscript, moved, onDecodedClock, sameTimes, stampsOf, timeMap, withStamps, withoutStamps } from '@shared/transcriptTimes';
import { eventIdInName } from '@shared/recordingName';
import type { ArchivedText, UnreadText } from './meetingArchive';
import { textHash } from './textHash';
import { readTimesRecord, timesPath } from './transcriptTimesFiles';

type Archived = ArchivedText | UnreadText;

export interface FixTimesDeps {
  recordingsDir: string;
  backupDir: string;
  probe(audioFile: string): Promise<PacketTimes | null>;
  drive: {
    transcripts(only?: ReadonlySet<string>): Promise<Archived[]>;
    replace(eventId: string, accountId: string, was: string, text: string, opts: { real: boolean; own: boolean }): Promise<void>;
    settle(eventId: string, accountId: string, was: string, real: boolean): Promise<void>;
    audio(eventId: string, accountId: string): Promise<{ file: string; done: () => void } | null>;
  };
  /** This recording is being recorded, processed or uploaded. */
  busy(audioFile: string, eventId: string | null): boolean;
  /** A meeting is being recorded on this Mac: nothing is written meanwhile. */
  recordingNow(): boolean;
  /** Said before Drive gets a transcript of this recording (sent.json). */
  willSend(audioFile: string, text: string): void;
  now(): Date;
  log(line: string): void;
}

export type FixOutcome = 'fix' | 'fixed' | 'fine' | 'skip' | 'failed';
export interface FixRow {
  eventId: string | null;
  /** The recording's file stem on this Mac; for Drive, the one it was fixed with. */
  stem: string | null;
  where: 'local' | 'drive';
  /** Not the transcript but the loudspeaker lines left out of it (`<recording>.removed.txt`). */
  part?: 'removed';
  accountId?: string;
  outcome: FixOutcome;
  why?: string;
  lines?: number;
  lastShiftSec?: number;
  maxShiftSec?: number;
}
export interface FixReport { apply: boolean; at: string; finished: boolean; stopped?: string; rows: FixRow[] }

interface BackupEntry {
  v: 2; at: string; eventId: string | null; stem: string | null; where: 'local' | 'drive'; part?: 'removed'; accountId?: string;
  file: string; before: string; after: string; mtimeMs?: number;
  /** Line by line, the times it had and the times it got: they tell a moved text also when a word was changed since. */
  decoded: number[]; real: number[];
  /** textHash of those two: a record that is not what was written is no record. */
  sum: string;
}
/** A backup without a record that can be read: what it was of is only in its name. */
interface Stray { name: string; where: 'local' | 'drive' | null; part?: 'removed'; place: string | null; txt: string | null; hash: string | null }
interface Kept { entries: BackupEntry[]; strays: Stray[] }

const read = (f: string): string | null => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };
const safe = (s: string): string => s.replace(/[^A-Za-z0-9._@-]+/g, '-').slice(0, 200) || 'unknown';
const PROBES = 4;

function writeWhole(file: string, text: string): void {
  fs.writeFileSync(`${file}.tmp`, text);
  fs.renameSync(`${file}.tmp`, file);
}

type Copy = Pick<BackupEntry, 'where' | 'stem' | 'accountId' | 'eventId'>;
/** Which copy of a transcript: one recording's here, or an event's in one account on Drive. In the names of its backups. */
const placeOf = (c: Copy): string => textHash(c.where === 'local' ? `local|${c.stem}` : `drive|${c.accountId}|${c.eventId}`).slice(0, 12);
const sumOf = (decoded: number[], real: number[]): string => textHash(JSON.stringify([decoded, real]));

/** Keep `text` as it is now, and read it back: without a copy nothing is written. Never over another backup. */
function backUp(deps: FixTimesDeps, e: Omit<BackupEntry, 'v' | 'at' | 'file' | 'before' | 'sum'>, text: string): string {
  const dir = path.join(deps.backupDir, safe(e.eventId ?? e.stem ?? 'unknown'));
  fs.mkdirSync(dir, { recursive: true });
  const at = deps.now().toISOString(), before = textHash(text);
  const file = `${at.replace(/[:.]/g, '-')}.${e.where}.${e.part ?? 'transcript'}.${placeOf(e)}.${before.slice(0, 12)}.txt`, json = path.join(dir, file.replace(/\.txt$/, '.json'));
  if (fs.existsSync(json)) {
    // The same copy with the same text, in the same millisecond: kept already, or not to be written over.
    const old = backupsOf(deps, e.eventId ?? e.stem ?? 'unknown').entries.find((x) => x.file === file);
    if (old?.before === before && old.sum === sumOf(e.decoded, e.real) && read(path.join(dir, file)) === text) return file;
    throw new Error('another backup of that name is there already');
  }
  writeWhole(path.join(dir, file), text);
  if (read(path.join(dir, file)) !== text) throw new Error('the backup does not read back');
  const entry: BackupEntry = { v: 2, at, ...e, file, before, sum: sumOf(e.decoded, e.real) };
  writeWhole(json, JSON.stringify(entry, null, 2));
  return file;
}

/** What was kept of one event (or of a recording without one), newest first. */
function backupsOf(deps: FixTimesDeps, key: string): Kept {
  const dir = path.join(deps.backupDir, safe(key)), names = fs.existsSync(dir) ? fs.readdirSync(dir).sort().reverse() : [];
  const entries: BackupEntry[] = [], strays: Stray[] = [];
  const stray = (name: string): void => {
    const m = /\.(local|drive)\.(transcript|removed)\.([0-9a-f]{12})\.[0-9a-f]{12}\.(?:json|txt)$/.exec(name), txt = path.join(dir, name.replace(/\.json$/, '.txt')), text = read(txt);
    strays.push({ name, where: m ? m[1] as 'local' | 'drive' : null, ...(m?.[2] === 'removed' ? { part: 'removed' as const } : {}), place: m?.[3] ?? null, txt: text === null ? null : txt, hash: text === null ? null : textHash(text) });
  };
  for (const n of names.filter((x) => x.endsWith('.json'))) {
    try {
      const e = JSON.parse(read(path.join(dir, n)) ?? '') as BackupEntry;
      if (e.v === 2 && e.sum === sumOf(e.decoded, e.real)) { entries.push(e); continue; }
    } catch { /* torn */ }
    stray(n);
  }
  for (const n of names.filter((x) => x.endsWith('.txt') && !names.includes(x.replace(/\.txt$/, '.json')))) stray(n);
  // Cut short before its record, and made again by the next run: nothing is missing.
  return { entries, strays: strays.filter((x) => x.name.endsWith('.json') || !entries.some((e) => e.before === x.hash && placeOf(e) === x.place && e.part === x.part)) };
}

const partOf = (k: Kept, part?: 'removed'): Kept => ({ entries: k.entries.filter((e) => e.part === part), strays: k.strays.filter((x) => x.part === part) });

/** The backup that has these very times as the moved ones: this text, or this one but for a word changed since. */
const movedBefore = (text: string, entries: BackupEntry[]): BackupEntry | undefined => {
  const at = stampsOf(text);
  return at.length === 0 ? undefined : entries.find((e) => sameTimes(at, e.real));
};

/**
 * Why a copy whose times are not known to be moved is not moved either. null =
 * it may be: nothing says it ever was, or it is the text from before that.
 * `own`: the backups of this very copy. `others`: those that can be of it as
 * well, of recordings that are not here any more (this can be one of them under
 * another name) or, for a copy on Drive, of those here (it was uploaded from
 * one). `kept`: all of the event's, of transcripts or of lines left out.
 */
function doubt(text: string, own: BackupEntry[], others: BackupEntry[], kept: Kept, record: TimesRecord | null, strays: Stray[]): string | null {
  const at = stampsOf(text), hash = textHash(text), before = (e: BackupEntry): boolean => e.before === hash || sameTimes(at, e.decoded);
  if (own.some(before) || (record && sameTimes(at, record.decoded))) return null;
  if (others.some((e) => e.after === hash)) return 'another-recording-moved-to-this-very-text';
  if (others.some(before) || kept.entries.some((e) => e.before === hash) || kept.strays.some((x) => x.hash === hash)) return null;
  if (strays.length > 0) return 'a-backup-of-it-cannot-be-read';
  if (record || own.length > 0) return 'changed-since-its-times-were-moved';
  return others.length > 0 ? 'can-be-a-moved-recording-under-another-name' : null;
}

/** The lines left out of a transcript are on its clock and move with it. null = none, or moved already (a run cut short after them). */
function leftOutLines(base: string, map: TimeMap, own: BackupEntry[], others: BackupEntry[], kept: Kept, strays: Stray[]): (ReturnType<typeof moved> & { file: string; was: string }) | null {
  const file = `${base}.removed.txt`;
  if (!fs.existsSync(file)) return null;
  const body = fs.readFileSync(file), was = body.toString('utf8');
  if (!Buffer.from(was).equals(body)) throw new Error('the lines left out of it are not UTF-8');
  if (movedBefore(was, own)) return null;
  const why = doubt(was, own, others, kept, null, strays);
  if (why) throw new Error(`the lines left out of it: ${why}`);
  const m = moved(was, map);
  return sameTimes(m.real, m.decoded) ? null : { ...m, file, was };
}

async function each<T>(items: T[], limit: number, fn: (x: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { while (next < items.length) await fn(items[next++]); }));
}

interface Take { stem: string; base: string; audioFile: string; eventId: string | null; bytes: number; map: TimeMap | null; text: string; decoded: string; record: TimesRecord | null; lost: boolean; verdict: Verdict | { kind: 'skip' | 'fine'; why: string } }

const asRow = (v: Take['verdict']): Pick<FixRow, 'outcome' | 'why' | 'lines' | 'lastShiftSec' | 'maxShiftSec'> => (v.kind === 'fix'
  ? { outcome: 'fix', lines: v.record.real.length, lastShiftSec: Math.round(v.lastShiftSec), maxShiftSec: Math.round(v.maxShiftSec) }
  : { outcome: v.kind, why: v.why });

export async function runFixTimes(deps: FixTimesDeps, opts: { ids?: string[]; apply?: boolean; fromDrive?: boolean }, report: FixReport): Promise<FixReport> {
  const at = report.at, only = opts.ids?.length ? new Set(opts.ids) : null;
  const add = (r: FixRow): FixRow => { report.rows.push(r); return r; };
  const mayWrite = (): boolean => {
    if (!opts.apply || report.stopped) return false;
    if (deps.recordingNow()) report.stopped = 'a recording is running: run it again afterwards, it goes on where it stopped';
    return !report.stopped;
  };

  // Written by this very run: they say nothing of before it, and a dry run says what a real one would.
  const fresh = new Set<string>();
  const busy = (t: Take): boolean => [t.eventId, null].some((id) => deps.busy(t.audioFile, id));

  // 1. This Mac's recordings.
  const takes: Take[] = [];
  const names = fs.existsSync(deps.recordingsDir) ? fs.readdirSync(deps.recordingsDir) : [];
  const stems = names.filter((n) => n.endsWith('.m4a')).map((n) => n.slice(0, -4)).sort();
  const present = new Set(stems.map((stem) => placeOf({ where: 'local', stem, eventId: null })));
  await each(stems.filter((s) => !only || only.has(s) || only.has(eventIdInName(s) ?? '')), PROBES, async (stem) => {
    const base = path.join(deps.recordingsDir, stem), audioFile = `${base}.m4a`, body = fs.existsSync(`${base}.transcript.txt`) ? fs.readFileSync(`${base}.transcript.txt`) : null;
    if (!body || report.stopped) return;
    const text = body.toString('utf8'), kept = readTimesRecord(base), p = await deps.probe(audioFile), map = p && timeMap(p);
    const has = (x: string): boolean => fs.existsSync(`${base}.${x}`), eventId = eventIdInName(stem);
    const backups = backupsOf(deps, eventId ?? stem), own = backups.entries.filter((e) => e.stem === stem && !e.part);
    // Moved, and times.json lost or torn: the backup has the same two clocks.
    const before = isRealTime(text, kept) ? undefined : movedBefore(text, own);
    const record: TimesRecord | null = before ? { version: 1, how: 'corrected', at: before.at, decoded: before.decoded, real: before.real } : kept;
    let verdict: Take['verdict'] = has('merge.json') || has('segment-transcript.txt') ? { kind: 'skip', why: 'merged' }
      : has('merged-into.json') ? { kind: 'skip', why: 'part-of-a-merge' }
        : !Buffer.from(text).equals(body) ? { kind: 'skip', why: 'not-utf8' }
          : !map ? { kind: 'skip', why: 'unreadable-audio' }
            : judgeTranscript(text, map, { record, at, gapCut: has('gaps.json') });
    if (verdict.kind === 'fix') {
      const why = doubt(text, own.filter((e) => e.where === 'local'), backups.entries.filter((e) => e.where === 'local' && !e.part && !present.has(placeOf(e))), partOf(backups), kept,
        backups.strays.filter((x) => x.where !== 'drive' && !x.part && (x.place === placeOf({ where: 'local', stem, eventId }) || x.place === null || !present.has(x.place))));
      // A record is there and can't be read: it could be of these very times.
      if (why) verdict = { kind: 'skip', why };
      else if (!kept && has('times.json') && !own.some((e) => e.before === textHash(text))) verdict = { kind: 'skip', why: 'times-record-unreadable' };
    }
    takes.push({ stem, base, audioFile, eventId, bytes: fs.statSync(audioFile).size, map, text, decoded: onDecodedClock(text, record), record, lost: before !== undefined, verdict });
  });
  takes.sort((a, b) => a.stem.localeCompare(b.stem));

  // Drive is read before anything is written here: it can know of times that were moved when nothing on this Mac does any more.
  const ids = only && new Set([...only, ...takes.flatMap((t) => t.eventId ?? [])]);
  const archived = await deps.drive.transcripts(ids ?? undefined);
  for (const t of takes) {
    if (t.verdict.kind !== 'fix' || t.eventId === null) continue;
    if (archived.some((a) => !('error' in a) && a.eventId === t.eventId && a.marked && a.text === t.text)) t.verdict = { kind: 'skip', why: 'moved-but-its-record-is-lost' };
    else if (archived.some((a) => 'error' in a && (a.eventId === null || a.eventId === t.eventId))) t.verdict = { kind: 'skip', why: 'drive-could-not-be-asked' };
  }

  for (const t of takes) {
    const row = add({ eventId: t.eventId, stem: t.stem, where: 'local', ...asRow(t.verdict) });
    if (t.lost && t.record && t.verdict.kind === 'fine') {
      Object.assign(row, { outcome: 'fix', why: 'record-only' });
      if (busy(t)) Object.assign(row, { outcome: 'skip', why: 'busy' });
      else if (mayWrite()) {
        try { writeWhole(timesPath(t.base), JSON.stringify(t.record)); row.outcome = 'fixed'; } catch (e) { Object.assign(row, { outcome: 'failed', why: e instanceof Error ? e.message : String(e) }); }
      }
      continue;
    }
    if (t.verdict.kind !== 'fix' || !mayWrite()) continue;
    const file = `${t.base}.transcript.txt`;
    try {
      if (busy(t)) { Object.assign(row, { outcome: 'skip', why: 'busy' }); t.verdict = { kind: 'skip', why: 'busy' }; continue; }
      const st = fs.statSync(file);
      if (read(file) !== t.text) throw new Error('the transcript changed meanwhile');
      const mine = { eventId: t.eventId, stem: t.stem, where: 'local' as const }, { decoded, real } = t.verdict.record;
      const backups = backupsOf(deps, t.eventId ?? t.stem), here = placeOf(mine);
      const left = partOf(backups, 'removed'), out = leftOutLines(t.base, t.map!, left.entries.filter((e) => placeOf(e) === here), left.entries.filter((e) => !present.has(placeOf(e))), left, left.strays.filter((x) => x.place === here || x.place === null || !present.has(x.place)));
      const wrote = backUp(deps, { ...mine, after: textHash(t.verdict.text), mtimeMs: st.mtimeMs, decoded, real }, t.text);
      fresh.add(wrote);
      if (out) backUp(deps, { ...mine, part: 'removed', after: textHash(out.text), decoded: out.decoded, real: out.real }, out.was);
      // The record first: cut short here, the stamps are not the ones it calls real, and the next run starts over.
      writeWhole(timesPath(t.base), JSON.stringify(t.verdict.record));
      // The transcript last: once it is moved, everything beside it is.
      if (out) writeWhole(out.file, out.text);
      writeWhole(file, t.verdict.text);
      // "Transcript newer than its summary" means a summary is due (isSummaryPending).
      fs.utimesSync(file, st.atimeMs / 1000, st.mtimeMs / 1000);
      if (read(file) !== t.verdict.text) throw new Error('the transcript does not read back');
      row.outcome = 'fixed';
      deps.log(`fix-times(${t.eventId}) this Mac: ${row.lines} lines, the last one +${row.lastShiftSec} s`);
    } catch (e) {
      Object.assign(row, { outcome: 'failed', why: e instanceof Error ? e.message : String(e) });
      t.verdict = { kind: 'skip', why: 'failed-here' };
    }
  }

  // 2. The transcripts on Drive.
  for (const a of archived) {
    const row = add({ eventId: a.eventId, stem: null, where: 'drive', accountId: a.accountId, outcome: 'skip' });
    if ('error' in a) { Object.assign(row, { outcome: 'failed', why: a.error }); continue; }
    try {
      const mine = takes.filter((t) => t.eventId === a.eventId);
      // Its text without the stamps, too: fixed here in an earlier run that did not get as far as Drive.
      const alike = mine.filter((t) => t.text === a.text || t.decoded === a.text);
      // The text alone says whose it is only when there is one recording it can be of: a short one can be another's word for word.
      const single = names.filter((n) => n.endsWith('.transcript.txt') && eventIdInName(n.slice(0, -'.transcript.txt'.length)) === a.eventId).length === 1;
      const take = a.takeBytes === null ? (single ? alike[0] : undefined) : mine.find((t) => t.bytes === a.takeBytes && (t.map || alike.includes(t)));
      const own = !!take && (take.text === a.text || take.decoded === a.text);
      row.stem = take?.stem ?? null;
      const backups = backupsOf(deps, a.eventId), here = placeOf({ where: 'drive', stem: null, accountId: a.accountId, eventId: a.eventId }), hash = textHash(a.text);
      const there = backups.entries.filter((e) => !e.part && e.where === 'drive' && placeOf(e) === here), rest = backups.entries.filter((e) => !e.part && placeOf(e) !== here && !fresh.has(e.file));
      const ofIt = (e: BackupEntry): boolean => !take || e.stem === null || e.stem === take.stem;
      const known = a.marked || (!!take && isRealTime(a.text, take.record))
        || movedBefore(a.text, [...there.filter(ofIt), ...backups.entries.filter((e) => !e.part && !!take && e.stem === take.stem)]) !== undefined
        || (!own && backups.entries.some((e) => !e.part && e.after === hash && ofIt(e)));
      // This Mac's very text: what is known of it here has been asked already.
      const unsure = own ? null : doubt(a.text, there, rest, partOf(backups), mine.find((t) => t.record)?.record ?? null, partOf(backups).strays)
        ?? (mine.some((t) => t.verdict.kind === 'skip' && t.verdict.why === 'times-record-unreadable') ? 'a-record-beside-the-recording-cannot-be-read' : null);
      const why = unsure === 'can-be-a-moved-recording-under-another-name' ? 'changed-since-its-times-were-moved' : unsure;
      let v: Take['verdict'];
      if (a.hidden) v = { kind: 'skip', why: 'part-of-a-merge' };
      // This Mac's own part has a marker beside it (`merged-into`); any other could be one.
      else if (a.hidden === null && !own) v = { kind: 'skip', why: 'merges-unknown' };
      else if (!a.exact) v = { kind: 'skip', why: 'not-utf8' };
      else if (a.marked && a.settled) v = { kind: 'fine', why: 'done' };
      else if (!take && alike.length > 0 && !a.marked) v = { kind: 'skip', why: 'cannot-tell-which-recording-it-is-of' };
      else if (a.marked || (known && a.described && (own || a.settled))) {
        // Moved, but the run was cut short before its last write, or an older version's metadata went over the word of it.
        Object.assign(row, { outcome: 'fix', why: 'metadata-only' });
        if (mine.some(busy)) Object.assign(row, { outcome: 'skip', why: 'busy' });
        else if (mayWrite()) { await deps.drive.settle(a.eventId, a.accountId, textHash(a.text), true); row.outcome = 'fixed'; }
        continue;
      }
      else if (known) v = { kind: 'fine', why: 'done' };
      else if (a.imported) v = { kind: 'fine', why: 'not-recorded-by-ycal' };
      else if (own && take!.verdict.kind === 'skip') v = take!.verdict;
      // Whose times these are, only the metadata can say, and it is not there or not of this text.
      else if (!own && !a.settled) v = { kind: 'skip', why: 'upload-cut-short-or-under-way' };
      else if (why) v = { kind: 'skip', why };
      else if (take?.map) v = judgeTranscript(a.text, take.map, { record: null, at, gapCut: fs.existsSync(`${take.base}.gaps.json`) });
      else if (a.text.startsWith('[merged transcript of ')) v = { kind: 'skip', why: 'merged' };
      else if (a.audioBytes === null) v = { kind: 'skip', why: 'no-audio-here-or-on-drive' };
      else if (a.takeBytes === null) v = { kind: 'skip', why: 'no-word-whose-audio-is-there' };
      else if (a.takeBytes !== a.audioBytes) v = { kind: 'skip', why: 'audio-there-is-another-recording' };
      else if (!opts.fromDrive) v = { kind: 'skip', why: 'recorded-elsewhere' };
      else {
        const got = await deps.drive.audio(a.eventId, a.accountId);
        try {
          const p = got && await deps.probe(got.file);
          v = p ? judgeTranscript(a.text, timeMap(p), { record: null, at }) : { kind: 'skip', why: 'unreadable-audio' };
        } finally { got?.done(); }
      }
      Object.assign(row, asRow(v));
      if (v.kind !== 'fix' || !mayWrite()) continue;
      // An upload from here may be on its way to this very note.
      if (mine.some(busy)) { Object.assign(row, { outcome: 'skip', why: 'busy' }); continue; }
      backUp(deps, { eventId: a.eventId, stem: take?.stem ?? null, where: 'drive', accountId: a.accountId, after: textHash(v.text), decoded: v.record.decoded, real: v.record.real }, a.text);
      if (take) deps.willSend(take.audioFile, v.text);
      await deps.drive.replace(a.eventId, a.accountId, textHash(a.text), v.text, { real: true, own });
      row.outcome = 'fixed';
      deps.log(`fix-times(${a.eventId}) Drive: ${row.lines} lines, the last one +${row.lastShiftSec} s`);
    } catch (e) { Object.assign(row, { outcome: 'failed', why: e instanceof Error ? e.message : String(e) }); }
  }
  report.finished = !report.stopped;
  return report;
}

/**
 * One copy as it was before it was first moved, over every backup in between.
 * Its own words when one was changed since: only the times go back. null = it
 * is as it was. Throws when these are not times the fix wrote.
 */
function asBefore(dir: string, now: string, entries: BackupEntry[]): string | null {
  let text = now;
  for (const e of entries) {
    if (textHash(text) === e.after) {
      const kept = read(path.join(dir, e.file));
      // The copy damaged: the times beside it, if they make the very same text.
      const was = kept !== null && textHash(kept) === e.before ? kept : sameTimes(stampsOf(text), e.real) ? withStamps(text, e.decoded) : '';
      if (textHash(was) !== e.before || withoutStamps(was) !== withoutStamps(text)) throw new Error('the backup is damaged');
      text = was;
    } else if (sameTimes(stampsOf(text), e.real)) text = withStamps(text, e.decoded);
  }
  if (text !== now) return text;
  if (entries.some((e) => textHash(now) === e.before || sameTimes(stampsOf(now), e.decoded))) return null;
  throw new Error(`the transcript was made again or changed since: left as it is (as it was first: ${path.join(dir, entries[entries.length - 1].file)})`);
}

/**
 * Put one event's transcripts back as they were before they were fixed: here,
 * and on Drive. Only over times the fix wrote, and all copies or none: what
 * can't be put back is found before the first write. Cut short, it is run again.
 * `only`: that one copy, whatever the others are: a recording's file stem (its
 * transcript with the lines left out of it), `drive`, or `drive:<account>`.
 */
export async function restoreTimes(deps: FixTimesDeps, eventId: string, only?: string): Promise<FixRow[]> {
  const dir = path.join(deps.backupDir, safe(eventId)), { entries, strays } = backupsOf(deps, eventId);
  if (entries.length + strays.length === 0) throw new Error(`no backup for "${eventId}" on this Mac (${deps.backupDir})`);
  if (deps.recordingNow()) throw new Error('a recording is running: try again afterwards');
  const chosen = (e: Copy): boolean => only === undefined || (e.where === 'drive' ? only === 'drive' || only === `drive:${e.accountId}` : only === e.stem);
  const copies = new Map<string, BackupEntry[]>();
  for (const e of entries.filter(chosen)) copies.set(`${placeOf(e)}${e.part ?? ''}`, [...(copies.get(`${placeOf(e)}${e.part ?? ''}`) ?? []), e]);
  const wantsDrive = only === undefined || only === 'drive' || only.startsWith('drive:');
  const archived = wantsDrive && [...entries, ...strays].some((e) => e.where === 'drive') ? await deps.drive.transcripts(new Set([eventId, ...entries.flatMap((e) => (e.where === 'drive' ? [e.eventId!] : []))])) : [];
  // Backups nobody can read the record of. One that has the text a copy has now was only cut short: that copy was never moved.
  const names = fs.existsSync(deps.recordingsDir) ? fs.readdirSync(deps.recordingsDir) : [];
  const now = (x: Stray): string | null => {
    if (x.where === 'drive') return archived.flatMap((a) => ('error' in a || placeOf({ where: 'drive', stem: null, accountId: a.accountId, eventId: a.eventId }) !== x.place ? [] : [a.text]))[0] ?? null;
    const m4a = names.find((n) => n.endsWith('.m4a') && placeOf({ where: 'local', stem: n.slice(0, -4), eventId: null }) === x.place);
    return m4a === undefined ? null : read(path.join(deps.recordingsDir, `${m4a.slice(0, -4)}.${x.part ?? 'transcript'}.txt`));
  };
  const mine = (x: Stray): boolean => only === undefined || (wantsDrive ? x.where === 'drive' && (x.place !== null) && (only === 'drive' || entries.some((e) => chosen(e) && placeOf(e) === x.place)) : x.place === placeOf({ where: 'local', stem: only, eventId: null }));
  const rows: FixRow[] = strays.filter((x) => mine(x) && (x.hash === null || textHash(now(x) ?? '') !== x.hash)).map((x) => ({ eventId, stem: null, where: x.where ?? 'local', part: x.part, outcome: 'failed',
    why: `a backup entry can't be read: ${x.name}${x.txt ? ` — the text it kept is whole, to be put back by hand: ${x.txt}` : ''}` }));
  // What can't be read of the copies asked for stops them all, like one that can't be put back.
  let blocked = rows.length > 0;
  if (copies.size === 0 && !blocked) throw new Error(`no copy "${only}" in the backup of "${eventId}": it has ${[...new Set(entries.map((e) => (e.where === 'drive' ? 'drive' : e.stem)))].join(', ') || 'none that can be read'}`);
  const todo: Array<{ row: FixRow; write: () => Promise<void> | void }> = [];
  // The transcripts here, what is beside them, Drive: cut short in between, a run that writes finds what it knows.
  for (const list of [...copies.values()].sort((a, b) => rank(a[0]) - rank(b[0]))) {
    const e = list[0], row: FixRow = { eventId: e.eventId, stem: e.stem, where: e.where, part: e.part, accountId: e.accountId, outcome: 'fixed' };
    rows.push(row);
    try {
      const base = e.stem === null ? null : path.join(deps.recordingsDir, e.stem);
      if (e.where === 'local') {
        const file = `${base}.${e.part ?? 'transcript'}.txt`, now = read(file);
        if (deps.busy(`${base}.m4a`, e.eventId)) throw new Error('that recording is being processed');
        if (now === null && e.part) { Object.assign(row, { outcome: 'fine', why: 'gone' }); continue; }
        if (now === null) throw new Error('the transcript is gone, or under another name');
        const text = asBefore(dir, now, list);
        if (text === null) { Object.assign(row, { outcome: 'fine', why: 'already as before' }); continue; }
        todo.push({ row, write: () => {
          const st = fs.statSync(file), first = list.find((x) => x.before === textHash(text));
          if (read(file) !== now) throw new Error('the transcript changed meanwhile');
          writeWhole(file, text);
          if (e.part) return;
          fs.utimesSync(file, Date.now() / 1000, (first?.mtimeMs ?? st.mtimeMs) / 1000);
          fs.rmSync(timesPath(base!), { force: true });
        } });
      } else {
        const a = archived.find((x) => x.accountId === e.accountId && (x.eventId === e.eventId || x.eventId === null));
        if (a && 'error' in a) throw new Error(a.error);
        if (!a) throw new Error('not on Drive: deleted, or its account is signed out');
        const text = asBefore(dir, a.text, list);
        if (text !== null) {
          todo.push({ row, write: async () => {
            if (base && fs.existsSync(`${base}.m4a`)) deps.willSend(`${base}.m4a`, text);
            await deps.drive.replace(e.eventId!, e.accountId!, textHash(a.text), text, { real: false, own: true });
          } });
        } else if (a.settled || !a.described) Object.assign(row, { outcome: 'fine', why: 'already as before' });
        // Cut short between the text and the metadata.
        else { row.why = 'metadata-only'; todo.push({ row, write: () => deps.drive.settle(e.eventId!, e.accountId!, textHash(a.text), false) }); }
      }
    } catch (err) { blocked = true; Object.assign(row, { outcome: 'failed', why: err instanceof Error ? err.message : String(err) }); }
  }
  for (const { row, write } of todo) {
    if (blocked) { Object.assign(row, { outcome: 'skip', why: `left as it is: another copy could not be put back${only === undefined ? ` (this one alone: --only ${row.where === 'drive' ? 'drive' : row.stem})` : ''}` }); continue; }
    try {
      await write();
      deps.log(`fix-times(${eventId}) put back as before: ${row.where}`);
    } catch (err) { blocked = true; Object.assign(row, { outcome: 'failed', why: err instanceof Error ? err.message : String(err) }); }
  }
  return rows;
}
const rank = (e: BackupEntry): number => (e.where === 'drive' ? 2 : e.part ? 1 : 0);

/** For the terminal and for reading: counts first, then what was left alone and why. */
export function renderFixReport(r: FixReport): string {
  const out = [r.apply ? 'fix-times' : 'fix-times — dry run, nothing written', `started ${r.at}${r.finished ? '' : r.stopped ? ` — stopped: ${r.stopped}` : ' — still running'}`];
  for (const where of ['local', 'drive'] as const) {
    const rows = r.rows.filter((x) => x.where === where), n = (o: FixOutcome): number => rows.filter((x) => x.outcome === o).length;
    const why = new Map<string, number>();
    for (const x of rows) if (x.outcome !== 'fix' && x.outcome !== 'fixed') why.set(`${x.outcome}: ${x.why ?? '?'}`, (why.get(`${x.outcome}: ${x.why ?? '?'}`) ?? 0) + 1);
    out.push(`${where === 'local' ? 'this Mac' : 'Drive'}: ${rows.length} transcripts, ${r.apply ? `${n('fixed')} fixed, ${n('fix')} still to fix` : `${n('fix')} to fix`}`,
      ...[...why].sort((a, b) => b[1] - a[1]).map(([k, c]) => `  ${c} × ${k}`));
  }
  return out.join('\n') + '\n';
}
