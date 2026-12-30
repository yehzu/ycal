// yCal — per-event meeting artifact archive on Google Drive.
//
// Each event the recorder finishes gets up to three files uploaded to the
// EVENT-OWNING account's `drive.appdata` bucket (not the global driveSync
// account). That keeps recordings co-located with the calendar they came
// from and gives the user one Drive per Google account — so a phone
// signed in to that same account can read the same files.
//
// File naming (flat in appdata — siblings of settings.json etc., scoped
// by a meet__ prefix so list filters are cheap):
//
//   meet__<eventIdSafe>.audio.m4a
//   meet__<eventIdSafe>.transcript.txt
//   meet__<eventIdSafe>.summary.md
//   meet__<eventIdSafe>.meta.json   ← title, startedAt, endsAt, accountId
//
// eventIdSafe = eventId with `/`, `\`, and control bytes replaced by `-`.
// We need a flat namespace because driveAppData has no concept of
// subfolders inside appdata (well — it does, but file listing by name
// query is faster across a flat space).
//
// Local cache: <userData>/meeting-cache/<eventIdSafe>/{audio.m4a,
// transcript.txt, summary.md, meta.json}. Reads check Drive freshness
// against the cached meta.json; if Drive has nothing new the cached file
// is returned without a re-download.
//
// The two halves of that cache prove freshness DIFFERENTLY, and the
// difference is load-bearing:
//   • artifacts (audio/transcript/summary) — file mtime, which
//     fetchMeetingArtifact() aligns to Drive via utimesSync on download.
//   • meta.json — the `_driveModifiedTime` field inside the body, because
//     uploadMeetingArtifacts() also writes this file and does NOT align
//     its mtime, so mtime here means "when this Mac wrote it".
// See the CACHE_DRIVE_MTIME_KEY block below.
//
// WRITERS of <eventIdSafe>/meta.json — there are two, and the second one
// is easy to miss when debugging a wrong title or date:
//   1. uploadMeetingArtifacts(), at the end of every upload.
//   2. listAllMeetingArchives() pass 2, on every cache miss — i.e. any
//      `ycal recordings` or Notes-view refresh can rewrite this file.
// Because the directory is keyed by event id with no account component,
// (2) is ownership-gated so two accounts holding the same event can't
// flip the body back and forth. See cacheClaimedByOtherAccount.

import { app } from 'electron';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { authClientForAccount } from './auth';
import { getAccount, listAccounts } from './tokenStore';
import { DriveAppDataAPI, type AppDataFile } from './driveAppData';
import { type MergeFiles, readMergeFiles } from './mergeSync';
import { rlog } from './recorderLog';
import { getDeviceId, peekDeviceId } from './device';
import { textHash } from './textHash';
import { isMergedTranscript } from '@shared/noteTranscript';
import { isDiarizationSkipped, parseSpeakerSidecar } from '@shared/diarizationStatus';
import { MEET_IMPORT_ORIGIN } from '@shared/meetImport';

export type ArtifactKind = 'audio' | 'transcript' | 'summary';

const KIND_SUFFIX: Record<ArtifactKind, string> = {
  audio: '.audio.m4a',
  transcript: '.transcript.txt',
  summary: '.summary.md',
};

const META_SUFFIX = '.meta.json';
const GLOSSARY_SUFFIX = '.glossary.json';
// Structured editorial note (summary/decisions/actions/terms) the Notes
// view renders. Travels next to the trio so a second Mac reads the same
// AI note without re-running the pipeline. A sidecar (like glossary) so
// it stays out of the tightly-typed ArtifactKind trio.
const NOTE_SUFFIX = '.note.json';
const PREFIX = 'meet__';
// `meet__<id>.origin.json` — written FIRST by an import's upload, so an
// import interrupted before its meta is never mistaken for a recorded note
// (archiveStateAnywhere). Removed by the next upload of a real recording.
// Not an ArtifactKind: parseName ignores it; deleteMeetingArchive removes it
// with the rest (prefix match).
const ORIGIN_SUFFIX = '.origin.json';

export interface ArchiveMeta {
  eventId: string;
  title: string;
  // ms since epoch
  startedAt: number;
  endsAt?: number;
  // Which account's appdata holds the files.
  accountId: string;
  // ISO timestamp of the last upload run for this event.
  uploadedAt: string;
  // Per-kind sizes (after the upload completes). Lets the CLI report
  // existence without re-listing Drive.
  sizes: Partial<Record<ArtifactKind, number>>;
  // Size of the captured m4a on the recording Mac, recorded even when the
  // audio itself isn't uploaded — the overwrite guard compares takes by it.
  audioBytes?: number;
  // Hostname of the Mac that wrote this meta — the one holding the audio
  // file, so in practice the Mac that recorded the meeting. Answers "which
  // Mac made this take?" when two of them could have. Absent on archives
  // written before it existed.
  hostname?: string;
  // The transcript whose times are the recording's (textHash of it), when they
  // had to be moved there (@shared/transcriptTimes).
  transcriptTimes?: { sha: string };
  // The same Mac by its install id: two can share a name, and one can change
  // it with the network. Absent on archives written before it existed.
  deviceId?: string;
  // Whether speaker separation ran: "ok" | "disabled" | "skipped:<reason>"
  // (see @shared/diarizationStatus). Absent on recordings processed before
  // post-meet.sh reported it.
  diarization?: string;
  // "remote" | "room" | "mono" — which channel layout post-meet.sh found.
  // "room" means the transcript has no [Me]: everyone was on the mic.
  speakerMode?: string;
  // "meet-recording" when the note was made from the Google Meet recording
  // attached to the event (src/main/meetImport.ts) rather than captured by
  // yCal. Absent on every recording yCal captured itself.
  origin?: string;
}

// What post-meet.sh's <base>.speakers.json says about this recording. The
// sidecar is written when the recording is PROCESSED and is the only source:
// nothing here looks at today's settings or venv, so uploading the same
// recording again next month cannot rewrite what happened. No sidecar (a
// recording processed before it existed) → the fields are left out.
// A skip is also written to recorder.log — the script's own stderr only
// reaches that log when the whole run fails.
function speakerStatusFor(
  eventId: string,
  audioFile: string | null | undefined,
): { diarization?: string; speakerMode?: string } {
  if (!audioFile) return {};
  let text: string | null = null;
  try { text = fs.readFileSync(audioFile.replace(/\.m4a$/, '.speakers.json'), 'utf-8'); }
  catch { /* no sidecar — processed by an older script, or not yet */ }
  const sidecar = parseSpeakerSidecar(text);
  const diarization = sidecar?.diarization;
  if (isDiarizationSkipped(diarization)) {
    rlog(`diarization(${eventId}) ${diarization} — speaker separation is enabled but did not run; transcript has no [SPKn] labels`);
  }
  return { diarization, speakerMode: sidecar?.mode };
}

export interface ArchivedRecording {
  eventId: string;
  accountId: string;
  meta: ArchiveMeta | null;
  // Whether each kind is present on Drive RIGHT NOW.
  has: Record<ArtifactKind, boolean>;
  // Modified time (ISO) of the most recent file in the trio, used for
  // ordering "recent recordings" lists.
  modifiedAt: string | null;
  // Drive's time (ISO) for the transcript: which note this is (@shared/noteMerge).
  // null = none, or two files of that name (which one opens can't be told).
  transcriptAt?: string | null;
}

function safeEventId(eventId: string): string {
  return eventId.replace(/[^A-Za-z0-9._@-]+/g, '-').slice(0, 200) || 'unknown';
}

// Recover the true recording start from the m4a filename stamp
// (`<YYYY-MM-DD_HHMM>__…`). record-meet.sh writes this once at capture time
// and never rewrites it, so it's the authoritative start — unlike a
// reprocess, which would otherwise stamp meta.json with "now". Returns ms
// since epoch (local time) or null when the name doesn't carry a stamp.
function startedAtFromAudioFile(audioFile: string | null | undefined): number | null {
  if (!audioFile) return null;
  const base = path.basename(audioFile).replace(/\.m4a$/i, '');
  const stamp = base.split('__')[0];
  const m = stamp.match(/^(\d{4})-(\d{2})-(\d{2})_(\d{2})(\d{2})$/);
  if (!m) return null;
  const [, y, mo, d, h, mi] = m;
  const dt = new Date(+y, +mo - 1, +d, +h, +mi);
  return Number.isNaN(dt.getTime()) ? null : dt.getTime();
}

function nameFor(eventId: string, kind: ArtifactKind): string {
  return `${PREFIX}${safeEventId(eventId)}${KIND_SUFFIX[kind]}`;
}

export const archivedTranscriptName = (eventId: string): string => nameFor(eventId, 'transcript');

function metaNameFor(eventId: string): string {
  return `${PREFIX}${safeEventId(eventId)}${META_SUFFIX}`;
}

function glossaryNameFor(eventId: string): string {
  return `${PREFIX}${safeEventId(eventId)}${GLOSSARY_SUFFIX}`;
}

function originNameFor(eventId: string): string {
  return `${PREFIX}${safeEventId(eventId)}${ORIGIN_SUFFIX}`;
}

function noteNameFor(eventId: string): string {
  return `${PREFIX}${safeEventId(eventId)}${NOTE_SUFFIX}`;
}

// Reverse of nameFor — pull the eventIdSafe back out of a Drive filename.
// Returns null when the name doesn't match the meet__ shape (so list
// callers can ignore unrelated appdata files in the same bucket).
function parseName(name: string): { eventIdSafe: string; kind: ArtifactKind | 'meta' } | null {
  if (!name.startsWith(PREFIX)) return null;
  const body = name.slice(PREFIX.length);
  for (const [kind, suffix] of Object.entries(KIND_SUFFIX) as Array<[ArtifactKind, string]>) {
    if (body.endsWith(suffix)) {
      return { eventIdSafe: body.slice(0, -suffix.length), kind };
    }
  }
  if (body.endsWith(META_SUFFIX)) {
    return { eventIdSafe: body.slice(0, -META_SUFFIX.length), kind: 'meta' };
  }
  return null;
}

