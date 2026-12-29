import { app, BrowserWindow, globalShortcut, ipcMain, dialog, shell, Notification, protocol } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createReadStream, statSync } from 'node:fs';
import { Readable } from 'node:stream';
import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';

const execFile = promisify(execFileCb);

import { IPC, type TaskProviderId } from '@shared/types';
import { isConfigured } from './config';
import { forgetAuthClient, startAddAccount } from './auth';
import { meetImportRequest, meetImportScanNow, meetImportStatus, startMeetImport, stopMeetImport } from './meetImportRunner';
import { removeAccount } from './tokenStore';
import {
  fetchColors, forgetAccountEvents, listAccountSummaries, listAllCalendars, listEvents,
  invalidateCalendarCache, invalidateEventsCache, ownEventsKept,
} from './calendar';
import {
  getWeatherUrl, setWeatherUrl, getUiSettings, setUiSettings, getTaskProviderId,
  getSettingsSnapshotStrict,
} from './settings';
import { clearWeatherCache, fetchWeather } from './weather';
import {
  setupAutoUpdater, getLastUpdateStatus, checkForUpdatesNow, requestInstall,
} from './updater';
import { refreshTraySoon, startTray, stopTray } from './tray';
import { runCli, extractCliArgs, isCliInvocation } from './cli';
import { startCliServer } from './cliServer';
import { getLoginItemStatus, setOpenAtLogin, syncLoginItemAtLaunch, wasOpenedAtLogin } from './loginItem';
import { getMicSwitch, setMicSwitch } from './device';
import {
  getRhythm, setOverride, clearOverride, setDefault,
} from './rhythm';
import {
  CLOUD_FILES, getStorageInfo, migrateMissingToCloud, onCloudDirChange, onCloudFileChange,
  onCloudFileWrite,
  setStorage, startCloudWatcher,
} from './cloudStore';
import {
  getStatus as driveSyncGetStatus,
  setEnabled as driveSyncSetEnabled,
  setAccount as driveSyncSetAccount,
  pushAllNow as driveSyncPushAllNow,
  pullAllNow as driveSyncPullAllNow,
  startDriveSync,
} from './driveSync';
import {
  configureAppleCalendarAutoSync,
  createAppleCalendarSpike, probeAppleCalendar, removeAppleCalendarSpike,
  requestAppleCalendarAccess, scheduleAppleCalendarAutoSync,
  startAppleCalendarAutoSync, stopAppleCalendarAutoSync,
  syncAppleCalendarMirror, getAppleCalendarAutoStatus,
} from './appleCalendar';
import {
  getActiveProvider, getActiveProviderInfo, listProviders, revealMarkdownFile,
  setActiveProvider,
} from './taskProviders';
import { applyTaskOps, getTasksLocal, ingestRemoteOverlay, setTasksLocal } from './tasksStore';
import { configureNotesOverlayBackup, ingestRemoteNotesOverlay, onRemoteNotesOverlay, unfreezeLegacyActions } from './notesOverlayStore';
import {
  applyIntentGroup, configureIntentsStore, getIntentHistory, getIntentState, ingestRemoteIntentOps, ingestRemoteIntents,
  onRemoteIntents, redoIntentOp, runIntentCommand, seedIntentsIfAbsent, undoIntentOp,
} from './intentsStore';
import { demoIntentSeed, demoUi, isDemoMode } from './demoData';
import { ingestRemoteConnectorRefs } from './connectorRefsStore';
import { registerConnectorsIpc, startConnectors } from './connectorsRunner';
import { ingestRemoteIntentSegments } from './intentSegmentsStore';
import { registerIntentSplit } from './intentSplitRunner';
import type { IntentCommand } from '@shared/intents';
import {
  clearAllVoiceprints, deleteVoicePerson, ingestRemoteMeetingVoices, ingestRemoteVoiceprints,
  learnFromRename, listVoicePeople, rejectVoiceMatch, unlearnRename,
} from './voiceprintStore';
import {
  diagnoseDetection, getMeetSignal, listRecentRecordings, listRecordings,
  addToMergedNote, mergeCandidatesFor, mergeRecordingsCli, unmergeRecordingCli, splitRecordingCli, unsplitRecordingCli, dismissSplitHint,
  recordingsDir, reprocessRecording, resummarizeRecording, safeRecordingPath, startMeetRecorder,
  enqueueResummarizeBatch, cancelResummarizeBatch, resummarizeBatchStatus,
  startRecordingManual, stopMeetRecorder, stopRecordingManual, checkRecorderFfmpeg,
} from './meetRecorder';
import {
  bindRecorderSetup, getRecorderSetupStatus, runDiarizeSetup, runRecorderSetup,
} from './recorderSetup';
import { loadPeopleText, parsePeople, savePeopleText } from './peopleStore';
import { calendarWriteEnabled, calendarWriteStatus, createCalendarEvent, editCalendarEvent, planFollowing } from './calendarWrite';
import { missedReplies, onReplies, repliesBeforeQuit, replyWindowGone, sendReply } from './replyOutbox';
import { guestSuggestions, type AskedReply, type CreateRequest, type EditRequest, type FollowingRequest, type WriteResult } from '@shared/calendarWrite';
import {
  fetchMeetingArtifact, findAccountForArchive, listAllMeetingArchives,
  listMeetingArchive, uploadEventGlossarySidecar,
} from './meetingArchive';
import {
  getEventGlossary, getGlossary, mergeEntries, setEventGlossary, setGlossary,
  suggestAttendeesFromCalendar,
} from './glossary';
import { parseGlossary, type ImportFormat } from './glossaryImport';
import {
  applyOverlayOps, deleteNote, ownerNameForNote, getNote, getNotesOverlayFile, listNotesWithRemote, listNotesLocal, setNoteOverlay,
} from './notesStore';
import type {
  EventGlossary, GlossaryEntry, GlossaryFile, MeetingArchiveSummary,
  MeetingArtifactKind, MergeRequest, MergeResult, SplitRecordingRequest, NoteOverlay, NoteOverlayOp, UnmergeResult, AddToMergeResult,
} from '@shared/types';


const __dirname_ = path.dirname(fileURLToPath(import.meta.url));

// Resolve the dock/window icon. In dev we point at the source PNG; in
// production electron-builder bakes the .icns into the app bundle, so we
// don't pass an explicit icon path.
const DEV_ICON_PATH = path.resolve(__dirname_, '../../build/icon.png');

// In-app meeting-audio playback streams the m4a through a custom scheme so
// the Notes view's scrubber can <audio src=…> it without relaxing
// webSecurity to file://. The scheme must be registered before app 'ready';
// the handler (installed in the GUI boot block) validates every requested
// path through safeRecordingPath, so only files under ~/Recordings/yCal or
// the meeting-cache are ever served. `stream: true` gives us Range support
// → seeking works on long meetings.
const MEDIA_SCHEME = 'ycal-media';
protocol.registerSchemesAsPrivileged([
  { scheme: MEDIA_SCHEME, privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true } },
]);

