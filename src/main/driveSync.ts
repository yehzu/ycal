// yCal — Google Drive cross-device sync.
//
// Layered ON TOP of cloudStore. The user's source-of-truth files still live
// on disk (in iCloud Drive or userData, per their cloudStorage pref).
// Drive sync mirrors them through the per-app `appdata` folder so a phone
// running iOS yCal sees the same state.
//
// Two flows:
//   * Local change → cloudStore writes → onCloudFileChange fires →
//     debounced push to Drive (1.5s window).
//   * Drive change → pull (on launch + every 5 min + manual) → write to
//     cloudStore → cloudStore's lastSeen + the dedup gate here keep the
//     watcher from echoing the just-applied change back to Drive.
//
// `lastSeen[filename]` is the byte body we last observed on the Drive
// SIDE for each file. The dedup gate fires whenever a candidate push or
// pull body matches lastSeen — that's the loop breaker. Mirrors iOS
// DriveSyncStore semantics so the two stay coherent.
//
// Synced directories (cloudStore.CLOUD_DIRS, e.g. `intent-ops/`) ride the
// same channel. appdata is flat, so `<dir>/<name>` travels as Drive name
// `<dir>__<name>` (cloudStore.driveNameForDirFile). This device pushes ONLY
// its own file (onCloudDirWrite only ever fires for it) and pulls every
// peer's file into the local directory via cloudStore.ingestPeerDirFile.
// `lastSeen` is keyed by the Drive name for these entries.

import type { BrowserWindow } from 'electron';
import { authClientForAccount } from './auth';
import { getAccount } from './tokenStore';
import {
  CLOUD_FILES, dirFileForDriveName, driveNameForDirFile, ingestPeerDirFile,
  isOwnDirName, listOwnDirFiles, onCloudDirWrite, onCloudFileChange, onCloudFileWrite,
  readRaw, writeJson, writeText, CLOUD_DIRS,
} from './cloudStore';
import { ingestRemoteOverlay } from './tasksStore';
import { ingestRemoteNotesOverlay, NOTES_OVERLAY_FILE } from './notesOverlayStore';
import { EVENT_INTENTS_FILE, INTENTS_FILE, ingestRemoteIntents } from './intentsStore';
import { CONNECTOR_REFS_FILE, connectorsOn, ingestRemoteConnectorRefs } from './connectorRefsStore';
import { INTENT_SEGMENTS_FILE, ingestRemoteIntentSegments, intentSplitOn } from './intentSegmentsStore';
import {
  ingestRemoteMeetingVoices, ingestRemoteVoiceprints, MEETING_VOICES_FILE, VOICEPRINTS_FILE,
} from './voiceprintStore';
import {
  getDriveSyncAccountId, getDriveSyncEnabled,
  setDriveSyncAccountId, setDriveSyncEnabled,
} from './device';
import { DriveAppDataAPI } from './driveAppData';
import { IPC, type DriveSyncStatus } from '@shared/types';

let win: BrowserWindow | null = null;
const lastSeen = new Map<string, string>();
const pushTimers = new Map<string, NodeJS.Timeout>();
let pullInterval: NodeJS.Timeout | null = null;
let pulling = false;
let pushing = 0;
let lastPushed: number | null = null;
let lastPulled: number | null = null;
let lastError: string | null = null;

const PUSH_DEBOUNCE_MS = 1500;
const PULL_INTERVAL_MS = 5 * 60 * 1000;

export function startDriveSync(window: BrowserWindow): void {
  win = window;

  // Two sources of "this file's bytes changed and we should consider
  // pushing to Drive":
  //   1. onCloudFileChange — cloudStore's poll-watcher firing because
  //      iCloud delivered an edit from another Mac. The watcher only
  //      fires when the on-disk body differs from cloudStore's lastSeen
  //      (which is what makes it cross-Mac specific).
  //   2. onCloudFileWrite — every successful local writeAtomic. This
  //      is what catches drag-to-schedule, settings toggles, etc. on
  //      THIS Mac. The watcher would otherwise miss these because
  //      cloudStore.lastSeen is updated synchronously inside
  //      writeAtomic, so the watcher's next poll sees no diff.
  //
  // Both routes funnel through the same dedup-and-debounce push trigger.
  // driveSync's own per-filename `lastSeen` tracks what we last sent to
  // Drive — equality means "we already pushed this, skip".
  const queuePush = (filename: string, body: string): void => {
    if (!isOurFile(filename)) return;
    if (!getDriveSyncEnabled()) return;
    // Refuse to push a 0-byte body — none of CLOUD_FILES has a legitimate
    // empty form (JSON files need at least `{}`, tasks.md is never written
    // empty by the markdown provider). An empty body here means cloudStore
    // briefly observed an iCloud placeholder; pushing it would propagate
    // the data loss to every other device on the appdata bucket.
    if (!body) return;
    if (lastSeen.get(filename) === body) return; // already on Drive
    schedulePush(filename, body);
  };
  onCloudFileChange(queuePush);
  onCloudFileWrite(queuePush);
  // Own synced-directory file (the only dir entry this device writes).
  onCloudDirWrite((dir, name, body) => {
    if (!getDriveSyncEnabled()) return;
    if (!body) return;
    const driveName = driveNameForDirFile(dir, name);
    if (lastSeen.get(driveName) === body) return;
    schedulePush(driveName, body);
  });

  // Initial pull on boot, plus a periodic catch-up. Failures don't kill
  // the timer — they just surface in the status panel until the next
  // attempt succeeds.
  if (getDriveSyncEnabled()) {
    void pullAll().catch(() => { /* surfaced via state */ });
  }
  pullInterval = setInterval(() => {
    if (getDriveSyncEnabled()) {
      void pullAll().catch(() => { /* surfaced via state */ });
    }
  }, PULL_INTERVAL_MS);
}

