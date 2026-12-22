// A merge seen from the user's other Macs. The recordings, and everything an
// unmerge needs, are only on the Mac that made it; the others read Drive's
// list and would show the merged note AND every recording in it.
//
// Two small files in each signed-in account's appdata say more:
//   note-merge.<eventId>.<deviceId>.json    this device merged these (MergeMark)
//   note-unmerge.<eventId>.<deviceId>.json  this device asks for that merge to
//                                           be undone (UnmergeAsk)
// They are read in the same listing as the archives, so a recording is never
// hidden by a merge whose note that listing does not have. A yCal without
// this module ignores both names. Pure rules only: Drive is mergeSync.ts.

/** Which merge: its first recording's file stem and when it was made. A re-merge is another one. */
export function mergeIdOf(primaryKey: string, mergedAt: number): string {
  return `${primaryKey}@${mergedAt}`;
}

export interface MergeMark {
  v: 1;
  /** The event whose note is the merged one. */
  eventId: string;
  mergeId: string;
  deviceId: string;
  hostname: string;
  /** The merged summary is made and on Drive. Until then nothing is hidden. */
  ready: boolean;
  /** The recordings with a Drive note of their own that the merged one replaces. */
  hides: Array<{ eventId: string; startedAt: number }>;
  /** Not merged yet: this device is about to (ms). Only holds others off, and not for long. */
  claimedAt?: number;
}

/** A claim nobody followed up (yCal quit) stops counting after this. */
export const MERGE_CLAIM_MS = 30 * 60_000;
export const claimExpired = (m: MergeMark, now: number): boolean => m.claimedAt !== undefined && Math.abs(now - m.claimedAt) > MERGE_CLAIM_MS;

export interface UnmergeAsk {
  v: 1;
  eventId: string;
  mergeId: string;
  deviceId: string;
  hostname: string;
  askedAt: number;
}

const MARK = 'note-merge.', ASK = 'note-unmerge.';
const safe = (s: string): string => s.replace(/[^A-Za-z0-9._@-]+/g, '-').slice(0, 200) || 'unknown';
const name = (prefix: string, eventId: string, deviceId: string): string => `${prefix}${safe(eventId)}.${deviceId.replace(/[^A-Za-z0-9-]+/g, '-')}.json`;
export const mergeMarkName = (eventId: string, deviceId: string): string => name(MARK, eventId, deviceId);
export const unmergeAskName = (eventId: string, deviceId: string): string => name(ASK, eventId, deviceId);
export const isMergeSyncName = (n: string): boolean => (n.startsWith(MARK) || n.startsWith(ASK)) && n.endsWith('.json');

const str = (x: unknown): x is string => typeof x === 'string' && x !== '';
const time = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/** What a file of ours says; null = not readable as one, and then it says nothing. */
export function parseMergeSync(fileName: string, text: string): { mark: MergeMark } | { ask: UnmergeAsk } | null {
  let b: Record<string, unknown>;
  try { b = JSON.parse(text) as Record<string, unknown>; } catch { return null; }
  if (!b || typeof b !== 'object' || b.v !== 1 || !str(b.eventId) || !str(b.mergeId) || !str(b.deviceId)) return null;
  const who = { v: 1 as const, eventId: b.eventId, mergeId: b.mergeId, deviceId: b.deviceId, hostname: str(b.hostname) ? b.hostname : '' };
  if (fileName.startsWith(ASK)) return time(b.askedAt) ? { ask: { ...who, askedAt: b.askedAt } } : null;
  if (!fileName.startsWith(MARK) || !Array.isArray(b.hides)) return null;
  const hides = (b.hides as Array<Record<string, unknown> | null>).filter((h) => !!h && str(h.eventId) && time(h.startedAt))
    .map((h) => ({ eventId: h!.eventId as string, startedAt: h!.startedAt as number }));
  return { mark: { ...who, ready: b.ready === true, hides, ...(time(b.claimedAt) ? { claimedAt: b.claimedAt } : {}) } };
}

/**
 * Two Macs merging their own recordings into one calendar event: which one
 * was there first? Each has put its mark in every account it is signed in to.
 * `accounts` = this Mac's, each with the marks for that event as listed after
 * its own went in. Two Macs share at least one account or never meet; the
 * first shared one by name decides, so both reach the same answer: the mark
 * Drive created first, by device on a tie. Null = this Mac is.
 */
export function mergeRival(
  accounts: ReadonlyArray<{ account: string; marks: ReadonlyArray<{ mark: MergeMark; createdAt: number }> }>, selfDeviceId: string, now: number,
): MergeMark | null {
  const settled = new Set<string>();
  for (const { marks } of [...accounts].sort((a, b) => (a.account < b.account ? -1 : 1))) {
    const own = marks.find((m) => m.mark.deviceId === selfDeviceId);
    if (!own) continue;
    for (const r of marks) {
      if (r === own || settled.has(r.mark.deviceId) || claimExpired(r.mark, now)) continue;
      settled.add(r.mark.deviceId);
      if (r.createdAt < own.createdAt || (r.createdAt === own.createdAt && r.mark.deviceId < selfDeviceId)) return r.mark;
    }
  }
  return null;
}

/** An event's note on Drive, as the listing has it. */
export interface ListedNote { eventId: string; startedAt: number | null; hasTranscript: boolean; hasSummary: boolean }

export interface MergesSeen {
  /** Event ids whose Drive row is left out. */
  hidden: Set<string>;
  /** Merged notes made on another Mac, by event id. `unmerging` = somebody asked. */
  merged: Map<string, { mergeId: string; hostname: string; unmerging: boolean }>;
}

/**
 * What this Mac's list leaves out because another Mac merged it. A recording
 * is hidden only when everything says so: the merged note is in this same
 * listing, whole; the recording is the very one that was merged (id and
 * start, a minute's grace: archives carry the file name's minute); this Mac
 * has no recording of it; nobody asked for the merge to be undone. In doubt
 * it is shown: a row too many is a nuisance, one missing looks like a loss.
 */
export function mergesSeen(
  listed: readonly ListedNote[], marks: readonly MergeMark[], asks: readonly UnmergeAsk[], localEventIds: ReadonlySet<string>, selfDeviceId: string | null,
): MergesSeen {
  const byId = new Map(listed.map((n) => [n.eventId, n]));
  const out: MergesSeen = { hidden: new Set(), merged: new Map() };
  for (const m of marks) {
    if (m.deviceId === selfDeviceId) continue;   // this Mac's own merges: its own files say
    const note = byId.get(m.eventId);
    if (!note?.hasTranscript || !note.hasSummary || !m.ready || localEventIds.has(m.eventId)) continue;
    const unmerging = asks.some((a) => a.eventId === m.eventId && a.mergeId === m.mergeId);
    out.merged.set(m.eventId, { mergeId: m.mergeId, hostname: m.hostname, unmerging });
    if (unmerging) continue;
    for (const h of m.hides) {
      const at = byId.get(h.eventId)?.startedAt;
      if (h.eventId === m.eventId || localEventIds.has(h.eventId) || at == null || Math.abs(at - h.startedAt) >= 60_000) continue;
      out.hidden.add(h.eventId);
    }
  }
  return out;
}
