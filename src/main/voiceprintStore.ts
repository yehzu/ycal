// voiceprintStore — 記住講者的聲音: the library (voiceprints.json) and the
// per-meeting vectors (meeting-voices.json), both cloudStore-routed and
// Drive-synced, both merged per key instead of overwritten. Same three
// parts as notesOverlayStore (CLAUDE.md invariant #11), with the pure merge
// in @shared/voiceprint:
//   1. every key carries a clock; deletes leave a clock with no value; a
//      person / meeting delete leaves a group tombstone, and "clear all" a
//      clear marker — so another Mac's stale copy can never write a cleared
//      value back;
//   2. MAIN is the only stamper (renderer and CLI call functions here);
//   3. an in-memory authoritative copy per file: every read merges disk
//      against it and writes the recovered union back.
//
// Switched off (Settings → Recording → 記住講者的聲音, default off) nothing
// here is computed or written; only an explicit clear / delete writes.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MEETING_VOICES_FILE, OWNER_PERSON_ID, VOICEPRINTS_FILE,
  applyKeyedOps, clearKeyed, compactKeyed, emptyKeyed, keyedSignature, learnOps,
  learnOwnerOps, librarySnapshot, libraryPeople, matchKey, meetingVoicesOf,
  meetingVoicesOps, mergeKeyed, normalizeKeyed, normalizeName, personIdFor,
  pruneMeetingVoicesOps, rejectOps, samplesOf, speakerIdOf, tombstoneGroup, vecKey, isDefaultSpeakerName,
  type KeyedFile, type KeyedOp, type MeetingVoices, type VoicePerson, type VoiceSample, type VoicesSidecar,
} from '@shared/voiceprint';
import { readJsonStrict, writeJson } from './cloudStore';
import { getUiSettings } from './settings';

class KeyedStore {
  private authoritative: KeyedFile | null = null;
  /** `compact`: meeting-voices.json only — see compactKeyed. */
  constructor(readonly filename: string, private readonly compact = false) {}

  /** Whether this Mac holds the file at all. */
  exists(): boolean {
    return readJsonStrict<KeyedFile>(this.filename).status !== 'missing';
  }

  private reconcileDisk(): KeyedFile {
    const res = readJsonStrict<KeyedFile>(this.filename);
    if (res.status === 'corrupt') return this.authoritative ?? emptyKeyed();
    const disk = res.data ? normalizeKeyed(res.data) : emptyKeyed();
    const m = mergeKeyed(this.authoritative ?? disk, disk, Date.now());
    const merged = this.compact ? compactKeyed(m, Date.now()) : m;
    this.authoritative = merged;
    if (res.data && keyedSignature(merged) !== keyedSignature(disk)) writeJson(this.filename, merged);
    return merged;
  }

  get(): KeyedFile { return this.reconcileDisk(); }

  commit(next: KeyedFile): KeyedFile {
    this.authoritative = next;
    writeJson(this.filename, next);
    return next;
  }

  apply(ops: KeyedOp[]): KeyedFile {
    const base = this.reconcileDisk();
    if (ops.length === 0) return base;
    return this.commit(applyKeyedOps(base, ops, Date.now()));
  }

  /** Fold a remote body (Drive pull / iCloud re-read) in; see notesOverlayStore. */
  ingestRemote(body: string): { file: KeyedFile; changed: boolean } {
    // Feature off and nothing of ours here: do not start keeping (or
    // relaying) another Mac's voiceprints.
    if (!isVoiceprintEnabled() && !this.exists()) return { file: emptyKeyed(), changed: false };
    const base = this.reconcileDisk();
    let remote: KeyedFile;
    try {
      const parsed = JSON.parse(body) as unknown;
      if (!parsed || typeof parsed !== 'object') return { file: base, changed: false };
      remote = normalizeKeyed(parsed);
    } catch {
      return { file: base, changed: false };
    }
    const merged = mergeKeyed(base, remote, Date.now());
    const movedLocal = keyedSignature(merged) !== keyedSignature(base);
    if (movedLocal) this.commit(merged); else this.authoritative = merged;
    return { file: merged, changed: movedLocal || keyedSignature(merged) !== keyedSignature(remote) };
  }

  /** Tests / clear: forget the in-memory copy. */
  reset(): void { this.authoritative = null; }
}

const library = new KeyedStore(VOICEPRINTS_FILE);
const meetings = new KeyedStore(MEETING_VOICES_FILE, true);

export { VOICEPRINTS_FILE, MEETING_VOICES_FILE };

/** On only when the setting is on AND diarization is on (it needs [SPKn]). */
export function isVoiceprintEnabled(): boolean {
  const ui = getUiSettings();
  return ui.recorderVoiceprint?.enabled === true && ui.recorderDiarize?.enabled === true;
}

export function ingestRemoteVoiceprints(body: string): { file: KeyedFile; changed: boolean } {
  return library.ingestRemote(body);
}
export function ingestRemoteMeetingVoices(body: string): { file: KeyedFile; changed: boolean } {
  return meetings.ingestRemote(body);
}

