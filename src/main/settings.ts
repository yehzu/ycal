// yCal — settings.json (now cloud-routed).
//
// Holds UI preferences, calendar visibility, weather URL, plus the legacy
// active task-provider field used for one-shot migration. Current provider
// selection lives in the separately cloud-routed `task-provider.json` so
// older yCal builds cannot normalize a provider id they don't understand.
//
// What does NOT live here:
//   * `cloudStorage` itself — that lives in `device.json` (per-device) so
//     we can read settings.json from the right location without circular
//     bootstrapping. Old builds wrote `cloudStorage` to settings.json; we
//     migrate it on first read after upgrade and drop it from the file.
//   * Encrypted credentials (Google OAuth, Todoist key) — those are device-
//     local by construction. safeStorage keys don't survive across Macs.

import type { CloudStorage, TaskProviderId, UiSettings } from '@shared/types';
import { adoptLegacyCloudPref } from './device';
import { readJsonStrict, writeJson } from './cloudStore';

const FILE = 'settings.json';
const TASK_PROVIDER_FILE = 'task-provider.json';

interface Settings {
  weatherIcsUrl: string | null;
  ui: UiSettings;
  // Active task provider — Todoist by default. Switching providers is a
  // user action; the renderer offers a dropdown in Settings → Tasks.
  taskProviderId: TaskProviderId;
}

const DEFAULT_UI: UiSettings = {
  accountsActive: {},
  calVisible: {},
  calRoles: {},
  sectionOrder: ['almanac', 'agenda', 'calendars'],
  hideReadOnly: false,
};

const DEFAULTS: Settings = {
  weatherIcsUrl: null,
  ui: DEFAULT_UI,
  taskProviderId: 'todoist',
};

function cloneDefaults(): Settings {
  return { ...DEFAULTS, ui: { ...DEFAULT_UI } };
}

interface RawSettings extends Partial<Settings> {
  // Legacy fields read for one-shot migration. Removed from disk after.
  rhythmStorage?: CloudStorage;
  cloudStorage?: CloudStorage;
  tasks?: {
    scheduled?: Record<string, { date: string; start: string }>;
    doneOn?: Record<string, string>;
  };
}

let migratedLegacyCloudPref = false;
let lastTaskProviderId: TaskProviderId | null = null;

// `corrupt` is true when the file existed but couldn't be parsed (iCloud
// Drive sometimes briefly serves a 0-byte placeholder during sync). All
// setters refuse to write in this state — otherwise they merge fresh
// defaults into a corrupt-read view and silently clobber the user's
// real on-disk data. `missing` (first-run / never-written) is fine:
// callers can write a fresh defaults file from scratch.
function read(): { settings: Settings; legacy: RawSettings; corrupt: boolean } {
  const result = readJsonStrict<RawSettings>(FILE);
  if (result.status === 'missing' || !result.data) {
    return {
      settings: cloneDefaults(),
      legacy: {},
      corrupt: result.status === 'corrupt',
    };
  }
  const raw = result.data;
  // First-time-after-upgrade: lift cloudStorage out of settings.json and
  // into the per-device file. Idempotent — adoptLegacyCloudPref no-ops when
  // device.json already exists.
  if (!migratedLegacyCloudPref) {
    migratedLegacyCloudPref = true;
    if (raw.cloudStorage) {
      adoptLegacyCloudPref(raw.cloudStorage);
    } else if (raw.rhythmStorage) {
      adoptLegacyCloudPref(raw.rhythmStorage);
    }
  }
  // Construct settings explicitly — do NOT spread `raw`, or legacy
  // fields (cloudStorage / rhythmStorage / tasks) hitch a ride and
  // every write re-persists them, defeating clearLegacyFields. Pull
  // only the fields that belong to the current schema.
  return {
    settings: {
      weatherIcsUrl: typeof raw.weatherIcsUrl === 'string' || raw.weatherIcsUrl === null
        ? raw.weatherIcsUrl
        : null,
      ui: { ...DEFAULT_UI, ...(raw.ui ?? {}) },
      taskProviderId:
        raw.taskProviderId === 'markdown' || raw.taskProviderId === 'things'
          ? raw.taskProviderId
          : 'todoist',
    },
    legacy: raw,
    corrupt: false,
  };
}

function write(s: Settings): void {
  writeJson<Settings>(FILE, s);
}

function abortIfCorrupt(corrupt: boolean, op: string): boolean {
  if (!corrupt) return false;
  console.warn(
    `[yCal] ${op} aborted — settings.json unreadable right now ` +
    '(iCloud may be syncing). Keeping current on-disk state.',
  );
  return true;
}

