// Notes from Google Meet recordings — the orchestration. Electron-free: every
// outside thing (Google, Drive, ffmpeg, the recorder, the clock) arrives as a
// port, so tests/meet-import drives this file for real with fakes. The rules
// it applies are @shared/meetImport; the Electron wiring is ./meetImportRunner.
//
// One pass (scan): list each account's meetings that carry a Meet recording,
// keep the ones nobody has a note for, and for each — one at a time — take
// the claim in the owning account's appdata, stream the recording(s) to a
// temp folder, cut the audio out with ffmpeg (video deleted right there), put
// it in the recordings folder as an ordinary take, and hand it to the
// recorder's own post-processing. When that is finished and uploaded, the
// take is deleted from this Mac (sweepTakes) — the note lives in the archive.

import fs from 'node:fs';
import path from 'node:path';
import { eventIdInName } from '@shared/recordingName';
import {
  MEET_IMPORT_CLAIM_TTL_MS, MEET_IMPORT_HEARTBEAT_MS, MEET_IMPORT_LOOKBACK_MS, MEET_IMPORT_MIN_AGE_MS, MEET_IMPORT_ORIGIN,
  claimFileName, claimNamePrefix, claimsToPrune, doneClaim, failedClaim, judgeClaims, judgeEligibility,
  safeClaimId, takeBaseName, workingClaim,
  type ClaimBody, type ClaimFile, type ImportCandidate, type IneligibleReason, type MeetImportJob,
  type MeetImportStatus, type ScopeState,
} from '@shared/meetImport';

// ── Ports ────────────────────────────────────────────────────────────────

export interface ClaimStore {
  /** Every claim file in the account's appdata, bodies NOT read. */
  listAll(accountId: string): Promise<ClaimFile[]>;
  read(accountId: string, file: ClaimFile): Promise<ClaimFile>;
  /** Update `existing`, or create `name` when absent. */
  write(accountId: string, name: string, body: ClaimBody, existing?: ClaimFile | null): Promise<ClaimFile>;
  remove(accountId: string, fileId: string): Promise<void>;
}

export interface DownloadOptions {
  signal: AbortSignal;
  onProgress?: (received: number, total: number | null) => void;
}

/** A meeting as one account's calendar sees it. */
export interface SeenCandidate extends ImportCandidate {
  accountEmail: string;
  organizer: string | null;
}

export interface ProcessInput {
  candidate: SeenCandidate;
  audioFile: string;
  /** The note's "context for the AI" (Reprocess with context). */
  extraContext?: string;
}

export interface ProcessOutcome {
  /** The recorder finished the take ('done'), or not ('failed'). */
  ok: boolean;
  error?: string;
  /** A transcript was written (a summary failure is then retried by the recorder). */
  transcript: boolean;
}

export interface MeetImportDeps {
  now(): number;
  deviceId(): string;
  host: string;
  log(line: string): void;
  enabled(): boolean;
  /** Can this Mac run the pipeline at all (scripts, whisper, ffmpeg)? */
  capable(): { ok: boolean; reason?: string };
  /** Meetings ending before this are not this feature's (first run on this Mac). */
  since(): number;
  accounts(): Array<{ id: string; email: string }>;
  scopes(accountId: string): Promise<string[] | null>;
  scopeStateOf(scopes: string[] | null): ScopeState;
  /** Throws on failure — never "no meetings". */
  listCandidates(accountId: string, timeMin: number, timeMax: number): Promise<SeenCandidate[]>;
  getCandidate(accountId: string, eventId: string): Promise<SeenCandidate | null>;
  archived(eventId: string): Promise<{ exists: boolean | null; origin: string | null }>;
  inPipeline(eventId: string): boolean;
  claims: ClaimStore;
  download(accountId: string, fileId: string, dest: string, opts: DownloadOptions): Promise<void>;
  /** Can this account download that file right now? (Reprocess asks first.) */
  probe(accountId: string, fileId: string): Promise<{ ok: true } | { ok: false; reason: string }>;
  extractAudio(inputs: string[], out: string, signal: AbortSignal): Promise<void>;
  process(input: ProcessInput): Promise<ProcessOutcome>;
  /** Temp folder for downloads (this module creates and empties it). */
  workDir: string;
  recordingsDir: string;
  /** Fires on every status change (UI push). */
  onStatus?(status: MeetImportStatus): void;
  /** A finished import's local files were deleted. */
  onTakeDeleted?(eventId: string): void;
  /** Tell the user something they must act on (a macOS notification). */
  notify?(title: string, body: string): void;
}