/**
 * Write the library snapshot post-meet.sh matches against (temp file; the
 * caller removes it). Null when the feature is off.
 */
export function writeLibrarySnapshot(): string | null {
  if (!isVoiceprintEnabled()) return null;
  const file = path.join(os.tmpdir(), `ycal-voice-library-${process.pid}-${Date.now()}.json`);
  fs.writeFileSync(file, JSON.stringify(librarySnapshot(library.get())), { mode: 0o600 });
  return file;
}

/**
 * After post-meet.sh: move <base>.voices.json into meeting-voices.json
 * (and, for an online meeting, the [Me] vector into the owner print), then
 * delete the sidecar so the vectors live in exactly one place — the one
 * "clear" reaches. Returns what was stored.
 */
export function ingestVoicesSidecar(
  eventId: string, sidecarPath: string, recordedAt: number,
): MeetingVoices | null {
  if (!fs.existsSync(sidecarPath)) return null;
  try {
    if (!isVoiceprintEnabled()) return null;
    const sidecar = JSON.parse(fs.readFileSync(sidecarPath, 'utf-8')) as VoicesSidecar;
    if (!sidecar || typeof sidecar !== 'object') return null;
    const now = Date.now();
    const mv = meetings.get();
    meetings.apply([...meetingVoicesOps(mv, eventId, sidecar, recordedAt || now), ...pruneMeetingVoicesOps(mv, now)]);
    const me = sidecar.speakers?.Me;
    if (me && sidecar.mode !== 'room') {
      library.apply(learnOwnerOps(library.get(), eventId, me, recordedAt || now));
    }
    return meetingVoicesOf(meetings.get(), eventId);
  } finally {
    try { fs.unlinkSync(sidecarPath); } catch { /* already gone */ }
  }
}

/** The stored voices of one meeting, or null (feature off / nothing stored). */
export function voicesForMeeting(eventId: string): MeetingVoices | null {
  if (!isVoiceprintEnabled()) return null;
  return meetingVoicesOf(meetings.get(), eventId);
}

function labelForSpeakerId(mv: MeetingVoices, speakerId: string): string | null {
  for (const label of new Set([...Object.keys(mv.speakers), ...Object.keys(mv.matches)])) {
    if (speakerIdOf(label) === speakerId) return label;
  }
  return null;
}

/**
 * A manual rename in Notes (or 是他): learn this meeting's vector for that
 * speaker as `name`. Only ever called from the renderer's own overlay ops —
 * a name Claude guessed never comes through here.
 */
export function learnFromRename(
  eventId: string, speakerId: string, name: string, ownerName?: string | null,
): boolean {
  if (!isVoiceprintEnabled() || !name.trim()) return false;
  const mv = meetingVoicesOf(meetings.get(), eventId);
  if (!mv) return false;
  const label = labelForSpeakerId(mv, speakerId);
  if (!label || label === 'Me' || label === 'Me?' || !mv.speakers[label]) return false;
  // A room speaker confirmed as the user themself (是他 on an owner match, or
  // a rename to the user's own name) feeds the owner print, not a person.
  const own = normalizeName(name);
  const isOwner = own === 'me' || (!!ownerName && own === normalizeName(ownerName));
  // Placeholder labels ("Speaker 2", "Other speaker") are never learned;
  // "Me" is not a placeholder here — it feeds the owner print.
  if (!isOwner && isDefaultSpeakerName(name)) return false;
  const ops = isOwner
    ? learnOwnerOps(library.get(), eventId, mv.speakers[label], mv.at || Date.now(), label)
    : learnOps(library.get(), name, eventId, label, mv.speakers[label], mv.at || Date.now());
  if (ops.length === 0) return false;
  library.apply(ops);
  return true;
}

/**
 * 不是他: the match shown for this speaker is wrong. Records the negative
 * (that person is never suggested for this voice again), unlearns the
 * vector if it had been learned for them, and drops the match.
 */
export function rejectVoiceMatch(
  eventId: string, speakerId: string, personId?: string | null,
): { ok: boolean; error?: string } {
  const mv = meetingVoicesOf(meetings.get(), eventId);
  if (!mv) return { ok: false, error: 'no voiceprint for this meeting' };
  const label = labelForSpeakerId(mv, speakerId);
  if (!label) return { ok: false, error: 'no voiceprint for this speaker' };
  const pid = personId || mv.matches[label]?.personId;
  if (!pid) return { ok: false, error: 'no voice match to reject' };
  const vec = mv.speakers[label];
  if (vec) library.apply(rejectOps(library.get(), pid, eventId, label, vec, Date.now()));
  if (mv.matches[label]?.personId === pid) meetings.apply([{ key: matchKey(eventId, label), remove: true }]);
  return { ok: true };
}

/** Everyone in the library (Settings / CLI). */
export function listVoicePeople(): Array<{ id: string; name: string; owner: boolean; vectors: number; negatives: number }> {
  return libraryPeople(library.get()).map((p) => ({
    id: p.id, name: p.name, owner: p.owner, vectors: p.vectors.length, negatives: p.negatives.length,
  }));
}

