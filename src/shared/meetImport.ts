// Notes from Google Meet recordings — the pure rules (no Electron, no I/O,
// no clock: every function takes `now`). The runner (src/main/meetImport.ts)
// supplies Google, Drive, ffmpeg and the recorder; everything that DECIDES
// lives here so it is behaviour-tested (tests/meet-import/check.mjs).
//
// What the feature does: a meeting nobody recorded with yCal, whose calendar
// event later gets a Meet recording attached (Meet does that minutes to
// hours after the call), is downloaded once, turned into a normal yCal take
// and run through the ordinary transcript / summary / voiceprint / intents
// pipeline. The video and the audio are deleted afterwards; the note lives
// in the Drive archive like any other.
//
// Its ways of being wrong, and what here prevents each:
//   - two Macs downloading the same 1 GB file      → claims (judgeClaims)
//   - an import replacing a real recording          → judgeEligibility needs
//     "no archive, no local take"; the runner checks the archive again
//     before it uploads, and the import's meta carries no audioBytes so a
//     real recording uploaded later still replaces it
//   - a broken file retried forever                 → MEET_IMPORT_MAX_ATTEMPTS,
//     counted across Macs (the count travels in the claim)
//   - an old backlog downloaded on first launch     → `since`
//   - "missing permission" read from a failed probe → scopeState's 'unknown'

export const DRIVE_READONLY_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
const DRIVE_FULL_SCOPE = 'https://www.googleapis.com/auth/drive';

/** Marks a take (and its archive) as made from a Meet recording. */
export const MEET_IMPORT_ORIGIN = 'meet-recording' as const;

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** A meeting is looked at only this long after its scheduled end: time for a
 * Mac that did record it to transcribe and upload (its archive then wins). */
export const MEET_IMPORT_MIN_AGE_MS = 60 * MIN;
/** How far back a scan looks (never before `since`). */
export const MEET_IMPORT_LOOKBACK_MS = 3 * DAY;
export const MEET_IMPORT_SCAN_INTERVAL_MS = 15 * MIN;
/** A working claim not renewed for this long is abandoned (the Mac slept,
 * quit or crashed) and another Mac may take the meeting over. */
export const MEET_IMPORT_CLAIM_TTL_MS = 30 * MIN;
export const MEET_IMPORT_HEARTBEAT_MS = 5 * MIN;
/** Attempts per meeting, across every Mac. */
export const MEET_IMPORT_MAX_ATTEMPTS = 4;
/** Wait before attempt n+1 after attempt n failed (n = 1..MAX-1). */
export const MEET_IMPORT_BACKOFF_MS = [15 * MIN, HOUR, 4 * HOUR] as const;
/** Finished claims (done / gave up) are removed after this long. */
export const MEET_IMPORT_CLAIM_RETAIN_MS = 30 * DAY;

// ── Status (IPC / CLI) ───────────────────────────────────────────────────

export type MeetImportJobState =
  | 'queued' | 'downloading' | 'extracting' | 'processing'
  | 'done' | 'waiting' | 'failed' | 'gave-up' | 'skipped' | 'needs-permission';

export interface MeetImportJob {
  eventId: string;
  title: string;
  state: MeetImportJobState;
  detail?: string;
  /** Bytes so far / in total (null when Drive did not say) while downloading. */
  received?: number;
  total?: number | null;
  attempts?: number;
  retryAt?: number;
  manual?: boolean;
  updatedAt: number;
}

export interface MeetImportStatus {
  enabled: boolean;
  /** This Mac can run the transcription pipeline. */
  capable: boolean;
  capableReason?: string;
  since: number | null;
  lastScanAt: number | null;
  lastScanError: string | null;
  scanning: boolean;
  accounts: Array<{ accountId: string; email: string; scope: ScopeState }>;
  jobs: MeetImportJob[];
}

// ── Finding the recording ────────────────────────────────────────────────

/** The shape of a Google Calendar event attachment (calendar_v3). */
export interface EventAttachmentLike {
  fileId?: string | null;
  fileUrl?: string | null;
  mimeType?: string | null;
  title?: string | null;
}

