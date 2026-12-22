// Merges and unmerges between the user's Macs, over Drive (@shared/noteMerge
// has the files and the rules). Electron-free: Drive and the recorder come in
// as ports, so tests/merge-sync runs it for several Macs on one Drive.
import {
  type ListedMark, type MergeMark, type UnmergeAsk, claimExpired, isMarkFor, isMergeSyncName, markHolds, mergeMarkName, mergeRival, parseMergeSync, unmergeAskName,
} from '@shared/noteMerge';
import type { LocalMerge } from './recordingMerge';
import { textHash } from './textHash';

export interface SyncFile { id: string; name: string; modifiedTime?: string; createdTime?: string }
export interface SyncDrive {
  accountIds(): string[];
  /** Throws when the account can't be asked. */
  list(accountId: string): Promise<SyncFile[]>;
  read(accountId: string, fileId: string): Promise<string>;
  put(accountId: string, name: string, body: string): Promise<void>;
  remove(accountId: string, fileId: string): Promise<void>;
}

export interface MergeFiles {
  marks: Array<{ file: SyncFile; mark: MergeMark }>;
  asks: Array<{ file: SyncFile; ask: UnmergeAsk }>;
  /** A request that could not be read: what it says is not known, not "nothing". */
  unreadAsk: boolean;
  /** Marks that could not be read, by file name: another Mac's merge may be behind one. */
  unreadMarks: string[];
}

/** The merge files in one account's listing. */
export async function readMergeFiles(files: readonly SyncFile[], read: (fileId: string) => Promise<string>): Promise<MergeFiles> {
  const out: MergeFiles = { marks: [], asks: [], unreadAsk: false, unreadMarks: [] };
  for (const file of files) {
    if (!isMergeSyncName(file.name)) continue;
    let text: string;
    try { text = await read(file.id); } catch { if (file.name.startsWith('note-unmerge.')) out.unreadAsk = true; else out.unreadMarks.push(file.name); continue; }
    const x = parseMergeSync(file.name, text);
    if (x && 'mark' in x) out.marks.push({ file, mark: x.mark });
    else if (x) out.asks.push({ file, ask: x.ask });
  }
  return out;
}

/** Every mark for one event in one account's listing, or an error: one that can't be read may be the merge asked about. */
async function marksFor(eventId: string, transcriptName: string, listed: readonly SyncFile[], read: (fileId: string) => Promise<string>): Promise<ListedMark[]> {
  const { marks, unreadMarks } = await readMergeFiles(listed.filter((f) => isMarkFor(f.name, eventId)), read);
  if (unreadMarks.length) throw new Error('a mark of a merge there could not be read');
  const at = (x?: string): number => Date.parse(x ?? '') || 0;
  return marks.filter((x) => x.mark.eventId === eventId).map(({ mark, file }) => ({
    mark, createdAt: at(file.createdTime), writtenAt: at(file.modifiedTime ?? file.createdTime),
    there: !!mark.noteAt && listed.some((f) => f.name === transcriptName && f.modifiedTime === mark.noteAt),
  }));
}

export interface SyncDeps {
  drive: SyncDrive;
  deviceId: string;
  hostname: string;
  now(): number;
  merges(): LocalMerge[];
  /** The archive's file name for an event's transcript. */
  transcriptName(eventId: string): string;
  /** Undo this merge here, keeping a copy of edits made on the merged note. false = not now (busy, Drive away). */
  unmerge(eventId: string): Promise<boolean>;
  log(line: string): void;
}

export interface SyncReport { unreachable: number; written: number; removed: number; unmerged: string[]; waiting: string[] }

type Listed = { accountId: string; listed: SyncFile[]; files: MergeFiles };

