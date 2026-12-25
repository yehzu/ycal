// yCal — device-local preferences.
//
// Holds the one bit of state that CANNOT live in the cloud-routed
// settings.json: the `cloudStorage` pref itself. settings.json now
// follows the user across Macs through cloudStore, but we need to
// know where to read it from before we can read it — so this file
// stays in userData on every device, regardless of the cloud toggle.
//
// Anything else device-specific can land here later (e.g. a
// per-machine window position cache). Keep it small — most config
// belongs in settings.json so it syncs.

import { app } from 'electron';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { CloudStorage } from '@shared/types';

interface DeviceState {
  cloudStorage: CloudStorage;
  /// Cross-device Drive sync (separate from the iCloud / local choice).
  /// When enabled, the synced files round-trip through Google Drive's
  /// hidden appdata folder so a user with iOS yCal sees the same state.
  /// Drive sync is ADDITIVE — works alongside iCloud for users who want
  /// both Mac↔Mac (iCloud) and Mac↔iPhone (Drive) sync.
  driveSyncEnabled?: boolean;
  driveSyncAccountId?: string | null;
  /// Apple Calendar mirroring is intentionally per-device: one Mac should be
  /// the background writer while every Apple device consumes the iCloud
  /// calendars. `appleMirrorSourceId` is the selected EventKit iCloud source.
  appleMirrorEnabled?: boolean;
  appleMirrorSourceId?: string | null;
  /// Per-device meeting-capture config. Lives here (NOT in cloud-routed
  /// settings.json) because the right answer differs per machine: a Mac
  /// mini with a Yeti + speakers wants echo-cancellation ON, while an
  /// office laptop joining hybrid/companion meetings wants it OFF (VPIO
  /// would suppress the far side of the room). `captureMic` is a device-
  /// name substring, or null = system default input. `captureVoiceProcessing`
  /// is tri-state: undefined = "fall back to the global default seed"
  /// (UiSettings.recordingVoiceProcessing), true/false = explicit per-device.
  captureMic?: string | null;
  captureVoiceProcessing?: boolean;
  /// Switch to another microphone when the one being recorded disappears
  /// (record-meet.sh's YCAL_MIC_FEEDER). Per-device like the two above; only
  /// `true` is ever stored as on, anything else is off.
  micSwitch?: boolean;
  /// Open yCal when this Mac's user logs in. Per-device because the macOS
  /// login item it controls is: switching it off on one Mac must not
  /// unregister another. Tri-state — undefined = yCal has not yet made its
  /// one automatic registration; any value = it has (or the user used the
  /// switch), and launch leaves the login item alone (see @shared/loginItem).
  openAtLogin?: boolean;
  /// Random, stable id for THIS install. Generated on first need (see
  /// getDeviceId) and never synced — it names this device's own file in
  /// cloudStore's synced directories (e.g. `intent-ops/<deviceId>.json`),
  /// so two Macs must never share one. Copying device.json between Macs by
  /// hand would break that; nothing in yCal does so.
  deviceId?: string;
  /// Highest op seq this device ever wrote to its own file, per synced
  /// directory (`intent-ops` → 17). Kept here, not in the synced file, so a
  /// missing or evicted own file can never make the device reuse an id, and
  /// so "id exists, file missing" can tell a lost file from a fresh device.
  dirSeqHigh?: Record<string, number>;
  /// Notes from Meet recordings (src/main/meetImportRunner.ts): meetings
  /// that ended before this moment (ms) are left alone — the first time the
  /// feature ran on this Mac. Per device on purpose: a backlog is never
  /// downloaded just because a Mac was upgraded.
  meetImportSince?: number;
}

const DEFAULTS: DeviceState = {
  cloudStorage: 'local',
  driveSyncEnabled: false,
  driveSyncAccountId: null,
  appleMirrorEnabled: false,
  appleMirrorSourceId: null,
  captureMic: null,
  captureVoiceProcessing: undefined,
  openAtLogin: undefined,
};

const FILE = (): string => path.join(app.getPath('userData'), 'device.json');

function read(): DeviceState {
  const f = FILE();
  if (!existsSync(f)) return { ...DEFAULTS };
  try {
    const parsed = JSON.parse(readFileSync(f, 'utf-8')) as Partial<DeviceState>;
    return {
      cloudStorage: parsed.cloudStorage === 'icloud' ? 'icloud' : 'local',
      driveSyncEnabled: !!parsed.driveSyncEnabled,
      driveSyncAccountId: typeof parsed.driveSyncAccountId === 'string'
        ? parsed.driveSyncAccountId : null,
      appleMirrorEnabled: !!parsed.appleMirrorEnabled,
      appleMirrorSourceId: typeof parsed.appleMirrorSourceId === 'string'
        ? parsed.appleMirrorSourceId : null,
      captureMic: typeof parsed.captureMic === 'string' && parsed.captureMic
        ? parsed.captureMic : null,
      captureVoiceProcessing: typeof parsed.captureVoiceProcessing === 'boolean'
        ? parsed.captureVoiceProcessing : undefined,
      ...(parsed.micSwitch === true ? { micSwitch: true } : {}),
      openAtLogin: typeof parsed.openAtLogin === 'boolean'
        ? parsed.openAtLogin : undefined,
      deviceId: isValidDeviceId(parsed.deviceId) ? parsed.deviceId : undefined,
      ...(parsed.dirSeqHigh && typeof parsed.dirSeqHigh === 'object'
        ? { dirSeqHigh: Object.fromEntries(Object.entries(parsed.dirSeqHigh).filter(([, v]) => typeof v === 'number' && Number.isFinite(v))) }
        : {}),
      ...(typeof parsed.meetImportSince === 'number' && Number.isFinite(parsed.meetImportSince)
        ? { meetImportSince: parsed.meetImportSince } : {}),
    };
  } catch {
    return { ...DEFAULTS };
  }
}