export interface MeetRecordingRef {
  fileId: string;
  title: string;
  mimeType: string;
}

/**
 * The Meet recordings attached to an event: the video files that carry a
 * Drive file id. Meet attaches the recording as `video/mp4` (Gemini's notes
 * are a Google Doc and the chat a text file — neither is audio). Several
 * recordings (recording stopped and started again) come back in title
 * order, which for Meet's "<meeting> (<date time>) - Recording" titles is
 * chronological; duplicates by file id are dropped.
 */
export function findMeetRecordings(attachments: readonly EventAttachmentLike[] | null | undefined): MeetRecordingRef[] {
  const seen = new Set<string>();
  const out: MeetRecordingRef[] = [];
  for (const a of attachments ?? []) {
    const fileId = (a?.fileId ?? '').trim();
    const mimeType = (a?.mimeType ?? '').trim().toLowerCase();
    if (!fileId || !mimeType.startsWith('video/')) continue;
    if (seen.has(fileId)) continue;
    seen.add(fileId);
    out.push({ fileId, title: (a?.title ?? '').trim(), mimeType });
  }
  return out.sort((x, y) => (x.title < y.title ? -1 : x.title > y.title ? 1 : 0));
}

// ── Permission ───────────────────────────────────────────────────────────

export type ScopeState = 'ok' | 'missing' | 'unknown';

/** null scopes = the probe could not answer → 'unknown', never 'missing'. */
export function scopeState(scopes: readonly string[] | null | undefined): ScopeState {
  if (!scopes) return 'unknown';
  return scopes.includes(DRIVE_READONLY_SCOPE) || scopes.includes(DRIVE_FULL_SCOPE) ? 'ok' : 'missing';
}

// ── Which meetings ───────────────────────────────────────────────────────

export interface ImportCandidate {
  eventId: string;
  accountId: string;
  title: string;
  /** ms */
  start: number;
  end: number;
  allDay?: boolean;
  recordings: MeetRecordingRef[];
}

export type IneligibleReason =
  | 'no-recording'
  | 'all-day'
  | 'before-since'
  | 'too-recent'
  | 'too-old'
  | 'local-take'
  | 'in-pipeline'
  | 'archived'
  | 'archive-unknown';

export interface EligibilityInput {
  candidate: ImportCandidate;
  now: number;
  /** Meetings ending before this are left alone (the feature's start on this Mac). */
  since: number;
  /** This Mac already has a take of the event (recorded, or imported before). */
  hasLocalTake: boolean;
  /** The recorder is capturing or processing this event right now. */
  inPipeline: boolean;
  /** A note exists in some account's Drive archive; null = could not ask. */
  archived: boolean | null;
  /** A manual request (`ycal recordings from-meet`) skips the time window. */
  manual?: boolean;
}

export function judgeEligibility(i: EligibilityInput): { ok: true } | { ok: false; reason: IneligibleReason } {
  const c = i.candidate;
  if (c.recordings.length === 0) return { ok: false, reason: 'no-recording' };
  if (c.allDay) return { ok: false, reason: 'all-day' };
  if (!i.manual) {
    if (c.end < i.since) return { ok: false, reason: 'before-since' };
    if (i.now - c.end < MEET_IMPORT_MIN_AGE_MS) return { ok: false, reason: 'too-recent' };
    if (i.now - c.end > MEET_IMPORT_LOOKBACK_MS) return { ok: false, reason: 'too-old' };
  }
  if (i.inPipeline) return { ok: false, reason: 'in-pipeline' };
  if (i.hasLocalTake) return { ok: false, reason: 'local-take' };
  // Never import when unsure: an archive this Mac could not read may hold a
  // real recording, and the import would sit on top of it.
  if (i.archived === null) return { ok: false, reason: 'archive-unknown' };
  if (i.archived) return { ok: false, reason: 'archived' };
  return { ok: true };
}