// Traffic lights sit in the renderer's top bar (`.b-bar` in redesign.css:
// 52px tall including its 1px bottom rule, items vertically centred). Keep
// these in step with that CSS.
//   Electron 33 links the macOS 14 SDK, so each button frame is 14x16pt
//   with the 12pt circle centred in it, and `trafficLightPosition` is the
//   close button frame's top-left corner.
//   y: bar content is 52 - 1 = 51pt tall, centred items sit on 25.5pt; the
//      month title's cap height measures 25pt (SF sits 0.5pt high at 17px).
//      floor((51 - 16) / 2) = 17 -> circle centre 17 + 8 = 25pt.
//      (hiddenInset's default y is 11 -> centre 19pt, 6pt above the title.)
//   x: 12 is hiddenInset's default, unchanged: circles at 13-25, 33-45,
//      53-65pt. The bar's left gutter (`.b-brand` padding-left) clears 65.
const TOP_BAR_HEIGHT = 52;
const TOP_BAR_RULE = 1;
const TRAFFIC_LIGHT_FRAME_HEIGHT = 16;
const TRAFFIC_LIGHT_POSITION = {
  x: 12,
  y: Math.floor((TOP_BAR_HEIGHT - TOP_BAR_RULE - TRAFFIC_LIGHT_FRAME_HEIGHT) / 2), // 17
};

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1480,
    height: 900,
    minWidth: 1100,
    minHeight: 720,
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: TRAFFIC_LIGHT_POSITION,
    backgroundColor: '#f4ede0',
    vibrancy: 'under-window',
    visualEffectState: 'followWindow',
    icon: process.env.ELECTRON_RENDERER_URL ? DEV_ICON_PATH : undefined,
    show: false,
    webPreferences: {
      preload: path.join(__dirname_, '../preload/index.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false, // safeStorage callable from main only — preload stays clean.
    },
  });

  // Started by macOS as a login item: show the window without taking focus
  // from whatever the user opened first. (Electron cannot start a login
  // item hidden on macOS 13+ — `openAsHidden` does nothing there.)
  win.once('ready-to-show', () => { if (wasOpenedAtLogin()) win.showInactive(); else win.show(); });

  // Any window.open(url) from the renderer (e.g. clicked links in event
  // descriptions) opens in the user's default browser instead of a new
  // BrowserWindow.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url) || /^mailto:/i.test(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  // Block in-place navigation to external URLs too — should never happen
  // with our CSP, but defense-in-depth.
  win.webContents.on('will-navigate', (event, url) => {
    if (process.env.ELECTRON_RENDERER_URL && url.startsWith(process.env.ELECTRON_RENDERER_URL)) {
      return; // dev-server reloads
    }
    if (url.startsWith('file://')) return; // production bundle
    event.preventDefault();
    if (/^https?:\/\//i.test(url) || /^mailto:/i.test(url)) {
      void shell.openExternal(url);
    }
  });

  // How a reply went is said elsewhere once its window is gone (or reloaded).
  win.webContents.on('destroyed', replyWindowGone);
  win.webContents.on('render-process-gone', replyWindowGone);
  win.webContents.on('did-navigate', replyWindowGone);

  if (process.env.ELECTRON_RENDERER_URL) {
    win.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    win.loadFile(path.join(__dirname_, '../renderer/index.html'));
  }

  return win;
}

// Quick-add: small frameless popup that takes a single title, sends it to
// the active task provider, then dismisses itself. Lives apart from the
// main window so the user can fire it without leaving whatever app they
// were in. URL param `mode=quickadd` flips the renderer entry to render
// the QuickAdd component instead of the full calendar app.
const QUICK_ADD_SHORTCUT = 'CommandOrControl+Shift+Y';
let quickAddWindow: BrowserWindow | null = null;
// Bundle id of the app that was frontmost when the chord fired. Captured
// synchronously (via awaited osascript) BEFORE the popup window opens, so
// we know it's the user's previous app (Slack, browser, …), not yCal
// itself. Consumed once on dismiss.
let quickAddPreviousAppId: string | null = null;

// AppleScript that returns the bundle id of whichever app is currently
// frontmost. The 0.6.2/0.6.3 implementation kicked this off in parallel
// with window creation — by the time osascript actually queried System
// Events, our popup had already focused and yCal was frontmost. The
// returned id was always "com.ycal.app", which we filtered to null,
// leaving us with nothing to reactivate on close. Now we await the
// query BEFORE creating the window so the result is meaningful.
const GET_FRONTMOST_BUNDLE_OSASCRIPT = `tell application "System Events"
  set procs to (processes whose frontmost is true)
  if (count of procs) is 0 then return ""
  return bundle identifier of first item of procs
end tell`;

const YCAL_BUNDLE_ID = 'com.ycal.app';

async function captureFrontmostApp(): Promise<string | null> {
  try {
    const { stdout } = await execFile('osascript', [
      '-e', GET_FRONTMOST_BUNDLE_OSASCRIPT,
    ]);
    const id = stdout.trim();
    if (!id) return null;
    if (id === YCAL_BUNDLE_ID) return null;
    return id;
  } catch {
    return null;
  }
}

// Reactivate the captured previous app so yCal stops being frontmost.
// Awaits the osascript so callers can rely on yCal being deactivated by
// the time this resolves — important because the popup-close handler runs
// this BEFORE tearing the window down (otherwise macOS picks the next yCal
// window in z-order and flashes the main calendar forward).
async function returnFocusToPreviousApp(): Promise<void> {
  const bundleId = quickAddPreviousAppId;
  quickAddPreviousAppId = null;
  if (!bundleId) return;
  try {
    await execFile('osascript', [
      '-e', `tell application id "${bundleId}" to activate`,
    ]);
  } catch { /* best-effort */ }
}