function cacheRoot(): string {
  return path.join(app.getPath('userData'), 'meeting-cache');
}

function cacheDir(eventId: string): string {
  return path.join(cacheRoot(), safeEventId(eventId));
}

function cachePath(eventId: string, kind: ArtifactKind): string {
  const file = kind === 'audio'
    ? 'audio.m4a'
    : kind === 'transcript'
      ? 'transcript.txt'
      : 'summary.md';
  return path.join(cacheDir(eventId), file);
}

function cacheMetaPath(eventId: string): string {
  return path.join(cacheDir(eventId), 'meta.json');
}

// Read the locally-cached meta.json for an event without any Drive
// round-trip. Used by the Notes view to resolve title/timing offline
// (the cache is seeded on every upload + fetch). Null when absent/unreadable.
export function readCachedMeta(eventId: string): ArchiveMeta | null {
  try {
    const p = cacheMetaPath(eventId);
    if (!fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, 'utf-8')) as ArchiveMeta;
  } catch {
    return null;
  }
}

// ── Cached-meta freshness ────────────────────────────────────────────────
//
// The cached meta.json doubles as the read-through cache for
// listAllMeetingArchives()'s second pass, which is ~87% of that call's wall
// clock (one `files.get?alt=media` per meeting).
//
// Freshness is decided by a field INSIDE the cached body, never by the
// file's mtime. uploadMeetingArtifacts() writes this same path at upload
// time and does NOT align its mtime to Drive (unlike fetchMeetingArtifact,
// which utimesSync()s the artifact files it downloads) — so an existing
// cached meta.json's mtime is "when this Mac last uploaded", which says
// nothing about the Drive copy. Comparing it would produce confident wrong
// answers in both directions.
//
// What we store instead is the Drive `modifiedTime` the body was
// downloaded from. It costs nothing extra: the appdata listing in pass 1
// already asks for `modifiedTime` (driveAppData.list fields) — it was
// simply being dropped on the floor.
//
// Wire format — a superset of ArchiveMeta; the extra key is local-only and
// is never uploaded to Drive:
//
//   { …ArchiveMeta…, "_driveModifiedTime": "2026-07-31T03:01:38.772Z" }
//
// Bodies written before this key existed simply lack it. Those are a MISS
// (fetched from Drive once, then rewritten in the new shape) — never an
// error, and never deleted. readCachedMeta() above keeps working on both
// shapes because the extra key is additive and no consumer enumerates.
const CACHE_DRIVE_MTIME_KEY = '_driveModifiedTime';

interface StampedCachedMeta {
  // Already stripped of the local-only key — see readStampedCachedMeta.
  meta: ArchiveMeta;
  driveModifiedTime: string | null;
}

// `eventIdSafe` — the already-sanitised id used as the cache directory
// name. safeEventId() is idempotent over its own output, so passing it
// back through cacheMetaPath() lands on the same directory an upload or a
// fetch would have written.
function readStampedCachedMeta(eventIdSafe: string): StampedCachedMeta | null {
  try {
    const p = cacheMetaPath(eventIdSafe);
    if (!fs.existsSync(p)) return null;
    const parsed: unknown = JSON.parse(fs.readFileSync(p, 'utf-8'));
    // A non-object body (null / array / scalar) is a corrupt cache, not a
    // meta. Treat as a miss; the Drive read will overwrite it.
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    // Strip the local-only key here, at the ONE place that produces a typed
    // ArchiveMeta out of a cached body, so what callers hold matches its
    // type — nothing downstream can round-trip our bookkeeping back up to
    // Drive via a `JSON.stringify(meta)` + `upsert`, and nothing has to
    // remember to strip it. Today's callers happen to be safe; the type
    // system would not have caught tomorrow's.
    //
    // This is NOT the only reader of the file. Two others parse the same
    // meta.json and neither strips the key: readCachedMeta() (:174), which
    // hands the raw body back cast as ArchiveMeta, and
    // resolveOriginalStartedAt() (meetRecorder.ts:556-560), which reads
    // startedAt straight out of a JSON.parse. Both are safe today only
    // because they pick individual fields and never re-serialise the body.
    const { [CACHE_DRIVE_MTIME_KEY]: stamp, ...meta } = parsed as Record<string, unknown>;
    return {
      meta: meta as unknown as ArchiveMeta,
      driveModifiedTime: typeof stamp === 'string' && stamp ? stamp : null,
    };
  } catch {
    return null;
  }
}

// ── One cache directory, possibly two accounts ───────────────────────────
//
// cacheDir() keys on eventIdSafe ALONE — there is no account component
// (see :154). When the same event is archived under two signed-in
// accounts, both rows in a listing resolve to the SAME meta.json.
//
// That was harmless while uploadMeetingArtifacts() was the only writer:
// a listing read the file and never moved it. Pass 2 writing it changes
// that, and an unguarded write would flip the body between accounts on
// every single listing. This file is not scratch space — it is what the
// Notes view renders via readCachedMeta() (notesStore.ts:608/:744), and
// what uploadMeetingArtifacts() reads back as `prevMeta` to inherit
// startedAt/endsAt from and then re-uploads to Drive. A flip is therefore
// a path from local cache into Drive data, and it did not exist before.
//
// The rule: whichever account's body is on disk owns the file. The other
// account reads Drive every time and writes nothing. Ownership comes from
// the body's own `accountId` — already part of ArchiveMeta, so no second
// stamp field is needed.
//
// An absent/blank owner means unclaimed (legacy or hand-edited), but
// "unclaimed" is weaker than it sounds, because this guard only gates the
// listing's write-back. A takeover needs the row to MISS: the hit branch
// returns the cached body before it ever reaches the write. So an
// unclaimed body that is stamped AND whose stamp still equals Drive's
// modifiedTime is served to every account as-is and never rewritten;
// takeover happens on the first miss, i.e. an unstamped body, or a stamp
// Drive has since moved past.
//
// And a takeover writes the Drive body verbatim, so the new owner is THAT
// body's own `accountId` — not, by construction, the account whose
// listing performed the write. The two coincide in practice only because
// the row was enumerated out of this account's own appdata, so the
// sidecar it just downloaded is one this account uploaded.
//
// The one exception to all of the above: uploadMeetingArtifacts() writes
// this file without consulting this guard at all, so an upload ALWAYS
// takes ownership. That is deliberate — the account that just uploaded is
// the freshest source of truth for the body, and that write is the only
// mechanism that ever TRANSFERS a claim. It is not the only way a claim
// ends, though: deleteMeetingArchive() (:874) rmSync's the whole cache
// directory unconditionally, claim included — so deleting a meeting held
// by account A leaves the next listing under account B free to miss and
// claim it.
function cacheClaimedByOtherAccount(
  cached: StampedCachedMeta | null,
  accountId: string,
): boolean {
  const owner = cached?.meta?.accountId;
  return typeof owner === 'string' && owner.length > 0 && owner !== accountId;
}

// EQUALITY, not "cached >= remote". We recorded the exact modifiedTime we
// downloaded from, so any change at all — newer, or a rollback that made
// Drive's copy older — has to invalidate. Compare the raw strings first,
// then the parsed instants, so a formatting change in Drive's RFC-3339
// output doesn't cause a permanent false miss.
function sameDriveTime(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  return Number.isFinite(ta) && Number.isFinite(tb) && ta === tb;
}

