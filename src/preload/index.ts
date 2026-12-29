import { contextBridge, ipcRenderer } from 'electron';
import { IPC } from '@shared/types';
import type { ResummarizeBatchStatus, ResummarizeItem } from '@shared/resummarizeBatch';
import type { MeetImportStatus } from '@shared/meetImport';
import type {
  AccountSummary,
  AppleCalendarMutation,
  AppleCalendarAutoStatus,
  AppleCalendarSyncResult,
  AppleCalendarStatus,
  AttendeeSuggestion,
  CalendarSummary,
  CalendarEvent,
  CalendarFetchFailure,
  CloudStorage,
  CloudStorageInfo,
  DriveSyncStatus,
  LoginItemStatus,
  EventGlossary,
  GlossaryEntry,
  GlossaryFile,
  GoogleColors,
  ListEventsRequest,
  ListEventsResult,
  MeetingArchiveSummary,
  MeetingArtifactKind,
  MeetingNote,
  MeetingNoteSummary,
  IntentSplitState,
  MergeCandidate,
  MergeRequest,
  MergeResult,
  UnmergeResult, SplitRecordingRequest,
  AddToMergeResult,
  NoteOverlay,
  NoteOverlayOp,
  NotesOverlayFile,
  VoicePersonSummary,
  RecentRecording,
  RecorderMeetSignal,
  RecorderSetupProgress,
  RecorderSetupStatus,
  RecordingStatus,
  RhythmData,
  SettingsPushPayload,
  TaskComment,
  TaskOverlayOp,
  TaskFetchResult,
  TaskProviderId,
  TaskProviderInfo,
  TasksLocalState,
  UiSettings,
  UpdateStatus,
  WeatherDay,
} from '@shared/types';
import type { IntentCommand, IntentState } from '@shared/intents';
import type { SplitCommand } from '@shared/intentSegments';
import type { CarryRequest, IntentOpBody, IntentHistory } from '@shared/intentOps';
import type {
  ConnectorCommand, ConnectorDraftInput, ConnectorDraftView, ConnectorTarget, ConnectorsView,
} from '@shared/connectors';
type IntentResult = { ok: true; state: IntentState; id?: string; notice?: string; unrecorded?: true } | { ok: false; error: string };

import type { AskedReply, CreateRequest, EditRequest, FollowingAnswer, FollowingRequest, GuestSuggestion, MissedReply, WriteResult, WriteStatus } from '@shared/calendarWrite';

type Result<T> = { ok: true } & T | { ok: false; error: string };