async function openQuickAdd(): Promise<void> {
  // Capture which app was frontmost BEFORE we surface the popup window.
  // This blocks the chord by ~30–100ms while osascript runs, but that's
  // strictly better than racing the window-focus call and getting yCal
  // back as the answer.
  const cameFromOutside = BrowserWindow.getFocusedWindow() == null;
  quickAddPreviousAppId = cameFromOutside ? await captureFrontmostApp() : null;

  // Reuse the persistent popup if it survived from a previous chord. The
  // window-close handler hides instead of destroying, so this path runs
  // every chord after the first — saves the BrowserWindow + Vite-bundle
  // boot cost (~hundreds of ms) that the user would otherwise feel.
  if (quickAddWindow && !quickAddWindow.isDestroyed()) {
    quickAddWindow.webContents.send(IPC.QuickAddReset);
    quickAddWindow.center();
    quickAddWindow.show();
    quickAddWindow.focus();
    return;
  }

  const win = new BrowserWindow({
    width: 560,
    height: 84,
    frame: false,
    resizable: false,
    movable: true,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    backgroundColor: '#00000000',
    transparent: true,
    vibrancy: 'hud',
    visualEffectState: 'active',
    webPreferences: {
      preload: path.join(__dirname_, '../preload/index.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.once('ready-to-show', () => {
    win.center();
    win.show();
    win.focus();
  });
  // Spotlight-style: dismiss when focus leaves. The user already activated
  // another app to trigger blur, so yCal is no longer frontmost — hiding
  // here doesn't flash the main window forward and we don't need to run
  // returnFocusToPreviousApp.
  win.on('blur', () => {
    if (!win.isDestroyed() && win.isVisible()) win.hide();
  });
  win.on('closed', () => {
    quickAddWindow = null;
    quickAddPreviousAppId = null;
  });
  if (process.env.ELECTRON_RENDERER_URL) {
    win.loadURL(`${process.env.ELECTRON_RENDERER_URL}?mode=quickadd`);
  } else {
    win.loadFile(path.join(__dirname_, '../renderer/index.html'), {
      search: 'mode=quickadd',
    });
  }
  quickAddWindow = win;
}

function afterWrite(r: WriteResult): WriteResult {
  if (r.events?.length) { refreshTraySoon(); scheduleAppleCalendarAutoSync(); }
  return r;
}

const peopleNames = (): Map<string, string> => new Map(
  [...parsePeople(loadPeopleText())].flatMap(([email, p]) => (p.name ? [[email, p.name] as const] : [])));

function registerIpc() {
  ipcMain.handle(IPC.IsConfigured, () => isConfigured());

  ipcMain.handle(IPC.AddAccount, async () => {
    try {
      const stored = await startAddAccount(calendarWriteEnabled());
      invalidateCalendarCache();
      invalidateEventsCache();
      refreshTraySoon();
      scheduleAppleCalendarAutoSync();
      return {
        ok: true as const,
        account: {
          id: stored.id,
          email: stored.email,
          name: stored.name,
          picture: stored.picture,
        },
      };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return { ok: false as const, error: message };
    }
  });

  ipcMain.handle(IPC.RemoveAccount, (_e, id: string) => {
    removeAccount(id);
    // Drop the in-memory OAuth client too — it holds the refresh token we
    // just deleted from disk, and the cache lives for the whole process.
    forgetAuthClient(id);
    invalidateCalendarCache();
    invalidateEventsCache();
    forgetAccountEvents(id);
    refreshTraySoon();
    scheduleAppleCalendarAutoSync();
    return { ok: true as const };
  });

  ipcMain.handle(IPC.ListAccounts, () => listAccountSummaries());

  ipcMain.handle(IPC.ListCalendars, async () => {
    try {
      return { ok: true as const, calendars: await listAllCalendars({ keep: 'events' }) };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });

  ipcMain.handle(IPC.ListEvents, async (_e, req) => {
    try {
      return { ok: true as const, ...(await listEvents(req, { keep: 'events' })) };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });

  // The only channels that change a Google calendar (off by default).
  ipcMain.handle(IPC.CalendarWriteStatus, () => calendarWriteStatus());
  ipcMain.handle(IPC.CalendarReply, (_e, req: AskedReply) => sendReply(req));
  ipcMain.handle(IPC.CalendarFollowing, (_e, req: FollowingRequest) => planFollowing(req));
  ipcMain.handle(IPC.CalendarRepliesMissed, () => missedReplies());
  onReplies({
    sent: afterWrite,
    unheard: (title, body) => { if (Notification.isSupported()) new Notification({ title, body }).show(); },
    missed: () => { for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(IPC.CalendarReplyMissed); },
  });
  ipcMain.handle(IPC.CalendarCreate, async (_e, req: CreateRequest) => afterWrite(await createCalendarEvent(req)));
  ipcMain.handle(IPC.CalendarEdit, async (_e, req: EditRequest) => afterWrite(await editCalendarEvent(req)));
  ipcMain.handle(IPC.CalendarGuests, () => (calendarWriteEnabled()
    ? guestSuggestions(ownEventsKept(), listAccountSummaries().map((a) => a.email), peopleNames(), Date.now())
    : []));

  ipcMain.handle(IPC.GetColors, async () => {
    try {
      return { ok: true as const, colors: await fetchColors() };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });

  ipcMain.handle(IPC.GetWeatherUrl, () => getWeatherUrl());

  ipcMain.handle(IPC.SetWeatherUrl, (_e, url: string | null) => {
    try {
      setWeatherUrl(url);
      clearWeatherCache();
      return { ok: true as const };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      console.error('[yCal] setWeatherUrl failed:', e);
      return { ok: false as const, error: message };
    }
  });

  ipcMain.handle(IPC.GetWeather, async () => {
    try {
      return { ok: true as const, days: await fetchWeather() };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });

  ipcMain.handle(IPC.GetUiSettings, () => getUiSettings());

  ipcMain.handle(IPC.SetUiSettings, (_e, patch) => {
    try {
      setUiSettings(patch);
      scheduleAppleCalendarAutoSync();
      return { ok: true as const };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });

  ipcMain.handle(IPC.UpdateCheck, async () => {
    await checkForUpdatesNow();
    return getLastUpdateStatus();
  });

  ipcMain.handle(IPC.UpdateInstall, () => {
    void requestInstall();
  });

  // ── Tasks (active provider) ───────────────────────────────────────
  ipcMain.handle(IPC.TasksGetProviderInfo, () => getActiveProviderInfo());
  ipcMain.handle(IPC.TasksListProviders, () => listProviders());
  ipcMain.handle(IPC.TasksSetActiveProvider, (_e, id: TaskProviderId) => {
    try {
      const info = setActiveProvider(id);
      return { ok: true as const, info };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle(IPC.TasksRevealStorage, () => {
    if (getActiveProvider().id === 'markdown') revealMarkdownFile();
  });
  ipcMain.handle(IPC.TasksSetCredentials, (_e, key: string | null) => {
    try {
      getActiveProvider().setCredentials(key);
      return { ok: true as const };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle(IPC.TasksList, async () => {
    const provider = getActiveProvider();
    try {
      const result = await provider.listTasks();
      setTasksLocal({ cache: result.tasks, cacheAt: new Date().toISOString() });
      return { ok: true as const, ...result, providerId: provider.id };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle(IPC.TasksClose, async (_e, taskId: string) => {
    try {
      await getActiveProvider().closeTask(taskId);
      return { ok: true as const };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle(IPC.TasksReopen, async (_e, taskId: string) => {
    try {
      await getActiveProvider().reopenTask(taskId);
      return { ok: true as const };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle(IPC.TasksAdd, async (_e, input: { title: string; due?: string }) => {
    try {
      const provider = getActiveProvider();
      const created = await provider.addTask(input);
      // Push a "provider data changed" event so the main window refreshes
      // its tasks panel even though the add originated from the quick-add
      // popup (or, in future, the menubar). The cross-device cloud watcher
      // dedupes by content so the originating window doesn't re-process
      // its own write — but in-process we want every open BrowserWindow
      // to know.
      const payload = { providerId: provider.id };
      for (const w of BrowserWindow.getAllWindows()) {
        if (w.isDestroyed()) continue;
        w.webContents.send(IPC.TasksProviderDataChanged, payload);
      }
      return { ok: true as const, id: created.id };
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      // The quick-add popup fires this fire-and-forget so the popup can
      // dismiss instantly. That means there's no UI left to surface a
      // failure inline — fall back to a system notification so the user
      // knows their task didn't land.
      if (Notification.isSupported()) {
        new Notification({
          title: 'yCal — task not added',
          body: `“${input.title}” — ${error}`,
        }).show();
      }
      return { ok: false as const, error };
    }
  });
  ipcMain.handle(IPC.WindowClose, async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (!win || win.isDestroyed()) return;
    // For the quick-add popup specifically: reactivate the previous app
    // BEFORE hiding this window. The popup is alwaysOnTop so it stays
    // visible during the activation; once yCal is no longer frontmost,
    // hiding doesn't pull the main calendar window forward. We hide
    // (rather than close) so the next chord can re-show in <50ms.
    if (win === quickAddWindow) {
      await returnFocusToPreviousApp();
      if (win.isDestroyed()) return;
      win.hide();
      return;
    }
    win.close();
  });
  ipcMain.handle(IPC.WindowResize, (e, height: number) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (!win || win.isDestroyed()) return;
    const [w] = win.getContentSize();
    const clamped = Math.max(60, Math.min(600, Math.round(height)));
    win.setContentSize(w, clamped, false);
  });
  ipcMain.handle(IPC.TasksAddComment, async (_e, taskId: string, text: string) => {
    try {
      const comment = await getActiveProvider().addComment(taskId, text);
      return { ok: true as const, comment };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle(IPC.TasksListLabels, async () => {
    try {
      const labels = await getActiveProvider().listLabels();
      return { ok: true as const, labels };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle(IPC.TasksGetLocal, () => getTasksLocal());
  ipcMain.handle(IPC.TasksSetLocal, (_e, patch) => {
    try {
      const next = setTasksLocal(patch);
      return { ok: true as const, state: next };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle(IPC.TasksApplyOps, (_e, ops) => {
    try {
      const next = applyTaskOps(ops);
      return { ok: true as const, state: next };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });

  // ── Day rhythm ────────────────────────────────────────────────────
  ipcMain.handle(IPC.RhythmGet, () => getRhythm());
  ipcMain.handle(IPC.RhythmSetOverride, (_e, dateStr: string, patch: { wakeMin?: number; sleepMin?: number }) => {
    try {
      const data = setOverride(dateStr, patch);
      return { ok: true as const, data };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle(IPC.RhythmClearOverride, (_e, dateStr: string) => {
    try {
      const data = clearOverride(dateStr);
      return { ok: true as const, data };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle(IPC.RhythmSetDefault, (_e, fromDateStr: string, next: { wakeMin: number; sleepMin: number }) => {
    try {
      const data = setDefault(fromDateStr, next);
      return { ok: true as const, data };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });

  // ── Cloud storage (rhythm.json + tasks-schedule.json) ─────────────
  ipcMain.handle(IPC.CloudGetStorageInfo, () => getStorageInfo());
  ipcMain.handle(IPC.CloudSetStorage, (_e, pref: 'icloud' | 'local') => {
    try {
      const info = setStorage(pref, CLOUD_FILES);
      return { ok: true as const, info };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });

  // ── Drive sync (cross-device with iOS) ────────────────────────────
  ipcMain.handle(IPC.LoginItemGetStatus, () => getLoginItemStatus());
  ipcMain.handle(IPC.LoginItemSetEnabled, (_e, enabled: boolean) => setOpenAtLogin(!!enabled));
  ipcMain.handle(IPC.MicSwitchGet, () => getMicSwitch());
  ipcMain.handle(IPC.MicSwitchSet, (_e, on: boolean) => { setMicSwitch(!!on); return getMicSwitch(); });

  ipcMain.handle(IPC.DriveSyncGetStatus, () => driveSyncGetStatus());
  ipcMain.handle(IPC.DriveSyncSetEnabled, (_e, enabled: boolean) =>
    driveSyncSetEnabled(!!enabled),
  );
  ipcMain.handle(IPC.DriveSyncSetAccount, (_e, accountId: string | null) =>
    driveSyncSetAccount(accountId ?? null),
  );
  ipcMain.handle(IPC.DriveSyncPushNow, async () => {
    try {
      await driveSyncPushAllNow();
      return { ok: true as const, status: driveSyncGetStatus() };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle(IPC.DriveSyncPullNow, async () => {
    try {
      await driveSyncPullAllNow();
      return { ok: true as const, status: driveSyncGetStatus() };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });

  // ── Apple Calendar EventKit spike ────────────────────────────────
  ipcMain.handle(IPC.AppleCalendarProbe, async () => {
    try {
      return { ok: true as const, status: await probeAppleCalendar() };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle(IPC.AppleCalendarRequestAccess, async () => {
    try {
      return { ok: true as const, status: await requestAppleCalendarAccess() };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle(IPC.AppleCalendarCreateSpike, async (_e, sourceId: string) => {
    try {
      return {
        ok: true as const,
        mutation: await createAppleCalendarSpike(sourceId),
      };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle(IPC.AppleCalendarRemoveSpike, async (_e, sourceId: string) => {
    try {
      return {
        ok: true as const,
        mutation: await removeAppleCalendarSpike(sourceId),
      };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle(IPC.AppleCalendarSyncNow, async (_e, sourceId: string) => {
    try {
      return {
        ok: true as const,
        result: await syncAppleCalendarMirror(sourceId),
      };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle(IPC.AppleCalendarAutoGetStatus, () =>
    getAppleCalendarAutoStatus());
  ipcMain.handle(IPC.AppleCalendarAutoConfigure, (
    _e, enabled: boolean, sourceId: string | null,
  ) => configureAppleCalendarAutoSync(!!enabled, sourceId ?? null));

  // ── Meeting auto-recorder (src/main/meetRecorder.ts) ─────────────
  ipcMain.handle(IPC.RecorderList, () => listRecordings());
  ipcMain.handle(IPC.RecorderStart, async (_e, event) => {
    try {
      await startRecordingManual(event);
      return { ok: true as const };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle(IPC.RecorderStop, async (_e, eventId: string) => {
    try {
      await stopRecordingManual(eventId);
      return { ok: true as const };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle(IPC.RecorderGetSetupStatus, async () => {
    await checkRecorderFfmpeg();
    return getRecorderSetupStatus();
  });
  ipcMain.handle(IPC.RecorderRunSetup, () => {
    // Fire-and-forget: progress comes back over the RecorderSetupProgress
    // push channel. We don't await — the renderer wires its own listener
    // and the click handler returns immediately.
    void runRecorderSetup();
    return { ok: true as const };
  });
  ipcMain.handle(IPC.RecorderRunDiarizeSetup, () => {
    // Same fire-and-forget pattern as runRecorderSetup. Sets up the
    // Nemotron diarization Python venv (transformers + torch) at
    // ~/.ycal/diarize-venv/ — UI shows progress over the
    // RecorderSetupProgress push channel with phase='diarize'.
    void runDiarizeSetup();
    return { ok: true as const };
  });
  ipcMain.handle(IPC.RecorderListRecent, (_e, limit?: number) =>
    listRecentRecordings(typeof limit === 'number' ? limit : 50),
  );
  ipcMain.handle(IPC.RecorderOpenFile, (_e, p: string) => {
    // safeRecordingPath enforces the file lives under ~/Recordings/yCal
    // — a renderer compromised by some unrelated bug can't trick main
    // into shell-opening arbitrary system paths.
    const safe = safeRecordingPath(p);
    if (!safe) return { ok: false as const, error: 'path outside recordings dir' };
    void shell.openPath(safe);
    return { ok: true as const };
  });
  ipcMain.handle(IPC.RecorderRevealFolder, () => {
    void shell.openPath(recordingsDir());
    return { ok: true as const };
  });
  ipcMain.handle(IPC.RecorderRevealFile, (_e, p: string) => {
    // Same path gate as RecorderOpenFile — only files under the recordings
    // dir / meeting-cache can be revealed.
    const safe = safeRecordingPath(p);
    if (!safe) return { ok: false as const, error: 'path outside recordings dir' };
    shell.showItemInFolder(safe);
    return { ok: true as const };
  });
  ipcMain.handle(IPC.RecorderReprocess, async (_e, payload: { eventId: string; audioFile: string; title: string; accountId?: string; extraContext?: string }) => {
    try {
      await reprocessRecording(payload.eventId, payload.audioFile, payload.title, payload.accountId, payload.extraContext);
      return { ok: true as const };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle(IPC.RecorderResummarize, async (_e, payload: { eventId: string; audioFile: string; title: string; accountId?: string; extraContext?: string }) => {
    try {
      await resummarizeRecording(payload.eventId, payload.audioFile, payload.title, payload.accountId, payload.extraContext);
      return { ok: true as const };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle(IPC.RecorderResummarizeBatch, (_e, items: unknown) => {
    if (!Array.isArray(items)) return { ok: false as const, error: 'invalid batch' };
    return { ok: true as const, ...enqueueResummarizeBatch(items as Parameters<typeof enqueueResummarizeBatch>[0]) };
  });
  ipcMain.handle(IPC.RecorderResummarizeBatchCancel, () => ({ ok: true as const, cancelled: cancelResummarizeBatch() }));
  ipcMain.handle(IPC.RecorderResummarizeBatchStatus, () => resummarizeBatchStatus());
  ipcMain.handle(IPC.RecordingsMergeCandidates, (_e, eventId: string) => {
    try { return { ok: true as const, candidates: mergeCandidatesFor(eventId) }; }
    catch (e) { return { ok: false as const, error: e instanceof Error ? e.message : String(e) }; }
  });
  ipcMain.handle(IPC.RecordingsMerge, async (_e, req: MergeRequest): Promise<MergeResult> => {
    try {
      const r = await mergeRecordingsCli(req.keys, {
        dryRun: req.dryRun === true, force: false, into: req.into?.eventId, title: req.into?.title, accountId: req.into?.accountId,
        hideSegments: true, background: true,
      });
      if (r.refused || !r.ok || !r.eventId) {
        // The refusals name the CLI's --force, which the app has not, and event ids.
        return { ok: false, error: (r.refused ?? 'the recordings could not be merged').replace(/(?: — |, or | \()use --force.*$/, '').replace(/ — unmerge .*$/, '. Unmerge that note first.') };
      }
      const carry = r.plan?.carry;
      return { ok: true, eventId: r.eventId, kept: carry?.kept ?? [], terms: carry?.file.settled.length ?? 0, notes: (carry?.lines ?? []).filter((l) => l.startsWith('not kept')) };
    } catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
  });
  ipcMain.handle(IPC.RecordingsUnmerge, async (_e, eventId: string, force?: boolean): Promise<UnmergeResult> => {
    try {
      const r = await unmergeRecordingCli(eventId, { dryRun: false, force: force === true });
      return r.ok || r.unmerged ? { ok: true as const, notes: r.notes ?? [] } : { ok: false as const, error: (/REFUSED: ([^]*)/.exec(r.text)?.[1] ?? r.text).trim(), ...(r.edited ? { edited: r.edited } : {}) };
    } catch (e) { return { ok: false as const, error: e instanceof Error ? e.message : String(e) }; }
  });
  const why = (text: string): string => (/REFUSED: ([^]*)/.exec(text)?.[1] ?? text).trim();
  ipcMain.handle(IPC.RecordingsSplit, async (_e, eventId: string, req: SplitRecordingRequest) => {
    try {
      const r = await splitRecordingCli(eventId, { cutSec: Number(req.cutSec), untilSec: req.untilSec === undefined ? undefined : Number(req.untilSec), into: String(req.into), dryRun: false });
      return r.ok ? { ok: true as const, notes: r.notes ?? [] } : { ok: false as const, error: why(r.text) };
    } catch (e) { return { ok: false as const, error: e instanceof Error ? e.message : String(e) }; }
  });
  ipcMain.handle(IPC.RecordingsUnsplit, async (_e, eventId: string, force?: boolean): Promise<UnmergeResult> => {
    try {
      const r = await unsplitRecordingCli(eventId, { dryRun: false, force: force === true });
      return r.ok ? { ok: true as const, notes: r.notes ?? [] } : { ok: false as const, error: why(r.text), ...(r.edited ? { edited: r.edited } : {}) };
    } catch (e) { return { ok: false as const, error: e instanceof Error ? e.message : String(e) }; }
  });
  ipcMain.handle(IPC.RecordingsSplitDismiss, (_e, eventId: string) => {
    try { dismissSplitHint(eventId); return { ok: true as const }; } catch (e) { return { ok: false as const, error: e instanceof Error ? e.message : String(e) }; }
  });
  ipcMain.handle(IPC.RecordingsAddToMerge, async (_e, eventId: string, key: string, sure?: boolean): Promise<AddToMergeResult> => {
    try {
      const plan = await addToMergedNote(eventId, key, { dryRun: sure !== true });
      if (!plan.ok) return { ok: false, error: plan.refused ?? 'it could not be added' };
      if (sure === true) return { ok: true };
      if (plan.frozen.length) return { ok: false, error: 'lists edited by hand', ask: plan.frozen };
      const r = await addToMergedNote(eventId, key, { dryRun: false });
      return r.ok ? { ok: true } : { ok: false, error: r.refused ?? 'it could not be added' };
    } catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
  });
  ipcMain.handle(IPC.RecorderGetPeople, () => {
    try {
      const body = loadPeopleText();
      return { ok: true as const, body };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle(IPC.RecorderSetPeople, (_e, body: string) => {
    try {
      savePeopleText(body);
      return { ok: true as const };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });

  // ── Meeting archive (per-event Drive appdata) ─────────────────────
  ipcMain.handle(IPC.MeetingArchiveFetch, async (
    _e,
    payload: { eventId: string; accountId?: string | null; kind: MeetingArtifactKind },
  ) => {
    try {
      let accountId = payload.accountId ?? null;
      if (!accountId) accountId = await findAccountForArchive(payload.eventId);
      if (!accountId) {
        return { ok: false as const, error: 'no Drive archive found for this event' };
      }
      const localPath = await fetchMeetingArtifact(payload.eventId, accountId, payload.kind);
      return { ok: true as const, path: localPath };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });

  ipcMain.handle(IPC.MeetingArchiveList, async (
    _e,
    payload?: { eventId?: string; accountId?: string | null },
  ) => {
    try {
      if (payload?.eventId) {
        let accountId = payload.accountId ?? null;
        if (!accountId) accountId = await findAccountForArchive(payload.eventId);
        if (!accountId) return { ok: true as const, archives: [] as MeetingArchiveSummary[] };
        const found = await listMeetingArchive(payload.eventId, accountId);
        return {
          ok: true as const,
          archives: found ? [shapeArchive(found)] : [],
        };
      }
      const all = await listAllMeetingArchives();
      return { ok: true as const, archives: all.map(shapeArchive) };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle(IPC.RecorderMeetSignal, () => getMeetSignal());
  // Notes from Meet recordings: status for Settings, and "Check now".
  ipcMain.handle(IPC.MeetImportStatus, () => meetImportStatus());
  // Reprocess of a note made from a Meet recording: no audio is kept, so it
  // downloads the recording again (answers at once with why it can't).
  ipcMain.handle(IPC.MeetImportReprocess, async (_e, req: { eventId: string; extraContext?: string }) => {
    try {
      const r = await meetImportRequest(req.eventId, { force: true, reprocess: true, extraContext: req.extraContext });
      return r.ok ? { ok: true as const, message: r.message } : { ok: false as const, error: r.message };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle(IPC.MeetImportScanNow, async () => {
    try {
      return { ok: true as const, status: await meetImportScanNow() };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle(IPC.RecorderDiagnoseDetection, async () => {
    try {
      const dump = await diagnoseDetection();
      return { ok: true as const, dump };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });

  // ── Glossary (transcription correction) ──────────────────────────
  ipcMain.handle(IPC.GlossaryGet, () => getGlossary());
  ipcMain.handle(IPC.GlossarySet, (_e, entries: GlossaryEntry[]) => {
    try {
      const next = setGlossary(entries);
      return { ok: true as const, file: next };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle(IPC.GlossaryImport, (_e, payload: { body: string; format?: ImportFormat }) => {
    try {
      const parsed = parseGlossary(payload.body, payload.format ?? 'auto');
      const result = mergeEntries(parsed);
      return {
        ok: true as const,
        parsed: parsed.length,
        added: result.added,
        updated: result.updated,
        file: result.merged,
      };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle(IPC.GlossarySuggestAttendees, async (_e, lookBackDays?: number) => {
    try {
      const suggestions = await suggestAttendeesFromCalendar(
        typeof lookBackDays === 'number' ? lookBackDays : 60,
      );
      return { ok: true as const, suggestions };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle(IPC.EventGlossaryGet, (_e, eventId: string) => {
    try {
      const data = getEventGlossary(eventId);
      return { ok: true as const, glossary: data };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle(IPC.EventGlossarySet, async (
    _e, payload: { eventId: string; accountId?: string | null; entries: GlossaryEntry[] },
  ) => {
    try {
      const data = setEventGlossary(payload.eventId, payload.entries);
      // Best-effort Drive sidecar push so a re-process on another Mac
      // picks up the same correction. Resolve accountId by walking
      // archives when the caller didn't supply one.
      let accountId = payload.accountId ?? null;
      if (!accountId) {
        try { accountId = await findAccountForArchive(payload.eventId); } catch { /* */ }
      }
      if (accountId) {
        void uploadEventGlossarySidecar(
          payload.eventId, accountId, JSON.stringify(data, null, 2),
        );
      }
      return { ok: true as const, glossary: data };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle(IPC.TranscriptRead, async (
    _e, payload: { path: string; eventId?: string; accountId?: string | null },
  ) => {
    try {
      // Prefer the local file when the path is under our recordings dir;
      // otherwise fetch the transcript from Drive (via the same
      // safeRecordingPath gate the open-file IPC uses). An empty path
      // skips the local check entirely — path.resolve('') would return
      // cwd which is meaningless here.
      if (payload.path && payload.path.trim()) {
        const safe = safeRecordingPath(payload.path);
        if (safe) {
          const fs = await import('node:fs');
          const body = await fs.promises.readFile(safe, 'utf-8');
          return { ok: true as const, body, source: 'local' as const };
        }
      }
      if (payload.eventId) {
        let accountId = payload.accountId ?? null;
        if (!accountId) accountId = await findAccountForArchive(payload.eventId);
        if (!accountId) {
          return { ok: false as const, error: 'no Drive archive found for this event' };
        }
        const local = await fetchMeetingArtifact(payload.eventId, accountId, 'transcript');
        const fs = await import('node:fs');
        const body = await fs.promises.readFile(local, 'utf-8');
        return { ok: true as const, body, source: 'drive' as const };
      }
      return { ok: false as const, error: 'transcript path is outside the recordings dir' };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });

  // ── Meeting notes (Notes view) ────────────────────────────────────
  ipcMain.handle(IPC.NotesList, async () => {
    try {
      const { notes, remoteComplete } = await listNotesWithRemote();
      return { ok: true as const, notes, remoteComplete };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });
  // Fast local-only list — no Drive network. The renderer calls this first
  // to paint instantly, then NotesList to merge in cross-Mac archives.
  ipcMain.handle(IPC.NotesListLocal, () => {
    try {
      return { ok: true as const, notes: listNotesLocal() };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle(IPC.NoteGet, async (
    _e, payload: { eventId: string; accountId?: string | null },
  ) => {
    try {
      const note = await getNote(payload.eventId, payload.accountId ?? null, { markdown: true });
      // A legacy frozen to-do list that only differs in ticks is unfrozen
      // (backed up first); the renderer hears the overlay change.
      const unfrozen = unfreezeLegacyActions(payload.eventId, note.actions);
      if (unfrozen) for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(IPC.NotesOverlayChanged, unfrozen);
      return { ok: true as const, note };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle(IPC.NotesGetOverlay, () => getNotesOverlayFile());
  // Prefer `ops` (only the keys the renderer changed — main stamps their
  // clocks); a whole `overlay` is still accepted and diffed against main's
  // copy, for any caller still on the old payload.
  ipcMain.handle(IPC.NotesSetOverlay, (
    _e, payload: { eventId: string; overlay?: NoteOverlay; ops?: NoteOverlayOp[] },
  ) => {
    try {
      // The manual names before this edit: a removed or replaced one is
      // unlearned below.
      const prevNames = getNotesOverlayFile().notes[payload.eventId]?.speakerNames ?? {};
      const file = payload.ops
        ? applyOverlayOps(payload.eventId, payload.ops)
        : setNoteOverlay(payload.eventId, payload.overlay ?? {});
      // 記住講者的聲音: a speaker renamed by the user (or 是他) teaches the
      // library that voice. Only this path — the user's own edits — learns;
      // Claude's speakerMap guesses never reach it. No-op when the setting
      // is off.
      for (const op of payload.ops ?? []) {
        if (op.field !== 'speakerNames' || !op.key) continue;
        const prev = prevNames[op.key];
        const next = !op.remove && typeof op.value === 'string' ? op.value : undefined;
        if (prev === next) continue;
        try {
          const owner = ownerNameForNote(payload.eventId);
          if (prev) unlearnRename(payload.eventId, op.key, prev, owner);
          if (next) learnFromRename(payload.eventId, op.key, next, owner);
        } catch (e) { console.error('[yCal voiceprint] learn failed', e); }
      }
      return { ok: true as const, file };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });
  // First run of this version backs intents.json / event-intents.json up here
  // (userData — never synced), once, tagged with this version.
  configureIntentsStore({ backupDir: app.getPath('userData'), appVersion: app.getVersion() });
  configureNotesOverlayBackup(app.getPath('userData'));
  const intentErr = (e: unknown) => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) });
  ipcMain.handle(IPC.IntentsGet, () => getIntentState());
  ipcMain.handle(IPC.IntentsCommand, (_e, cmd: IntentCommand) => {
    try { return runIntentCommand(cmd); } catch (e) { return intentErr(e); }
  });
  ipcMain.handle(IPC.IntentsApplyGroup, (_e, ops: unknown, carry?: unknown) => {
    try { return applyIntentGroup(ops, carry); } catch (e) { return intentErr(e); }
  });
  ipcMain.handle(IPC.IntentsUndo, (_e, target?: string) => {
    try { return undoIntentOp(typeof target === 'string' ? target : undefined); } catch (e) { return intentErr(e); }
  });
  ipcMain.handle(IPC.IntentsRedo, () => {
    try { return redoIntentOp(); } catch (e) { return intentErr(e); }
  });
  ipcMain.handle(IPC.IntentsHistory, () => {
    try { return { ok: true as const, history: getIntentHistory() }; } catch (e) { return intentErr(e); }
  });
  registerConnectorsIpc(isDemoMode());
  registerIntentSplit();
  ipcMain.handle(IPC.VoiceprintList, () => {
    try { return { ok: true as const, people: listVoicePeople() }; }
    catch (e) { return { ok: false as const, error: e instanceof Error ? e.message : String(e) }; }
  });
  ipcMain.handle(IPC.VoiceprintClear, () => {
    try { clearAllVoiceprints(); return { ok: true as const }; }
    catch (e) { return { ok: false as const, error: e instanceof Error ? e.message : String(e) }; }
  });
  ipcMain.handle(IPC.VoiceprintDeletePerson, (_e, payload: { id: string }) => {
    try {
      const r = deleteVoicePerson(payload.id);
      return r.ok ? { ok: true as const } : { ok: false as const, error: r.error ?? 'not found' };
    } catch (e) { return { ok: false as const, error: e instanceof Error ? e.message : String(e) }; }
  });
  ipcMain.handle(IPC.VoiceprintReject, (
    _e, payload: { eventId: string; speakerId: string; personId?: string | null },
  ) => {
    try {
      const r = rejectVoiceMatch(payload.eventId, payload.speakerId, payload.personId ?? null);
      return r.ok ? { ok: true as const } : { ok: false as const, error: r.error ?? 'failed' };
    } catch (e) { return { ok: false as const, error: e instanceof Error ? e.message : String(e) }; }
  });
  ipcMain.handle(IPC.NotesDelete, async (
    _e, payload: { eventId: string; accountId?: string | null; seen?: string | null; saidLast?: boolean },
  ) => {
    try {
      const res = await deleteNote(payload.eventId, payload.accountId ?? null, payload.seen, payload.saidLast);
      return res.ok
        ? { ok: true as const, removed: res.removed, driveDeleted: res.driveDeleted, keptOn: res.keptOn, kept: res.kept, editsKept: res.editsKept }
        : { ok: false as const, error: res.error ?? 'delete failed' };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });
}

// process.stdout is ASYNCHRONOUS when it is a pipe, while app.exit() is
// immediate — anything still queued when we exit is discarded, with exit code
// 0 and no error anywhere. Measured 2026-08-18: a 145KB JSON document written
// to a file arrived complete, and the same document piped into another process
// arrived truncated at exactly 131072 bytes (one pipe buffer). That is silent
// data loss on precisely the payloads worth piping, which is the documented
// use for this mode. So: wait for the queue to drain first. The timeout is a
// backstop — a stream that never drains must not hang the process forever.
async function drainStream(stream: NodeJS.WriteStream, ms = 5000): Promise<void> {
  if (stream.writableLength === 0) return;
  await Promise.race([
    new Promise<void>((resolve) => { stream.write('', () => resolve()); }),
    new Promise<void>((resolve) => { setTimeout(resolve, ms); }),
  ]);
}

if (isCliInvocation(process.argv)) {
  // Headless CLI mode. We still need Electron's runtime (safeStorage relies
  // on it) but we skip the window, dock icon, missing-config dialog, and
  // auto-updater. Quit explicitly with the CLI's exit code.
  if (process.platform === 'darwin' && app.dock) {
    try { app.dock.hide(); } catch { /* best-effort */ }
  }
  // Some Google API failure paths log via console.log; keep stdout reserved
  // for the CLI's structured output by pinning info to stderr.
  const origLog = console.log;
  console.log = (...args: unknown[]) => console.error(...args);
  app.whenReady().then(async () => {
    let code = 0;
    try {
      try { migrateMissingToCloud(); } catch { /* CLI keeps going */ }
      code = await runCli(extractCliArgs(process.argv), process.stdout, process.stderr);
    } catch (e) {
      process.stderr.write(`ycal: ${e instanceof Error ? e.stack ?? e.message : String(e)}\n`);
      code = 1;
    } finally {
      console.log = origLog;
      await drainStream(process.stdout);
      await drainStream(process.stderr);
      app.exit(code);
    }
  });
} else {
  app.whenReady().then(() => {
    // In dev, set the dock icon explicitly — electron-builder only injects the
    // real icns on packaged builds.
    if (process.platform === 'darwin' && process.env.ELECTRON_RENDERER_URL && app.dock) {
      try { app.dock.setIcon(DEV_ICON_PATH); } catch { /* dock icon is best-effort */ }
    }
    registerIpc();

    // Serve meeting audio to the Notes-view scrubber. Path comes in as a
    // `?p=` query param; safeRecordingPath rejects anything outside the
    // recordings dir / meeting-cache, so a compromised renderer can't read
    // arbitrary files. We honour HTTP Range ourselves (206 + Content-Range)
    // so the <audio> element can seek anywhere in a long meeting without
    // buffering the whole file first.
    protocol.handle(MEDIA_SCHEME, (request) => {
      try {
        const p = new URL(request.url).searchParams.get('p');
        if (!p) return new Response('missing path', { status: 400 });
        const safe = safeRecordingPath(decodeURIComponent(p));
        if (!safe) return new Response('forbidden', { status: 403 });
        const total = statSync(safe).size;
        const type = 'audio/mp4';
        const range = request.headers.get('Range');
        const m = range ? /bytes=(\d*)-(\d*)/.exec(range) : null;
        if (m) {
          let start = m[1] ? parseInt(m[1], 10) : 0;
          let end = m[2] ? parseInt(m[2], 10) : total - 1;
          if (!Number.isFinite(start) || start < 0) start = 0;
          if (!Number.isFinite(end) || end >= total) end = total - 1;
          if (start > end) { start = 0; end = total - 1; }
          const body = Readable.toWeb(createReadStream(safe, { start, end })) as unknown as ReadableStream;
          return new Response(body, {
            status: 206,
            headers: {
              'Content-Type': type,
              'Content-Range': `bytes ${start}-${end}/${total}`,
              'Accept-Ranges': 'bytes',
              'Content-Length': String(end - start + 1),
            },
          });
        }
        const body = Readable.toWeb(createReadStream(safe)) as unknown as ReadableStream;
        return new Response(body, {
          status: 200,
          headers: { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': String(total) },
        });
      } catch (e) {
        return new Response(e instanceof Error ? e.message : 'error', { status: 500 });
      }
    });

    // Dev-only demo data: seed the isolated userData once (intents unless
    // YCAL_DEMO_EMPTY, plus calendar visibility / roles), and keep every
    // network- or device-touching subsystem off below.
    const demo = isDemoMode();
    if (demo) {
      console.error('[yCal] DEMO DATA MODE — fictional data, no Google / Drive / recorder');
      try {
        const seed = demoIntentSeed();
        if (seed) seedIntentsIfAbsent(seed);
        if (Object.keys(getUiSettings().accountsActive ?? {}).length === 0) {
          const ui = demoUi();
          setUiSettings({ accountsActive: ui.accountsActive, calVisible: ui.calVisible, calRoles: ui.calRoles as Parameters<typeof setUiSettings>[0]['calRoles'] });
        }
      } catch (e) { console.error('[yCal] demo seed failed', e); }
    }

    if (!isConfigured()) {
      dialog.showMessageBoxSync({
        type: 'warning',
        title: 'yCal — OAuth not configured',
        message: 'OAuth client credentials missing.',
        detail:
          'Place oauth-client.json in:\n' +
          `  ${app.getPath('userData')}\n\n` +
          'See README.md for Google Cloud Console setup.',
      });
    }

    const win = createWindow();
    if (!demo) setupAutoUpdater(win);
    startCliServer();
    startTray(win);
    if (!demo) startMeetRecorder(win);
    if (!demo) startMeetImport(win);
    startConnectors();
    bindRecorderSetup(win);
    // First run of the installed app registers it as a login item, once.
    // After that only the Settings switch does. /Applications builds only.
    syncLoginItemAtLaunch();

    // Global shortcut for the quick-add popup. registerAll-style: log on
    // failure (another app may already own the chord) but don't block app
    // launch — the user can still add tasks the normal way.
    try {
      const ok = globalShortcut.register(QUICK_ADD_SHORTCUT, () => {
        void openQuickAdd();
      });
      if (!ok) {
        console.error('[yCal] failed to register quick-add shortcut', QUICK_ADD_SHORTCUT);
      }
    } catch (e) {
      console.error('[yCal] quick-add shortcut error', e);
    }
    // Defer cloud-sync work until AFTER the window is on-screen. Two
    // things are deferred together:
    //   1. migrateMissingToCloud — copies userData → iCloud for files
    //      newly added to CLOUD_FILES on upgrade. Touches iCloud paths.
    //   2. startCloudSync — attaches the file watcher.
    // Both involve the iCloud Drive directory. On macOS, an unsigned
    // app launched from Finder doesn't yet hold TCC for iCloud — so a
    // sync read or stat against an iCloud placeholder during boot can
    // hang the event loop before the window paints. Deferring past
    // `ready-to-show` guarantees the user sees a window first; if any
    // I/O does block, it blocks the watcher, not launch.
    win.once('ready-to-show', () => {
      try { migrateMissingToCloud(); } catch (e) {
        console.error('[yCal] cloud migration error', e);
      }
      try { startCloudSync(win); } catch (e) {
        console.error('[yCal] cloud sync setup failed', e);
      }
      if (demo) return;
      try { startDriveSync(win); } catch (e) {
        console.error('[yCal] drive sync setup failed', e);
      }
      try { startAppleCalendarAutoSync(); } catch (e) {
        console.error('[yCal] Apple Calendar auto-sync setup failed', e);
      }
    });

    app.on('browser-window-focus', () => {
      if (demo) return;
      scheduleAppleCalendarAutoSync(500);
    });

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  // Quitting waits (seconds at most) for a reply that is shown as given.
  let repliesSeenTo = false;
  app.on('before-quit', (e) => {
    const sent = repliesSeenTo ? null : repliesBeforeQuit();
    if (!sent) return;
    e.preventDefault();
    repliesSeenTo = true;
    for (const w of BrowserWindow.getAllWindows()) w.hide();
    // Never from inside this event: a quit asked for there is lost.
    void sent.finally(() => setTimeout(() => app.quit(), 50));
  });

  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
    stopTray();
    stopMeetRecorder();
    stopMeetImport();
    stopAppleCalendarAutoSync();
  });
}

// Cross-device sync: watch every cloud-routed file. When iCloud Drive
// delivers an edit from another Mac, the file's mtime changes, the
// watcher reads the new body, and we push the relevant slice to the
// renderer over IPC. cloudStore dedupes by content so our own writes
// don't echo back as fake remote events.
function startCloudSync(win: BrowserWindow): void {
  startCloudWatcher();
  // Drive pulls write through cloudStore and update its dedupe snapshot
  // immediately, so the poll watcher correctly ignores that same body.
  // Listen to writes for this tiny active-provider file to still live-apply
  // a provider choice arriving through Drive (and to update other windows
  // after a local selection).
  onCloudFileWrite((filename, body) => {
    if (filename !== 'task-provider.json' || win.isDestroyed()) return;
    if (!isParseableJsonObject(body)) return;
    win.webContents.send(IPC.TasksProviderDataChanged, {
      providerId: getTaskProviderId(),
      activeChanged: true,
    });
  });
  // A Drive pull merges the overlay through cloudStore.writeJson, which
  // updates lastSeen — so the watcher above never reports it. The overlay
  // store announces remote merges itself; forward them to the renderer.
  onRemoteNotesOverlay((file) => {
    if (win.isDestroyed()) return;
    win.webContents.send(IPC.NotesOverlayChanged, file);
  });
  // Same for intents: a Drive-pulled merge is announced by the store.
  onRemoteIntents((state) => {
    if (win.isDestroyed()) return;
    win.webContents.send(IPC.IntentsChanged, state);
  });
  // A peer's intent history file arrived (iCloud poll or Drive pull): the
  // timeline re-reads; the store announces through onRemoteIntents above.
  onCloudDirChange((dir) => {
    if (dir !== 'intent-ops') return;
    try { ingestRemoteIntentOps(); } catch (e) { console.error('[yCal intents] op replay failed', e); }
  });
  onCloudFileChange((filename, body) => {
    if (win.isDestroyed()) return;
    try {
      switch (filename) {
        case 'settings.json': {
          // iCloud Drive can briefly serve a 0-byte placeholder or a
          // mid-rename partial during sync. Use the strict snapshot so
          // a corrupt re-read inside the handler is treated the same
          // as an unparseable watcher body: skip the broadcast. The
          // next legitimate write triggers a fresh notification.
          if (!isParseableJsonObject(body)) return;
          const snap = getSettingsSnapshotStrict();
          if (!snap) return;
          win.webContents.send(IPC.SettingsChanged, snap);
          scheduleAppleCalendarAutoSync();
          break;
        }
        case 'rhythm.json':
          if (!isParseableJsonObject(body)) return;
          win.webContents.send(IPC.RhythmChanged, getRhythm());
          break;
        case 'tasks-schedule.json': {
          if (!isParseableJsonObject(body)) return;
          // iCloud just replaced the file underneath us. Merge it against
          // our in-memory authoritative copy (per-key LWW) instead of
          // trusting it wholesale — a stale peer blob would otherwise
          // revert entries it never knew about. ingestRemoteOverlay writes
          // the recovered union back to disk, which re-propagates it.
          const { state } = ingestRemoteOverlay(body);
          win.webContents.send(IPC.TasksLocalChanged, state);
          break;
        }
        case 'tasks.md':
          // No payload — renderer just calls tasks.refresh() if the
          // markdown provider is currently active.
          win.webContents.send(IPC.TasksProviderDataChanged, {
            providerId: 'markdown',
          });
          break;
        case 'task-provider.json':
          if (!isParseableJsonObject(body)) return;
          win.webContents.send(IPC.TasksProviderDataChanged, {
            providerId: getTaskProviderId(),
            activeChanged: true,
          });
          break;
        case 'glossary.json':
          if (!isParseableJsonObject(body)) return;
          win.webContents.send(IPC.GlossaryChanged, getGlossary());
          break;
        // Voiceprints: merged per key against main's copy, like the Notes
        // overlay — a stale peer blob cannot revive a cleared voiceprint.
        case 'voiceprints.json':
          if (!isParseableJsonObject(body)) return;
          ingestRemoteVoiceprints(body);
          break;
        case 'meeting-voices.json':
          if (!isParseableJsonObject(body)) return;
          ingestRemoteMeetingVoices(body);
          break;
        case 'intents.json':
        case 'event-intents.json':
          if (!isParseableJsonObject(body)) return;
          // Per-entry merge against main's copy; the store announces a
          // change that moved local content (onRemoteIntents above).
          ingestRemoteIntents(filename, body);
          break;
        case 'connector-refs.json':
          if (!isParseableJsonObject(body)) return;
          ingestRemoteConnectorRefs(body);
          break;
        case 'intent-segments.json':
          if (!isParseableJsonObject(body)) return;
          ingestRemoteIntentSegments(body);
          break;
        case 'meeting-notes.json': {
          if (!isParseableJsonObject(body)) return;
          // Merge per key against main's copy (a stale peer blob must not
          // revert edits it never saw); the union is written back to disk.
          const { file } = ingestRemoteNotesOverlay(body);
          win.webContents.send(IPC.NotesOverlayChanged, file);
          break;
        }
      }
    } catch (e) {
      console.error('[yCal] cloud-sync push failed for', filename, e);
    }
  });
}

// Coerce the archive module's internal shape (with full ArchiveMeta) into
// the lighter MeetingArchiveSummary the renderer + CLI work with.
function shapeArchive(
  a: NonNullable<Awaited<ReturnType<typeof listMeetingArchive>>>,
): MeetingArchiveSummary {
  return {
    eventId: a.eventId,
    accountId: a.accountId,
    title: a.meta?.title ?? null,
    startedAt: a.meta?.startedAt ?? null,
    endsAt: a.meta?.endsAt ?? null,
    hasAudio: a.has.audio,
    hasTranscript: a.has.transcript,
    hasSummary: a.has.summary,
    modifiedAt: a.modifiedAt,
  };
}

function isParseableJsonObject(body: string): boolean {
  if (!body) return false;
  try {
    const parsed = JSON.parse(body) as unknown;
    return !!parsed && typeof parsed === 'object';
  } catch {
    return false;
  }
}