// ── Claims: one Mac per meeting ──────────────────────────────────────────
// A claim is a small JSON file in the appdata folder of the account that
// owns the event, one per Mac per meeting. The first claim Drive created
// (server clock, so the Macs' own clocks do not matter) among the live ones
// wins; every other Mac backs off. The winner renews its claim while it
// works, records failures in it (so a Mac that takes over later continues
// the count), and finally marks it done or gave-up, which every Mac reads
// as "leave this meeting alone".

export type ClaimState = 'working' | 'waiting' | 'done' | 'gave-up';

export interface ClaimBody {
  v: 1;
  eventId: string;
  deviceId: string;
  host?: string;
  state: ClaimState;
  attempts: number;
  lastError?: string;
  updatedAt: number;
  /** ms — the claim is live until then (a waiting claim: its retry time + TTL). */
  expiresAt: number;
  /** ms — when a waiting claim's owner tries again. */
  retryAt?: number;
}

export interface ClaimFile {
  fileId: string;
  name: string;
  /** Drive's createdTime, ms. */
  createdAt: number;
  /** null = unreadable or not yet written. */
  body: ClaimBody | null;
}

const CLAIM_PREFIX = 'meet-import-claim.';

/** An event id made safe for a Drive file name (same rule as meetingArchive). */
export function safeClaimId(eventId: string): string {
  return eventId.replace(/[^A-Za-z0-9._@-]+/g, '-').slice(0, 200) || 'unknown';
}

/** `meet-import-claim.<eventId>.<deviceId>.json` — neither the archive's
 * `meet__` prefix nor a synced directory's `<dir>__` one, so driveSync and
 * the meeting archive never read it as one of theirs. */
export function claimFileName(eventId: string, deviceId: string): string {
  return `${claimNamePrefix(eventId)}${deviceId.replace(/[^A-Za-z0-9-]+/g, '-')}.json`;
}

export function claimNamePrefix(eventId: string): string {
  return `${CLAIM_PREFIX}${safeClaimId(eventId)}.`;
}

export function isClaimFileName(name: string): boolean {
  return name.startsWith(CLAIM_PREFIX) && name.endsWith('.json');
}

export function parseClaimBody(text: string | null | undefined): ClaimBody | null {
  if (!text) return null;
  try {
    const b = JSON.parse(text) as Partial<ClaimBody>;
    if (b?.v !== 1 || typeof b.eventId !== 'string' || typeof b.deviceId !== 'string') return null;
    if (!['working', 'waiting', 'done', 'gave-up'].includes(b.state as string)) return null;
    if (typeof b.attempts !== 'number' || typeof b.expiresAt !== 'number' || typeof b.updatedAt !== 'number') return null;
    return b as ClaimBody;
  } catch {
    return null;
  }
}

/** Whether a claim still holds the meeting at `now`. */
export function claimIsLive(c: ClaimFile, now: number): boolean {
  // A claim whose body did not read (just created, or garbage) holds for one
  // TTL from its creation — long enough for its writer to finish writing it.
  if (!c.body) return now < c.createdAt + MEET_IMPORT_CLAIM_TTL_MS;
  if (c.body.state === 'done' || c.body.state === 'gave-up') return false;
  return now < c.body.expiresAt;
}