// The single writer of meta.json. BOTH writers go through here — the
// listing write-back (writeStampedCachedMeta, just below) and
// uploadMeetingArtifacts()'s cache seed — so every write is temp + rename,
// which is atomic within a directory on APFS.
//
// The readers are spread across processes that overlap:
// listAllMeetingArchives() has four entry points (cli.ts:829 and :898,
// index.ts:762, notesStore.ts:768) across the GUI and the CLI, and an
// upload can be running beside any of them. A plain writeFileSync lets a
// reader see a half-serialised body, and the failure is quiet and nasty
// because every reader's catch turns a parse error into "no cache":
//
//   - in a listing the row degrades to "Untitled meeting", so the symptom
//     is a title that vanishes now and then and never reproduces;
//   - in uploadMeetingArtifacts() the torn read nulls `prevMeta`, so
//     startedAt falls through to the caller's value — "now" on a
//     reprocess — and that wrong startedAt is then upserted to Drive. A
//     tear in the local cache escapes into Drive's copy of the meeting.
//
// The temp name carries the pid so two writers don't collide on the temp
// file either. Throws (after removing the temp) so each caller keeps its
// own failure policy.
function writeCacheMetaAtomic(eventIdSafe: string, body: unknown): void {
  const final = cacheMetaPath(eventIdSafe);
  const tmp = `${final}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(cacheDir(eventIdSafe), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(body, null, 2));
    fs.renameSync(tmp, final);
  } catch (e) {
    // Don't leave a temp behind when the rename (or the write) failed.
    try { fs.rmSync(tmp, { force: true }); } catch { /* nothing left to do */ }
    throw e;
  }
}

// Best-effort: a cache we can't write is a slow next run, never a failed
// listing, so this swallows everything.
function writeStampedCachedMeta(
  eventIdSafe: string,
  meta: unknown,
  driveModifiedTime: string,
): void {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return;
  try {
    writeCacheMetaAtomic(eventIdSafe, {
      ...(meta as Record<string, unknown>),
      [CACHE_DRIVE_MTIME_KEY]: driveModifiedTime,
    });
  } catch { /* see above — a failed cache write is never a failed listing */ }
}

async function apiFor(accountId: string): Promise<DriveAppDataAPI> {
  const account = getAccount(accountId);
  if (!account) {
    throw new Error(
      `Account ${accountId} not found — re-add the account in Settings → Accounts.`,
    );
  }
  return new DriveAppDataAPI(authClientForAccount(account));
}

// ── Uploads ──────────────────────────────────────────────────────────────

export interface UploadInput {
  eventId: string;
  title: string;
  accountId: string;
  startedAt: number;
  endsAt?: number;
  audioFile?: string | null;
  transcriptFile?: string | null;
  summaryFile?: string | null;
  // When false, audio is skipped even if audioFile is provided.
  uploadAudio: boolean;
  // Bypass the overwrite guard: the user explicitly reprocessed this file.
  force?: boolean;
  // This Mac has a bigger recording of the event, the one whose note Notes
  // shows: a different take for certain, so the guard makes no allowance.
  outranked?: boolean;
  // The user asked for this file at this time (ISO) and the upload failed:
  // as `force`, unless the archive was written again since.
  asked?: string;
  // The note of recordings merged on this Mac: it never replaces another Mac's
  // note, unless the user asked for this note itself (`force` / `asked`)...
  merged?: boolean;
  // ...and the merge's own summary run is not that, though it comes as `force`.
  mergeRun?: boolean;
  // Forced because an unmerge left it owing: over the merged note, whatever the
  // size, but another Mac's note there is not that one (the size decides).
  owed?: boolean;
  // The transcripts this Mac may have uploaded for the event (textHash): they tell its own
  // files there from another Mac's when the metadata does not.
  ownTranscripts?: string[];
  // Run once nothing speaks against this upload, before its first file. Throws = nothing is sent.
  beforeFirst?: () => Promise<void>;
  // The transcript's hash, when its times were moved to the recording's (`<base>.times.json`).
  realTimes?: string;
  // Made from the event's Meet recording (MEET_IMPORT_ORIGIN). Such a take
  // has no capture of its own: no audioBytes is recorded, so the overwrite
  // guard never protects it from a real recording uploaded later.
  origin?: string;
  // One part of a split recording, or the whole of one that was undone: it goes
  // up only over files the split itself put there (`foreign` says what else is).
  ledger?: SplitLedger | null;
}

/** What one split put on Drive, by content (md5): written down before each file goes up. */
export interface SplitLedger { has: (md5: string) => boolean; add: (md5: string) => void }

export interface UploadResult {
  uploaded: Partial<Record<ArtifactKind, { driveFileId: string; bytes: number }>>;
  meta: ArchiveMeta;
  errors: Partial<Record<ArtifactKind | 'meta', string>>;
  // Set when the overwrite guard refused the upload (nothing was written).
  skipped?: string;
  // ...because the note there is another Mac's (`merged`).
  otherMac?: OtherMacsNote;
  // ...because of files there that are not in `ledger`.
  foreign?: string[];
  // Stopped half-way: another Mac began to upload its own note meanwhile.
  otherWriter?: boolean;
  // Is the note still as this upload left it? Asked before its sidecars change.
  unchanged?: () => Promise<boolean>;
}

export interface OtherMacsNote {
  hostname: string | null;
  uploadedAt: string | null;
  // false = another Mac may be half-way through its upload (the metadata comes
  // last), so nobody can tell yet. Its metadata there but naming no Mac (before
  // 2026-12-04) is as clear as it gets: true.
  known: boolean;
}
export const fromThisMac = (meta: Partial<ArchiveMeta>): boolean => (meta.deviceId ? meta.deviceId === peekDeviceId() : meta.hostname === os.hostname());
export class NobodysNote extends Error { constructor() { super('Drive holds files for this event that do not say which Mac they are from'); } }

/**
 * The note Drive holds for this event, unless it is this Mac's. Ours = this
 * Mac in its metadata, the size of this very recording, or a transcript this
 * Mac has (its name changes with the network) — and no newer transcript of
 * somebody else's beside it. A note made from the event's Meet recording is
 * nobody's: any real recording replaces it, as ever — unless one is on its way
 * there already (a transcript newer than the import's metadata). One that can't be placed
 * is not ours: wrongly kept, it is one Re-summarize away; wrongly replaced, it
 * is gone from Drive unnoticed. Throws when Drive can't be asked.
 */
export async function otherMacsNote(
  eventId: string, accountId: string, own: { audioBytes?: number; transcripts?: string[] },
): Promise<OtherMacsNote | null> {
  const api = await apiFor(accountId);
  const metaFile = await api.file(metaNameFor(eventId));
  const transcript = await api.file(nameFor(eventId, 'transcript'));
  if (!transcript && !(await api.file(nameFor(eventId, 'summary')))) return null;
  const meta = metaFile ? JSON.parse((await api.read(metaFile.id)).toString('utf-8')) as Partial<ArchiveMeta> : null;
  const mineByMeta = meta !== null && (fromThisMac(meta) || (own.audioBytes !== undefined && meta.audioBytes === own.audioBytes));
  // A whole upload writes the metadata last.
  const since = !!(transcript?.modifiedTime && metaFile?.modifiedTime && transcript.modifiedTime > metaFile.modifiedTime);
  const imported = meta?.origin === MEET_IMPORT_ORIGIN;
  if ((mineByMeta || imported) && !since) return null;
  if (transcript && own.transcripts?.includes(textHash((await api.read(transcript.id)).toString('utf-8')))) return null;
  if (!meta || mineByMeta || imported) return { hostname: null, uploadedAt: null, known: false };
  return { hostname: meta.hostname ?? null, uploadedAt: meta.hostname ? meta.uploadedAt ?? null : null, known: true };
}

/**
 * The merged note Drive holds for this event, when another Mac made it. Told
 * by the note itself: that Mac's mark may be missing, or still the claim it
 * began with. Throws when Drive can't be asked.
 */
export async function otherMacsMergedNote(eventId: string, accountId: string, own: { audioBytes?: number; transcripts?: string[] }): Promise<OtherMacsNote | null> {
  const other = await otherMacsNote(eventId, accountId, own);
  if (!other) return null;
  const api = await apiFor(accountId);
  const transcript = await api.file(nameFor(eventId, 'transcript'));
  return transcript && isMergedTranscript((await api.read(transcript.id)).toString('utf-8')) ? other : null;
}

// Allowance before a smaller take counts as "a different, shorter take"
// rather than the same capture re-encoded.
const OVERWRITE_GUARD_RATIO = 1.05;

// How big is the take already archived for this event? The audio file's own
// size, or the meta's audioBytes if that is more: a small take's audio, minutes
// on its way, can land on a note that another Mac finished meanwhile. null = nothing
// archived yet, or Drive couldn't say (the guard then fails open).
async function archivedCaptureBytes(api: DriveAppDataAPI, eventId: string): Promise<number | null> {
  try {
    const audio = await api.file(nameFor(eventId, 'audio'));
    const uploaded = audio?.size ? Number(audio.size) : null;
    const metaFile = await api.file(metaNameFor(eventId));
    if (!metaFile) return uploaded;
    const meta = JSON.parse((await api.read(metaFile.id)).toString('utf-8')) as Partial<ArchiveMeta>;
    const said = typeof meta.audioBytes === 'number' ? meta.audioBytes : meta.sizes?.audio ?? null;
    return uploaded === null || said === null ? uploaded ?? said : Math.max(uploaded, said);
  } catch (e) {
    rlog(`archive guard: could not read the archived take for ${eventId} — uploading anyway:`, e);
    return null;
  }
}

// Was this event's note uploaded after `at`, other than by an earlier, partly
// failed try of this same recording? Its files count too: another Mac's can be
// there while its metadata did not get through, and ours is still the one that
// is. Drive can't say = no, as above.
async function archivedAfter(api: DriveAppDataAPI, eventId: string, at: string, ownAudioBytes: number | undefined, ownTranscripts: string[]): Promise<boolean> {
  try {
    const metaFile = await api.file(metaNameFor(eventId));
    if (metaFile) {
      const meta = JSON.parse((await api.read(metaFile.id)).toString('utf-8')) as Partial<ArchiveMeta>;
      const own = fromThisMac(meta) && meta.audioBytes === ownAudioBytes;
      if (!own && typeof meta.uploadedAt === 'string' && meta.uploadedAt > at) return true;
    }
    const audio = await api.file(nameFor(eventId, 'audio'));
    if (audio?.modifiedTime && audio.modifiedTime > at && ownAudioBytes !== undefined && Number(audio.size) !== ownAudioBytes) return true;
    const transcript = await api.file(nameFor(eventId, 'transcript'));
    return !!transcript?.modifiedTime && transcript.modifiedTime > at && ownTranscripts.length > 0
      && !ownTranscripts.includes(textHash((await api.read(transcript.id)).toString('utf-8')));
  } catch { return false; }
}

// Two Macs may upload the same event's note at once, file by file. Before
// each file: is every one of them as it was when this upload began, or as this
// Mac wrote it? If not, somebody else is at it: stop, or Drive ends up with
// half of each note under one name. (A listing may lag behind our own write,
// so what was there before counts as unchanged too.)
class OneWriter {
  // Drive's times for what this yCal wrote, by file id: an upload right after
  // another may still be shown the state before it.
  private static readonly wrote = new Map<string, Set<string>>();
  // Written by us, but Drive did not say when: nothing to compare with.
  private readonly untimed = new Set<string>();
  private readonly known = new Map<string, Set<string>>();
  private constructor(private readonly api: DriveAppDataAPI, private readonly safe: string) {}
  static async begin(api: DriveAppDataAPI, eventId: string): Promise<OneWriter> {
    const w = new OneWriter(api, safeEventId(eventId));
    for (const f of await w.files()) if (f.modifiedTime) w.known.set(f.id, new Set([f.modifiedTime]));
    return w;
  }
  private async files(): Promise<AppDataFile[]> {
    const note = `${PREFIX}${this.safe}${NOTE_SUFFIX}`;
    return (await this.api.list()).filter((f) => f.name === note || parseName(f.name)?.eventIdSafe === this.safe);
  }
  async unchanged(): Promise<boolean> {
    return (await this.files()).every((f) => !f.modifiedTime || this.untimed.has(f.id)
      || !!this.known.get(f.id)?.has(f.modifiedTime) || !!OneWriter.wrote.get(f.id)?.has(f.modifiedTime));
  }
  /** Told before a file is written, so that a quit in between leaves none that nobody knows. */
  onPut: ((md5: string) => void) | null = null;
  async put(name: string, body: Buffer | string): Promise<string> {
    if (!(await this.unchanged())) throw new OtherWriter();
    this.onPut?.(md5Of(body));
    const { id, modifiedTime: at } = await this.api.write(name, body);
    if (at) OneWriter.ours(id, at); else this.untimed.add(id);
    return id;
  }
  static ours(id: string, at: string): void { OneWriter.wrote.set(id, (OneWriter.wrote.get(id) ?? new Set()).add(at)); }
}
class OtherWriter extends Error { constructor() { super('another upload of this note is under way'); } }

const refusal = (input: UploadInput, reason: string): UploadResult => ({
  uploaded: {},
  meta: {
    eventId: input.eventId, title: input.title, startedAt: input.startedAt,
    accountId: input.accountId, uploadedAt: new Date().toISOString(), sizes: {},
  },
  errors: {},
  skipped: reason,
});

/** One file Drive holds of a meeting's recording, told from others by what is in it. */
export interface ArchivedFile { id: string; name: string; what: string; md5: string; read: () => Promise<Buffer> }
export const md5Of = (body: Buffer | string): string => createHash('md5').update(body).digest('hex');

/**
 * Everything there under that meeting's name, half an upload included; not the
 * glossary, which is the user's for the event. `now` = what archivedNow gave.
 */
export async function filesIn(eventId: string, now: ArchivedNow | null): Promise<ArchivedFile[]> {
  if (!now) return [];
  const api = await apiFor(now.accountId), prefix = `${PREFIX}${safeEventId(eventId)}.`, out: ArchivedFile[] = [];
  for (const f of now.files) {
    if (f.name === glossaryNameFor(eventId)) continue;
    const read = (): Promise<Buffer> => api.read(f.id);
    out.push({ id: f.id, name: f.name, what: f.name.slice(prefix.length), md5: f.md5Checksum ?? md5Of(await read()), read });
  }
  return out;
}
/** …as it is right now. Throws when it can't be asked. */
export const archivedFiles = async (eventId: string, accountId: string): Promise<ArchivedFile[]> => filesIn(eventId, await archivedNow(eventId, accountId));

/** A copy of each in `dir`, unless its content is in `have`: files taken off Drive have no trash. Throws when one is not what it was listed as. */
export async function keepCopies(files: readonly ArchivedFile[], dir: string, have: ReadonlySet<string>): Promise<void> {
  for (const f of files) {
    if (have.has(f.md5)) continue;
    const body = await f.read();
    if (md5Of(body) !== f.md5) throw new Error(`its ${f.what} on Drive changed meanwhile`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${f.id.replace(/[^A-Za-z0-9_-]/g, '-')}.${f.name}`), body);
  }
}