// What a transcript on Drive is, by file and Drive's time for it: read once.
const hashes = new Map<string, string>();
async function hashOn(drive: SyncDrive, accountId: string, f: SyncFile): Promise<string> {
  const key = `${accountId}/${f.id}@${f.modifiedTime}`;
  const hash = hashes.get(key) ?? textHash(await drive.read(accountId, f.id));
  if (hashes.size > 2_000) hashes.clear();
  hashes.set(key, hash);
  return hash;
}

/**
 * What this Mac owes the others: a mark in the account that has (or is about
 * to get) a merged note, none anywhere else, and the merges another Mac asked
 * to undo, undone. Compares what is there with the files here each time, so a
 * merge of an earlier version, or a quit half-way, is made good by the next
 * run. Touches only this device's marks, and requests made to it.
 */
export async function syncMerges(deps: SyncDeps): Promise<SyncReport> {
  const { drive, deviceId } = deps;
  const report: SyncReport = { unreachable: 0, written: 0, removed: 0, unmerged: [], waiting: [] };
  const seen: Listed[] = [];
  for (const accountId of drive.accountIds()) {
    try {
      const listed = await drive.list(accountId);
      seen.push({ accountId, listed, files: await readMergeFiles(listed, (id) => drive.read(accountId, id)) });
    } catch { report.unreachable++; }
  }
  const asked = seen.flatMap((s) => s.files.asks.map((a) => a.ask)).filter((a) => a.to === deviceId);
  for (const m of deps.merges()) {
    const by = asked.find((a) => a.eventId === m.eventId && a.mergeId === m.mergeId);
    if (!by) continue;
    const ok = await deps.unmerge(m.eventId).catch((e) => { deps.log(`merge sync: unmerge of ${m.eventId} failed: ${e instanceof Error ? e.message : String(e)}`); return false; });
    (ok ? report.unmerged : report.waiting).push(m.eventId);
    deps.log(`merge sync: ${by.hostname || by.deviceId} asked to unmerge ${m.eventId} — ${ok ? 'done' : 'not now, tried again later'}`);
  }
  const merges = deps.merges();   // after the unmerges
  for (const s of seen) {
    const { accountId, files } = s;
    try {
      const mine = files.marks.filter((x) => x.mark.deviceId === deviceId);
      const wanted: MergeMark[] = [], asIs = new Set<string>();
      for (const m of merges) {
        const old = mine.find((x) => x.mark.eventId === m.eventId)?.mark;
        const sent = m.accountId === accountId;
        let noteAt: string | undefined, listed = 0;
        try {
          for (const f of s.listed.filter((x) => x.name === deps.transcriptName(m.eventId))) {
            listed++;
            if (f.modifiedTime && await hashOn(drive, accountId, f) === m.hash()) noteAt = f.modifiedTime;
          }
        } catch { asIs.add(m.eventId); continue; }   // what a mark says holds only for that very note anyway
        // Drive may list a new file a moment late.
        const onItsWay = m.owes || m.ending || (m.fresh && listed === 0);
        // Another note has its place, or somebody deleted it: this merge is on
        // this Mac only, and a mark would hold the others off for nothing.
        if (!noteAt && !(sent && onItsWay)) continue;
        const ready = !!noteAt && !m.owes && !m.ending;
        wanted.push({
          v: 1, eventId: m.eventId, mergeId: m.mergeId, deviceId, hostname: deps.hostname, ready, ...(noteAt ? { noteAt } : {}),
          hides: ready ? await partsOn(m, old, seen, report.unreachable > 0, deps) : [],
        });
      }
      const stays = (x: MergeMark): boolean => asIs.has(x.eventId) || (x.claimedAt !== undefined && !claimExpired(x, deps.now()));   // …or being merged right now
      const going = mine.filter((x) => !wanted.some((w) => w.eventId === x.mark.eventId) && !stays(x.mark));
      const replaced = mine.filter((x) => wanted.some((w) => w.eventId === x.mark.eventId && w.mergeId !== x.mark.mergeId));
      // A mark without its request hides again: first it stops hiding, then
      // the requests go, then the mark.
      for (const x of [...going, ...replaced]) if (x.mark.ready) await drive.put(accountId, x.file.name, JSON.stringify({ ...x.mark, ready: false }));
      for (const { ask, file } of files.asks) if (ask.to === deviceId && !merges.some((m) => m.eventId === ask.eventId && m.mergeId === ask.mergeId)) await drive.remove(accountId, file.id);
      for (const x of going) { await drive.remove(accountId, x.file.id); report.removed++; }
      for (const w of wanted) {
        const own = mergeMarkName(w.eventId, deviceId), there = mine.find((x) => x.mark.eventId === w.eventId);
        if (files.unreadMarks.includes(own)) throw new Error(`${own} could not be read`);
        if (there && JSON.stringify(there.mark) === JSON.stringify(w)) continue;
        // A claim that ran out lost its place in line: another Mac may have gone ahead. (Written over, it would keep it.)
        if (there && claimExpired(there.mark, deps.now())) await drive.remove(accountId, there.file.id);
        await drive.put(accountId, own, JSON.stringify(w));
        report.written++;
      }
    } catch (e) {
      report.unreachable++;
      deps.log(`merge sync: ${accountId}: ${e instanceof Error ? e.message : String(e)} — tried again later`);
    }
  }
  return report;
}

