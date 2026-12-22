// Merges and unmerges between the user's Macs, over Drive (@shared/noteMerge
// has the files and the rules). Electron-free: Drive and the recorder come in
// as ports, so tests/merge-sync runs it for several Macs on one Drive.
import { type MergeMark, type UnmergeAsk, claimExpired, isMergeSyncName, mergeMarkName, mergeRival, parseMergeSync, unmergeAskName } from '@shared/noteMerge';
import type { LocalMerge } from './recordingMerge';

export interface SyncFile { id: string; name: string; modifiedTime?: string; createdTime?: string }
export interface SyncDrive {
  accountIds(): string[];
  /** The same on every Mac signed in to it. */
  accountName(accountId: string): string;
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
}

/** The merge files in one account's listing. */
export async function readMergeFiles(files: readonly SyncFile[], read: (fileId: string) => Promise<string>): Promise<MergeFiles> {
  const out: MergeFiles = { marks: [], asks: [], unreadAsk: false };
  for (const file of files) {
    if (!isMergeSyncName(file.name)) continue;
    let text: string;
    try { text = await read(file.id); } catch { if (file.name.startsWith('note-unmerge.')) out.unreadAsk = true; continue; }
    const x = parseMergeSync(file.name, text);
    if (x && 'mark' in x) out.marks.push({ file, mark: x.mark });
    else if (x) out.asks.push({ file, ask: x.ask });
  }
  return out;
}

export interface SyncDeps {
  drive: SyncDrive;
  deviceId: string;
  hostname: string;
  now(): number;
  merges(): LocalMerge[];
  /** Undo this merge here, keeping a copy of edits made on the merged note. false = not now (busy, Drive away). */
  unmerge(eventId: string): Promise<boolean>;
  log(line: string): void;
}

export interface SyncReport { unreachable: number; written: number; removed: number; unmerged: string[]; waiting: string[] }

/**
 * What this Mac owes the others: a mark in every account for each merge it
 * holds, none for a merge that is gone, and the merges another Mac asked to
 * undo, undone. Compares what is there with the files here each time, so a
 * merge of an earlier version, or a quit half-way, is made good by the next
 * run. Touches only this device's marks, and a request once its merge is gone.
 */
export async function syncMerges(deps: SyncDeps): Promise<SyncReport> {
  const report: SyncReport = { unreachable: 0, written: 0, removed: 0, unmerged: [], waiting: [] };
  const seen: Array<{ accountId: string; files: MergeFiles }> = [];
  for (const accountId of deps.drive.accountIds()) {
    try {
      seen.push({ accountId, files: await readMergeFiles(await deps.drive.list(accountId), (id) => deps.drive.read(accountId, id)) });
    } catch { report.unreachable++; }
  }
  const asked = seen.flatMap((s) => s.files.asks.map((a) => a.ask));
  for (const m of deps.merges()) {
    const by = asked.find((a) => a.eventId === m.eventId && a.mergeId === m.mergeId);
    if (!by) continue;
    const ok = await deps.unmerge(m.eventId).catch((e) => { deps.log(`merge sync: unmerge of ${m.eventId} failed: ${e instanceof Error ? e.message : String(e)}`); return false; });
    (ok ? report.unmerged : report.waiting).push(m.eventId);
    deps.log(`merge sync: ${by.hostname || by.deviceId} asked to unmerge ${m.eventId} — ${ok ? 'done' : 'not now, tried again later'}`);
  }
  const now = deps.merges();   // after the unmerges
  for (const { accountId, files } of seen) {
    try {
      const mine = files.marks.filter((x) => x.mark.deviceId === deps.deviceId);
      const dropAsks = async (old: MergeMark): Promise<void> => {
        for (const a of files.asks) if (a.ask.eventId === old.eventId && a.ask.mergeId === old.mergeId) await deps.drive.remove(accountId, a.file.id);
      };
      for (const m of now) {
        const mark: MergeMark = { v: 1, eventId: m.eventId, mergeId: m.mergeId, deviceId: deps.deviceId, hostname: deps.hostname, ready: m.ready, hides: m.hides };
        const there = mine.find((x) => x.mark.eventId === m.eventId);
        if (there && JSON.stringify(there.mark) === JSON.stringify(mark)) continue;
        if (there && there.mark.mergeId !== mark.mergeId) await dropAsks(there.mark);   // merged again since
        await deps.drive.put(accountId, mergeMarkName(m.eventId, deps.deviceId), JSON.stringify(mark));
        report.written++;
      }
      for (const x of mine) {
        if (now.some((m) => m.eventId === x.mark.eventId)) continue;
        if (x.mark.claimedAt !== undefined && !claimExpired(x.mark, deps.now())) continue;   // being merged right now
        // The mark goes last, a request without one is never looked at again —
        // but a mark without its request hides: first it stops hiding.
        if (x.mark.ready) await deps.drive.put(accountId, x.file.name, JSON.stringify({ ...x.mark, ready: false }));
        await dropAsks(x.mark);
        await deps.drive.remove(accountId, x.file.id);
        report.removed++;
      }
    } catch (e) {
      report.unreachable++;
      deps.log(`merge sync: ${accountId}: ${e instanceof Error ? e.message : String(e)} — tried again later`);
    }
  }
  return report;
}

export interface MergeClaim { ok: boolean; refused?: string; /** Nothing was merged after all. */ release(): Promise<void> }