// Upload whichever of {audio, transcript, summary} are present on disk
// to the event-owning account's appdata. Best-effort: a failure on one
// kind doesn't block the others. Writes meta.json last so a partial run
// is detectable by the absence of meta.
export async function uploadMeetingArtifacts(input: UploadInput): Promise<UploadResult> {
  const api = await apiFor(input.accountId);
  // Drive files are named by eventId alone, so the last upload for an event
  // wins. A short retake (a restart after the meeting, or the other Mac's
  // stray capture) used to replace the real recording everywhere — on
  // 2026-10-21 a 10 s clip overwrote an 18.9 MB meeting. Refuse to replace
  // a clearly bigger archived take unless the user explicitly reprocessed.
  let localAudioBytes: number | undefined;
  try {
    if (input.audioFile && !input.origin) localAudioBytes = fs.statSync(input.audioFile).size;
  } catch { /* missing audio → no guard basis */ }
  const drive = await OneWriter.begin(api, input.eventId);
  if (input.ledger) {
    // After `begin`: what comes later is another writer's, and stops the upload.
    const foreign = (await archivedFiles(input.eventId, input.accountId)).filter((f) => !input.ledger!.has(f.md5));
    if (foreign.length) return { ...refusal(input, 'Drive holds files this recording did not put there'), foreign: foreign.map((f) => f.what) };
    drive.onPut = (md5) => input.ledger!.add(md5);
  }
  // All there is its own: it may be replaced, by something shorter too.
  let forced = !!input.ledger || input.force || (!!input.asked && !(await archivedAfter(api, input.eventId, input.asked, localAudioBytes, input.ownTranscripts ?? [])));
  const others = (): Promise<OtherMacsNote | null> => otherMacsNote(input.eventId, input.accountId, { audioBytes: localAudioBytes, transcripts: input.ownTranscripts });
  if (forced && input.owed && !input.merged && (await others())?.known) forced = false;
  if (input.merged && (!forced || input.mergeRun)) {
    const other = await others();
    if (other && !other.known) throw new NobodysNote();
    if (other) {
      const reason = `the note on Drive is another Mac's (${other.hostname ?? 'it does not say which'}) and this one is a merged note`;
      rlog(`upload(${input.eventId}) skipped — ${reason}`);
      return { ...refusal(input, reason), otherMac: other };
    }
  }
  if (!forced && localAudioBytes !== undefined) {
    const archived = await archivedCaptureBytes(api, input.eventId);
    if (archived !== null && archived > localAudioBytes * (input.outranked ? 1 : OVERWRITE_GUARD_RATIO)) {
      const reason = `archive already holds a bigger take (${archived} B > ${localAudioBytes} B)`;
      rlog(`upload(${input.eventId}) skipped — ${reason}`);
      return refusal(input, reason);
    }
  }
  // Preserve the real meeting start across reprocesses. The filename stamp is
  // immutable (set at capture); fall back to any existing meta, then to the
  // caller's startedAt (correct for a first upload, "now" for a reprocess).
  const prevMeta = readCachedMeta(input.eventId);
  const startedAt = startedAtFromAudioFile(input.audioFile)
    ?? prevMeta?.startedAt ?? input.startedAt;
  const endsAt = input.endsAt ?? prevMeta?.endsAt;
  const speakers = speakerStatusFor(input.eventId, input.audioFile);
  const result: UploadResult = {
    uploaded: {},
    meta: {
      eventId: input.eventId,
      title: input.title,
      startedAt,
      endsAt,
      accountId: input.accountId,
      uploadedAt: new Date().toISOString(),
      sizes: {},
      audioBytes: localAudioBytes,
      hostname: os.hostname(),
      deviceId: getDeviceId(),
      diarization: speakers.diarization,
      speakerMode: speakers.speakerMode,
      ...(input.origin ? { origin: input.origin } : {}),
      ...(input.realTimes ? { transcriptTimes: { sha: input.realTimes } } : {}),
    },
    errors: {},
  };

  await input.beforeFirst?.();
  // Provenance before any artifact (see ORIGIN_SUFFIX). An import that
  // cannot write it uploads nothing — the caller keeps it pending. A real
  // recording clears a stale one, best-effort, before its own files.
  if (input.origin) {
    try {
      await api.upsert(originNameFor(input.eventId), JSON.stringify({ origin: input.origin }));
    } catch (e) {
      result.errors.meta = `origin marker not written: ${e instanceof Error ? e.message : String(e)}`;
      return result;
    }
  } else {
    try {
      const stale = await api.file(originNameFor(input.eventId));
      if (stale?.id) await api.delete(stale.id);
    } catch { /* best-effort: a meta written below outranks it anyway */ }
  }

  const plan: Array<{ kind: ArtifactKind; file: string | null | undefined }> = [
    { kind: 'transcript', file: input.transcriptFile },
    { kind: 'summary', file: input.summaryFile },
    { kind: 'audio', file: input.uploadAudio ? input.audioFile : null },
  ];

  for (const { kind, file } of plan) {
    if (!file) continue;
    if (!fs.existsSync(file)) continue;
    try {
      const body = fs.readFileSync(file);
      const id = await drive.put(nameFor(input.eventId, kind), body);
      result.uploaded[kind] = { driveFileId: id, bytes: body.length };
      result.meta.sizes[kind] = body.length;
    } catch (e) {
      result.errors[kind] = e instanceof Error ? e.message : String(e);
      // The meta would claim the other's files: it is not written. Tried again later.
      if (e instanceof OtherWriter) return { ...result, otherWriter: true };
    }
  }

  // Not one file got through: the note on Drive is still whosever it was, and
  // its meta must go on saying so.
  if (Object.keys(result.errors).length > 0 && Object.keys(result.uploaded).length === 0) return result;

  // Write meta last so a partial upload doesn't leave fake "completed"
  // breadcrumbs. If meta fails, the artifacts are still readable; the
  // CLI listing will fall back to enumerating files by prefix.
  try {
    await drive.put(metaNameFor(input.eventId), JSON.stringify(result.meta, null, 2));
  } catch (e) {
    if (e instanceof OtherWriter) return { ...result, errors: { ...result.errors, meta: e.message }, otherWriter: true };
    result.errors.meta = e instanceof Error ? e.message : String(e);
  }

  // Pre-populate the local cache so reads right after an upload don't
  // need a round-trip. We stash the local file contents and the meta we
  // just uploaded.
  try {
    fs.mkdirSync(cacheDir(input.eventId), { recursive: true });
    for (const { kind, file } of plan) {
      if (!file) continue;
      if (!fs.existsSync(file)) continue;
      if (!result.uploaded[kind]) continue;
      fs.copyFileSync(file, cachePath(input.eventId, kind));
    }
    // Deliberately written WITHOUT the _driveModifiedTime stamp: upsert()
    // hands back only a file id, so we don't know what modifiedTime Drive
    // just assigned. An unstamped body is a cache miss by construction, so
    // the next listing re-reads this one sidecar and rewrites it stamped.
    // One extra round trip per freshly uploaded recording is the correct
    // trade against guessing a timestamp we never saw.
    //
    // Still temp + rename: a listing in another process reads this same
    // path, and so does the `prevMeta` read at the top of this function.
    // See writeCacheMetaAtomic.
    writeCacheMetaAtomic(input.eventId, result.meta);
  } catch (e) {
    console.error('[yCal meetingArchive] cache seed failed', e);
  }

  return { ...result, unchanged: () => drive.unchanged() };
}