export function getWeatherUrl(): string | null {
  return read().settings.weatherIcsUrl;
}

export function setWeatherUrl(url: string | null): void {
  const { settings: s, corrupt } = read();
  if (abortIfCorrupt(corrupt, 'setWeatherUrl')) return;
  s.weatherIcsUrl = url && url.trim() ? url.trim() : null;
  write(s);
}

export function getUiSettings(): UiSettings {
  return read().settings.ui;
}

export function setUiSettings(patch: Partial<UiSettings>): void {
  const { settings: s, corrupt } = read();
  if (abortIfCorrupt(corrupt, 'setUiSettings')) return;
  const next: UiSettings = { ...s.ui };
  if (patch.accountsActive) {
    next.accountsActive = { ...next.accountsActive, ...patch.accountsActive };
  }
  if (patch.calVisible) {
    next.calVisible = { ...next.calVisible, ...patch.calVisible };
  }
  if (patch.calRoles) {
    next.calRoles = { ...next.calRoles, ...patch.calRoles };
  }
  if (patch.sectionOrder) {
    next.sectionOrder = patch.sectionOrder.slice();
  }
  if (patch.mergeCriteria) {
    next.mergeCriteria = { ...patch.mergeCriteria };
  }
  if (patch.showWeekNums !== undefined) next.showWeekNums = patch.showWeekNums;
  if (patch.showWeather !== undefined) next.showWeather = patch.showWeather;
  if (patch.units !== undefined) next.units = patch.units;
  if (patch.hideReadOnly !== undefined) next.hideReadOnly = patch.hideReadOnly;
  if (patch.hideDisabledCals !== undefined) next.hideDisabledCals = patch.hideDisabledCals;
  if (patch.weekStart !== undefined) next.weekStart = patch.weekStart === 'monday' ? 'monday' : 'sunday';
  if (patch.autoRolloverPastTasks !== undefined) {
    next.autoRolloverPastTasks = patch.autoRolloverPastTasks;
  }
  if (patch.loadWindow !== undefined) next.loadWindow = patch.loadWindow;
  if (patch.loadBands !== undefined) next.loadBands = patch.loadBands;
  if (patch.customTagSuggestions !== undefined) {
    next.customTagSuggestions = patch.customTagSuggestions.slice();
  }
  if (patch.theme !== undefined) next.theme = patch.theme;
  if (patch.autoRecordMeetings !== undefined) {
    next.autoRecordMeetings = patch.autoRecordMeetings;
  }
  if (patch.recordingSummaryPrompt !== undefined) {
    next.recordingSummaryPrompt = patch.recordingSummaryPrompt || undefined;
  }
  if (patch.recordingConfirmBeforeStart !== undefined) {
    next.recordingConfirmBeforeStart = patch.recordingConfirmBeforeStart;
  }
  if (patch.recordingTrigger !== undefined) {
    next.recordingTrigger = patch.recordingTrigger;
  }
  if (patch.recordingWhisperModel !== undefined) {
    next.recordingWhisperModel = patch.recordingWhisperModel;
  }
  if (patch.recordingUploadAudio !== undefined) {
    next.recordingUploadAudio = patch.recordingUploadAudio;
  }
  if (patch.recordingDefaultAccount !== undefined) {
    next.recordingDefaultAccount = patch.recordingDefaultAccount.trim() || undefined;
  }
  if (patch.recordingVoiceProcessing !== undefined) {
    next.recordingVoiceProcessing = patch.recordingVoiceProcessing;
  }
  if (patch.recorderDiarize !== undefined) {
    // Both fields persist: the enable toggle AND the HF token. Without
    // this branch, every yCal update reset the user's diarize setup
    // because the renderer's setUiSettings call landed on a setter that
    // didn't know about the key. Clone-by-spread so a renderer that
    // only sends `{ enabled: true }` doesn't blow away the existing
    // hfToken (and vice versa). The token is legacy since Nemotron, but a
    // Mac on an older build sharing settings.json still needs it.
    next.recorderDiarize = {
      enabled: patch.recorderDiarize.enabled ?? next.recorderDiarize?.enabled ?? false,
      hfToken: patch.recorderDiarize.hfToken !== undefined
        ? patch.recorderDiarize.hfToken
        : (next.recorderDiarize?.hfToken ?? null),
    };
  }
  if (patch.recorderVoiceprint !== undefined) {
    next.recorderVoiceprint = { enabled: patch.recorderVoiceprint.enabled === true };
  }
  if (patch.calendarWrite !== undefined) {
    next.calendarWrite = { enabled: patch.calendarWrite.enabled === true };
  }
  if (patch.recorderRoomSpeakers !== undefined) {
    next.recorderRoomSpeakers = { enabled: patch.recorderRoomSpeakers.enabled !== false };
  }
  if (patch.recorderOwnerOnline !== undefined) {
    next.recorderOwnerOnline = { enabled: patch.recorderOwnerOnline.enabled !== false };
  }
  if (patch.recorderRelabelPlayback !== undefined) {
    next.recorderRelabelPlayback = { enabled: patch.recorderRelabelPlayback.enabled === true };
  }
  if (patch.recorderKeepDisplayOn !== undefined) {
    next.recorderKeepDisplayOn = { enabled: patch.recorderKeepDisplayOn.enabled !== false };
  }
  if (patch.myAliases !== undefined) {
    next.myAliases = [...new Set(patch.myAliases.map((x) => x.trim()).filter(Boolean))];
  }
  if (patch.recorderMeetImport !== undefined) {
    next.recorderMeetImport = { ...(next.recorderMeetImport ?? {}), ...patch.recorderMeetImport };
  }
  if (patch.connectors !== undefined) {
    next.connectors = { enabled: patch.connectors.enabled === true };
  }
  if (patch.intentSplit !== undefined) {
    next.intentSplit = { enabled: patch.intentSplit.enabled === true };
  }
  if (patch.recorderContinuous !== undefined) {
    // Per-field merge: a patch carrying one field keeps the others.
    next.recorderContinuous = { ...(next.recorderContinuous ?? {}), ...patch.recorderContinuous };
  }
  s.ui = next;
  write(s);
}