/**
 * Before this Mac merges into a calendar event: say so on Drive, then look
 * whether another Mac was first. The mark is the merge's own, filled in once
 * it is made (syncMerges), so it keeps its place in line. An account that
 * can't be asked refuses: the other Mac could be in exactly that one.
 */
export async function claimMerge(eventId: string, deps: { drive: SyncDrive; deviceId: string; hostname: string; now: () => number; wait: (ms: number) => Promise<void> }): Promise<MergeClaim> {
  const file = mergeMarkName(eventId, deps.deviceId);
  const placed: string[] = [];
  const release = async (): Promise<void> => {
    for (const a of placed) {
      try { for (const f of await deps.drive.list(a)) if (f.name === file) await deps.drive.remove(a, f.id); } catch { /* it expires */ }
    }
  };
  try {
    const body = JSON.stringify({ v: 1, eventId, mergeId: 'claim', deviceId: deps.deviceId, hostname: deps.hostname, ready: false, hides: [], claimedAt: deps.now() } satisfies MergeMark);
    const accounts = deps.drive.accountIds();
    for (const a of accounts) {
      // Merged here before: it keeps its place. An old claim does not: another
      // Mac may have gone ahead when it ran out.
      const own = await readMergeFiles((await deps.drive.list(a)).filter((f) => f.name === file), (id) => deps.drive.read(a, id));
      if (own.marks.some((x) => x.mark.claimedAt === undefined)) continue;
      for (const f of await deps.drive.list(a)) if (f.name === file) await deps.drive.remove(a, f.id);
      await deps.drive.put(a, file, body);
      placed.push(a);
    }
    const seen = [];
    for (const account of accounts) {
      // Drive may list a new file a moment late; while ours is missing, another's can be too.
      for (let tries = 0; ; tries++) {
        const { marks } = await readMergeFiles(await deps.drive.list(account), (id) => deps.drive.read(account, id));
        const here = marks.filter((x) => x.mark.eventId === eventId).map((x) => ({ mark: x.mark, createdAt: Date.parse(x.file.createdTime ?? '') || 0 }));
        if (here.some((x) => x.mark.deviceId === deps.deviceId)) { seen.push({ account: deps.drive.accountName(account), marks: here }); break; }
        if (tries >= 4) throw new Error('what was just written there is not listed yet');
        await deps.wait(1_000);
      }
    }
    const rival = mergeRival(seen, deps.deviceId, deps.now());
    if (!rival) return { ok: true, release };
    await release();
    return { ok: false, refused: `${rival.hostname || 'another Mac'} ${rival.claimedAt === undefined ? 'has already merged its recordings' : 'is merging its recordings'} into this event — unmerge that note first, or merge there`, release };
  } catch (e) {
    await release();
    return { ok: false, refused: `Drive could not be checked for a merge on another Mac (${e instanceof Error ? e.message : String(e)}) — try again when online`, release };
  }
}

/**
 * Drive keeps one note per event. Asked before this Mac uploads its own: has
 * another Mac merged its recordings into this event (or is about to)? Then
 * the note there is that merge's, and a recording here waits until it is
 * undone. `merged` = what goes up is a merge made here: it waits only for one
 * that was first (both got past claimMerge: Drive listed a mark late), and an
 * account that can't be asked throws. For a recording it does not: in doubt
 * it is uploaded, as always.
 */
export async function otherMacsMerge(eventId: string, merged: boolean, deps: { drive: SyncDrive; deviceId: string | null; now: () => number }): Promise<MergeMark | null> {
  const seen = [];
  for (const account of deps.drive.accountIds()) {
    try {
      const { marks } = await readMergeFiles(await deps.drive.list(account), (id) => deps.drive.read(account, id));
      seen.push({ account: deps.drive.accountName(account), marks: marks.filter((x) => x.mark.eventId === eventId).map((x) => ({ mark: x.mark, createdAt: Date.parse(x.file.createdTime ?? '') || 0 })) });
    } catch (e) { if (merged) throw e; }
  }
  if (merged) return mergeRival(seen, deps.deviceId ?? '', deps.now());
  return seen.flatMap((s) => s.marks.map((x) => x.mark)).find((m) => m.deviceId !== deps.deviceId && !claimExpired(m, deps.now())) ?? null;
}

/**
 * Ask the Mac that made a merge to undo it: a request beside its mark, in
 * every account that has the mark. Refused when no mark is found, or an
 * account can't be asked and none of the others has it.
 */
export async function askToUnmerge(eventId: string, deps: { drive: SyncDrive; deviceId: string; hostname: string; now: () => number }): Promise<{ ok: boolean; on: string; error?: string }> {
  let on = '', error = '', placed = 0;
  for (const accountId of deps.drive.accountIds()) {
    try {
      const { marks } = await readMergeFiles(await deps.drive.list(accountId), (id) => deps.drive.read(accountId, id));
      for (const { mark } of marks.filter((x) => x.mark.eventId === eventId && x.mark.deviceId !== deps.deviceId)) {
        const ask: UnmergeAsk = { v: 1, eventId, mergeId: mark.mergeId, deviceId: deps.deviceId, hostname: deps.hostname, askedAt: deps.now() };
        await deps.drive.put(accountId, unmergeAskName(eventId, deps.deviceId), JSON.stringify(ask));
        on = mark.hostname; placed++;
      }
    } catch (e) { error = e instanceof Error ? e.message : String(e); }
  }
  if (placed > 0) return { ok: true, on };
  return { ok: false, on, error: error ? `Google Drive could not be reached (${error})` : 'no other Mac says it merged this note' };
}