export function stopDriveSync(): void {
  if (pullInterval) clearInterval(pullInterval);
  pullInterval = null;
  for (const t of pushTimers.values()) clearTimeout(t);
  pushTimers.clear();
  win = null;
}

function isOurFile(filename: string): boolean {
  return (CLOUD_FILES as readonly string[]).includes(filename);
}

function schedulePush(filename: string, body: string): void {
  const existing = pushTimers.get(filename);
  if (existing) clearTimeout(existing);
  const t = setTimeout(() => {
    pushTimers.delete(filename);
    void pushFile(filename, body);
  }, PUSH_DEBOUNCE_MS);
  pushTimers.set(filename, t);
}

async function getAuth() {
  const accountId = getDriveSyncAccountId();
  if (!accountId) throw new Error('No sync account selected.');
  const account = getAccount(accountId);
  if (!account) {
    throw new Error('Sync account not found — sign in to that account again.');
  }
  return authClientForAccount(account);
}

async function pushFile(filename: string, body: string): Promise<void> {
  if (!getDriveSyncEnabled()) return;
  // Same 0-byte guard as queuePush, in case a caller (pushAllNow, future
  // direct invokers) bypasses the queue.
  if (!body) return;
  if (filename === CONNECTOR_REFS_FILE && !connectorsOn()) return;
  if (filename === INTENT_SEGMENTS_FILE && !intentSplitOn()) return;
  if (lastSeen.get(filename) === body) return;
  pushing += 1;
  notify();
  try {
    const auth = await getAuth();
    const api = new DriveAppDataAPI(auth);
    await api.upsert(filename, Buffer.from(body, 'utf-8'));
    lastSeen.set(filename, body);
    lastPushed = Date.now();
    lastError = null;
  } catch (e) {
    lastError = e instanceof Error ? e.message : String(e);
  } finally {
    pushing -= 1;
    notify();
  }
}