function byCreation(a: ClaimFile, b: ClaimFile): number {
  return a.createdAt - b.createdAt || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

export type ClaimVerdict =
  | { action: 'skip'; reason: 'done' | 'gave-up' | 'held-by-peer'; by?: string }
  | { action: 'claim'; attempts: number }
  | { action: 'wait'; retryAt: number; attempts: number }
  | { action: 'proceed'; attempts: number; own: ClaimFile };

/**
 * What this Mac should do about a meeting, given every claim on it.
 * `manual` (an explicit `ycal recordings from-meet`) also takes a meeting
 * that gave up or is waiting for its retry — never one a peer is working
 * on, and never one already done unless `force`.
 */
export function judgeClaims(
  claims: readonly ClaimFile[],
  selfDeviceId: string,
  now: number,
  opts: { manual?: boolean; force?: boolean } = {},
): ClaimVerdict {
  const attempts = claims.reduce((m, c) => Math.max(m, c.body?.attempts ?? 0), 0);
  const done = claims.find((c) => c.body?.state === 'done');
  if (done && !(opts.manual && opts.force)) return { action: 'skip', reason: 'done', by: done.body!.deviceId };
  const gaveUp = claims.find((c) => c.body?.state === 'gave-up');
  if (gaveUp && !opts.manual) return { action: 'skip', reason: 'gave-up', by: gaveUp.body!.deviceId };
  const live = claims.filter((c) => claimIsLive(c, now)).sort(byCreation);
  const winner = live[0];
  if (!winner) return { action: 'claim', attempts: opts.manual ? 0 : attempts };
  const winnerDevice = winner.body?.deviceId ?? deviceFromClaimName(winner.name);
  if (winnerDevice !== selfDeviceId) return { action: 'skip', reason: 'held-by-peer', by: winnerDevice ?? undefined };
  const body = winner.body;
  if (body?.state === 'waiting' && body.retryAt !== undefined && now < body.retryAt && !opts.manual) {
    return { action: 'wait', retryAt: body.retryAt, attempts };
  }
  return { action: 'proceed', attempts: opts.manual ? 0 : attempts, own: winner };
}

function deviceFromClaimName(name: string): string | null {
  if (!isClaimFileName(name)) return null;
  const stem = name.slice(0, -'.json'.length);
  const dot = stem.lastIndexOf('.');
  return dot > CLAIM_PREFIX.length ? stem.slice(dot + 1) : null;
}

/** The body a Mac writes when it starts (or renews) work on a meeting. */
export function workingClaim(eventId: string, deviceId: string, host: string, attempts: number, now: number): ClaimBody {
  return { v: 1, eventId, deviceId, host, state: 'working', attempts, updatedAt: now, expiresAt: now + MEET_IMPORT_CLAIM_TTL_MS };
}

/**
 * After a failed attempt: wait and try again, or give up. `attempts` is the
 * count INCLUDING the attempt that just failed. A waiting claim stays live
 * until one TTL past its retry time, so its owner gets the first go.
 */
export function failedClaim(prev: ClaimBody, attempts: number, error: string, now: number): ClaimBody {
  const lastError = error.slice(0, 300);
  if (attempts >= MEET_IMPORT_MAX_ATTEMPTS) {
    return { ...prev, state: 'gave-up', attempts, lastError, updatedAt: now, expiresAt: now, retryAt: undefined };
  }
  const wait = MEET_IMPORT_BACKOFF_MS[Math.min(attempts, MEET_IMPORT_BACKOFF_MS.length) - 1];
  const retryAt = now + wait;
  return { ...prev, state: 'waiting', attempts, lastError, updatedAt: now, retryAt, expiresAt: retryAt + MEET_IMPORT_CLAIM_TTL_MS };
}

export function doneClaim(prev: ClaimBody, now: number): ClaimBody {
  return { ...prev, state: 'done', updatedAt: now, expiresAt: now, retryAt: undefined, lastError: undefined };
}

/** Claims old enough to delete: finished ones past the retention, and
 * abandoned ones (expired, never finished) past the same retention. */
export function claimsToPrune(claims: readonly ClaimFile[], now: number): ClaimFile[] {
  return claims.filter((c) => {
    const last = c.body ? Math.max(c.body.updatedAt, c.body.expiresAt) : c.createdAt;
    return !claimIsLive(c, now) && now - last > MEET_IMPORT_CLAIM_RETAIN_MS;
  });
}

// ── The take on disk ─────────────────────────────────────────────────────

/** `<YYYY-MM-DD_HHMM>__<safe-title>__<eventId>` — record-meet.sh's naming, so
 * every reader of the recordings folder treats an import as a take. The
 * stamp is the meeting's scheduled start in local time. */
export function takeBaseName(title: string, eventId: string, startMs: number): string {
  const d = new Date(startMs);
  const p2 = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}_${p2(d.getHours())}${p2(d.getMinutes())}`;
  const safe = title
    .replace(/[^A-Za-z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-/, '')
    .replace(/-$/, '') || 'meeting';
  return `${stamp}__${safe}__${eventId}`;
}