const api = {
  isConfigured: (): Promise<boolean> => ipcRenderer.invoke(IPC.IsConfigured),
  addAccount: (): Promise<Result<{ account: AccountSummary }>> =>
    ipcRenderer.invoke(IPC.AddAccount),
  removeAccount: (id: string): Promise<{ ok: true }> =>
    ipcRenderer.invoke(IPC.RemoveAccount, id),
  listAccounts: (): Promise<AccountSummary[]> => ipcRenderer.invoke(IPC.ListAccounts),
  listCalendars: (): Promise<Result<{ calendars: CalendarSummary[] }>> =>
    ipcRenderer.invoke(IPC.ListCalendars),
  listEvents: (req: ListEventsRequest): Promise<Result<ListEventsResult>> =>
    ipcRenderer.invoke(IPC.ListEvents, req),
  calendarWriteStatus: (): Promise<WriteStatus> => ipcRenderer.invoke(IPC.CalendarWriteStatus),
  calendarReply: (req: AskedReply): Promise<WriteResult> => ipcRenderer.invoke(IPC.CalendarReply, req),
  /** What a reply to this date and the ones after it would change; changes nothing. */
  calendarFollowing: (req: FollowingRequest): Promise<FollowingAnswer> => ipcRenderer.invoke(IPC.CalendarFollowing, req),
  calendarRepliesMissed: (): Promise<MissedReply[]> => ipcRenderer.invoke(IPC.CalendarRepliesMissed),
  onCalendarReplyMissed: (handler: () => void): (() => void) => {
    const listener = (): void => handler();
    ipcRenderer.on(IPC.CalendarReplyMissed, listener);
    return () => ipcRenderer.removeListener(IPC.CalendarReplyMissed, listener);
  },
  calendarCreate: (req: CreateRequest): Promise<WriteResult> => ipcRenderer.invoke(IPC.CalendarCreate, req),
  calendarEdit: (req: EditRequest): Promise<WriteResult> => ipcRenderer.invoke(IPC.CalendarEdit, req),
  calendarGuests: (): Promise<GuestSuggestion[]> => ipcRenderer.invoke(IPC.CalendarGuests),
  getColors: (): Promise<Result<{ colors: GoogleColors }>> =>
    ipcRenderer.invoke(IPC.GetColors),
  getWeatherUrl: (): Promise<string | null> => ipcRenderer.invoke(IPC.GetWeatherUrl),
  setWeatherUrl: (url: string | null): Promise<Result<{}>> =>
    ipcRenderer.invoke(IPC.SetWeatherUrl, url),
  getWeather: (): Promise<Result<{ days: WeatherDay[] }>> =>
    ipcRenderer.invoke(IPC.GetWeather),
  getUiSettings: (): Promise<UiSettings> => ipcRenderer.invoke(IPC.GetUiSettings),
  setUiSettings: (patch: Partial<UiSettings>): Promise<Result<{}>> =>
    ipcRenderer.invoke(IPC.SetUiSettings, patch),
  // Auto-update.
  checkForUpdates: (): Promise<UpdateStatus> => ipcRenderer.invoke(IPC.UpdateCheck),
  installUpdate: (): Promise<void> => ipcRenderer.invoke(IPC.UpdateInstall),
  onUpdateStatus: (handler: (status: UpdateStatus) => void): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, status: UpdateStatus): void => handler(status);
    ipcRenderer.on(IPC.UpdateStatus, listener);
    return () => ipcRenderer.removeListener(IPC.UpdateStatus, listener);
  },

  // Tasks (provider-backed)
  tasksGetProviderInfo: (): Promise<TaskProviderInfo> =>
    ipcRenderer.invoke(IPC.TasksGetProviderInfo),
  tasksListProviders: (): Promise<TaskProviderInfo[]> =>
    ipcRenderer.invoke(IPC.TasksListProviders),
  tasksSetActiveProvider: (id: TaskProviderId): Promise<Result<{ info: TaskProviderInfo }>> =>
    ipcRenderer.invoke(IPC.TasksSetActiveProvider, id),
  tasksRevealStorage: (): Promise<void> => ipcRenderer.invoke(IPC.TasksRevealStorage),
  tasksSetCredentials: (key: string | null): Promise<Result<{}>> =>
    ipcRenderer.invoke(IPC.TasksSetCredentials, key),
  tasksList: (): Promise<Result<TaskFetchResult>> => ipcRenderer.invoke(IPC.TasksList),
  tasksClose: (taskId: string): Promise<Result<{}>> => ipcRenderer.invoke(IPC.TasksClose, taskId),
  tasksReopen: (taskId: string): Promise<Result<{}>> => ipcRenderer.invoke(IPC.TasksReopen, taskId),
  tasksAddComment: (taskId: string, text: string): Promise<Result<{ comment: TaskComment }>> =>
    ipcRenderer.invoke(IPC.TasksAddComment, taskId, text),
  tasksAdd: (input: { title: string; due?: string }): Promise<Result<{ id: string }>> =>
    ipcRenderer.invoke(IPC.TasksAdd, input),
  tasksListLabels: (): Promise<Result<{ labels: string[] }>> =>
    ipcRenderer.invoke(IPC.TasksListLabels),
  closeWindow: (): Promise<void> => ipcRenderer.invoke(IPC.WindowClose),
  resizeWindow: (height: number): Promise<void> =>
    ipcRenderer.invoke(IPC.WindowResize, height),
  tasksGetLocal: (): Promise<TasksLocalState> => ipcRenderer.invoke(IPC.TasksGetLocal),
  tasksSetLocal: (patch: Partial<TasksLocalState>): Promise<Result<{ state: TasksLocalState }>> =>
    ipcRenderer.invoke(IPC.TasksSetLocal, patch),
  // Per-entry schedule/done mutations. Main stamps merge clocks so a stale
  // device can't silently revert another's entries on sync.
  tasksApplyOps: (ops: TaskOverlayOp[]): Promise<Result<{ state: TasksLocalState }>> =>
    ipcRenderer.invoke(IPC.TasksApplyOps, ops),

  // Day rhythm — wake/sleep with per-day overrides.
  rhythmGet: (): Promise<RhythmData> => ipcRenderer.invoke(IPC.RhythmGet),
  rhythmSetOverride: (dateStr: string, patch: { wakeMin?: number; sleepMin?: number }): Promise<Result<{ data: RhythmData }>> =>
    ipcRenderer.invoke(IPC.RhythmSetOverride, dateStr, patch),
  rhythmClearOverride: (dateStr: string): Promise<Result<{ data: RhythmData }>> =>
    ipcRenderer.invoke(IPC.RhythmClearOverride, dateStr),
  rhythmSetDefault: (fromDateStr: string, next: { wakeMin: number; sleepMin: number }): Promise<Result<{ data: RhythmData }>> =>
    ipcRenderer.invoke(IPC.RhythmSetDefault, fromDateStr, next),

  // Cloud (iCloud-or-local) storage shared by rhythm + tasks schedule.
  cloudGetStorageInfo: (): Promise<CloudStorageInfo> => ipcRenderer.invoke(IPC.CloudGetStorageInfo),
  cloudSetStorage: (pref: CloudStorage): Promise<Result<{ info: CloudStorageInfo }>> =>
    ipcRenderer.invoke(IPC.CloudSetStorage, pref),

  // Open yCal at login — per-Mac, never synced.
  loginItemGetStatus: (): Promise<LoginItemStatus> => ipcRenderer.invoke(IPC.LoginItemGetStatus),
  loginItemSetEnabled: (enabled: boolean): Promise<LoginItemStatus> =>
    ipcRenderer.invoke(IPC.LoginItemSetEnabled, enabled),

  // Switch microphones when one disappears — per-Mac, never synced.
  micSwitchGet: (): Promise<boolean> => ipcRenderer.invoke(IPC.MicSwitchGet),
  micSwitchSet: (on: boolean): Promise<boolean> => ipcRenderer.invoke(IPC.MicSwitchSet, on),

  // Cross-device sync via Google Drive's appdata folder. Layered on
  // top of cloudStore — see main/driveSync.ts.
  driveSyncGetStatus: (): Promise<DriveSyncStatus> =>
    ipcRenderer.invoke(IPC.DriveSyncGetStatus),
  driveSyncSetEnabled: (enabled: boolean): Promise<DriveSyncStatus> =>
    ipcRenderer.invoke(IPC.DriveSyncSetEnabled, enabled),
  driveSyncSetAccount: (accountId: string | null): Promise<DriveSyncStatus> =>
    ipcRenderer.invoke(IPC.DriveSyncSetAccount, accountId),
  driveSyncPushNow: (): Promise<Result<{ status: DriveSyncStatus }>> =>
    ipcRenderer.invoke(IPC.DriveSyncPushNow),
  driveSyncPullNow: (): Promise<Result<{ status: DriveSyncStatus }>> =>
    ipcRenderer.invoke(IPC.DriveSyncPullNow),
  onDriveSyncStatusChanged: (handler: (next: DriveSyncStatus) => void): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, payload: DriveSyncStatus): void =>
      handler(payload);
    ipcRenderer.on(IPC.DriveSyncStatusChanged, listener);
    return () => ipcRenderer.removeListener(IPC.DriveSyncStatusChanged, listener);
  },

  // Apple Calendar EventKit spike. This proves the iCloud calendar path before
  // the real yCal-unified-event mirror is allowed to write anything.
  appleCalendarProbe: (): Promise<Result<{ status: AppleCalendarStatus }>> =>
    ipcRenderer.invoke(IPC.AppleCalendarProbe),
  appleCalendarRequestAccess: (): Promise<Result<{ status: AppleCalendarStatus }>> =>
    ipcRenderer.invoke(IPC.AppleCalendarRequestAccess),
  appleCalendarCreateSpike: (
    sourceId: string,
  ): Promise<Result<{ mutation: AppleCalendarMutation }>> =>
    ipcRenderer.invoke(IPC.AppleCalendarCreateSpike, sourceId),
  appleCalendarRemoveSpike: (
    sourceId: string,
  ): Promise<Result<{ mutation: AppleCalendarMutation }>> =>
    ipcRenderer.invoke(IPC.AppleCalendarRemoveSpike, sourceId),
  appleCalendarSyncNow: (
    sourceId: string,
  ): Promise<Result<{ result: AppleCalendarSyncResult }>> =>
    ipcRenderer.invoke(IPC.AppleCalendarSyncNow, sourceId),
  appleCalendarAutoGetStatus: (): Promise<AppleCalendarAutoStatus> =>
    ipcRenderer.invoke(IPC.AppleCalendarAutoGetStatus),
  appleCalendarAutoConfigure: (
    enabled: boolean,
    sourceId: string | null,
  ): Promise<AppleCalendarAutoStatus> =>
    ipcRenderer.invoke(IPC.AppleCalendarAutoConfigure, enabled, sourceId),
  onAppleCalendarAutoStatusChanged: (
    handler: (status: AppleCalendarAutoStatus) => void,
  ): (() => void) => {
    const listener = (
      _e: Electron.IpcRendererEvent,
      status: AppleCalendarAutoStatus,
    ): void => handler(status);
    ipcRenderer.on(IPC.AppleCalendarAutoStatusChanged, listener);
    return () => ipcRenderer.removeListener(IPC.AppleCalendarAutoStatusChanged, listener);
  },

  // Cross-device push events. Each subscribes to a main → renderer push
  // channel and returns an unsubscribe fn. Fires when iCloud Drive
  // delivers an edit from another Mac. cloudStore dedupes by content so
  // our own writes don't echo back as fake remote events.
  onSettingsChanged: (handler: (next: SettingsPushPayload) => void): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, payload: SettingsPushPayload): void =>
      handler(payload);
    ipcRenderer.on(IPC.SettingsChanged, listener);
    return () => ipcRenderer.removeListener(IPC.SettingsChanged, listener);
  },
  onRhythmChanged: (handler: (next: RhythmData) => void): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, payload: RhythmData): void =>
      handler(payload);
    ipcRenderer.on(IPC.RhythmChanged, listener);
    return () => ipcRenderer.removeListener(IPC.RhythmChanged, listener);
  },
  onTasksLocalChanged: (handler: (next: TasksLocalState) => void): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, payload: TasksLocalState): void =>
      handler(payload);
    ipcRenderer.on(IPC.TasksLocalChanged, listener);
    return () => ipcRenderer.removeListener(IPC.TasksLocalChanged, listener);
  },
  onTasksProviderDataChanged: (
    handler: (info: { providerId: TaskProviderId; activeChanged?: boolean }) => void,
  ): (() => void) => {
    const listener = (
      _e: Electron.IpcRendererEvent,
      payload: { providerId: TaskProviderId; activeChanged?: boolean },
    ): void => handler(payload);
    ipcRenderer.on(IPC.TasksProviderDataChanged, listener);
    return () => ipcRenderer.removeListener(IPC.TasksProviderDataChanged, listener);
  },
  // Quick-add popup uses this to clear its title/state when the persistent
  // window is re-shown by a fresh ⌘⇧Y chord.
  onQuickAddReset: (handler: () => void): (() => void) => {
    const listener = (): void => handler();
    ipcRenderer.on(IPC.QuickAddReset, listener);
    return () => ipcRenderer.removeListener(IPC.QuickAddReset, listener);
  },

  // Meeting recorder — list current recordings, start/stop manually, and
  // subscribe to state-transition pushes.
  recorderList: (): Promise<RecordingStatus[]> => ipcRenderer.invoke(IPC.RecorderList),
  recorderStart: (event: CalendarEvent): Promise<Result<{}>> =>
    ipcRenderer.invoke(IPC.RecorderStart, event),
  recorderStop: (eventId: string): Promise<Result<{}>> =>
    ipcRenderer.invoke(IPC.RecorderStop, eventId),
  onRecorderStatusChanged: (handler: (next: RecordingStatus[]) => void): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, payload: RecordingStatus[]): void =>
      handler(payload);
    ipcRenderer.on(IPC.RecorderStatusChanged, listener);
    return () => ipcRenderer.removeListener(IPC.RecorderStatusChanged, listener);
  },

  // Recording auto-setup: probe + one-click install of ffmpeg, whisper-cpp,
  // and the whisper model. Progress streams over RecorderSetupProgress.
  recorderGetSetupStatus: (): Promise<RecorderSetupStatus> =>
    ipcRenderer.invoke(IPC.RecorderGetSetupStatus),
  recorderRunSetup: (): Promise<Result<{}>> =>
    ipcRenderer.invoke(IPC.RecorderRunSetup),
  recorderRunDiarizeSetup: (): Promise<Result<{}>> =>
    ipcRenderer.invoke(IPC.RecorderRunDiarizeSetup),
  onRecorderSetupProgress: (handler: (p: RecorderSetupProgress) => void): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, payload: RecorderSetupProgress): void =>
      handler(payload);
    ipcRenderer.on(IPC.RecorderSetupProgress, listener);
    return () => ipcRenderer.removeListener(IPC.RecorderSetupProgress, listener);
  },

  // Browse + open finished recordings on disk.
  recorderListRecent: (limit?: number): Promise<RecentRecording[]> =>
    ipcRenderer.invoke(IPC.RecorderListRecent, limit ?? 50),
  recorderOpenFile: (path: string): Promise<Result<{}>> =>
    ipcRenderer.invoke(IPC.RecorderOpenFile, path),
  recorderRevealFolder: (): Promise<Result<{}>> =>
    ipcRenderer.invoke(IPC.RecorderRevealFolder),
  recorderRevealFile: (path: string): Promise<Result<{}>> =>
    ipcRenderer.invoke(IPC.RecorderRevealFile, path),
  recorderReprocess: (
    payload: { eventId: string; audioFile: string; title: string; accountId?: string; extraContext?: string },
  ): Promise<Result<{}>> =>
    ipcRenderer.invoke(IPC.RecorderReprocess, payload),
  recorderResummarize: (
    payload: { eventId: string; audioFile: string; title: string; accountId?: string; extraContext?: string },
  ): Promise<Result<{}>> =>
    ipcRenderer.invoke(IPC.RecorderResummarize, payload),
  recorderResummarizeBatch: (items: ResummarizeItem[]): Promise<{ ok: true; queued: number; already: number } | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.RecorderResummarizeBatch, items),
  recorderResummarizeBatchCancel: (): Promise<{ ok: true; cancelled: number }> =>
    ipcRenderer.invoke(IPC.RecorderResummarizeBatchCancel),
  recorderResummarizeBatchStatus: (): Promise<ResummarizeBatchStatus> =>
    ipcRenderer.invoke(IPC.RecorderResummarizeBatchStatus),
  onRecorderResummarizeBatchChanged: (handler: (s: ResummarizeBatchStatus) => void): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, s: ResummarizeBatchStatus): void => handler(s);
    ipcRenderer.on(IPC.RecorderResummarizeBatchChanged, listener);
    return () => ipcRenderer.removeListener(IPC.RecorderResummarizeBatchChanged, listener);
  },
  recordingsMergeCandidates: (eventId: string): Promise<Result<{ candidates: MergeCandidate[] }>> =>
    ipcRenderer.invoke(IPC.RecordingsMergeCandidates, eventId),
  recordingsMerge: (req: MergeRequest): Promise<MergeResult> => ipcRenderer.invoke(IPC.RecordingsMerge, req),
  recordingsUnmerge: (eventId: string, force?: boolean): Promise<UnmergeResult> => ipcRenderer.invoke(IPC.RecordingsUnmerge, eventId, force),
  recordingsSplit: (eventId: string, req: SplitRecordingRequest): Promise<Result<{ notes?: string[] }>> => ipcRenderer.invoke(IPC.RecordingsSplit, eventId, req),
  recordingsUnsplit: (eventId: string, force?: boolean): Promise<UnmergeResult> => ipcRenderer.invoke(IPC.RecordingsUnsplit, eventId, force),
  recordingsSplitDismiss: (eventId: string): Promise<Result<{}>> => ipcRenderer.invoke(IPC.RecordingsSplitDismiss, eventId),
  recordingsAddToMerge: (eventId: string, key: string, sure?: boolean): Promise<AddToMergeResult> => ipcRenderer.invoke(IPC.RecordingsAddToMerge, eventId, key, sure),
  recorderGetPeople: (): Promise<{ ok: true; body: string } | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.RecorderGetPeople),
  recorderSetPeople: (body: string): Promise<Result<{}>> =>
    ipcRenderer.invoke(IPC.RecorderSetPeople, body),

  // Per-event meeting archive on the event-owning Google account's Drive
  // appdata. Returns local cached path; downloads if needed.
  meetingArchiveFetch: (
    payload: { eventId: string; accountId?: string | null; kind: MeetingArtifactKind },
  ): Promise<Result<{ path: string }>> =>
    ipcRenderer.invoke(IPC.MeetingArchiveFetch, payload),
  meetingArchiveList: (
    payload?: { eventId?: string; accountId?: string | null },
  ): Promise<Result<{ archives: MeetingArchiveSummary[] }>> =>
    ipcRenderer.invoke(IPC.MeetingArchiveList, payload),

  // Active Meet detection — read the live signal, subscribe to changes,
  // and run a diagnostic dump for debugging when detection misfires.
  recorderMeetSignal: (): Promise<RecorderMeetSignal> =>
    ipcRenderer.invoke(IPC.RecorderMeetSignal),
  onRecorderMeetSignalChanged: (handler: (s: RecorderMeetSignal) => void): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, payload: RecorderMeetSignal): void =>
      handler(payload);
    ipcRenderer.on(IPC.RecorderMeetSignalChanged, listener);
    return () => ipcRenderer.removeListener(IPC.RecorderMeetSignalChanged, listener);
  },
  recorderDiagnoseDetection: (): Promise<Result<{ dump: string }>> =>
    ipcRenderer.invoke(IPC.RecorderDiagnoseDetection),

  // Notes from Google Meet recordings (null = not running on this Mac).
  meetImportStatus: (): Promise<MeetImportStatus | null> => ipcRenderer.invoke(IPC.MeetImportStatus),
  meetImportReprocess: (req: { eventId: string; extraContext?: string }): Promise<Result<{ message: string }>> =>
    ipcRenderer.invoke(IPC.MeetImportReprocess, req),
  meetImportScanNow: (): Promise<Result<{ status: MeetImportStatus | null }>> =>
    ipcRenderer.invoke(IPC.MeetImportScanNow),
  onMeetImportStatusChanged: (handler: (s: MeetImportStatus) => void): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, payload: MeetImportStatus): void => handler(payload);
    ipcRenderer.on(IPC.MeetImportStatusChanged, listener);
    return () => ipcRenderer.removeListener(IPC.MeetImportStatusChanged, listener);
  },

  // Glossary — transcription correction feedback.
  glossaryGet: (): Promise<GlossaryFile> => ipcRenderer.invoke(IPC.GlossaryGet),
  glossarySet: (entries: GlossaryEntry[]): Promise<Result<{ file: GlossaryFile }>> =>
    ipcRenderer.invoke(IPC.GlossarySet, entries),
  glossaryImport: (
    payload: { body: string; format?: 'json' | 'markdown' | 'csv' | 'auto' },
  ): Promise<Result<{
    parsed: number; added: number; updated: number; file: GlossaryFile;
  }>> =>
    ipcRenderer.invoke(IPC.GlossaryImport, payload),
  glossarySuggestAttendees: (lookBackDays?: number): Promise<Result<{
    suggestions: AttendeeSuggestion[];
  }>> =>
    ipcRenderer.invoke(IPC.GlossarySuggestAttendees, lookBackDays ?? 60),
  eventGlossaryGet: (eventId: string): Promise<Result<{ glossary: EventGlossary }>> =>
    ipcRenderer.invoke(IPC.EventGlossaryGet, eventId),
  eventGlossarySet: (
    payload: { eventId: string; accountId?: string | null; entries: GlossaryEntry[] },
  ): Promise<Result<{ glossary: EventGlossary }>> =>
    ipcRenderer.invoke(IPC.EventGlossarySet, payload),
  transcriptRead: (
    payload: { path: string; eventId?: string; accountId?: string | null },
  ): Promise<Result<{ body: string; source: 'local' | 'drive' }>> =>
    ipcRenderer.invoke(IPC.TranscriptRead, payload),
  onGlossaryChanged: (handler: (next: GlossaryFile) => void): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, payload: GlossaryFile): void =>
      handler(payload);
    ipcRenderer.on(IPC.GlossaryChanged, listener);
    return () => ipcRenderer.removeListener(IPC.GlossaryChanged, listener);
  },

  // Meeting notes — the editorial Notes view. listNotes() drives the
  // master list; noteGet() fetches one full structured note; the overlay
  // pair persists user corrections (cloudStore, cross-device).
  // remoteComplete false: a Drive archive list failed, rows may be missing.
  notesList: (): Promise<Result<{ notes: MeetingNoteSummary[]; remoteComplete?: boolean }>> =>
    ipcRenderer.invoke(IPC.NotesList),
  // Local-only fast path — paints the Notes list instantly; notesList()
  // is called right after to merge in cross-Mac Drive archives.
  notesListLocal: (): Promise<Result<{ notes: MeetingNoteSummary[] }>> =>
    ipcRenderer.invoke(IPC.NotesListLocal),
  noteGet: (
    payload: { eventId: string; accountId?: string | null },
  ): Promise<Result<{ note: MeetingNote }>> =>
    ipcRenderer.invoke(IPC.NoteGet, payload),
  notesGetOverlay: (): Promise<NotesOverlayFile> =>
    ipcRenderer.invoke(IPC.NotesGetOverlay),
  // Send `ops` (the keys you changed — main stamps their merge clocks);
  // a whole `overlay` is the legacy form, diffed against main's copy.
  notesSetOverlay: (
    payload: { eventId: string; overlay?: NoteOverlay; ops?: NoteOverlayOp[] },
  ): Promise<Result<{ file: NotesOverlayFile }>> =>
    ipcRenderer.invoke(IPC.NotesSetOverlay, payload),
  // Permanently delete a note (local files + Drive copy + overlay).
  notesDelete: (
    payload: { eventId: string; accountId?: string | null; seen?: string | null; saidLast?: boolean },
  ): Promise<Result<{ removed: number; driveDeleted: number; keptOn?: string; kept?: string; editsKept?: string }>> =>
    ipcRenderer.invoke(IPC.NotesDelete, payload),
  // 記住講者的聲音 — library list / clear / forget one person / 不是他.
  voiceprintList: (): Promise<Result<{ people: VoicePersonSummary[] }>> =>
    ipcRenderer.invoke(IPC.VoiceprintList),
  voiceprintClear: (): Promise<Result<object>> => ipcRenderer.invoke(IPC.VoiceprintClear),
  voiceprintDeletePerson: (payload: { id: string }): Promise<Result<object>> =>
    ipcRenderer.invoke(IPC.VoiceprintDeletePerson, payload),
  voiceprintReject: (
    payload: { eventId: string; speakerId: string; personId?: string | null },
  ): Promise<Result<object>> => ipcRenderer.invoke(IPC.VoiceprintReject, payload),
  intentsGet: (): Promise<IntentState> => ipcRenderer.invoke(IPC.IntentsGet),
  intentsCommand: (cmd: IntentCommand): Promise<
    { ok: true; state: IntentState; id?: string } | { ok: false; error: string }
  > => ipcRenderer.invoke(IPC.IntentsCommand, cmd),
  intentsApplyGroup: (ops: IntentOpBody[], carry?: CarryRequest[]): Promise<IntentResult> => ipcRenderer.invoke(IPC.IntentsApplyGroup, ops, carry),
  intentsUndo: (target?: string): Promise<IntentResult> => ipcRenderer.invoke(IPC.IntentsUndo, target),
  intentsRedo: (): Promise<IntentResult> => ipcRenderer.invoke(IPC.IntentsRedo),
  intentsHistory: (): Promise<{ ok: true; history: IntentHistory } | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.IntentsHistory),
  onIntentsChanged: (handler: (next: IntentState) => void): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, payload: IntentState): void => handler(payload);
    ipcRenderer.on(IPC.IntentsChanged, listener);
    return () => ipcRenderer.removeListener(IPC.IntentsChanged, listener);
  },
  // Connectors: messages sent from an intent page, and their replies. The key
  // goes in through connectorsConnect and never comes back out.
  connectorsGet: (): Promise<ConnectorsView> => ipcRenderer.invoke(IPC.ConnectorsGet),
  onConnectorsChanged: (handler: (next: ConnectorsView) => void): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, payload: ConnectorsView): void => handler(payload);
    ipcRenderer.on(IPC.ConnectorsChanged, listener);
    return () => ipcRenderer.removeListener(IPC.ConnectorsChanged, listener);
  },
  connectorsTargets: (): Promise<Result<{ targets: ConnectorTarget[] }>> => ipcRenderer.invoke(IPC.ConnectorsTargets),
  connectorsSaveDraft: (d: ConnectorDraftInput): Promise<Result<object>> => ipcRenderer.invoke(IPC.ConnectorsSaveDraft, d),
  connectorsDiscardDraft: (id: string): Promise<Result<object>> => ipcRenderer.invoke(IPC.ConnectorsDiscardDraft, id),
  /** `reviewed`: what the user was shown. Main refuses anything else. */
  connectorsSend: (id: string, reviewed: Pick<ConnectorDraftInput, 'text' | 'target' | 'row'>): Promise<
    { ok: true; row: string } | { ok: false; draft: ConnectorDraftView | null; error: string }
  > => ipcRenderer.invoke(IPC.ConnectorsSend, id, reviewed),
  connectorsCommand: (cmd: ConnectorCommand): Promise<Result<object>> => ipcRenderer.invoke(IPC.ConnectorsCommand, cmd),
  connectorsFocus: (rows: string[]): Promise<void> => ipcRenderer.invoke(IPC.ConnectorsFocus, rows),
  connectorsConnect: (source: string, key: string): Promise<Result<object>> => ipcRenderer.invoke(IPC.ConnectorsConnect, source, key),
  // Notes split by intent.
  intentSplitGet: (): Promise<IntentSplitState> => ipcRenderer.invoke(IPC.IntentSplitGet),
  onIntentSplitChanged: (handler: (next: IntentSplitState) => void): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, payload: IntentSplitState): void => handler(payload);
    ipcRenderer.on(IPC.IntentSplitChanged, listener);
    return () => ipcRenderer.removeListener(IPC.IntentSplitChanged, listener);
  },
  intentSplitCommand: (cmd: SplitCommand): Promise<Result<object>> => ipcRenderer.invoke(IPC.IntentSplitCommand, cmd),
  /** Resolves when it is over; the result itself arrives through onIntentSplitChanged. */
  intentSplitRun: (eventId: string): Promise<{ result: string; why?: string } | null> => ipcRenderer.invoke(IPC.IntentSplitRun, eventId),
  connectorsDisconnect: (source: string): Promise<Result<object>> => ipcRenderer.invoke(IPC.ConnectorsDisconnect, source),
  onNotesOverlayChanged: (handler: (next: NotesOverlayFile) => void): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, payload: NotesOverlayFile): void =>
      handler(payload);
    ipcRenderer.on(IPC.NotesOverlayChanged, listener);
    return () => ipcRenderer.removeListener(IPC.NotesOverlayChanged, listener);
  },
};

contextBridge.exposeInMainWorld('ycal', api);

export type YCalApi = typeof api;