function findPerson(idOrName: string): VoicePerson | undefined {
  const people = libraryPeople(library.get());
  const wanted = normalizeName(idOrName);
  return people.find((x) => x.id === idOrName)
    ?? people.find((x) => normalizeName(x.name) === wanted)
    ?? (wanted === 'me' ? people.find((x) => x.id === OWNER_PERSON_ID) : undefined);
}

/** One person's stored samples; null = nobody by that name. */
export function listVoiceSamples(idOrName: string): VoiceSample[] | null {
  const p = findPerson(idOrName);
  return p ? samplesOf(p) : null;
}

/** Delete ONE sample of a person (an id from listVoiceSamples); the rest of the print stays. Synced like any per-key delete. */
export function deleteVoiceSample(idOrName: string, sampleId: string): { ok: boolean; left?: number; error?: string } {
  const p = findPerson(idOrName);
  if (!p) return { ok: false, error: `no voiceprint for “${idOrName}”` };
  const s = samplesOf(p).find((x) => x.id === sampleId);
  if (!s) return { ok: false, error: `“${idOrName}” has no sample ${sampleId}` };
  library.apply([{ key: vecKey(p.id, s.meetingId, s.speaker), remove: true }]);
  return { ok: true, left: p.vectors.length - 1 };
}

/** Delete one person (by id or name) everywhere, leaving a tombstone. */
export function deleteVoicePerson(idOrName: string): { ok: boolean; id?: string; error?: string } {
  const p = findPerson(idOrName);
  const id = p?.id ?? (idOrName.startsWith('n') && idOrName.length === 17 ? idOrName : personIdFor(idOrName));
  if (!library.exists() || (!p && !library.get().entries[`p:${id}|name`])) {
    return { ok: false, error: `no voiceprint for “${idOrName}”` };
  }
  library.commit(tombstoneGroup(library.get(), `p:${id}`, Date.now()));
  // Matches already shown for that person go too.
  const mv = meetings.get();
  const ops: KeyedOp[] = [];
  for (const [k, e] of Object.entries(mv.entries)) {
    if (e.v !== undefined && k.includes('|match:') && (e.v as { personId?: string }).personId === id) {
      ops.push({ key: k, remove: true });
    }
  }
  meetings.apply(ops);
  return { ok: true, id };
}

/** Clear every voiceprint (library + meeting vectors), as synced markers. */
export function clearAllVoiceprints(): void {
  // No file on this Mac: nothing to clear, and no file is created.
  const now = Date.now();
  if (library.exists()) library.commit(clearKeyed(library.get(), now));
  if (meetings.exists()) meetings.commit(clearKeyed(meetings.get(), now));
}

/**
 * A manual rename removed or replaced: the vector this meeting+speaker
 * taught `previousName` is unlearned (a stamped delete, so it syncs).
 */
export function unlearnRename(
  eventId: string, speakerId: string, previousName: string, ownerName?: string | null,
): boolean {
  if (!isVoiceprintEnabled() || !previousName.trim() || !library.exists()) return false;
  const mv = meetingVoicesOf(meetings.get(), eventId);
  if (!mv) return false;
  const label = labelForSpeakerId(mv, speakerId);
  if (!label) return false;
  const own = normalizeName(previousName);
  const pid = own === 'me' || (!!ownerName && own === normalizeName(ownerName)) ? OWNER_PERSON_ID : personIdFor(previousName);
  const key = vecKey(pid, eventId, label);
  if (library.get().entries[key]?.v === undefined) return false;
  library.apply([{ key, remove: true }]);
  return true;
}

/**
 * Summary-only re-run: post-meet.sh reads the voice block from
 * <base>.voices.json, which the first run's ingest deleted. Rebuild a
 * matches-only copy (no vectors) — manual names first, as fixed — for the
 * script to read; the caller deletes it afterwards. Null when off/none.
 */
export function writeSummaryVoicesFile(
  eventId: string, sidecarPath: string, manualNames: Record<string, string>,
): string | null {
  const mv = voicesForMeeting(eventId);
  if (!mv) return null;
  const matches: Record<string, unknown> = {};
  for (const [label, m] of Object.entries(mv.matches)) if (m.status === 'auto') matches[label] = m;
  for (const label of new Set([...Object.keys(mv.speakers), ...Object.keys(mv.matches)])) {
    const manual = manualNames[speakerIdOf(label)];
    if (manual && label !== 'Me') {
      matches[label] = { personId: personIdFor(manual), name: manual, score: 1, lead: 1, status: 'auto' };
    }
  }
  if (Object.keys(matches).length === 0) return null;
  fs.writeFileSync(sidecarPath, JSON.stringify({ version: 1, mode: mv.mode, speakers: {}, matches }));
  return sidecarPath;
}

/** Test hook: drop in-memory copies. */
export function _resetVoiceprintStoreForTests(): void { library.reset(); meetings.reset(); }