// ── The take on disk ─────────────────────────────────────────────────────

/** `<base>.meet-import.json` beside the audio marks a take as an import. */
export function meetImportMarkerPath(audioFile: string): string {
  return audioFile.replace(/\.m4a$/, '') + '.meet-import.json';
}

export function isMeetImportTake(audioFile: string): boolean {
  try { return fs.existsSync(meetImportMarkerPath(audioFile)); } catch { return false; }
}

/** Does the recordings folder hold a take of this event (any take)? */
export function hasLocalTake(dir: string, eventId: string): boolean {
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return false; }
  const suffix = `__${eventId}.m4a`;
  return names.some((n) => n.endsWith(suffix));
}

/** Remove every `<base>.*` file in the folder. Returns how many. */
export function deleteTake(dir: string, base: string): number {
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return 0; }
  let removed = 0;
  for (const n of names) {
    if (!n.startsWith(base + '.')) continue;
    try { fs.unlinkSync(path.join(dir, n)); removed++; } catch { /* already gone */ }
  }
  return removed;
}

/** A summary still failing a week on is given up here: the transcript is in
 * the archive, and an audio file kept forever is exactly what was not wanted. */
export const STALE_SUMMARY_PENDING_MS = 7 * 24 * 60 * 60_000;

function moveFile(from: string, to: string): void {
  try {
    fs.renameSync(from, to);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e;
    fs.copyFileSync(from, to);
    fs.unlinkSync(from);
  }
}

// The meeting's audio, mixed down to one channel on the LEFT and digital
// silence on the RIGHT: the recorder's layout is L = mic, R = everyone else,
// and post-meet.sh reads a silent right channel as "everyone is in the room"
// (the take is also forced to room mode — see postProcess). Several
// recordings are joined in order. AAC 192k / 48 kHz like a capture.
export function extractAudioArgs(inputs: string[], out: string): string[] {
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y'];
  for (const i of inputs) args.push('-i', i);
  const parts = inputs.map((_, k) => `[${k}:a:0]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=mono[a${k}]`);
  const joined = inputs.length > 1
    ? `${inputs.map((_, k) => `[a${k}]`).join('')}concat=n=${inputs.length}:v=0:a=1[m]`
    : '[a0]anull[m]';
  const graph = [...parts, joined, 'anullsrc=r=48000:cl=mono[s]', '[m][s]amerge=inputs=2[a]'].join(';');
  return [...args, '-filter_complex', graph, '-map', '[a]', '-vn', '-c:a', 'aac', '-b:a', '192k', '-f', 'mp4', out];
}

/** A download refused by Drive for THIS account (403 / 404): another account
 * may still read it, and signing in again later may fix it — so it is not a
 * counted failure. The Drive port marks such errors. */
export function isNoAccessError(e: unknown): boolean {
  return !!e && typeof e === 'object' && (e as { noAccess?: unknown }).noAccess === true;
}

/** Wait before trying a meeting this Mac's accounts may not read. */
export const NO_ACCESS_RETRY_MS = 4 * 60 * 60_000;

// ── The importer ─────────────────────────────────────────────────────────

export interface ImportRequestResult {
  ok: boolean;
  /** What happened, one line, for the CLI. */
  message: string;
  reason?: IneligibleReason | 'not-found' | 'no-permission' | 'held-by-peer' | 'done' | 'gave-up' | 'busy' | 'disabled' | 'not-capable' | 'waiting' | 'unavailable';
}

const JOB_RETAIN_MS = MEET_IMPORT_LOOKBACK_MS;
const QUIET_SKIPS = new Set<string>(['archived', 'local-take', 'in-pipeline', 'before-since', 'too-old', 'too-recent', 'done']);