async function pullAll(): Promise<void> {
  if (pulling) return;
  if (!getDriveSyncEnabled()) return;
  pulling = true;
  notify();
  try {
    const auth = await getAuth();
    const api = new DriveAppDataAPI(auth);
    const remote = await api.list();
    // Peers' synced-directory files. Own file is never pulled — this
    // device is its only author, so Drive can only hold an older copy.
    for (const r of remote) {
      if (!r.id || !r.name) continue;
      const entry = dirFileForDriveName(r.name);
      if (!entry || isOwnDirName(entry.name)) continue;
      let body: string;
      try {
        body = (await api.read(r.id)).toString('utf-8');
      } catch {
        continue;
      }
      if (!body) continue;
      if (lastSeen.get(r.name) === body) continue;
      lastSeen.set(r.name, body);
      ingestPeerDirFile(entry.dir, entry.name, body);
    }
    for (const f of CLOUD_FILES) {
      // Before lastSeen: once it is switched on, the same body is still to be taken in.
      if (f === CONNECTOR_REFS_FILE && !connectorsOn()) continue;
      if (f === INTENT_SEGMENTS_FILE && !intentSplitOn()) continue;
      const file = remote.find((r) => r.name === f);
      if (!file?.id) continue;
      let bodyBuf: Buffer;
      try {
        bodyBuf = await api.read(file.id);
      } catch {
        continue;
      }
      const body = bodyBuf.toString('utf-8');
      // Refuse empty bodies even on the way IN — guards against a peer
      // device that pushed garbage before this fix landed, and against
      // tasks.md (which writeText would overwrite without a JSON.parse
      // gate to fall back on).
      if (!body) continue;
      if (lastSeen.get(f) === body) continue;
      lastSeen.set(f, body);
      // The task overlay is merged per-entry, NEVER overwritten: a stale
      // peer blob would otherwise revert schedule/done entries this device
      // made since the peer's snapshot (the data-loss bug). ingestRemote
      // Overlay folds the remote into our authoritative state and writes
      // the union back to disk. If our union is ahead of what the peer
      // sent, push it so the peer converges too.
      if (f === 'tasks-schedule.json') {
        const { state, changed } = ingestRemoteOverlay(body);
        // pushFile dedupes on lastSeen + guards empty bodies.
        if (changed) schedulePush(f, JSON.stringify(state, null, 2));
        continue;
      }
      // The Notes correction overlay gets the same per-key merge (see
      // notesOverlayStore): a peer's whole-file snapshot can't revert a
      // note edit made here since. The store tells the renderer itself.
      if (f === NOTES_OVERLAY_FILE) {
        const { file: merged, changed } = ingestRemoteNotesOverlay(body);
        if (changed) schedulePush(f, JSON.stringify(merged, null, 2));
        continue;
      }
      // Voiceprints: the same per-key merge (voiceprintStore). A clear or a
      // forgotten person travels as a tombstone; an older peer copy that
      // still holds the vectors cannot write them back.
      if (f === VOICEPRINTS_FILE || f === MEETING_VOICES_FILE) {
        const { file: merged, changed } = f === VOICEPRINTS_FILE
          ? ingestRemoteVoiceprints(body) : ingestRemoteMeetingVoices(body);
        if (changed) schedulePush(f, JSON.stringify(merged, null, 2));
        continue;
      }
      // Intents: the same per-entry merge (intentsStore) — a peer's older
      // snapshot cannot revert a filing, rename or archive made here.
      if (f === INTENTS_FILE || f === EVENT_INTENTS_FILE) {
        const { file: merged, changed } = ingestRemoteIntents(f, body);
        if (changed) schedulePush(f, JSON.stringify(merged, null, 2));
        continue;
      }
      // Split notes: the same per-entry merge (intentSegmentsStore).
      if (f === INTENT_SEGMENTS_FILE) {
        const { file: merged, changed } = ingestRemoteIntentSegments(body);
        if (changed) schedulePush(f, JSON.stringify(merged, null, 2));
        continue;
      }
      // Connector refs: the same per-entry merge (connectorRefsStore).
      if (f === CONNECTOR_REFS_FILE) {
        const { file: merged, changed } = ingestRemoteConnectorRefs(body);
        if (changed) schedulePush(f, JSON.stringify(merged, null, 2));
        continue;
      }
      // Write through cloudStore so its own lastSeen + the cross-device
      // watcher push to the renderer fire normally. cloudStore.writeJson
      // dedupes by content so this no-ops if the body equals what's
      // already on disk.
      if (f.endsWith('.json')) {
        try {
          const parsed = JSON.parse(body) as unknown;
          writeJson(f, parsed);
        } catch {
          // Malformed JSON on remote — skip rather than corrupt local.
          continue;
        }
      } else {
        writeText(f, body);
      }
    }
    lastPulled = Date.now();
    lastError = null;
  } catch (e) {
    lastError = e instanceof Error ? e.message : String(e);
  } finally {
    pulling = false;
    notify();
  }
}

/// Manual push of every cloud-routed file's current bytes. Used by the
/// "PUSH NOW" button in Settings → Sync. Skips files that don't exist on
/// disk yet — they'll get pushed when first written.
export async function pushAllNow(): Promise<void> {
  for (const f of CLOUD_FILES) {
    const body = readRaw(f);
    if (body === null) continue;
    await pushFile(f, body);
  }
  for (const dir of CLOUD_DIRS) {
    // Base file and any segments (`<id>.<n>.json`) — all this device's.
    for (const f of listOwnDirFiles(dir)) await pushFile(driveNameForDirFile(dir, f.name), f.body);
  }
}

export async function pullAllNow(): Promise<void> {
  await pullAll();
}

export function getStatus(): DriveSyncStatus {
  return {
    enabled: getDriveSyncEnabled(),
    accountId: getDriveSyncAccountId(),
    state: lastError ? 'error'
      : (pulling || pushing > 0) ? 'syncing'
      : 'idle',
    lastError,
    lastPushedAt: lastPushed,
    lastPulledAt: lastPulled,
  };
}

export function setEnabled(enabled: boolean): DriveSyncStatus {
  setDriveSyncEnabled(enabled);
  if (enabled) {
    void pullAll().catch(() => { /* surfaced via state */ });
  }
  notify();
  return getStatus();
}

export function setAccount(accountId: string | null): DriveSyncStatus {
  setDriveSyncAccountId(accountId);
  // Account changed → invalidate the lastSeen map; the new account's
  // appdata folder is a different bucket and we shouldn't dedupe across.
  lastSeen.clear();
  if (getDriveSyncEnabled() && accountId) {
    void pullAll().catch(() => { /* surfaced via state */ });
  }
  notify();
  return getStatus();
}

function notify(): void {
  if (!win || win.isDestroyed()) return;
  win.webContents.send(IPC.DriveSyncStatusChanged, getStatus());
}