function write(s: DeviceState): void {
  const f = FILE();
  mkdirSync(path.dirname(f), { recursive: true });
  writeFileSync(f, JSON.stringify(s, null, 2), 'utf-8');
}

export function getCloudStoragePref(): CloudStorage {
  return read().cloudStorage;
}

export function setCloudStoragePref(pref: CloudStorage): void {
  const cur = read();
  if (cur.cloudStorage === pref) return;
  write({ ...cur, cloudStorage: pref });
}

export function getDriveSyncEnabled(): boolean {
  return read().driveSyncEnabled === true;
}

export function setDriveSyncEnabled(enabled: boolean): void {
  const cur = read();
  if (cur.driveSyncEnabled === enabled) return;
  write({ ...cur, driveSyncEnabled: enabled });
}

export function getDriveSyncAccountId(): string | null {
  return read().driveSyncAccountId ?? null;
}

export function setDriveSyncAccountId(accountId: string | null): void {
  const cur = read();
  if ((cur.driveSyncAccountId ?? null) === accountId) return;
  write({ ...cur, driveSyncAccountId: accountId });
}

export function getAppleMirrorEnabled(): boolean {
  return read().appleMirrorEnabled === true;
}

export function setAppleMirrorEnabled(enabled: boolean): void {
  const cur = read();
  if (cur.appleMirrorEnabled === enabled) return;
  write({ ...cur, appleMirrorEnabled: enabled });
}

export function getAppleMirrorSourceId(): string | null {
  return read().appleMirrorSourceId ?? null;
}

export function setAppleMirrorSourceId(sourceId: string | null): void {
  const cur = read();
  if ((cur.appleMirrorSourceId ?? null) === sourceId) return;
  write({ ...cur, appleMirrorSourceId: sourceId });
}

// ── Per-device capture config ──────────────────────────────────────────

export function getCaptureMic(): string | null {
  return read().captureMic ?? null;
}

export function setCaptureMic(name: string | null): void {
  const cur = read();
  const next = name && name.trim() ? name.trim() : null;
  if ((cur.captureMic ?? null) === next) return;
  write({ ...cur, captureMic: next });
}

// Tri-state: undefined means "no per-device choice yet — use the global
// default". Callers fall back to UiSettings.recordingVoiceProcessing when
// this returns undefined.
export function getCaptureVoiceProcessing(): boolean | undefined {
  return read().captureVoiceProcessing;
}

export function setCaptureVoiceProcessing(on: boolean): void {
  const cur = read();
  if (cur.captureVoiceProcessing === on) return;
  write({ ...cur, captureVoiceProcessing: on });
}

export function getMicSwitch(): boolean {
  return read().micSwitch === true;
}

export function setMicSwitch(on: boolean): void {
  const { micSwitch, ...rest } = read();
  if ((micSwitch === true) === on) return;
  write(on ? { ...rest, micSwitch: true } : rest);
}

// ── Open at login ──────────────────────────────────────────────────────

// Tri-state, like captureVoiceProcessing: undefined means "nothing decided
// yet" — main/loginItem.ts then registers once and stores true.
export function getOpenAtLoginPref(): boolean | undefined {
  return read().openAtLogin;
}

export function setOpenAtLoginPref(on: boolean): void {
  const cur = read();
  if (cur.openAtLogin === on) return;
  write({ ...cur, openAtLogin: on });
}

// ── Device id ──────────────────────────────────────────────────────────

const DEVICE_ID_RE = /^[A-Za-z0-9-]{8,64}$/;
function isValidDeviceId(v: unknown): v is string {
  return typeof v === 'string' && DEVICE_ID_RE.test(v);
}

// The id if one was ever generated, without creating it. Read paths use
// this so merely polling / listing never mints an id (and never touches
// device.json) for a user who has nothing to write.
export function peekDeviceId(): string | null {
  return read().deviceId ?? null;
}

// Stable per-install id. Lazily generated and persisted on first call, so
// a user who never touches a feature that needs it gets no device.json
// change. File-name safe by construction (UUID charset).
export function getDeviceId(): string {
  const cur = read();
  if (cur.deviceId) return cur.deviceId;
  const id = randomUUID();
  write({ ...cur, deviceId: id });
  return id;
}

/** Highest own seq written into synced directory `dir` (0 = never). */
export function getDirSeqHigh(dir: string): number {
  return read().dirSeqHigh?.[dir] ?? 0;
}

/** Raise (never lower) the high-water mark for `dir`. */
export function raiseDirSeqHigh(dir: string, seq: number): void {
  const cur = read();
  if ((cur.dirSeqHigh?.[dir] ?? 0) >= seq) return;
  write({ ...cur, dirSeqHigh: { ...(cur.dirSeqHigh ?? {}), [dir]: seq } });
}

// One-shot: when upgrading from a build that wrote `cloudStorage` into
// settings.json, lift the value into device.json so the cloud-routed
// settings.json doesn't have to carry it. Idempotent — only fires when
// device.json doesn't exist yet.
export function adoptLegacyCloudPref(legacyPref: CloudStorage | undefined): void {
  if (existsSync(FILE())) return;
  write({ ...DEFAULTS, cloudStorage: legacyPref === 'icloud' ? 'icloud' : 'local' });
}

// ── Notes from Meet recordings ─────────────────────────────────────────

/** When the feature first ran here; stored on the first call. */
export function getMeetImportSince(now: number = Date.now()): number {
  const cur = read();
  if (typeof cur.meetImportSince === 'number') return cur.meetImportSince;
  write({ ...cur, meetImportSince: now });
  return now;
}
