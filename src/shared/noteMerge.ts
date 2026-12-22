// A merge seen from the user's other Macs. The recordings, and everything an
// unmerge needs, are only on the Mac that made it; the others read Drive's
// list and would show the merged note AND every recording in it.
//
// A small file says more, in the appdata of the one account that has (or is
// about to get) the merged note:
//   note-merge.<eventId>.<deviceId>.json   this device merged these (MergeMark)
// It is read in the same listing as the archives, so a recording is never
// hidden by a merge whose note that listing does not have. A yCal without
// this module ignores the name. Pure rules only: Drive is mergeSync.ts.
//
// A note on Drive is named by Drive's time for its transcript. Any upload over
// it, by whichever Mac, changes that time, so what a mark says about a note
// stops holding by itself the moment it is another one.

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
  /** Nothing of the merged note is still to be made or uploaded, and it is not being unmerged. Until then nothing is hidden. */
  ready: boolean;
  /** The merged note in this account, compared with the one on the Mac that merged. Absent = not there (yet). */
  noteAt?: string;
  /** The recordings' own notes that the merged one replaces, each compared too: an event recorded on another Mac as well can have that Mac's note. */
  hides: Array<{ eventId: string; at: string }>;
  /** Not merged yet: this device is about to (ms). Only holds others off, and not for long. */
  claimedAt?: number;
}

/** A claim nobody followed up (yCal quit) stops counting after this. */
export const MERGE_CLAIM_MS = 30 * 60_000;
export const claimExpired = (m: MergeMark, now: number): boolean => m.claimedAt !== undefined && Math.abs(now - m.claimedAt) > MERGE_CLAIM_MS;
/** A merge whose note does not arrive (that Mac is off) holds the others' uploads off no longer than this. Once some of it is there, that does (otherMacsMerge). */
export const MERGE_PENDING_MS = 24 * 60 * 60_000;

const MARK = 'note-merge.';
const safe = (s: string): string => s.replace(/[^A-Za-z0-9._@-]+/g, '-').slice(0, 200) || 'unknown';
const dev = (s: string): string => s.replace(/[^A-Za-z0-9-]+/g, '-');
export const mergeMarkName = (eventId: string, deviceId: string): string => `${MARK}${safe(eventId)}.${dev(deviceId)}.json`;
/** Is this file some Mac's mark for that event? Told from the name alone. */
export const isMarkFor = (n: string, eventId: string): boolean => n.startsWith(`${MARK}${safe(eventId)}.`) && /^[A-Za-z0-9-]+\.json$/.test(n.slice(MARK.length + safe(eventId).length + 1));
export const isMergeSyncName = (n: string): boolean => n.startsWith(MARK) && n.endsWith('.json');

const str = (x: unknown): x is string => typeof x === 'string' && x !== '';
const time = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/** What a mark says; null = not readable as one, and then it says nothing. */
export function parseMergeMark(text: string): MergeMark | null {
  let b: Record<string, unknown>;
  try { b = JSON.parse(text) as Record<string, unknown>; } catch { return null; }
  if (!b || typeof b !== 'object' || b.v !== 1 || !str(b.eventId) || !str(b.mergeId) || !str(b.deviceId)) return null;
  const who = { v: 1 as const, eventId: b.eventId, mergeId: b.mergeId, deviceId: b.deviceId, hostname: str(b.hostname) ? b.hostname : '' };
  if (!Array.isArray(b.hides)) return null;
  const hides = (b.hides as Array<Record<string, unknown> | null>).filter((h) => !!h && str(h.eventId) && str(h.at))
    .map((h) => ({ eventId: h!.eventId as string, at: h!.at as string }));
  return { ...who, ready: b.ready === true, ...(str(b.noteAt) ? { noteAt: b.noteAt } : {}), hides, ...(time(b.claimedAt) ? { claimedAt: b.claimedAt } : {}) };
}

/** A mark as one account lists it. `there` = the note it names is the one that account has now. */
export interface ListedMark { mark: MergeMark; createdAt: number; writtenAt: number; there: boolean }

/**
 * Does it hold another Mac's upload off? While its note is there (or the merge
 * is being made, or its note still on the way, for a while). A mark left behind
 * by a note that was replaced or deleted holds nobody off.
 */
export function markHolds(m: ListedMark, now: number): boolean {
  if (m.mark.claimedAt !== undefined) return !claimExpired(m.mark, now);
  return m.there || (!m.mark.ready && Math.abs(now - m.writtenAt) < MERGE_PENDING_MS);
}

/**
 * Two Macs merging their own recordings into one event: is another one's
 * before this Mac's? `marks` = those for that event in the account the note
 * goes to. The one whose note is there already has the place, this Mac's
 * included; else the mark Drive created first, by device on a tie; this Mac without a mark (merged offline, or by
 * itself) or with a mark that no longer holds comes last. Null = this Mac's turn.
 */
export function mergeRival(marks: readonly ListedMark[], selfDeviceId: string, now: number): MergeMark | null {
  const others = marks.filter((m) => m.mark.deviceId !== selfDeviceId && markHolds(m, now));
  const own = marks.find((m) => m.mark.deviceId === selfDeviceId && markHolds(m, now));
  if (own?.there) return null;
  const first = others.find((m) => m.mark.claimedAt === undefined && m.there)
    ?? others.find((m) => !own || m.createdAt < own.createdAt || (m.createdAt === own.createdAt && m.mark.deviceId < selfDeviceId));
  return first?.mark ?? null;
}

/** An event's note on Drive, as the listing has it. `transcriptAt` null = none, or more than one. */
export interface ListedNote { eventId: string; accountId: string; hasTranscript: boolean; hasSummary: boolean; transcriptAt: string | null }

export interface MergesSeen {
  /** Event ids whose Drive row is left out. */
  hidden: Set<string>;
  /** Merged notes made on another Mac, by event id: only that Mac can take them apart. */
  merged: Map<string, { hostname: string }>;
}

/**
 * What this Mac's list leaves out because another Mac merged it. A recording
 * is hidden only when everything says so: the row shown for the merged event
 * (`listed` is in the list's order: its first) is the very note that was
 * merged, whole; every note there for the recording is one that went into it;
 * this Mac has no recording of it. In doubt it is shown: a row too many is a nuisance, one missing looks like a loss.
 */
export function mergesSeen(
  listed: readonly ListedNote[], marks: ReadonlyArray<{ accountId: string; mark: MergeMark }>, localEventIds: ReadonlySet<string>, selfDeviceId: string | null,
): MergesSeen {
  const rows = new Map<string, ListedNote[]>();
  for (const n of listed) rows.set(n.eventId, [...rows.get(n.eventId) ?? [], n]);
  const out: MergesSeen = { hidden: new Set(), merged: new Map() };
  for (const { accountId, mark: m } of marks) {
    if (m.deviceId === selfDeviceId) continue;   // this Mac's own merges: its own files say
    const shown = rows.get(m.eventId)?.[0];
    if (!shown?.hasTranscript || !shown.hasSummary || localEventIds.has(m.eventId)) continue;
    if (!m.ready || m.claimedAt !== undefined || !m.noteAt || shown.accountId !== accountId || shown.transcriptAt !== m.noteAt) continue;
    out.merged.set(m.eventId, { hostname: m.hostname });
    for (const id of new Set(m.hides.map((h) => h.eventId))) {
      if (id === m.eventId || localEventIds.has(id)) continue;
      const theirs = rows.get(id) ?? [];
      if (theirs.length && theirs.every((n) => m.hides.some((h) => h.eventId === id && h.at === n.transcriptAt))) out.hidden.add(id);
    }
  }
  return out;
}