/** The notes on Drive, in any account, that are this merge's own recordings'. Not the ones another Mac made for the same event. */
async function partsOn(m: LocalMerge, old: MergeMark | undefined, seen: readonly Listed[], someAway: boolean, deps: SyncDeps): Promise<MergeMark['hides']> {
  const out: MergeMark['hides'] = [];
  const add = (h: MergeMark['hides'][number]): void => { if (!out.some((x) => x.eventId === h.eventId && x.at === h.at)) out.push(h); };
  for (const part of m.parts) {
    const own = part.hashes();
    for (const { accountId, listed } of seen) {
      for (const f of listed.filter((x) => x.name === deps.transcriptName(part.eventId))) {
        try { if (f.modifiedTime && own.includes(await hashOn(deps.drive, accountId, f))) add({ eventId: part.eventId, at: f.modifiedTime }); } catch { /* shown until it can be read */ }
      }
    }
    // An account that can't be asked now: what was found there still names that very note.
    if (someAway && old?.mergeId === m.mergeId) for (const h of old.hides) if (h.eventId === part.eventId) add(h);
  }
  return out;
}

type OneDrive = { drive: SyncDrive; deviceId: string | null; now: () => number; transcriptName(eventId: string): string };

export interface MergeClaim { ok: boolean; refused?: string; /** Nothing was merged after all. */ release(): Promise<void> }

/**
 * Before this Mac merges into a calendar event: say so in the account its note
 * goes to, then look whether another Mac was first. The mark is the merge's
 * own, filled in once it is made (syncMerges), so it keeps its place in line.
 * Refused when the account can't be asked.
 */