// ── Reads ────────────────────────────────────────────────────────────────

// Fetch a single artifact from the event's account-archive into the local
// cache and return the cached path. Re-downloads when the Drive file's
// modifiedTime is newer than the cached copy's mtime. Throws when the
// file doesn't exist on Drive (callers want a hard failure so the UI
// surfaces "no transcript on Drive" instead of silently opening stale
// cache).
export async function fetchMeetingArtifact(
  eventId: string,
  accountId: string,
  kind: ArtifactKind,
): Promise<string> {
  const api = await apiFor(accountId);
  const name = nameFor(eventId, kind);
  const remote = await api.file(name);
  if (!remote?.id) {
    throw new Error(`No ${kind} on Drive for event ${eventId}.`);
  }
  fs.mkdirSync(cacheDir(eventId), { recursive: true });
  const local = cachePath(eventId, kind);
  // Skip the download if cached copy is at least as fresh as Drive's.
  if (fs.existsSync(local) && remote.modifiedTime) {
    try {
      const st = fs.statSync(local);
      if (st.mtimeMs >= Date.parse(remote.modifiedTime)) return local;
    } catch { /* fall through to re-download */ }
  }
  const buf = await api.read(remote.id);
  fs.writeFileSync(local, buf);
  if (remote.modifiedTime) {
    const t = Date.parse(remote.modifiedTime) / 1000;
    if (Number.isFinite(t)) {
      try { fs.utimesSync(local, t, t); } catch { /* mtime is advisory */ }
    }
  }
  return local;
}

// List a single event's archive across all known accounts. Used by the
// UI / CLI when we know the event id but want to find which account
// holds the recording (typical case: the renderer already has
// event.accountId from the CalendarEvent).
export async function listMeetingArchive(
  eventId: string,
  accountId: string,
): Promise<ArchivedRecording | null> {
  const api = await apiFor(accountId);
  // Two queries — one for the meta sidecar (cheap, gives us title +
  // timing), one for the artifact trio (so we know which kinds exist).
  // Drive's name filter accepts equality, so we list with the prefix
  // and post-filter to the safe id.
  const safe = safeEventId(eventId);
  const files = await api.list();
  let meta: ArchiveMeta | null = null;
  let modifiedAt: string | null = null;
  const has: Record<ArtifactKind, boolean> = {
    audio: false, transcript: false, summary: false,
  };
  for (const f of files) {
    const parsed = parseName(f.name);
    if (!parsed) continue;
    if (parsed.eventIdSafe !== safe) continue;
    if (parsed.kind === 'meta' && f.id) {
      try {
        const buf = await api.read(f.id);
        meta = JSON.parse(buf.toString('utf-8')) as ArchiveMeta;
      } catch { /* keep meta null */ }
    } else if (parsed.kind !== 'meta') {
      has[parsed.kind] = true;
    }
    if (f.modifiedTime && (!modifiedAt || f.modifiedTime > modifiedAt)) {
      modifiedAt = f.modifiedTime;
    }
  }
  if (!meta && !has.audio && !has.transcript && !has.summary) return null;
  return { eventId, accountId, meta, has, modifiedAt };
}

/// Has any of the files listMeetingArchive reads been written since `at` (its
/// modifiedAt)? Each file is asked, not the listing. Throws when one can't be.
export async function archiveWrittenSince(eventId: string, accountId: string, at: string): Promise<boolean> {
  const api = await apiFor(accountId);
  const safe = safeEventId(eventId);
  for (const f of await api.list()) {
    if (parseName(f.name)?.eventIdSafe !== safe) continue;
    const now = await api.modifiedTime(f.id);
    if (!now || now > at) return true;
  }
  return false;
}

// How many meta sidecars we pull from one account at a time. The meta
// bodies are the only part of a listing that can't be answered from file
// names + list metadata, so they're the whole network cost of the
// listing. 6 keeps us well inside Drive's per-user rate limit and bounds
// the open-socket count, while collapsing what used to be one 10s-timeout
// round trip per event into a handful of waves. The access token is
// already warm by this point (api.list() just refreshed it), so the
// parallel reads don't stampede google-auth-library's refresh path.
const META_FETCH_CONCURRENCY = 6;

