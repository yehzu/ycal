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
import fs from 'node:fs';
import path from 'node:path';
import { type PacketTimes, type TimeMap, type TimesRecord, type Verdict, judgeTranscript, onDecodedClock, timeMap, withoutStamps } from '@shared/transcriptTimes';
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
    settle(eventId: string, accountId: string): Promise<void>;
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
  accountId?: string;
  outcome: FixOutcome;
  why?: string;
  lines?: number;
  lastShiftSec?: number;
  maxShiftSec?: number;
}
export interface FixReport { apply: boolean; at: string; finished: boolean; stopped?: string; rows: FixRow[] }

interface BackupEntry {
  v: 1; at: string; eventId: string | null; stem: string | null; where: 'local' | 'drive'; accountId?: string;
  file: string; before: string; after: string; mtimeMs?: number;
}

const read = (f: string): string | null => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };
/** `<stamp>__<title>__<event id>`: the ids that can be. With three underscores the third is the title's last character or the id's first; Drive knows which. */
const idsOf = (stem: string): string[] => { const i = stem.lastIndexOf('__'); return i < 0 ? [] : [stem.slice(i + 2), ...(stem[i - 1] === '_' ? [stem.slice(i + 1)] : [])]; };
/** The backups of both are in one folder. */
const folderOf = (id: string): string => safe(id).replace(/^_+(?=.)/, '');
const safe = (s: string): string => s.replace(/[^A-Za-z0-9._@-]+/g, '-').slice(0, 200) || 'unknown';
const PROBES = 4;

function writeWhole(file: string, text: string): void {
  fs.writeFileSync(`${file}.tmp`, text);
  fs.renameSync(`${file}.tmp`, file);
}

/** Keep `text` as it is now, and read it back: without a copy nothing is written. */
function backUp(deps: FixTimesDeps, e: Omit<BackupEntry, 'v' | 'at' | 'file' | 'before'>, text: string): void {
  const dir = path.join(deps.backupDir, folderOf(e.eventId ?? e.stem ?? 'unknown'));
  fs.mkdirSync(dir, { recursive: true });
  const at = deps.now().toISOString(), before = textHash(text);
  const file = `${at.replace(/[:.]/g, '-')}.${e.where}${e.accountId ? `.${safe(e.accountId)}` : ''}.${before.slice(0, 12)}.txt`;
  fs.writeFileSync(path.join(dir, file), text);
  if (read(path.join(dir, file)) !== text) throw new Error('the backup does not read back');
  const entry: BackupEntry = { v: 1, at, ...e, file, before };
  writeWhole(path.join(dir, file.replace(/\.txt$/, '.json')), JSON.stringify(entry, null, 2));
}

async function each<T>(items: T[], limit: number, fn: (x: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { while (next < items.length) await fn(items[next++]); }));
}