export async function claimMerge(eventId: string, accountId: string, deps: OneDrive & { deviceId: string; hostname: string; wait: (ms: number) => Promise<void> }): Promise<MergeClaim> {
  const { drive, deviceId } = deps;
  const file = mergeMarkName(eventId, deviceId);
  const marks = async (): Promise<ListedMark[]> => marksFor(eventId, deps.transcriptName(eventId), await drive.list(accountId), (id) => drive.read(accountId, id));
  const clear = async (): Promise<void> => { for (const f of await drive.list(accountId)) if (f.name === file) await drive.remove(accountId, f.id); };
  let placed = false;
  const release = async (): Promise<void> => { if (placed) await clear().catch(() => { /* it expires */ }); };
  try {
    // Merged here before: it keeps its place. An old claim does not: another
    // Mac may have gone ahead when it ran out.
    if (!(await marks()).some((x) => x.mark.deviceId === deviceId && x.mark.claimedAt === undefined)) {
      await clear();
      placed = true;
      await drive.put(accountId, file, JSON.stringify({ v: 1, eventId, mergeId: 'claim', deviceId, hostname: deps.hostname, ready: false, hides: [], claimedAt: deps.now() } satisfies MergeMark));
    }
    // Drive may list a new file a moment late; while ours is missing, another's can be too.
    let now = await marks();
    for (let tries = 0; !now.some((x) => x.mark.deviceId === deviceId); tries++) {
      if (tries >= 4) throw new Error('what was just written there is not listed yet');
      await deps.wait(1_000);
      now = await marks();
    }
    const rival = mergeRival(now, deviceId, deps.now());
    if (!rival) return { ok: true, release };
    await release();
    return { ok: false, refused: `${rival.hostname || 'another Mac'} ${rival.claimedAt === undefined ? 'has already merged its recordings' : 'is merging its recordings'} into this event — unmerge that note first, or merge there`, release };
  } catch (e) {
    await release();
    return { ok: false, refused: `Drive could not be checked for a merge on another Mac (${e instanceof Error ? e.message : String(e)}) — try again when online`, release };
  }
}

/**
 * Drive keeps one note per event and account. Asked before this Mac uploads
 * its own to that account: has another Mac's merge the place (or is about to)?
 * Then a recording here waits until it is undone. `merged` = what goes up is a
 * merge made here: it waits only for one that was first. Throws when the
 * account can't be asked: the upload could not go there either.
 */
export async function otherMacsMerge(eventId: string, accountId: string, merged: boolean, deps: OneDrive): Promise<MergeMark | null> {
  const marks = await marksFor(eventId, deps.transcriptName(eventId), await deps.drive.list(accountId), (id) => deps.drive.read(accountId, id));
  if (merged) return mergeRival(marks, deps.deviceId ?? '', deps.now());
  return marks.find((m) => m.mark.deviceId !== deps.deviceId && markHolds(m, deps.now()))?.mark ?? null;
}

/**
 * Ask the Mac that made a merge to undo it: a request beside its mark. The
 * merge meant is `mergeId`, as this Mac's list showed it, or without one the
 * latest whose note is on Drive now. Refused when no mark is found, or it
 * can't be told because Drive can't be asked.
 */
export async function askToUnmerge(eventId: string, mergeId: string | undefined, deps: OneDrive & { deviceId: string; hostname: string }): Promise<{ ok: boolean; on: string; error?: string }> {
  let error = '';
  const found: Array<{ accountId: string; mark: MergeMark }> = [];
  for (const accountId of deps.drive.accountIds()) {
    try {
      for (const { mark, there } of await marksFor(eventId, deps.transcriptName(eventId), await deps.drive.list(accountId), (id) => deps.drive.read(accountId, id))) {
        if (mark.deviceId !== deps.deviceId && mark.claimedAt === undefined && (mergeId ? mark.mergeId === mergeId : there)) found.push({ accountId, mark });
      }
    } catch (e) { error = e instanceof Error ? e.message : String(e); }
  }
  const { accountId, mark } = found.sort((a, b) => (b.mark.noteAt ?? '').localeCompare(a.mark.noteAt ?? ''))[0] ?? {};
  if (!accountId || !mark) return { ok: false, on: '', error: error ? `Google Drive could not be reached (${error})` : 'no other Mac says it merged this note' };
  const ask: UnmergeAsk = { v: 1, eventId, mergeId: mark.mergeId, to: mark.deviceId, deviceId: deps.deviceId, hostname: deps.hostname, askedAt: deps.now() };
  try { await deps.drive.put(accountId, unmergeAskName(eventId, mark.deviceId, deps.deviceId), JSON.stringify(ask)); }
  catch (e) { return { ok: false, on: mark.hostname, error: `Google Drive could not be reached (${e instanceof Error ? e.message : String(e)})` }; }
  return { ok: true, on: mark.hostname };
}