export function getTaskProviderId(): TaskProviderId {
  const result = readJsonStrict<{ id?: unknown }>(TASK_PROVIDER_FILE);
  const id = result.data?.id;
  if (id === 'todoist' || id === 'markdown' || id === 'things') {
    lastTaskProviderId = id;
    return id;
  }
  // A transient iCloud placeholder must not bounce a running provider.
  if (result.status === 'corrupt' && lastTaskProviderId) {
    return lastTaskProviderId;
  }
  // One-shot migration from the legacy field in settings.json. Keeping the
  // new value in its own synced file means pre-Things builds never parse or
  // rewrite it, while upgraded Macs still share the same provider choice.
  const legacyId = read().settings.taskProviderId;
  lastTaskProviderId = legacyId;
  if (result.status === 'missing') {
    writeJson(TASK_PROVIDER_FILE, { id: legacyId });
  }
  return legacyId;
}

// Single read for the cross-device sync push payload. Returns null when
// settings.json is currently corrupt (parse failed), so the watcher
// handler can skip the broadcast instead of pushing fresh DEFAULTS to
// the renderer — which would wipe the user's in-memory visibility maps.
export function getSettingsSnapshotStrict(): {
  ui: UiSettings; weatherIcsUrl: string | null; taskProviderId: TaskProviderId;
} | null {
  const { settings, corrupt } = read();
  if (corrupt) return null;
  return {
    ui: settings.ui,
    weatherIcsUrl: settings.weatherIcsUrl,
    taskProviderId: getTaskProviderId(),
  };
}

// Strict read for `ycal config`: null when settings.json exists but can't be
// parsed right now (an iCloud placeholder mid-sync). The CLI refuses to act
// on that state rather than report — or merge a write into — the defaults.
export function getSettingsStrict(): { ui: UiSettings; weatherIcsUrl: string | null } | null {
  const { settings, corrupt } = read();
  if (corrupt) return null;
  return { ui: settings.ui, weatherIcsUrl: settings.weatherIcsUrl };
}

export function setTaskProviderId(id: TaskProviderId): void {
  writeJson(TASK_PROVIDER_FILE, { id });
  lastTaskProviderId = id;
}

// Legacy bridge: returns any pre-migration `tasks` block from settings.json.
// Caller (tasksStore) consumes this once, then the next save scrubs the
// settings.json file of legacy fields.
export function readLegacyTasks(): {
  scheduled: Record<string, { date: string; start: string }>;
  doneOn: Record<string, string>;
} | null {
  const { legacy } = read();
  if (!legacy.tasks) return null;
  return {
    scheduled: legacy.tasks.scheduled ?? {},
    doneOn: legacy.tasks.doneOn ?? {},
  };
}

export function clearLegacyFields(): void {
  const { settings: s, legacy, corrupt } = read();
  if (abortIfCorrupt(corrupt, 'clearLegacyFields')) return;
  if (!legacy.tasks && !legacy.rhythmStorage && !legacy.cloudStorage) return;
  // Re-write without the legacy keys (they only existed in `legacy`).
  write(s);
}