interface Take { stem: string; base: string; audioFile: string; eventId: string | null; ids: string[]; row?: FixRow; bytes: number; map: TimeMap | null; text: string; decoded: string; record: TimesRecord | null; verdict: Verdict | { kind: 'skip' | 'fine'; why: string } }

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

  const busy = (t: Take): boolean => [...t.ids, null].some((id) => deps.busy(t.audioFile, id));

  // 1. This Mac's recordings.
  const takes: Take[] = [];
  const stems = fs.existsSync(deps.recordingsDir) ? fs.readdirSync(deps.recordingsDir).filter((n) => n.endsWith('.m4a')).map((n) => n.slice(0, -4)).sort() : [];
  await each(stems.filter((s) => !only || only.has(s) || idsOf(s).some((x) => only.has(x))), PROBES, async (stem) => {
    const base = path.join(deps.recordingsDir, stem), audioFile = `${base}.m4a`, body = fs.existsSync(`${base}.transcript.txt`) ? fs.readFileSync(`${base}.transcript.txt`) : null;
    if (!body || report.stopped) return;
    const text = body.toString('utf8'), record = readTimesRecord(base), p = await deps.probe(audioFile), map = p && timeMap(p);
    const has = (x: string): boolean => fs.existsSync(`${base}.${x}`);
    const verdict: Take['verdict'] = has('merge.json') || has('segment-transcript.txt') ? { kind: 'skip', why: 'merged' }
      : has('merged-into.json') ? { kind: 'skip', why: 'part-of-a-merge' }
        : !Buffer.from(text).equals(body) ? { kind: 'skip', why: 'not-utf8' }
          : !map ? { kind: 'skip', why: 'unreadable-audio' }
            : judgeTranscript(text, map, { record, at, gapCut: has('gaps.json') });
    takes.push({ stem, base, audioFile, eventId: idsOf(stem).find((x) => only?.has(x)) ?? idsOf(stem)[0] ?? null, ids: idsOf(stem), bytes: fs.statSync(audioFile).size, map, text, decoded: onDecodedClock(text, record), record, verdict });
  });
  takes.sort((a, b) => a.stem.localeCompare(b.stem));
  for (const t of takes) {
    const row = t.row = add({ eventId: t.eventId, stem: t.stem, where: 'local', ...asRow(t.verdict) });
    if (t.verdict.kind !== 'fix' || !mayWrite()) continue;
    const file = `${t.base}.transcript.txt`;
    try {
      if (busy(t)) { Object.assign(row, { outcome: 'skip', why: 'busy' }); t.verdict = { kind: 'skip', why: 'busy' }; continue; }
      const st = fs.statSync(file);
      if (read(file) !== t.text) throw new Error('the transcript changed meanwhile');
      backUp(deps, { eventId: t.eventId, stem: t.stem, where: 'local', after: textHash(t.verdict.text), mtimeMs: st.mtimeMs }, t.text);
      // The record first: cut short here, the stamps are not the ones it calls real, and the next run starts over.
      writeWhole(timesPath(t.base), JSON.stringify(t.verdict.record));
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
  const ids = only && new Set([...only, ...takes.flatMap((t) => t.ids)]);
  const archived = await deps.drive.transcripts(ids ?? undefined);
  for (const a of archived) {
    const row = add({ eventId: a.eventId, stem: null, where: 'drive', accountId: a.accountId, outcome: 'skip' });
    if ('error' in a) { Object.assign(row, { outcome: 'failed', why: a.error }); continue; }
    try {
      const mine = takes.filter((t) => t.ids.includes(a.eventId));
      // Its text without the stamps, too: fixed here in an earlier run that did not get as far as Drive.
      const take = mine.find((t) => t.text === a.text || t.decoded === a.text) ?? mine.find((t) => a.takeBytes !== null && t.bytes === a.takeBytes && t.map);
      const own = !!take && (take.text === a.text || take.decoded === a.text);
      row.stem = take?.stem ?? null;
      if (own && take!.row) take!.row.eventId = a.eventId;
      let v: Take['verdict'];
      if (a.hidden) v = { kind: 'skip', why: 'part-of-a-merge' };
      // This Mac's own part has a marker beside it (`merged-into`); any other could be one.
      else if (a.hidden === null && !own) v = { kind: 'skip', why: 'merges-unknown' };
      else if (!a.exact) v = { kind: 'skip', why: 'not-utf8' };
      else if (a.marked && a.settled) v = { kind: 'fine', why: 'done' };
      else if (a.marked) {
        // Moved, but the run was cut short before its last write.
        Object.assign(row, { outcome: 'fix', why: 'metadata-only' });
        if (mine.some(busy)) Object.assign(row, { outcome: 'skip', why: 'busy' });
        else if (mayWrite()) { await deps.drive.settle(a.eventId, a.accountId); row.outcome = 'fixed'; }
        continue;
      }
      else if (a.imported) v = { kind: 'fine', why: 'not-recorded-by-ycal' };
      else if (own && take!.verdict.kind === 'skip') v = take!.verdict;
      // The very text this Mac's record is about: moved already, though the metadata lacks the word of it.
      else if (take?.record && a.text === take.text && take.text !== take.decoded) v = { kind: 'fine', why: 'done' };
      // Whose times these are, only the metadata can say, and it is not there or not of this text.
      else if (!own && !a.settled) v = { kind: 'skip', why: 'upload-cut-short-or-under-way' };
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
      backUp(deps, { eventId: a.eventId, stem: take?.stem ?? null, where: 'drive', accountId: a.accountId, after: textHash(v.text) }, a.text);
      if (take) deps.willSend(take.audioFile, v.text);
      await deps.drive.replace(a.eventId, a.accountId, textHash(a.text), v.text, { real: true, own });
      row.outcome = 'fixed';
      deps.log(`fix-times(${a.eventId}) Drive: ${row.lines} lines, the last one +${row.lastShiftSec} s`);
    } catch (e) { Object.assign(row, { outcome: 'failed', why: e instanceof Error ? e.message : String(e) }); }
  }
  report.finished = !report.stopped;
  return report;
}

/** Put one event's transcripts back as they were before they were fixed: here, and on Drive. Only over the text the fix wrote. */
export async function restoreTimes(deps: FixTimesDeps, eventId: string): Promise<FixRow[]> {
  const dir = path.join(deps.backupDir, folderOf(eventId));
  const rows: FixRow[] = [];
  const entries = (fs.existsSync(dir) ? fs.readdirSync(dir) : []).filter((n) => n.endsWith('.json')).sort().reverse().flatMap((n) => {
    try { const e = JSON.parse(read(path.join(dir, n)) ?? '') as BackupEntry; if (e.v === 1) return [e]; } catch { /* said below */ }
    rows.push({ eventId, stem: null, where: n.includes('.drive.') ? 'drive' : 'local', outcome: 'failed', why: `a backup entry can't be read: ${n}` });
    return [];
  });
  if (entries.length === 0) throw new Error(`no backup for "${eventId}" on this Mac (${deps.backupDir})`);
  if (deps.recordingNow()) throw new Error('a recording is running: try again afterwards');
  let archived: Archived[] | null = null;
  const seen = new Set<string>();
  for (const e of entries) {
    const place = `${e.where}|${e.accountId ? `${e.accountId}|${e.eventId}` : e.stem}`;
    if (seen.has(place)) continue;          // the newest backup of each copy
    seen.add(place);
    const row: FixRow = { eventId: e.eventId, stem: e.stem, where: e.where, accountId: e.accountId, outcome: 'fixed' };
    rows.push(row);
    try {
      const text = read(path.join(dir, e.file));
      if (text === null || textHash(text) !== e.before) throw new Error('the backup is damaged');
      const judge = (now: string | null): boolean => {
        if (now === null) throw new Error('the transcript is gone');
        if (now === text) { Object.assign(row, { outcome: 'fine', why: 'already as before' }); return false; }
        if (textHash(now) !== e.after || withoutStamps(now) !== withoutStamps(text)) throw new Error('the transcript was made again since: left as it is');
        return true;
      };
      if (e.where === 'local') {
        const base = path.join(deps.recordingsDir, e.stem!), file = `${base}.transcript.txt`;
        if (deps.busy(`${base}.m4a`, e.eventId)) throw new Error('that recording is being processed');
        if (!judge(read(file))) continue;
        writeWhole(file, text);
        if (e.mtimeMs) fs.utimesSync(file, Date.now() / 1000, e.mtimeMs / 1000);
        fs.rmSync(timesPath(base), { force: true });
      } else {
        archived ??= await deps.drive.transcripts(new Set([e.eventId!]));
        const now = archived.find((a) => a.accountId === e.accountId && (a.eventId === e.eventId || a.eventId === null));
        if (now && 'error' in now) throw new Error(now.error);
        if (!judge(now?.text ?? null)) continue;
        await deps.drive.replace(e.eventId!, e.accountId!, e.after, text, { real: false, own: true });
      }
      deps.log(`fix-times(${e.eventId}) put back as before: ${e.where}`);
    } catch (err) { Object.assign(row, { outcome: 'failed', why: err instanceof Error ? err.message : String(err) }); }
  }
  return rows;
}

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
