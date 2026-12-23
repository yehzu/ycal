// yCal — cloud-aware file store.
//
// Files written through this module live in iCloud Drive when the user has
// the iCloud Drive folder available AND has the storage preference set to
// 'icloud'. Otherwise they live in the local userData dir. The same file
// name is used in both locations, so toggling between them just swaps the
// directory we read from / write to.
//
// Today this backs:
//   * `rhythm.json`            — wake/sleep
//   * `tasks-schedule.json`    — Todoist-task local schedule overlay
//   * `settings.json`          — UI prefs, calendar visibility, weather URL
//   * `task-provider.json`     — active task backend (separate so older yCal
//                                builds cannot normalize unknown provider ids)
//   * `tasks.md`               — markdown-provider task store
//   * `voiceprints.json` / `meeting-voices.json` — 記住講者的聲音 library and
//                                per-meeting speaker vectors (voiceprintStore;
//                                merged per key, never overwritten)
//
// The `cloudStorage` preference itself lives in `device.json` (per-device,
// userData) so we can read settings.json from the right location without
// bootstrapping ourselves into a circular import.
//
// Adding a new file: register the filename in `CLOUD_FILES`, then read /
// write through `readJson` / `writeJson` (or `readText` / `writeText` for
// non-JSON payloads).
//
// Synced DIRECTORIES (`CLOUD_DIRS`) hold variable file names — one file per
// device, `<dir>/<deviceId>.json`. Each device writes ONLY its own file
// (`writeOwnDirFile`) and reads every peer's (`listDirFiles`). They get the
// same routing, toggle move, startup migration and watcher as CLOUD_FILES,
// but through their own handler sets (`onCloudDirChange` / `onCloudDirWrite`)
// so existing file subscribers never see a directory entry. The directory
// is created only by the first write — a user with nothing to write sees
// no new folder.

import { app } from 'electron';
import {
  accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync,
  renameSync, unlinkSync, unwatchFile, watchFile,
  writeFileSync,
} from 'node:fs';
import { readdir as readdirAsync, readFile as readFileAsync, stat as statAsync } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CloudStorage, CloudStorageInfo } from '@shared/types';
import { getCloudStoragePref, getDeviceId, getDirSeqHigh, peekDeviceId, raiseDirSeqHigh, setCloudStoragePref } from './device';

// iCloud Drive evicts a file by replacing `<name>` with `.<name>.icloud`.
// Such a file is PRESENT but not readable: never "missing" (a write there
// would race the real bytes coming back down).
function placeholderOf(p: string): string {
  return path.join(path.dirname(p), `.${path.basename(p)}.icloud`);
}
function isEvicted(p: string): boolean {
  return !existsSync(p) && existsSync(placeholderOf(p));
}

const ICLOUD_ROOT = path.join(
  os.homedir(), 'Library/Mobile Documents/com~apple~CloudDocs',
);
const ICLOUD_DIR = path.join(ICLOUD_ROOT, 'yCal');