export function createMeetImporter(deps: MeetImportDeps) {
  const jobs = new Map<string, MeetImportJob>();
  const accountStates = new Map<string, { email: string; scope: ScopeState }>();
  let lastScanAt: number | null = null;
  let lastScanError: string | null = null;
  let scanning = false;
  let stopped = false;
  const running = new Map<string, AbortController>();
  let chain: Promise<unknown> = Promise.resolve();
  let toldNoPermission = false;
  // Requests queued behind the running job (a double click must not queue two).
  const queued = new Set<string>();

  const status = (): MeetImportStatus => ({
    enabled: deps.enabled(),
    capable: deps.capable().ok,
    capableReason: deps.capable().reason,
    // Asked only when on: asking stamps it, and the feature has not started.
    since: deps.enabled() ? deps.since() : null,
    lastScanAt,
    lastScanError,
    scanning,
    accounts: deps.accounts().map((a) => ({
      accountId: a.id, email: a.email, scope: accountStates.get(a.id)?.scope ?? 'unknown',
    })),
    jobs: [...jobs.values()].sort((a, b) => b.updatedAt - a.updatedAt),
  });
  const emit = () => { try { deps.onStatus?.(status()); } catch { /* UI push is best-effort */ } };
  const setJob = (c: { eventId: string; title: string }, patch: Partial<MeetImportJob>) => {
    const prev = jobs.get(c.eventId);
    const next: MeetImportJob = {
      ...(prev ?? { eventId: c.eventId, title: c.title, state: 'queued' }),
      ...patch,
      title: c.title,
      updatedAt: deps.now(),
    } as MeetImportJob;
    if (patch.received === undefined && patch.state && patch.state !== 'downloading') {
      delete next.received; delete next.total;
    }
    jobs.set(c.eventId, next);
    emit();
  };
  const log = (eventId: string, msg: string) => deps.log(`meet-import(${eventId}) ${msg}`);

  /** Serialise: one meeting at a time, scans and manual requests alike. */
  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = chain.then(fn, fn);
    chain = run.catch(() => undefined);
    return run;
  }

  // Which account's appdata holds the claim (and, later, the archive): the
  // same on every Mac signed in to the same accounts — the account in the
  // organizer's domain, else the lowest email.
  function claimAccountOf(seen: SeenCandidate[]): SeenCandidate {
    const dom = (e: string | null) => (e ?? '').split('@')[1]?.toLowerCase() ?? '';
    const sorted = [...seen].sort((a, b) => (a.accountEmail < b.accountEmail ? -1 : a.accountEmail > b.accountEmail ? 1 : 0));
    const org = sorted.find((c) => c.organizer && dom(c.accountEmail) === dom(c.organizer));
    return org ?? sorted[0];
  }

  async function claimsFor(accountId: string, eventId: string, all?: ClaimFile[]): Promise<ClaimFile[]> {
    const prefix = claimNamePrefix(eventId);
    const files = (all ?? await deps.claims.listAll(accountId)).filter((f) => f.name.startsWith(prefix));
    return Promise.all(files.map((f) => deps.claims.read(accountId, f)));
  }

  async function eligibility(c: SeenCandidate, manual: boolean, force: boolean): Promise<{ ok: true } | { ok: false; reason: IneligibleReason }> {
    const base = {
      candidate: c, now: deps.now(), since: deps.since(), manual,
      hasLocalTake: hasLocalTake(deps.recordingsDir, c.eventId),
      inPipeline: deps.inPipeline(c.eventId) || running.has(c.eventId),
    };
    const pre = judgeEligibility({ ...base, archived: false });
    if (!pre.ok) return pre;
    const archive = await deps.archived(c.eventId);
    // `force` re-imports over an earlier IMPORT only — never over a recording.
    const archived = archive.exists === true && force && archive.origin === MEET_IMPORT_ORIGIN ? false : archive.exists;
    return judgeEligibility({ ...base, archived });
  }

  // Take one meeting through claim → download → extract → process.
  async function runOne(
    seen: SeenCandidate[],
    opts: { manual: boolean; force: boolean; extraContext?: string },
  ): Promise<ImportRequestResult> {
    const owner = claimAccountOf(seen);
    const c = owner;
    // Every account here that may read Drive, the claim's own first: the
    // recording is shared with attendees, not necessarily with each account.
    const able = [...seen].sort((x, y) => (x.accountId === owner.accountId ? -1 : y.accountId === owner.accountId ? 1 : 0))
      .filter((s) => accountStates.get(s.accountId)?.scope === 'ok');
    const dl = able[0];
    if (!dl && seen.some((s) => accountStates.get(s.accountId)?.scope !== 'missing')) {
      // The permission check itself failed (offline, token refresh): not the
      // user's to fix — try again next scan, and say nothing.
      log(c.eventId, 'permission could not be checked — next scan');
      return { ok: false, reason: 'no-permission', message: 'Could not check Drive permission — try again.' };
    }
    if (!dl) {
      setJob(c, { state: 'needs-permission', detail: 'Sign in again to enable Meet recordings' });
      // Once per launch: a meeting is waiting on a permission only the user can give.
      if (!toldNoPermission) {
        toldNoPermission = true;
        try {
          deps.notify?.('yCal · sign in again to enable',
            `"${c.title}" has a Meet recording, but no account on this Mac may read it. Settings → Recording → Sign in again to enable.`);
        } catch { /* */ }
      }
      return { ok: false, reason: 'no-permission', message: 'No signed-in account here has Drive read permission — sign in again to enable.' };
    }
    const now = deps.now();
    const self = deps.deviceId();
    let claims = await claimsFor(owner.accountId, c.eventId);
    let verdict = judgeClaims(claims, self, now, opts);
    if (verdict.action === 'skip') {
      if (verdict.reason !== 'done' || opts.manual) {
        setJob(c, { state: verdict.reason === 'gave-up' ? 'gave-up' : verdict.reason === 'done' ? 'done' : 'skipped',
          detail: verdict.reason === 'held-by-peer' ? 'Another Mac is handling it' : verdict.reason === 'done' ? 'Already made' : 'Gave up after repeated failures' });
      }
      return { ok: false, reason: verdict.reason, message: verdict.reason === 'held-by-peer'
        ? 'Another Mac is handling this meeting.' : verdict.reason === 'done'
          ? 'Already made from the recording (use --force to make it again).' : 'Gave up after repeated failures.' };
    }
    if (verdict.action === 'wait') {
      setJob(c, { state: 'waiting', retryAt: verdict.retryAt, attempts: verdict.attempts });
      return { ok: false, reason: 'waiting', message: `Waiting to retry at ${new Date(verdict.retryAt).toISOString()}.` };
    }
    const ownName = claimFileName(c.eventId, self);
    let own = claims.find((f) => f.name === ownName) ?? null;
    let attempts = verdict.attempts;
    if (verdict.action === 'claim') {
      own = await deps.claims.write(owner.accountId, ownName, workingClaim(c.eventId, self, deps.host, attempts, now), own);
      claims = await claimsFor(owner.accountId, c.eventId);
      const second = judgeClaims(claims, self, deps.now(), opts);
      if (second.action !== 'proceed') {
        // Lost the race to an earlier claim: step aside and say nothing more.
        const mine = claims.find((f) => f.name === ownName);
        if (mine) { try { await deps.claims.remove(owner.accountId, mine.fileId); } catch { /* expires on its own */ } }
        log(c.eventId, `claim lost (${second.action === 'skip' ? second.reason : second.action}) — left to another Mac`);
        setJob(c, { state: 'skipped', detail: 'Another Mac is handling it' });
        return { ok: false, reason: 'held-by-peer', message: 'Another Mac is handling this meeting.' };
      }
      own = second.own;
      attempts = second.attempts;
    } else {
      own = verdict.own;
    }
    // Renew: a working claim with a fresh lease.
    own = await deps.claims.write(owner.accountId, ownName, workingClaim(c.eventId, self, deps.host, attempts, deps.now()), own);
    log(c.eventId, `claimed in ${owner.accountEmail} (attempt ${attempts + 1}) — "${c.title}", ${c.recordings.length} recording(s), download via ${dl.accountEmail}`);

    const ac = new AbortController();
    running.set(c.eventId, ac);
    // Renewals stop for good before any final write, and a renewal already in
    // flight is waited for — or it could land after "done" / "waiting" and
    // turn the claim back into a working lease.
    let renewing: Promise<unknown> = Promise.resolve();
    let finished = false;
    let heartbeat: NodeJS.Timeout | null = setInterval(() => {
      if (finished) return;
      const body = workingClaim(c.eventId, self, deps.host, attempts, deps.now());
      renewing = deps.claims.write(owner.accountId, ownName, body, own)
        .then((f) => { if (!finished) own = f; }, (e) => log(c.eventId, `claim renew failed: ${msg(e)}`));
    }, MEET_IMPORT_HEARTBEAT_MS);
    const stopRenewing = async () => {
      finished = true;
      if (heartbeat) clearInterval(heartbeat);
      heartbeat = null;
      await renewing;
    };
    const safe = safeClaimId(c.eventId);
    const videos: string[] = [];
    const base = takeBaseName(c.title, c.eventId, c.start);
    const staged = path.join(deps.workDir, `${safe}.m4a`);
    const audioFile = path.join(deps.recordingsDir, `${base}.m4a`);
    let placed = false;
    let succeeded = false;
    try {
      fs.mkdirSync(deps.workDir, { recursive: true });
      for (let i = 0; i < c.recordings.length; i++) {
        const r = c.recordings[i];
        const part = path.join(deps.workDir, `${safe}.${i}.mp4.part`);
        setJob(c, { state: 'downloading', attempts, received: 0, total: null,
          detail: c.recordings.length > 1 ? `Recording ${i + 1} of ${c.recordings.length}` : undefined });
        let lastEmit = 0;
        let noAccess: unknown = null;
        for (const acc of able) {
          try {
            await deps.download(acc.accountId, r.fileId, part, {
              signal: ac.signal,
              onProgress: (received, total) => {
                const t = deps.now();
                if (t - lastEmit < 1000 && received !== total) return;
                lastEmit = t;
                setJob(c, { state: 'downloading', received, total });
              },
            });
            noAccess = null;
            break;
          } catch (e) {
            if (!isNoAccessError(e)) throw e;
            noAccess = e;
            log(c.eventId, `${acc.accountEmail} may not download ${r.fileId}: ${msg(e)}`);
          }
        }
        if (noAccess) throw noAccess;
        const video = part.replace(/\.part$/, '');
        moveFile(part, video);
        videos.push(video);
      }
      setJob(c, { state: 'extracting' });
      await deps.extractAudio(videos, staged, ac.signal);
      for (const v of videos.splice(0)) { try { fs.unlinkSync(v); } catch { /* */ } }
      log(c.eventId, 'audio extracted, video deleted');
      // Someone may have recorded it after all while we downloaded.
      const again = await deps.archived(c.eventId);
      if (again.exists === true && !(opts.force && again.origin === MEET_IMPORT_ORIGIN)) {
        log(c.eventId, 'a note appeared in the archive meanwhile — import dropped');
        await stopRenewing();
        own = await deps.claims.write(owner.accountId, ownName, doneClaim(own.body ?? workingClaim(c.eventId, self, deps.host, attempts, deps.now()), deps.now()), own);
        setJob(c, { state: 'done', detail: 'Already recorded elsewhere' });
        return { ok: true, message: 'A note appeared meanwhile — nothing imported.' };
      }
      if (hasLocalTake(deps.recordingsDir, c.eventId)) throw new Error('a take of this meeting appeared on this Mac meanwhile');
      fs.mkdirSync(deps.recordingsDir, { recursive: true });
      fs.writeFileSync(meetImportMarkerPath(audioFile), JSON.stringify({
        origin: MEET_IMPORT_ORIGIN, eventId: c.eventId, accountId: owner.accountId,
        fileIds: c.recordings.map((r) => r.fileId), importedAt: new Date(deps.now()).toISOString(),
      }, null, 2));
      moveFile(staged, audioFile);
      placed = true;
      // The audio is on this Mac now: no other Mac should fetch it again,
      // even if this one quits mid-transcription (the recorder resumes the
      // take at launch). A failure below turns the claim back into a retry.
      await stopRenewing();
      own = await deps.claims.write(owner.accountId, ownName, doneClaim(own.body ?? workingClaim(c.eventId, self, deps.host, attempts, deps.now()), deps.now()), own);
      setJob(c, { state: 'processing' });
      const outcome = await deps.process({ candidate: { ...c, accountId: owner.accountId }, audioFile, extraContext: opts.extraContext });
      if (!outcome.ok && !outcome.transcript) throw new Error(outcome.error || 'post-processing failed');
      log(c.eventId, outcome.ok ? 'done' : `transcript made, summary will be retried: ${outcome.error ?? ''}`);
      setJob(c, { state: 'done', attempts: attempts + 1, detail: outcome.ok ? undefined : 'Summary will be retried' });
      succeeded = true;
      return { ok: true, message: 'Done — the note is in Notes.' };
    } catch (e) {
      const cancelled = ac.signal.aborted;
      const error = cancelled ? 'cancelled' : msg(e);
      log(c.eventId, `failed: ${error}`);
      if (!placed) { try { fs.unlinkSync(meetImportMarkerPath(audioFile)); } catch { /* */ } }
      await stopRenewing();
      const now = deps.now();
      const prev = own?.body ?? workingClaim(c.eventId, self, deps.host, attempts, now);
      let body: ClaimBody;
      if (cancelled) {
        // Quitting is not a failure: let go (any Mac may take it, this one at
        // its next launch) without spending an attempt.
        body = { ...prev, state: 'waiting', attempts, lastError: error, updatedAt: now, retryAt: now, expiresAt: now };
        setJob(c, { state: 'waiting', attempts, retryAt: now, detail: 'Stopped when yCal quit — will continue' });
      } else if (isNoAccessError(e)) {
        // No account here may read the file: not counted (signing in again,
        // or the organizer sharing it, may fix it) — looked at again later.
        const retryAt = now + NO_ACCESS_RETRY_MS;
        body = { ...prev, state: 'waiting', attempts, lastError: error, updatedAt: now, retryAt, expiresAt: retryAt + MEET_IMPORT_CLAIM_TTL_MS };
        setJob(c, { state: 'needs-permission', retryAt, detail: `No account here may download the recording: ${error}` });
      } else {
        body = failedClaim(prev, attempts + 1, error, now);
        setJob(c, body.state === 'gave-up'
          ? { state: 'gave-up', attempts: attempts + 1, detail: error }
          : { state: 'waiting', attempts: attempts + 1, retryAt: body.retryAt, detail: error });
      }
      let reverted = false;
      try { await deps.claims.write(owner.accountId, ownName, body, own); reverted = true; } catch (we) { log(c.eventId, `claim update failed: ${msg(we)}`); }
      // A placed take is the only local record that the Drive claim still says
      // "done": it goes only once the claim is a retry again. Otherwise the
      // next sweep (sweepAndRevert) turns the claim back and deletes it.
      if (placed && reverted) deleteTake(deps.recordingsDir, base);
      else if (placed) log(c.eventId, 'take kept until its claim can be turned back into a retry');
      return { ok: false, message: `Failed: ${error}` };
    } finally {
      await stopRenewing();
      running.delete(c.eventId);
      for (const v of videos) { try { fs.unlinkSync(v); } catch { /* */ } }
      for (let i = 0; i < c.recordings.length; i++) {
        try { fs.unlinkSync(path.join(deps.workDir, `${safe}.${i}.mp4.part`)); } catch { /* */ }
        try { fs.unlinkSync(path.join(deps.workDir, `${safe}.${i}.mp4`)); } catch { /* */ }
      }
      try { fs.unlinkSync(staged); } catch { /* */ }
      // Delete the finished take now (it is no longer "running").
      if (succeeded) void sweepAndRevert();
      emit();
    }
  }

  /**
   * Delete finished imports from this Mac: done, uploaded, nothing pending.
   * An import with audio but no transcript and nothing pending FAILED in a
   * run this module did not watch (resumed at launch after a quit): it is
   * deleted too, and returned so its claim — "done" since the audio landed —
   * goes back to a retry (sweepAndRevert).
   */
  function sweepTakes(): number {
    return sweepCollect().removed;
  }

  function sweepCollect(): { removed: number; abandoned: Array<{ eventId: string; accountId: string | null; base: string }> } {
    const abandoned: Array<{ eventId: string; accountId: string | null; base: string }> = [];
    let names: string[];
    try { names = fs.readdirSync(deps.recordingsDir); } catch { return { removed: 0, abandoned }; }
    let removed = 0;
    for (const n of names) {
      if (!n.endsWith('.meet-import.json')) continue;
      const base = n.slice(0, -'.meet-import.json'.length);
      const audio = path.join(deps.recordingsDir, `${base}.m4a`);
      const eventId = eventIdInName(base) ?? base;
      if (running.has(eventId) || deps.inPipeline(eventId)) continue;
      const has = (suffix: string) => fs.existsSync(path.join(deps.recordingsDir, base + suffix));
      if (has('.post-pending.json') || has('.upload-pending.json')) continue;
      if (has('.summary-pending.json')) {
        let age = 0;
        try { age = deps.now() - fs.statSync(path.join(deps.recordingsDir, base + '.summary-pending.json')).mtimeMs; } catch { /* */ }
        if (age < STALE_SUMMARY_PENDING_MS) continue;
      }
      if (!fs.existsSync(audio) && !has('.transcript.txt')) { deleteTake(deps.recordingsDir, base); continue; }
      if (!has('.transcript.txt')) {
        // Kept until its claim is turned back into a retry (sweepAndRevert):
        // deleted first, an offline sweep would lose the only record of it.
        let accountId: string | null = null;
        try { accountId = (JSON.parse(fs.readFileSync(path.join(deps.recordingsDir, n), 'utf8')) as { accountId?: string }).accountId ?? null; } catch { /* */ }
        abandoned.push({ eventId, accountId, base });
        continue;
      }
      const k = deleteTake(deps.recordingsDir, base);
      if (k > 0) {
        removed++;
        deps.log(`meet-import(${eventId}) local take deleted (${k} files) — the note stays in the archive`);
        try { deps.onTakeDeleted?.(eventId); } catch { /* */ }
      }
    }
    return { removed, abandoned };
  }

  async function sweepAndRevert(): Promise<number> {
    const swept = sweepCollect();
    let removed = swept.removed;
    for (const a of swept.abandoned) {
      try {
        if (a.accountId) {
          const name = claimFileName(a.eventId, deps.deviceId());
          const mine = (await claimsFor(a.accountId, a.eventId)).find((f) => f.name === name);
          if (mine?.body && mine.body.state !== 'waiting' && mine.body.state !== 'gave-up') {
            const body = failedClaim(mine.body, mine.body.attempts + 1, 'processing failed after a relaunch', deps.now());
            await deps.claims.write(a.accountId, name, body, mine);
          }
        }
      } catch (e) {
        // Offline: keep the take (and so this record) for the next sweep.
        log(a.eventId, `claim could not be turned back into a retry yet: ${msg(e)}`);
        continue;
      }
      const k = deleteTake(deps.recordingsDir, a.base);
      if (k > 0) {
        removed++;
        log(a.eventId, `processing failed after a relaunch — take deleted (${k} files), claim back to a retry`);
        try { deps.onTakeDeleted?.(a.eventId); } catch { /* */ }
      }
    }
    return removed;
  }

  async function refreshScopes(): Promise<void> {
    for (const a of deps.accounts()) {
      const scopes = await deps.scopes(a.id);
      accountStates.set(a.id, { email: a.email, scope: deps.scopeStateOf(scopes) });
    }
  }

  async function pruneClaims(accountId: string, all: ClaimFile[]): Promise<void> {
    const old = await Promise.all(all.map((f) => deps.claims.read(accountId, f)));
    for (const f of claimsToPrune(old, deps.now())) {
      try { await deps.claims.remove(accountId, f.fileId); } catch { /* next time */ }
    }
  }

  async function scanOnce(): Promise<void> {
    if (stopped) return;
    const now = deps.now();
    for (const [id, j] of jobs) if (now - j.updatedAt > JOB_RETAIN_MS) jobs.delete(id);
    await sweepAndRevert();
    if (!deps.enabled()) { lastScanError = null; emit(); return; }
    const cap = deps.capable();
    if (!cap.ok) { lastScanError = `This Mac cannot transcribe: ${cap.reason ?? 'recorder not set up'}`; emit(); return; }
    scanning = true;
    emit();
    try {
      await refreshScopes();
      const timeMin = Math.max(deps.since(), now - MEET_IMPORT_LOOKBACK_MS);
      const timeMax = now - MEET_IMPORT_MIN_AGE_MS;
      if (timeMax <= timeMin) { lastScanAt = now; lastScanError = null; return; }
      const byEvent = new Map<string, SeenCandidate[]>();
      const errors: string[] = [];
      for (const a of deps.accounts()) {
        try {
          for (const c of await deps.listCandidates(a.id, timeMin, timeMax)) {
            const list = byEvent.get(c.eventId) ?? [];
            list.push(c);
            byEvent.set(c.eventId, list);
          }
        } catch (e) {
          errors.push(`${a.email}: ${msg(e)}`);
        }
      }
      const ordered = [...byEvent.values()].sort((x, y) => x[0].end - y[0].end);
      for (const seen of ordered) {
        // Turned off mid-scan: start nothing more (the running one finishes).
        if (stopped || !deps.enabled()) break;
        const c = claimAccountOf(seen);
        const el = await eligibility(c, false, false);
        if (!el.ok) {
          if (!QUIET_SKIPS.has(el.reason)) setJob(c, { state: 'skipped', detail: el.reason });
          continue;
        }
        try {
          await runOne(seen, { manual: false, force: false });
        } catch (e) {
          // Claim store unreachable and the like: nothing was taken, try next scan.
          log(c.eventId, `not started: ${msg(e)}`);
          setJob(c, { state: 'failed', detail: msg(e) });
        }
      }
      for (const a of deps.accounts()) {
        try { await pruneClaims(a.id, await deps.claims.listAll(a.id)); } catch { /* next scan */ }
      }
      lastScanAt = deps.now();
      lastScanError = errors.length > 0 ? errors.join('; ') : null;
      if (errors.length > 0) deps.log(`meet-import scan: ${lastScanError}`);
    } catch (e) {
      lastScanError = msg(e);
      deps.log(`meet-import scan failed: ${lastScanError}`);
    } finally {
      scanning = false;
      emit();
    }
  }

  return {
    status,
    /** One scan (queued behind any running import). */
    scan: () => serial(scanOnce),
    sweepTakes,
    sweepAndRevert,
    /**
     * `ycal recordings from-meet <eventId>`: check, claim and start one
     * meeting now. Resolves once it has started (or was refused); the import
     * itself runs on in the queue — follow it in status().
     */
    async request(eventId: string, opts: { force?: boolean; reprocess?: boolean; extraContext?: string } = {}): Promise<ImportRequestResult> {
      if (!deps.enabled()) return { ok: false, reason: 'disabled', message: 'Meet recording notes are turned off (recorderMeetImport.enabled).' };
      const cap = deps.capable();
      if (!cap.ok) return { ok: false, reason: 'not-capable', message: `This Mac cannot transcribe: ${cap.reason ?? 'recorder not set up'}` };
      if (running.has(eventId) || queued.has(eventId)) return { ok: false, reason: 'busy', message: 'Already in progress.' };
      await refreshScopes();
      const seen: SeenCandidate[] = [];
      for (const a of deps.accounts()) {
        const c = await deps.getCandidate(a.id, eventId);
        if (c) seen.push(c);
      }
      if (seen.length === 0) {
        return { ok: false, reason: 'not-found', message: opts.reprocess
          ? 'The event no longer carries its Meet recording (or no signed-in account can see the event), so it can\'t be downloaded again.'
          : 'No signed-in account sees a Meet recording on this event.' };
      }
      const c = claimAccountOf(seen);
      if (opts.reprocess) {
        // Say why now, rather than after a queue wait: the recording lives in
        // the organizer's Drive and may be gone or no longer shared.
        const able = seen.filter((s) => accountStates.get(s.accountId)?.scope === 'ok');
        if (able.length === 0) {
          return { ok: false, reason: 'no-permission', message: 'No account on this Mac may read Drive — sign in again (Settings → Recording) to download the recording again.' };
        }
        for (const r of c.recordings) {
          let why: string | null = null;
          for (const a of able) {
            const p = await deps.probe(a.accountId, r.fileId);
            if (p.ok) { why = null; break; }
            why = p.reason;
          }
          if (why) return { ok: false, reason: 'unavailable', message: `The Meet recording can't be downloaded: ${why}` };
        }
      }
      const el = await eligibility(c, true, !!opts.force);
      if (!el.ok) {
        const why: Record<string, string> = {
          'local-take': 'This Mac already has a recording of it.',
          'in-pipeline': 'It is being recorded or processed right now.',
          archived: 'It already has a note (use --force to replace an earlier import).',
          'archive-unknown': 'Could not check Drive for an existing note — try again.',
          'all-day': 'All-day events are not meetings.',
          'no-recording': 'The event carries no Meet recording.',
        };
        return { ok: false, reason: el.reason, message: why[el.reason] ?? el.reason };
      }
      // The claims answer "already made" / "another Mac is on it" right away.
      try {
        const v = judgeClaims(await claimsFor(c.accountId, c.eventId), deps.deviceId(), deps.now(), { manual: true, force: !!opts.force });
        if (v.action === 'skip') {
          return { ok: false, reason: v.reason, message: v.reason === 'held-by-peer'
            ? 'Another Mac is handling this meeting.' : 'Already made from the recording (use --force to make it again).' };
        }
      } catch (e) {
        return { ok: false, reason: 'archive-unknown', message: `Could not read the claims on Drive: ${msg(e)}` };
      }
      setJob(c, { state: 'queued', manual: true, detail: undefined });
      const busy = running.size > 0 || scanning;
      queued.add(eventId);
      void serial(async () => {
        try {
          if (!deps.enabled() || stopped) {
            setJob(c, { state: 'skipped', detail: 'Turned off before it started' });
            return;
          }
          const r = await runOne(seen, { manual: true, force: !!opts.force, extraContext: opts.extraContext });
          if (!r.ok) setJob(c, { detail: r.message });
        } catch (e) {
          setJob(c, { state: 'failed', detail: msg(e) });
        } finally {
          queued.delete(eventId);
        }
      });
      return {
        ok: true,
        message: `${busy ? 'Queued' : 'Started'} "${c.title}" — follow it with \`ycal recordings from-meet --status\`.`,
      };
    },
    /** Abort whatever is downloading / extracting (app quit). */
    stop(): void {
      stopped = true;
      for (const ac of running.values()) ac.abort();
    },
  };
}

export type MeetImporter = ReturnType<typeof createMeetImporter>;

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