// Run `fn` over `items` with at most `limit` in flight, preserving order
// in the result array. `limit` is clamped to at least 1: a 0-or-negative
// limit would spawn zero workers, resolve instantly and hand back an
// array of holes typed as R — and tsconfig.node.json has no
// noUncheckedIndexedAccess, so nothing downstream would catch it. Slow
// beats silently wrong.
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const workerCount = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: workerCount }, async () => {
    for (;;) {
      const i = next;
      next += 1;
      if (i >= items.length) return;
      out[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return out;
}

// The merge files' bodies, by file id: small, and the Notes list reads them
// every time. A changed file has another modifiedTime.
const mergeFileCache = new Map<string, { modifiedTime: string; text: string }>();
async function readMergeFile(api: DriveAppDataAPI, f: AppDataFile): Promise<string> {
  const known = mergeFileCache.get(f.id);
  if (known && f.modifiedTime && known.modifiedTime === f.modifiedTime) return known.text;
  const text = (await api.read(f.id)).toString('utf-8');
  if (f.modifiedTime) mergeFileCache.set(f.id, { modifiedTime: f.modifiedTime, text });
  return text;
}

// Enumerate every meet__ entry across every signed-in account. Used by
// `ycal recordings` and the Settings → Recordings list to show meeting
// notes that have aged out of any in-memory cache. Returns one row per
// (eventId, accountId) pair.
// `onAccountError` hears every account whose list failed (the row set is
// then incomplete) — the Notes list must not read that as "gone from Drive".
// `onMergeFiles` hears what other Macs merged (@shared/noteMerge), read off
// the very listing the rows come from.
export async function listAllMeetingArchives(
  opts?: { onAccountError?: (accountId: string) => void; onMergeFiles?: (files: MergeFiles, accountId: string) => void },
): Promise<ArchivedRecording[]> {
  const out: ArchivedRecording[] = [];
  const accounts = listAccounts();
  // Walk accounts sequentially — fine for ≤ ~5 accounts and avoids
  // bursty token-refresh contention in google-auth-library.
  for (const acct of accounts) {
    try {
      const api = new DriveAppDataAPI(authClientForAccount(acct));
      const files = await api.list();
      if (opts?.onMergeFiles) {
        const byId = new Map(files.map((f) => [f.id, f]));
        opts.onMergeFiles(await readMergeFiles(files, (id) => readMergeFile(api, byId.get(id)!)), acct.id);
      }
      const byEvent = new Map<string, AppDataFile[]>();
      for (const f of files) {
        const parsed = parseName(f.name);
        if (!parsed) continue;
        const arr = byEvent.get(parsed.eventIdSafe) ?? [];
        arr.push(f);
        byEvent.set(parsed.eventIdSafe, arr);
      }
      // Pass 1 — everything derivable from file names and the list
      // metadata. No network at all.
      const rows = [] as Array<{
        has: Record<ArtifactKind, boolean>;
        modifiedAt: string | null;
        transcriptAt: string | null;
        // Usually 0 or 1. Can be >1: Drive appdata permits duplicate
        // names and upsert() has no atomic create-if-absent (it does a
        // file(name) lookup then create), so a GUI upload racing a
        // reprocess can leave two meet__<id>.meta.json behind.
        //
        // Each entry carries the sidecar's Drive modifiedTime alongside
        // its id — the listing already fetched it, and pass 2 needs it to
        // decide whether the local cache is still valid.
        metaFiles: Array<{ id: string; modifiedTime: string | null }>;
        // Map key: the sanitised id, which is also the meeting-cache
        // directory name. Distinct from fallbackEventId, which truncates
        // at the first `.`.
        eventIdSafe: string;
        fallbackEventId: string;
      }>;
      for (const [eventIdSafe, group] of byEvent) {
        const has: Record<ArtifactKind, boolean> = {
          audio: false, transcript: false, summary: false,
        };
        let modifiedAt: string | null = null;
        let transcriptAt: string | null = null, transcripts = 0;
        const metaFiles: Array<{ id: string; modifiedTime: string | null }> = [];
        for (const f of group) {
          const parsed = parseName(f.name);
          if (!parsed) continue;
          if (parsed.kind === 'meta') {
            if (f.id) metaFiles.push({ id: f.id, modifiedTime: f.modifiedTime ?? null });
          } else {
            has[parsed.kind] = true;
            if (parsed.kind === 'transcript') transcriptAt = transcripts++ === 0 ? f.modifiedTime ?? null : null;
          }
          if (f.modifiedTime && (!modifiedAt || f.modifiedTime > modifiedAt)) {
            modifiedAt = f.modifiedTime;
          }
        }
        rows.push({
          has,
          modifiedAt,
          transcriptAt,
          metaFiles,
          eventIdSafe,
          // eventIdSafe — best we can do when the meta sidecar is missing.
          fallbackEventId: group[0].name.slice(PREFIX.length).split('.')[0],
        });
      }

      // Pass 2 — the meta sidecars, read through the local meeting-cache
      // and only then, on a miss, from Drive in bounded-parallel waves.
      // The list UI reads meta.title / .startedAt / .endsAt on every row,
      // so we can't defer these to click time; and one alt=media GET per
      // meeting is the entire cost of this call in practice.
      //
      // Within a row the sidecars are still tried IN ORDER and the last
      // one that both downloads and parses wins — a duplicate whose read
      // or JSON.parse fails must not clobber a sibling that worked. The
      // parallelism is across rows, never inside one.
      let lastMetaError: unknown = null;
      const metas = await mapWithConcurrency(
        rows,
        META_FETCH_CONCURRENCY,
        async (r): Promise<{ meta: ArchiveMeta | null; failed: number }> => {
          // The cache can only speak for the single-sidecar case. With
          // zero there is nothing to read; with two-or-more, "try in
          // order, last one that downloads AND parses wins" is the only
          // rule that produces the right answer, and one cached body
          // can't stand in for it — so duplicates always go to Drive and
          // keep their existing four-combination behaviour exactly.
          const only = r.metaFiles.length === 1 ? r.metaFiles[0] : null;
          const cached = only ? readStampedCachedMeta(r.eventIdSafe) : null;
          // Another account already owns this event's cache directory —
          // read Drive and leave the file alone, for BOTH the hit and the
          // write below. See cacheClaimedByOtherAccount.
          const claimedByOther = cacheClaimedByOtherAccount(cached, acct.id);
          if (only?.modifiedTime && cached && !claimedByOther
              && sameDriveTime(cached.driveModifiedTime, only.modifiedTime)) {
            return { meta: cached.meta, failed: 0 };
          }
          let meta: ArchiveMeta | null = null;
          let failed = 0;
          for (const f of r.metaFiles) {
            try {
              const buf = await api.read(f.id);
              const parsed = JSON.parse(buf.toString('utf-8')) as ArchiveMeta;
              meta = parsed;
              // Write back only for the single-sidecar shape — a stamped
              // body for a duplicated row would never be consulted anyway.
              if (only && f.modifiedTime && !claimedByOther) {
                writeStampedCachedMeta(r.eventIdSafe, parsed, f.modifiedTime);
              }
            } catch (e) {
              failed += 1;
              lastMetaError = e;
            }
          }
          return { meta, failed };
        },
      );

      // A meta read that fails degrades its row to "Untitled meeting",
      // startedAt null, and a sort to the bottom of the Notes list. One
      // of those is noise; a rate-limit or auth failure takes out dozens
      // at once and used to do it in complete silence. Surface the count
      // (once per account) with a sample cause so it's diagnosable.
      //
      // console.warn goes to the main process's stderr, which nobody sees:
      // the GUI is launched detached via `open -g -a` and the CLI path
      // redirects its own sinks. Mirror it into
      // ~/Library/Logs/yCal/recorder.log so the degradation is still
      // discoverable after the fact.
      const failedReads = metas.reduce((n, m) => n + m.failed, 0);
      const degradedRows = metas.filter((m, i) => !m.meta && rows[i].metaFiles.length > 0).length;
      if (failedReads > 0) {
        const msg =
          `[yCal meetingArchive] ${failedReads} meta sidecar read(s) failed for `
          + `${acct.email}; ${degradedRows}/${rows.length} recordings will show `
          + 'without a title or date. Sample cause:';
        console.warn(msg, lastMetaError);
        rlog(msg, lastMetaError);
      }

      rows.forEach((r, i) => {
        const { meta } = metas[i];
        out.push({
          // eventId from the meta is the canonical (un-mangled) one.
          eventId: meta?.eventId ?? r.fallbackEventId,
          accountId: acct.id,
          meta,
          has: r.has,
          modifiedAt: r.modifiedAt,
          transcriptAt: r.transcriptAt,
        });
      });
    } catch (e) {
      console.error(`[yCal meetingArchive] list failed for ${acct.email}`, e);
      // A token without the drive.appdata scope fails here on every list —
      // silently, until this went to recorder.log too.
      rlog(`[yCal meetingArchive] list failed for ${acct.email}:`, e);
      opts?.onAccountError?.(acct.id);
    }
  }
  out.sort((a, b) => {
    const ta = a.modifiedAt ? Date.parse(a.modifiedAt) : 0;
    const tb = b.modifiedAt ? Date.parse(b.modifiedAt) : 0;
    return tb - ta;
  });
  return out;
}

// Per-event glossary sidecar push/pull. Lives on Drive next to
// audio/transcript/summary so a re-process on a second Mac sees the
// same name corrections the user made on the first one. Best-effort:
// failure is logged but never rethrown — the glossary still works
// locally even when Drive sync is unhappy.

export async function uploadEventGlossarySidecar(
  eventId: string, accountId: string, body: string,
): Promise<void> {
  try {
    const api = await apiFor(accountId);
    await api.upsert(glossaryNameFor(eventId), body);
  } catch (e) {
    console.error('[yCal meetingArchive] glossary sidecar upload failed', e);
  }
}

export async function fetchEventGlossarySidecar(
  eventId: string, accountId: string,
): Promise<string | null> {
  try {
    const api = await apiFor(accountId);
    const remote = await api.file(glossaryNameFor(eventId));
    if (!remote?.id) return null;
    const buf = await api.read(remote.id);
    return buf.toString('utf-8');
  } catch (e) {
    console.error('[yCal meetingArchive] glossary sidecar fetch failed', e);
    return null;
  }
}

// ── Structured-note sidecar (the Notes view's source of truth) ───────────
// Same best-effort posture as the glossary sidecar: push/pull the
// `note.json` next to the recording so the editorial note survives across
// Macs. Reads are cached locally so the Notes view works offline.

function cacheNotePath(eventId: string): string {
  return path.join(cacheDir(eventId), 'note.json');
}

// Path of a cached archive file, for readers outside this module (the Notes
// list derives Drive-only rows' status from cached transcript/note.json).
export function cachedArchivePath(eventId: string, file: 'transcript.txt' | 'note.json'): string {
  return path.join(cacheDir(eventId), file);
}

export async function uploadMeetingNoteSidecar(
  eventId: string, accountId: string, body: string, ledger?: SplitLedger | null,
): Promise<void> {
  try {
    ledger?.add(md5Of(body));
    const api = await apiFor(accountId);
    const { id, modifiedTime } = await api.write(noteNameFor(eventId), body);
    if (modifiedTime) OneWriter.ours(id, modifiedTime);
    try {
      fs.mkdirSync(cacheDir(eventId), { recursive: true });
      fs.writeFileSync(cacheNotePath(eventId), body);
    } catch { /* cache seed is best-effort */ }
  } catch (e) {
    console.error('[yCal meetingArchive] note sidecar upload failed', e);
    rlog(`[yCal meetingArchive] note sidecar upload failed for ${eventId}:`, e);
  }
}

/** The archived summary was replaced by one with no structured note: the old note.json would be shown over it. Throws when Drive can't be asked. */
export async function removeMeetingNoteSidecar(eventId: string, accountId: string): Promise<void> {
  const api = await apiFor(accountId);
  const remote = await api.file(noteNameFor(eventId));
  if (remote?.id) await api.delete(remote.id);
  fs.rmSync(cacheNotePath(eventId), { force: true });
}

/** The archived summary (and its structured note) is not this recording's and nothing replaces it yet. Throws when Drive can't be asked. */
export async function removeMeetingSummary(eventId: string, accountId: string): Promise<void> {
  const api = await apiFor(accountId);
  const remote = await api.file(nameFor(eventId, 'summary'));
  if (remote?.id) await api.delete(remote.id);
  fs.rmSync(cachePath(eventId, 'summary'), { force: true });
  await removeMeetingNoteSidecar(eventId, accountId);
}

// Return the parsed note.json body (string), preferring the local cache
// when it's at least as fresh as Drive's copy. Null when neither has one.
export async function fetchMeetingNoteSidecar(
  eventId: string, accountId: string,
): Promise<string | null> {
  try {
    const api = await apiFor(accountId);
    const remote = await api.file(noteNameFor(eventId));
    if (!remote?.id) {
      // No Drive copy — fall back to any cached body from a prior fetch.
      const cached = cacheNotePath(eventId);
      return fs.existsSync(cached) ? fs.readFileSync(cached, 'utf-8') : null;
    }
    const cached = cacheNotePath(eventId);
    if (fs.existsSync(cached) && remote.modifiedTime) {
      try {
        const st = fs.statSync(cached);
        if (st.mtimeMs >= Date.parse(remote.modifiedTime)) {
          return fs.readFileSync(cached, 'utf-8');
        }
      } catch { /* fall through to re-download */ }
    }
    const buf = await api.read(remote.id);
    try {
      fs.mkdirSync(cacheDir(eventId), { recursive: true });
      fs.writeFileSync(cached, buf);
    } catch { /* best-effort */ }
    return buf.toString('utf-8');
  } catch (e) {
    console.error('[yCal meetingArchive] note sidecar fetch failed', e);
    const cached = cacheNotePath(eventId);
    try {
      return fs.existsSync(cached) ? fs.readFileSync(cached, 'utf-8') : null;
    } catch { return null; }
  }
}

// Read one meeting's meta sidecar straight from Drive, for a reader that
// found no cached meta.json — a note that lives only on Drive and that no
// listing on this Mac has seen yet (a Meet-recording import keeps no local
// take anywhere). Without it the note has no title or start time. Nothing is
// written: the cache stays the listing's and the upload's (see
// writeCacheMetaAtomic). null when there is no meta or Drive can't answer.
export async function fetchArchiveMeta(eventId: string, accountId: string): Promise<ArchiveMeta | null> {
  try {
    const api = await apiFor(accountId);
    const remote = await api.file(metaNameFor(eventId));
    if (!remote?.id) return null;
    const parsed: unknown = JSON.parse((await api.read(remote.id)).toString('utf-8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as ArchiveMeta;
  } catch (e) {
    console.error('[yCal meetingArchive] meta fetch failed', e);
    return null;
  }
}

// ── Transcript times (fixTimes.ts) ──────────────────────────────────────

/** `ArchiveMeta.transcriptTimes` says its transcript's times are the recording's: only of the very text it names. */
export const timesMarked = (meta: ArchiveMeta | null, transcript: string): boolean => meta?.transcriptTimes?.sha === textHash(transcript);

export interface ArchivedText {
  eventId: string; accountId: string; text: string;
  /** false = not valid UTF-8: `text` is not the file byte for byte. */
  exact: boolean;
  /** The metadata says this very text has the recording's times. */
  marked: boolean;
  /** Metadata there, and not older than the transcript: no upload is under way, or was cut short. */
  settled: boolean;
  /** There is metadata at all. */
  described: boolean;
  /** Size of the recording the transcript was made from (metadata), and of the audio there: they can be two takes. */
  takeBytes: number | null; audioBytes: number | null;
  imported: boolean;
  /** A merged note replaces it, in whichever account that is; null = an account's merges could not be read. */
  hidden: boolean | null;
}
export interface UnreadText { eventId: string | null; accountId: string; error: string }

/**
 * Every transcript on Drive, read whole, with what tells whose recording it
 * is. The metadata is read there too, never from the cache: what it says keeps
 * a transcript from being moved twice. One that can't be read is said, the
 * rest go on.
 */
export async function readArchivedTranscripts(only?: ReadonlySet<string>): Promise<Array<ArchivedText | UnreadText>> {
  const wanted = only && new Set([...only].map(safeEventId)), out: Array<ArchivedText | UnreadText> = [];
  const said = (e: unknown): string => (e instanceof Error ? e.message : String(e));
  // Every account's merges first: a part can be in another account than the merged note.
  const hidden = new Set<string>(), listed: Array<{ accountId: string; api: DriveAppDataAPI; files: AppDataFile[] }> = [];
  let allMerges = true;
  for (const { id: accountId } of listAccounts()) {
    try {
      const api = await apiFor(accountId), files = await api.list();
      listed.push({ accountId, api, files });
      const merges = await readMergeFiles(files, async (id) => (await api.read(id)).toString('utf-8'));
      if (merges.unreadMarks.length > 0) allMerges = false;
      for (const m of merges.marks) for (const h of m.mark.hides) hidden.add(safeEventId(h.eventId));
    } catch (e) { allMerges = false; out.push({ eventId: null, accountId, error: `the notes on Drive could not be listed: ${said(e)}` }); }
  }
  for (const { accountId, api, files } of listed) {
    const group = new Map<string, Partial<Record<ArtifactKind | 'meta', AppDataFile[]>>>();
    for (const f of files) {
      const n = parseName(f.name);
      if (!n || (wanted && !wanted.has(n.eventIdSafe))) continue;
      const g = group.get(n.eventIdSafe) ?? {};
      (g[n.kind] ??= []).push(f);
      group.set(n.eventIdSafe, g);
    }
    out.push(...await mapWithConcurrency([...group].filter(([, g]) => g.transcript), META_FETCH_CONCURRENCY, async ([safe, g]): Promise<ArchivedText | UnreadText> => {
      try {
        if (g.transcript!.length > 1 || (g.meta?.length ?? 0) > 1 || (g.audio?.length ?? 0) > 1) throw new Error('two files of one name on Drive');
        const [t] = g.transcript!, m = g.meta?.[0], body = await api.read(t.id), text = body.toString('utf-8');
        const meta = m ? JSON.parse((await api.read(m.id)).toString('utf-8')) as ArchiveMeta : null;
        return {
          eventId: meta?.eventId ?? safe, accountId, text, exact: Buffer.from(text).equals(body), marked: timesMarked(meta, text),
          described: meta !== null,
          settled: !!(m?.modifiedTime && t.modifiedTime && m.modifiedTime >= t.modifiedTime),
          takeBytes: meta?.audioBytes ?? meta?.sizes?.audio ?? null, audioBytes: g.audio?.[0].size ? Number(g.audio[0].size) : null,
          imported: meta?.origin === MEET_IMPORT_ORIGIN, hidden: hidden.has(safe) || (allMerges ? false : null),
        };
      } catch (e) { return { eventId: safe, accountId, error: said(e) }; }
    }));
  }
  return out;
}

/**
 * Put `text` in place of the transcript Drive holds, if that is still `was`
 * (textHash). Nothing else of the note is sent. `real`: its times are the
 * recording's. The metadata says so before the text is there (it names the
 * text, so a run cut short between the two is not taken for a finished one)
 * and is written again after it: metadata older than the transcript reads as
 * another Mac half-way through an upload (otherMacsNote). Put back (not `real`),
 * the word is only taken away once the old text is there: moved times nobody
 * says were moved would be moved again. `own`: this Mac has
 * the transcript itself and knows its times are whisper's. Without that, only
 * the metadata there can say so, and it must be there, whole and settled.
 */
export async function replaceArchivedTranscript(eventId: string, accountId: string, was: string, text: string, opts: { real: boolean; own: boolean }): Promise<void> {
  const api = await apiFor(accountId);
  const drive = await OneWriter.begin(api, eventId);
  const file = await api.file(nameFor(eventId, 'transcript')), metaFile = await api.file(metaNameFor(eventId));
  const before = file ? (await api.read(file.id)).toString('utf-8') : null;
  if (!file || before === null || textHash(before) !== was) throw new Error('the transcript on Drive changed meanwhile');
  const meta = metaFile ? JSON.parse((await api.read(metaFile.id)).toString('utf-8')) as ArchiveMeta : null;
  if (opts.real && timesMarked(meta, before)) throw new Error('its times were moved already');
  if (opts.real && !opts.own && !(metaFile?.modifiedTime && file.modifiedTime && metaFile.modifiedTime >= file.modifiedTime)) throw new Error('an upload of this note is under way, or was cut short');
  if (meta) {
    if (opts.real) meta.transcriptTimes = { sha: textHash(text) }; else delete meta.transcriptTimes;
    if (meta.sizes?.transcript !== undefined) meta.sizes.transcript = Buffer.byteLength(text);   // else it is not that upload's (archiveOwner)
    if (opts.real) await drive.put(metaNameFor(eventId), JSON.stringify(meta, null, 2));
  }
  await drive.put(nameFor(eventId, 'transcript'), text);
  // This Mac's copy, when it is of that same text. The others fetch it: Drive's is newer.
  const cached = cachePath(eventId, 'transcript');
  try { if (textHash(fs.readFileSync(cached, 'utf-8')) === was) fs.writeFileSync(cached, text); } catch { /* none */ }
  if (meta) await drive.put(metaNameFor(eventId), JSON.stringify(meta, null, 2));
}

/**
 * The metadata alone, for the transcript that is there (`was`, textHash): whose
 * times it has, and newer than it. What `replaceArchivedTranscript` was cut
 * short before, or what an older version's upload dropped.
 */
export async function settleArchivedTranscript(eventId: string, accountId: string, was: string, real: boolean): Promise<void> {
  const api = await apiFor(accountId);
  const drive = await OneWriter.begin(api, eventId);
  const file = await api.file(nameFor(eventId, 'transcript')), metaFile = await api.file(metaNameFor(eventId));
  const text = file && (await api.read(file.id)).toString('utf-8');
  if (!text || !metaFile || textHash(text) !== was) throw new Error('the note on Drive changed meanwhile');
  const meta = JSON.parse((await api.read(metaFile.id)).toString('utf-8')) as ArchiveMeta;
  if (real) meta.transcriptTimes = { sha: was }; else delete meta.transcriptTimes;
  if (meta.sizes?.transcript !== undefined) meta.sizes.transcript = Buffer.byteLength(text);
  await drive.put(metaNameFor(eventId), JSON.stringify(meta, null, 2));
}

/** The archived audio in a file of its own; `done` removes it. The cache is left alone: this is for reading once. */
export async function downloadArchivedAudio(eventId: string, accountId: string, dir: string): Promise<{ file: string; done: () => void } | null> {
  const api = await apiFor(accountId);
  const remote = await api.file(nameFor(eventId, 'audio'));
  if (!remote?.id) return null;
  const file = path.join(dir, `${safeEventId(eventId)}.m4a`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, await api.read(remote.id));
  return { file, done: () => fs.rmSync(file, { force: true }) };
}

// Permanently delete a meeting's entire archive: every `meet__<eventId>.*`
// file in the account's appdata (audio / transcript / summary / meta /
// glossary / note sidecars) plus the local meeting-cache directory. The
// cache is always cleared (so the note stops showing even offline); Drive
// deletion is best-effort. accountId is optional — when absent we resolve
// the owning account first. A prefix match (`meet__<safe>.`) is used rather
// than parseName so the glossary + note sidecars are caught too; the
// trailing `.` prevents a shorter id from matching a longer one's files.
export async function deleteMeetingArchive(
  eventId: string,
  accountId?: string | null,
): Promise<{ driveDeleted: number; failed?: number; error?: string }> {
  try { fs.rmSync(cacheDir(eventId), { recursive: true, force: true }); } catch { /* best-effort */ }

  let acct = accountId ?? null;
  if (!acct) {
    try { acct = await findAccountForArchive(eventId); } catch { /* offline / none */ }
  }
  if (!acct) return { driveDeleted: 0 };

  const safe = safeEventId(eventId);
  const prefix = `${PREFIX}${safe}.`;
  try {
    const api = await apiFor(acct);
    const files = await api.list();
    let driveDeleted = 0;
    let failed = 0;
    for (const f of files) {
      if (!f.id) continue;
      if (!f.name.startsWith(prefix)) continue;
      try { await api.delete(f.id); driveDeleted += 1; } catch { failed += 1; /* skip one, keep going */ }
    }
    return { driveDeleted, ...(failed ? { failed } : {}) };
  } catch (e) {
    return { driveDeleted: 0, error: e instanceof Error ? e.message : String(e) };
  }
}

/** What this Mac has of an event, to know its own files on Drive by. */
export interface OwnTakes { audioBytes: number[]; transcripts: string[]; summaries: string[] }

/** The files Drive holds of an event at one moment, for removeArchived. */
export interface ArchivedNow { accountId: string; files: AppDataFile[] }

const filesOf = async (api: DriveAppDataAPI, eventId: string): Promise<AppDataFile[]> => {
  const prefix = `${PREFIX}${safeEventId(eventId)}.`;
  return (await api.list()).filter((f) => f.id && f.name.startsWith(prefix));
};

/**
 * What Drive holds of the event, in that account or, without one, in the first
 * that has any of it. null = nothing. Throws when that can't be told: an
 * account that did not answer is not one that has nothing.
 */
export async function archivedNow(eventId: string, accountId: string | null): Promise<ArchivedNow | null> {
  let failed: unknown = null;
  for (const id of accountId ? [accountId] : listAccounts().map((a) => a.id)) {
    try {
      const files = await filesOf(await apiFor(id), eventId);
      if (files.length) return { accountId: id, files };
    } catch (e) { failed ??= e; }
  }
  if (failed) throw failed;
  return null;
}

/** Has another of the user's accounts a note of the event too? Throws when one can't be asked. */
export async function archivedElsewhere(eventId: string, accountId: string | null): Promise<boolean> {
  let failed: unknown = null;
  for (const { id } of listAccounts()) {
    if (id === accountId) continue;
    try {
      if ((await filesOf(await apiFor(id), eventId)).some((f) => parseName(f.name) !== null)) return true;
    } catch (e) { failed ??= e; }
  }
  if (failed) throw failed;
  return false;
}

/** This Mac's copy of what Drive held: after a delete it must not be what a new note shows. */
export function forgetCached(eventId: string): void {
  try { fs.rmSync(cacheDir(eventId), { recursive: true, force: true }); } catch { /* best-effort */ }
}

/** Was any of the note (not its sidecars, as in a list row's time) written after `at`? */
export const recordedSince = (now: ArchivedNow, at: string): boolean => now.files.some((f) => parseName(f.name) !== null && !!f.modifiedTime && f.modifiedTime > at);

/**
 * Whose are they? null = this Mac's, so it may delete them. A Meet import is
 * the Mac's that made it: often the only note, beside a silent recording here. Stricter than otherMacsNote, which only decides
 * about writing over a note: the metadata's Mac counts, and without an install
 * id in it (archives before 2026-12-22) its name, or something in the note
 * that is this Mac's. It speaks only for the files its own upload wrote
 * (`sizes`): an upload with no transcript, or one that did not get through,
 * leaves another Mac's beside it. Any other recorded file, or one that came
 * after it (another Mac may be half-way up), must be this Mac's by its content.
 * What can't be placed is not ours. Throws when Drive can't be asked.
 */
export async function archiveOwner(eventId: string, now: ArchivedNow, own: OwnTakes): Promise<OtherMacsNote | null> {
  const api = await apiFor(now.accountId);
  const unclear: OtherMacsNote = { hostname: null, uploadedAt: null, known: false };
  // Two of one name: another Mac made its own at the same moment.
  if (new Set(now.files.map((f) => f.name)).size !== now.files.length) return unclear;
  const at = (name: string): AppDataFile | undefined => now.files.find((f) => f.name === name);
  const hash = async (f: AppDataFile): Promise<string> => textHash((await api.read(f.id)).toString('utf-8'));
  const isOwn: Record<ArtifactKind, (f: AppDataFile) => boolean | Promise<boolean>> = {
    audio: (f) => own.audioBytes.includes(Number(f.size)),
    transcript: async (f) => own.transcripts.includes(await hash(f)),
    summary: async (f) => own.summaries.includes(await hash(f)),
  };
  const kinds = Object.keys(isOwn) as ArtifactKind[];
  const metaFile = at(metaNameFor(eventId));
  const meta = metaFile ? JSON.parse((await api.read(metaFile.id)).toString('utf-8')) as Partial<ArchiveMeta> : null;
  if (meta) {
    const transcript = at(nameFor(eventId, 'transcript'));
    const mine = meta.deviceId ? meta.deviceId === peekDeviceId()
      // Two Macs can share a name: not when it speaks of a recording this one doesn't have.
      : (meta.audioBytes === undefined ? meta.hostname === os.hostname() : own.audioBytes.includes(meta.audioBytes)) || (!!transcript && await isOwn.transcript(transcript));
    if (!mine) return { hostname: meta.hostname ?? null, uploadedAt: meta.uploadedAt ?? null, known: !!(meta.deviceId || meta.hostname) };
  }
  for (const kind of kinds) {
    const f = at(nameFor(eventId, kind));
    if (!f) continue;
    const vouched = meta?.sizes?.[kind] === Number(f.size) && !!metaFile?.modifiedTime && !!f.modifiedTime && f.modifiedTime <= metaFile.modifiedTime;
    if (!vouched && !(await isOwn[kind](f))) return unclear;
  }
  // Another Mac's import has only just begun.
  if (!meta && at(originNameFor(eventId))) return unclear;
  return null;
}

const isGone = (e: unknown): boolean => { const x = e as { code?: unknown; response?: { status?: unknown } } | null; return Number(x?.response?.status ?? x?.code) === 404; };

/**
 * Permanently deletes exactly these files (what archivedNow gave, judged by
 * archiveOwner), as long as nobody writes to the note meanwhile: before each
 * one the note is listed again, and the file itself asked, for a listing can
 * lag. At the first difference it stops and leaves the rest (`changed`). One
 * request is left between the last look and the delete: Drive has no
 * "delete if unchanged". The metadata goes last, so that what a cut-short
 * delete leaves still says whose it is. `only` = these of them (ids), and
 * nothing else; the rest is watched all the same.
 */
export async function removeArchived(eventId: string, now: ArchivedNow, only?: ReadonlySet<string>): Promise<{ driveDeleted: number; changed: boolean; error?: string }> {
  const seen = new Map(now.files.map((f) => [f.id, f.modifiedTime ?? null]));
  const last = metaNameFor(eventId);
  let driveDeleted = 0, changed = false, error: string | undefined;
  try {
    const api = await apiFor(now.accountId);
    const written = (there: AppDataFile[]): boolean => there.some((x) => (x.modifiedTime ?? null) !== seen.get(x.id));   // a new id has none
    for (const f of now.files.filter((x) => !only || only.has(x.id)).sort((a, b) => Number(a.name === last) - Number(b.name === last))) {
      const there = await filesOf(api, eventId);
      if (written(there)) { changed = true; break; }
      if (!there.some((x) => x.id === f.id)) continue;   // another Mac deleted it
      try {
        if (await api.modifiedTime(f.id) !== seen.get(f.id)) { changed = true; break; }
        await api.delete(f.id);
        driveDeleted += 1;
      } catch (e) { if (!isGone(e)) throw e; }
    }
    // All gone; or another Mac's came just now, and the edits are that one's.
    if (!changed) changed = await filesOf(api, eventId).then(written, () => false);
  } catch (e) { error = e instanceof Error ? e.message : String(e); }
  forgetCached(eventId);
  return { driveDeleted, changed, ...(error ? { error } : {}) };
}

// Resolve which account holds the archive for a given event id. Walks
// each account's appdata listing once, returns the first account whose
// listing contains a meet__<safeId>.* entry. Used by the CLI when the
// caller only gives us the eventId.
export async function findAccountForArchive(eventId: string): Promise<string | null> {
  const safe = safeEventId(eventId);
  const accounts = listAccounts();
  for (const acct of accounts) {
    try {
      const api = new DriveAppDataAPI(authClientForAccount(acct));
      const files = await api.list();
      for (const f of files) {
        const parsed = parseName(f.name);
        if (parsed?.eventIdSafe === safe) return acct.id;
      }
    } catch { /* try next account */ }
  }
  return null;
}

// Is there a note for this event in ANY signed-in account's archive, and
// where did it come from? Asks for the meta and the transcript by name (two
// small queries per account) in EVERY account: two Macs signed in to
// different accounts can archive the same meeting in two places, and a
// recorded note anywhere outranks an import anywhere — so the answer is the
// recorded one when there is one, then "maybe" (`exists: null`, some account
// could not be asked — never read as "nothing there"), then an import, then
// nothing. A meta that does not read counts as recorded (the safe side).
export async function archiveStateAnywhere(
  eventId: string,
): Promise<{ exists: boolean | null; origin: string | null; accountId: string | null }> {
  let unknown = false;
  let imported: string | null = null;
  for (const acc of listAccounts()) {
    try {
      const api = new DriveAppDataAPI(authClientForAccount(acc));
      const metaFile = await api.file(metaNameFor(eventId));
      if (metaFile?.id) {
        let origin: string | null = null;
        try {
          const meta = JSON.parse((await api.read(metaFile.id)).toString('utf-8')) as Partial<ArchiveMeta>;
          origin = typeof meta.origin === 'string' ? meta.origin : null;
        } catch { /* unreadable meta — still a note, taken as recorded */ }
        if (origin !== MEET_IMPORT_ORIGIN) return { exists: true, origin, accountId: acc.id };
        imported ??= acc.id;
        continue;
      }
      const transcript = await api.file(nameFor(eventId, 'transcript'));
      if (transcript?.id) {
        // No meta yet: an interrupted upload. Its origin marker says whose.
        const marker = await api.file(originNameFor(eventId));
        if (marker?.id) {
          let origin: string | null = null;
          try { origin = (JSON.parse((await api.read(marker.id)).toString('utf-8')) as { origin?: string }).origin ?? null; } catch { /* */ }
          if (origin === MEET_IMPORT_ORIGIN) { imported ??= acc.id; continue; }
        }
        return { exists: true, origin: null, accountId: acc.id };
      }
    } catch (e) {
      rlog(`archive(${eventId}) could not ask ${acc.email}: ${e instanceof Error ? e.message : String(e)}`);
      unknown = true;
    }
  }
  if (unknown) return { exists: null, origin: null, accountId: null };
  if (imported) return { exists: true, origin: MEET_IMPORT_ORIGIN, accountId: imported };
  return { exists: false, origin: null, accountId: null };
}