export function isIcloudAvailable(): boolean {
  if (process.platform !== 'darwin') return false;
  if (!existsSync(ICLOUD_ROOT)) return false;
  // Read-access check only. We DELIBERATELY do NOT require W_OK — on an
  // unsigned app launched from Finder on recent macOS, TCC silently
  // denies W_OK on iCloud Drive even when read access is fine. If we
  // gated availability on W_OK, the app would silently fall back to
  // userData and read STALE local copies while iCloud held the truth.
  // Failing reads-from-iCloud-into-renderer is the worst case; failing
  // writes-out is loud (writeAtomic throws, IPC surfaces the error).
  try {
    accessSync(ICLOUD_ROOT, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

function effectiveDir(): { dir: string; effective: CloudStorage } {
  const pref = getCloudStoragePref();
  if (pref === 'icloud' && isIcloudAvailable()) {
    return { dir: ICLOUD_DIR, effective: 'icloud' };
  }
  return { dir: app.getPath('userData'), effective: 'local' };
}

export function pathFor(filename: string): { path: string; effective: CloudStorage } {
  const { dir, effective } = effectiveDir();
  return { path: path.join(dir, filename), effective };
}

export function getStorageInfo(): CloudStorageInfo {
  const { dir, effective } = effectiveDir();
  return {
    effective,
    preferred: getCloudStoragePref(),
    dir,
    icloudAvailable: isIcloudAvailable(),
  };
}

// Move every cloud-stored file across when the preference changes. We copy
// rather than rename so a botched move can be backed out by hand — the old
// file just sits where it was.
export function setStorage(
  pref: CloudStorage, filenames: string[],
): CloudStorageInfo {
  const before = effectiveDir();
  setCloudStoragePref(pref);
  const after = effectiveDir();
  if (after.dir !== before.dir) {
    for (const name of filenames) {
      const src = path.join(before.dir, name);
      if (!existsSync(src)) continue;
      try {
        const data = readFileSync(src, 'utf-8');
        const dst = path.join(after.dir, name);
        if (isEvicted(dst)) continue; // iCloud is bringing its copy back down
        mkdirSync(path.dirname(dst), { recursive: true });
        writeFileSync(dst, data, 'utf-8');
      } catch (e) {
        // Don't tank the toggle just because one file copy failed; log it.
        console.error('[yCal] cloud move failed for', name, e);
      }
    }
    copyDirsAcross(before.dir, after.dir, false, after.effective === 'icloud');
    // The active dir just moved — repoint the watcher so we observe
    // changes at the new location instead of the old one.
    rebuildCloudWatcher();
  }
  return getStorageInfo();
}

// Last-known body per cloud-routed filename. Maintained on every read AND
// every write. The watcher uses it to suppress no-op notifications: if we
// just wrote v3 ourselves, the watcher's next poll will see the same v3
// and skip emitting a "file changed" event (we already know). It also
// suppresses the round-trip when a renderer applies a remote update and
// then auto-writes the identical state back: writeJson sees lastSeen ===
// new body and skips the disk hit entirely.
const lastSeen = new Map<string, string>();

export function readJson<T>(filename: string, fallback: T): T {
  const { path: p } = pathFor(filename);
  if (!existsSync(p)) return fallback;
  try {
    const body = readFileSync(p, 'utf-8');
    lastSeen.set(filename, body);
    return JSON.parse(body) as T;
  } catch {
    return fallback;
  }
}

// "Did the file actually exist and parse?" Differentiates first-run
// (`missing` — caller may safely write fresh defaults) from a transient
// iCloud read failure (`corrupt` — callers MUST refuse to write, or
// they will cement the empty-defaults state and clobber the user's real
// data on disk). The bug we're guarding against: iCloud Drive briefly
// serves a 0-byte placeholder during sync, parse fails, every getter
// returns DEFAULTS, and any write that follows merges-into-defaults
// before iCloud restores the real bytes.
export type ReadStatus = 'ok' | 'missing' | 'corrupt';
export function readJsonStrict<T>(filename: string): {
  status: ReadStatus; data: T | null;
} {
  const { path: p } = pathFor(filename);
  if (!existsSync(p)) return { status: isEvicted(p) ? 'corrupt' : 'missing', data: null };
  let body: string;
  try {
    body = readFileSync(p, 'utf-8');
  } catch {
    return { status: 'corrupt', data: null };
  }
  if (!body) return { status: 'corrupt', data: null };
  try {
    const data = JSON.parse(body) as T;
    lastSeen.set(filename, body);
    return { status: 'ok', data };
  } catch {
    return { status: 'corrupt', data: null };
  }
}

// Atomic write via tmp-sibling + rename. iCloud Drive briefly locks the
// live file mid-sync, which makes a plain truncate-and-write hit EPERM.
// rename(2) on the same filesystem doesn't need to open the destination,
// so it slips past that lock window. We also retry a few times because
// the upload window can straddle a single attempt.
const ATTEMPTS = 4;
const _waitBuf = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms: number): void {
  Atomics.wait(_waitBuf, 0, 0, ms);
}

function writeAtomic(
  filename: string, body: string,
  notify: (body: string) => void = (b) => notifyFileWrite(filename, b),
): void {
  // Content-dedupe: if the new body matches what we last saw on disk,
  // there's nothing to write. This is the primary loop-breaker for the
  // remote-update path — renderer receives v2 → applies → auto-save
  // effect tries to write v2 → we no-op here.
  if (lastSeen.get(filename) === body) return;
  const { path: p, effective } = pathFor(filename);
  mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  let lastErr: unknown = null;
  for (let i = 0; i < ATTEMPTS; i++) {
    try {
      writeFileSync(tmp, body, 'utf-8');
      renameSync(tmp, p);
      lastSeen.set(filename, body);
      // Notify any local-write subscribers (e.g. driveSync's push
      // debouncer). Without this, the file watcher misses local writes
      // because its diff check sees lastSeen has already been updated
      // by the line above. The watcher continues to be the right hook
      // for REMOTE iCloud-delivered changes; this hook is for LOCAL
      // ones (drag-to-schedule, settings toggle, etc.).
      notify(body);
      return;
    } catch (e) {
      lastErr = e;
      try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* best-effort */ }
      if (i < ATTEMPTS - 1) sleepSync(75 * (i + 1));
    }
  }
  const hint = effective === 'icloud'
    ? ' (iCloud Drive may be syncing this file — try again in a moment, or switch storage to Local in Settings → Sync)'
    : '';
  throw new Error(
    `cloudStore: failed to write ${filename}${hint}: ${
      lastErr instanceof Error ? lastErr.message : String(lastErr)
    }`,
  );
}

function notifyFileWrite(filename: string, body: string): void {
  for (const h of writeHandlers) {
    try { h(filename, body); } catch (e) {
      console.error('[yCal] cloud file write handler error', e);
    }
  }
}

export function writeJson<T>(filename: string, data: T): void {
  writeAtomic(filename, JSON.stringify(data, null, 2));
}

export function readText(filename: string, fallback: string): string {
  const { path: p } = pathFor(filename);
  if (!existsSync(p)) return fallback;
  try {
    const body = readFileSync(p, 'utf-8');
    lastSeen.set(filename, body);
    return body;
  } catch {
    return fallback;
  }
}

/// Raw body bytes if the file exists; null otherwise. Used by Drive sync
/// to push the *current* on-disk state without re-encoding through the
/// JSON / settings layer (which would risk format drift between push and
/// what the file actually contains).
export function readRaw(filename: string): string | null {
  const { path: p } = pathFor(filename);
  if (!existsSync(p)) return null;
  try {
    const body = readFileSync(p, 'utf-8');
    lastSeen.set(filename, body);
    return body;
  } catch {
    return null;
  }
}

export function writeText(filename: string, body: string): void {
  writeAtomic(filename, body);
}

// One-shot startup migration: when upgrading to a build that adds new
// entries to CLOUD_FILES (e.g. settings.json moves into the synced set),
// the user may already have those files in userData but not in iCloud.
// If iCloud is the active storage and the iCloud-side copy is missing,
// copy the userData-side copy across so the renderer doesn't see a
// reset on first launch after the upgrade.
export function migrateMissingToCloud(): void {
  const pref = getCloudStoragePref();
  if (pref !== 'icloud') return;
  if (!isIcloudAvailable()) return;
  for (const name of CLOUD_FILES) {
    const local = path.join(app.getPath('userData'), name);
    const cloud = path.join(ICLOUD_DIR, name);
    if (existsSync(cloud) || isEvicted(cloud)) continue;
    if (!existsSync(local)) continue;
    try {
      mkdirSync(path.dirname(cloud), { recursive: true });
      writeFileSync(cloud, readFileSync(local, 'utf-8'), 'utf-8');
    } catch (e) {
      console.error('[yCal] startup cloud migration failed for', name, e);
    }
  }
  copyDirsAcross(app.getPath('userData'), ICLOUD_DIR, true, true);
}

// List of filenames that follow the user across devices via the storage
// toggle. Add any new cloud-stored files here AND register them above in
// the file-purpose comment so future maintainers know what travels.
export const CLOUD_FILES = [
  'rhythm.json',
  'tasks-schedule.json',
  'settings.json',
  'task-provider.json',
  'tasks.md',
  'glossary.json',
  'people.md',
  // Per-note correction overlay for the Notes view (status, inline edits,
  // speaker renames, resolved terms, highlights) keyed by eventId. The
  // base note is rebuilt from the recording archive; only the corrections
  // travel here so they survive a reprocess and follow the user across Macs.
  'meeting-notes.json',
  // Intents (intentsStore): the intent tree and which meeting was for
  // which intent (+ series rules). Both merged per entry with clocks, like
  // meeting-notes.json; neither exists until the first intent is created.
  'intents.json',
  'event-intents.json',
  // 記住講者的聲音 (voiceprintStore): the voiceprint library and the last
  // 30 days of per-meeting speaker vectors. Both merged per key with
  // tombstones, like meeting-notes.json; neither exists until the setting
  // is turned on.
  // Which messages belong to which intent (connectorRefsStore) — ids and
  // links only, never a message's text. Merged per entry, like intents.json;
  // doesn't exist until the first message is sent.
  'connector-refs.json',
  // Which part of a format meeting's note belongs to which intent
  // (intentSegmentsStore). Merged per entry, like intents.json; doesn't exist
  // until the first note is split.
  'intent-segments.json',
  'voiceprints.json',
  'meeting-voices.json',
];

// ── Cross-device file watcher ────────────────────────────────────────
//
// fs.watchFile (poll-based) over fs.watch (FSEvents) is a deliberate
// choice for iCloud Drive. FSEvents on iCloud-synced replacements is
// unreliable in practice — Apple replaces files atomically via rename,
// and depending on whether the placeholder was downloaded or evicted,
// the event sometimes never fires in the receiving process. Polling
// stat() every 1.5s gives us a ceiling on the worst-case detection lag
// with no missed events. The cost (one stat per file per poll) is
// negligible at our scale (4 files).
//
// The watcher is started by main on app boot and rebuilt on storage
// toggle (effectiveDir() may have moved). Handlers fire only when the
// new body differs from `lastSeen` — so our own writes never echo back
// as remote changes.

type CloudFileHandler = (filename: string, body: string) => void;
const handlers = new Set<CloudFileHandler>();
/// Subscribers notified after a successful LOCAL writeAtomic (e.g. for
/// driveSync's push trigger). Separate from `handlers`, which fires for
/// REMOTE changes detected by the file watcher. Loop prevention: the
/// dedup gate at the top of writeAtomic ensures handlers only fire when
/// the body actually differs from the last-known on-disk body.
const writeHandlers = new Set<CloudFileHandler>();

let watchedDir: string | null = null;

export function onCloudFileChange(handler: CloudFileHandler): () => void {
  handlers.add(handler);
  return () => { handlers.delete(handler); };
}

/// Subscribe to local-write notifications. Fires immediately after a
/// cloudStore.writeJson / writeText that produced a content change (the
/// dedup gate gates this, so a no-op write doesn't re-trigger).
export function onCloudFileWrite(handler: CloudFileHandler): () => void {
  writeHandlers.add(handler);
  return () => { writeHandlers.delete(handler); };
}

function pollListener(filename: string): () => void {
  return () => {
    // ASYNC read deliberately. fs.watchFile fires from the main thread,
    // and a sync readFile here would block the event loop while macOS
    // materializes an iCloud Drive placeholder — which on an unsigned
    // app launched from Finder can hang indefinitely waiting on TCC.
    void (async () => {
      let body: string;
      try {
        const { path: p } = pathFor(filename);
        if (!existsSync(p)) return;
        body = await readFileAsync(p, 'utf-8');
      } catch {
        return;
      }
      // 0-byte read is almost always an iCloud Drive placeholder during a
      // sync transition — never a legitimate body for any CLOUD_FILES
      // entry. Don't update lastSeen and don't fire handlers; the next
      // poll will see the real bytes once iCloud finishes materializing.
      // Without this guard, driveSync's queuePush echoes the empty body
      // up to Drive and any cross-device pull blindly writes 0 bytes
      // locally (the bug that wiped iOS's tasks-schedule.json on 2026-05-08).
      if (!body) return;
      if (lastSeen.get(filename) === body) return;
      lastSeen.set(filename, body);
      for (const h of handlers) {
        try { h(filename, body); } catch (e) {
          console.error('[yCal] cloud file watcher handler error', e);
        }
      }
    })();
  };
}

const watcherCallbacks = new Map<string, ReturnType<typeof pollListener>>();

function detachWatcher(): void {
  if (!watchedDir) return;
  for (const [name, cb] of watcherCallbacks) {
    try { unwatchFile(path.join(watchedDir, name), cb); } catch { /* ignore */ }
  }
  watcherCallbacks.clear();
  if (dirPollTimer) clearInterval(dirPollTimer);
  dirPollTimer = null;
  watchedDir = null;
}

function attachWatcher(): void {
  const { dir } = effectiveDir();
  if (watchedDir === dir) return;
  detachWatcher();
  watchedDir = dir;
  for (const name of CLOUD_FILES) {
    const cb = pollListener(name);
    watcherCallbacks.set(name, cb);
    // 1500ms — under iCloud's typical sync delivery window so the user
    // sees a remote change within a couple of seconds. watchFile is
    // tolerant of files that don't yet exist; stat returns size 0 and
    // we no-op on read failure until the file appears.
    try {
      watchFile(path.join(dir, name), { interval: 1500, persistent: false }, cb);
    } catch (e) {
      console.error('[yCal] failed to watch', name, e);
    }
  }
  // Synced directories: fs.watchFile can't watch a set of names we don't
  // know yet, so poll readdir + stat on the same 1.5s cadence instead.
  // A missing directory is simply "no peers yet" (readdir fails quietly).
  dirPollTimer = setInterval(() => { void pollCloudDirs(); }, 1500);
  dirPollTimer.unref?.();
}

export function startCloudWatcher(): void {
  // Just attach watchers — no synchronous file reads here. The seed
  // step used to readFileSync each CLOUD_FILES entry to pre-populate
  // lastSeen, but on macOS, an unsigned app launched from Finder
  // doesn't yet hold TCC for iCloud Drive — so the FIRST sync read of
  // any iCloud-routed file on first launch can block the event loop
  // indefinitely while macOS materializes the placeholder. Result:
  // app hangs before the window even shows.
  //
  // lastSeen is populated lazily instead — by the IPC handlers'
  // existing readJson/readText calls (which run after the renderer is
  // up and can survive a slow path), and by the watcher's own async
  // pollListener if the file changes. The trade-off: on first boot
  // the watcher may fire one "newly observed file" event per file
  // before the IPC reads catch up. Renderer applies idempotently so
  // it's a no-op render cost.
  attachWatcher();
}

// Repoint the watcher after the user toggles cloudStorage. Called from
// setStorage() below so the new effective directory is the one we poll.
export function rebuildCloudWatcher(): void {
  // Drop the lastSeen map — content read from the new dir might differ
  // from what we remember in the old dir, and we WANT to fire a
  // "changed" event when the new dir's contents are different (so the
  // renderer picks up the post-toggle state).
  lastSeen.clear();
  dirStats.clear();
  attachWatcher();
}

// ── Synced directories (variable file names, one file per device) ─────
//
// First user: `intent-ops/` — an append-only intent history per device. Each device
// writes ONLY `<dir>/<ownDeviceId>.json` and reads every peer's file. File
// keys inside this module are `<dir>/<name>` (so they share `lastSeen` and
// writeAtomic with CLOUD_FILES without ever colliding with a plain name).

export const CLOUD_DIRS = ['intent-ops'] as const;
export type CloudDir = typeof CLOUD_DIRS[number];

export interface DirFile { name: string; body: string }
type CloudDirHandler = (dir: CloudDir, name: string, body: string) => void;
const dirChangeHandlers = new Set<CloudDirHandler>();
const dirWriteHandlers = new Set<CloudDirHandler>();

// Per-entry stat fingerprint (`mtimeMs:size`) from the last poll, so a
// poll only reads files whose stat moved. Body equality vs lastSeen is
// still the real gate — the fingerprint is just to avoid re-reading.
const dirStats = new Map<string, string>();
let dirPollTimer: ReturnType<typeof setInterval> | null = null;

const dirKey = (dir: string, name: string): string => `${dir}/${name}`;

// A peer file name we accept: `<id>.json`, no hidden / iCloud-evicted
// placeholders (`.<name>.icloud`), no writeAtomic tmp siblings.
// A device's history may span SEGMENTS: `<id>.json` plus `<id>.<n>.json`
// (written when the device's own file reads as missing but it wrote before
// — e.g. iCloud hasn't listed it yet — so a missing file is never
// overwritten with a shorter one). Readers union every segment.
const PEER_FILE_RE = /^[A-Za-z0-9-]{8,64}(\.\d{1,16})?\.json$/;
export function isDirEntryName(name: string): boolean {
  return PEER_FILE_RE.test(name);
}

/// Whether `name` is one of THIS device's files (base or a segment). Never mints the id.
export function isOwnDirName(name: string): boolean {
  const id = peekDeviceId();
  if (!id) return false;
  return name === `${id}.json` || (name.startsWith(`${id}.`) && /^\.\d{1,16}\.json$/.test(name.slice(id.length)));
}

/// A fresh segment name for this device (write paths only; mints the id).
export function ownDirSegmentName(n: number): string {
  return `${getDeviceId()}.${Math.max(1, Math.floor(n))}.json`;
}

// Name of this device's file, minting the device id if needed — write
// paths only.
export function ownDirFileName(): string {
  return `${getDeviceId()}.json`;
}

// Same, but null when no id exists yet (= this device never wrote a dir
// file). Read / poll / pull paths use this so they never mint an id.
export function peekOwnDirFileName(): string | null {
  const id = peekDeviceId();
  return id ? `${id}.json` : null;
}

export function dirPathFor(dir: CloudDir): { path: string; effective: CloudStorage } {
  const { dir: base, effective } = effectiveDir();
  return { path: path.join(base, dir), effective };
}

export function onCloudDirChange(handler: CloudDirHandler): () => void {
  dirChangeHandlers.add(handler);
  return () => { dirChangeHandlers.delete(handler); };
}

export function onCloudDirWrite(handler: CloudDirHandler): () => void {
  dirWriteHandlers.add(handler);
  return () => { dirWriteHandlers.delete(handler); };
}

function emit(set: Set<CloudDirHandler>, dir: CloudDir, name: string, body: string): void {
  for (const h of set) {
    try { h(dir, name, body); } catch (e) {
      console.error('[yCal] cloud dir handler error', e);
    }
  }
}

/// Atomically write THIS device's file in `dir`. Creates the directory on
/// first write only. Same content-dedupe as writeJson; fires
/// onCloudDirWrite (driveSync's push hook) only when bytes changed.
export function writeOwnDirFile(dir: CloudDir, body: string, segment?: string): void {
  const name = segment ?? ownDirFileName();
  if (!isOwnDirName(name)) throw new Error(`not this device's file: ${name}`);
  writeAtomic(dirKey(dir, name), body, (b) => emit(dirWriteHandlers, dir, name, b));
}

export function readOwnDirFile(dir: CloudDir): string | null {
  const name = peekOwnDirFileName();
  if (!name) return null;
  const p = path.join(dirPathFor(dir).path, name);
  if (!existsSync(p)) return null;
  try {
    const body = readFileSync(p, 'utf-8');
    if (body) lastSeen.set(dirKey(dir, name), body);
    return body;
  } catch {
    return null;
  }
}

export type OwnDirRead =
  | { status: 'none' }         // no device id yet: this device never wrote
  | { status: 'missing' }      // id exists, no file and no placeholder
  | { status: 'placeholder' }  // evicted by iCloud (`.<id>.json.icloud`)
  | { status: 'unreadable' }   // there, but empty / unreadable right now
  | { status: 'ok'; body: string };

/// This device's own file with the reason it can't be read. Callers must
/// treat everything but 'ok' / 'none' as "do not write" unless they know the
/// device never wrote (see getOwnDirSeqHigh).
export function readOwnDirFileStrict(dir: CloudDir, segment?: string): OwnDirRead {
  const name = segment ?? peekOwnDirFileName();
  if (!name || !peekOwnDirFileName()) return { status: 'none' };
  const p = path.join(dirPathFor(dir).path, name);
  if (!existsSync(p)) return { status: isEvicted(p) ? 'placeholder' : 'missing' };
  try {
    const body = readFileSync(p, 'utf-8');
    if (!body) return { status: 'unreadable' };
    lastSeen.set(dirKey(dir, name), body);
    return { status: 'ok', body };
  } catch {
    return { status: 'unreadable' };
  }
}

/// Peer entries of `dir` that exist but can't be read right now (evicted
/// placeholders, 0-byte mid-sync files), as `<id>.json` names.
export function dirPlaceholders(dir: CloudDir): string[] {
  const base = dirPathFor(dir).path;
  let names: string[];
  try { names = readdirSync(base); } catch { return []; }
  const out = new Set<string>();
  for (const n of names) {
    const m = /^\.(.+)\.icloud$/.exec(n);
    if (m && isDirEntryName(m[1]) && !names.includes(m[1])) { out.add(m[1]); continue; }
    if (!isDirEntryName(n)) continue;
    try { if (!readFileSync(path.join(base, n), 'utf-8')) out.add(n); } catch { out.add(n); }
  }
  return [...out].sort();
}

/// Highest seq this device ever wrote into `dir` (device.json, never synced).
export function getOwnDirSeqHigh(dir: CloudDir): number { return getDirSeqHigh(dir); }
export function raiseOwnDirSeqHigh(dir: CloudDir, seq: number): void { raiseDirSeqHigh(dir, seq); }

// Peer files that arrived through Drive while iCloud is the active storage
// are kept HERE (userData, never synced) instead of being written into the
// iCloud folder: only a file's author may write it there, or a stale copy
// from a non-author could replace the author's newer one through iCloud.
function peerCacheDir(dir: CloudDir): string | null {
  if (effectiveDir().effective !== 'icloud') return null;
  return path.join(app.getPath('userData'), 'peer-cache', dir);
}

function readDirBodies(base: string, dir: CloudDir, track: boolean): DirFile[] {
  let names: string[];
  try { names = readdirSync(base); } catch { return []; }
  const out: DirFile[] = [];
  for (const name of names.filter(isDirEntryName).sort()) {
    try {
      const body = readFileSync(path.join(base, name), 'utf-8');
      if (!body) continue; // iCloud placeholder mid-sync
      if (track) lastSeen.set(dirKey(dir, name), body);
      out.push({ name, body });
    } catch { /* unreadable right now — next read */ }
  }
  return out;
}

/// Every non-empty device file in `dir` (own included), sorted by name.
/// Missing directory → []. Never creates anything.
/// In iCloud mode the Drive-pulled peer cache is listed too: the same name
/// may then appear twice (callers union the CONTENT — op files are
/// append-only sets, so a union never loses anything).
export function listDirFiles(dir: CloudDir): DirFile[] {
  const out = readDirBodies(dirPathFor(dir).path, dir, true);
  const cache = peerCacheDir(dir);
  if (cache) out.push(...readDirBodies(cache, dir, false).filter((f) => !isOwnDirName(f.name)));
  return out;
}

/// THIS device's readable files in `dir` (base + segments), for pushes.
export function listOwnDirFiles(dir: CloudDir): DirFile[] {
  return readDirBodies(dirPathFor(dir).path, dir, false).filter((f) => isOwnDirName(f.name));
}

/// Store a PEER's file that arrived through a non-iCloud channel (Drive
/// pull) so local readers and the iCloud copy see it. Refuses our own
/// name (only this device authors that), empty bodies, and — because the
/// files are append-only — a body shorter than what is already on disk
/// (a stale Drive copy must not truncate a fresher iCloud one). Fires
/// onCloudDirChange when it wrote. Returns whether it wrote.
export function ingestPeerDirFile(dir: CloudDir, name: string, body: string): boolean {
  if (!isDirEntryName(name) || isOwnDirName(name) || !body) return false;
  const key = dirKey(dir, name);
  const p = path.join(dirPathFor(dir).path, name);
  const readOr = (f: string): string | null => { try { return existsSync(f) ? readFileSync(f, 'utf-8') : null; } catch { return null; } };
  const cur = readOr(p);
  if (cur === body) { lastSeen.set(key, body); return false; }
  if (cur && body.length < cur.length) return false;
  const cache = peerCacheDir(dir);
  if (cache) {
    // iCloud mode: never author a peer's file into iCloud (see peerCacheDir).
    const cp = path.join(cache, name);
    const cc = readOr(cp);
    if (cc === body || (cc && body.length < cc.length)) return false;
    mkdirSync(cache, { recursive: true });
    const tmp = `${cp}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, body, 'utf-8');
    renameSync(tmp, cp);
    emit(dirChangeHandlers, dir, name, body);
    return true;
  }
  writeAtomic(key, body, () => { /* not a local authoring write */ });
  emit(dirChangeHandlers, dir, name, body);
  return true;
}

// One poll over every registered directory. Exported for tests; the
// watcher runs it every 1.5s. Async throughout (same TCC reason as
// pollListener). Own file is skipped: only this device writes it, so any
// change there is our own write and must not echo.
export async function pollCloudDirs(): Promise<void> {
  for (const dir of CLOUD_DIRS) {
    const base = dirPathFor(dir).path;
    let names: string[];
    try { names = await readdirAsync(base); } catch { continue; }
    for (const name of names) {
      if (!isDirEntryName(name) || isOwnDirName(name)) continue;
      const key = dirKey(dir, name);
      const p = path.join(base, name);
      let fp: string;
      try {
        const st = await statAsync(p);
        if (st.size === 0) continue; // placeholder; don't record the stat
        fp = `${st.mtimeMs}:${st.size}`;
      } catch { continue; }
      if (dirStats.get(key) === fp) continue;
      let body: string;
      try { body = await readFileAsync(p, 'utf-8'); } catch { continue; }
      if (!body) continue;
      dirStats.set(key, fp);
      if (lastSeen.get(key) === body) continue;
      lastSeen.set(key, body);
      emit(dirChangeHandlers, dir, name, body);
    }
  }
}

// Copy directory entries from `fromBase` to `toBase`. Never replaces an
// evicted (`.icloud`) destination or a LONGER one (files are append-only,
// so shorter = staler); `onlyMissing` (startup migration) also skips any
// destination that exists. Into iCloud (`toIcloud`) only THIS device's own
// file is copied — a peer's file may be written there only by its author.
// A destination directory is created only when there is a file to copy.
function copyDirsAcross(fromBase: string, toBase: string, onlyMissing: boolean, toIcloud: boolean): void {
  for (const dir of CLOUD_DIRS) {
    let names: string[];
    try { names = readdirSync(path.join(fromBase, dir)); } catch { continue; }
    for (const name of names.filter(isDirEntryName)) {
      if (toIcloud && !isOwnDirName(name)) continue;
      const src = path.join(fromBase, dir, name);
      const dst = path.join(toBase, dir, name);
      if (isEvicted(dst)) continue;
      if (onlyMissing && existsSync(dst)) continue;
      try {
        const data = readFileSync(src, 'utf-8');
        if (!data) continue;
        let cur = '';
        try { cur = existsSync(dst) ? readFileSync(dst, 'utf-8') : ''; } catch { continue; }
        if (cur.length >= data.length) continue;
        mkdirSync(path.dirname(dst), { recursive: true });
        writeFileSync(dst, data, 'utf-8');
      } catch (e) {
        console.error('[yCal] cloud dir copy failed for', dir, name, e);
      }
    }
  }
}

// Drive appdata is flat (no folders): a directory entry travels as
// `<dir>__<name>`. No CLOUD_FILES entry contains `__`, so the namespaces
// cannot collide.
const DRIVE_SEP = '__';
export function driveNameForDirFile(dir: CloudDir, name: string): string {
  return `${dir}${DRIVE_SEP}${name}`;
}
export function dirFileForDriveName(driveName: string): { dir: CloudDir; name: string } | null {
  for (const dir of CLOUD_DIRS) {
    const prefix = `${dir}${DRIVE_SEP}`;
    if (!driveName.startsWith(prefix)) continue;
    const name = driveName.slice(prefix.length);
    return isDirEntryName(name) ? { dir, name } : null;
  }
  return null;
}
