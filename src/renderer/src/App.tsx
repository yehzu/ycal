import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  CalendarEvent, CalendarFetchFailure, CloudStorageInfo, DriveSyncStatus, LoadBands, LoadWindowSettings,
  MergeCriteria, RhythmData, TempUnits, ThemeMode, UiSettings,
} from '@shared/types';
import {
  DEFAULT_LOAD_BANDS, DEFAULT_LOAD_WINDOW, DEFAULT_MERGE_CRITERIA,
} from '@shared/types';
import { addDays, addMonths, startOfMonth, startOfWeek } from './dates';
import { UnreadCtx, neverText, syncedText, unreadDays } from './unread';
import { useStore } from './store';
import { useTasks } from './tasks';
import type { CalRole, CalRoles } from './calRoles';
import { AccountPicker } from './components/AccountPicker';
import type { SidebarSectionKey } from './components/Sidebar';
import type { ViewMode } from './components/MainToolbar';
import { TopBar } from './components/TopBar';
import { LeftColumn } from './components/LeftColumn';
import { dedupEvents } from '@shared/dedup';
import { calKey } from './store';
import { useMeetingNotes } from './notes';
import type { MeIdentity } from '@shared/noteOwner';
import { type WeekStartPref, monthGridRows, monthGridStart, startOfWeekOn, weekStartDay } from '@shared/weekStart';
import type { Coverage } from '@shared/eventsSnapshot';
import { MonthGrid } from './components/MonthGrid';
import { TimeView } from './components/TimeView';
import { EventPopover } from './components/EventPopover';
import { NewEvent } from './components/NewEvent';
import { WriteToast } from './components/InviteReply';
import { CalendarWriteCtx, defaultSlot, useCalendarWrite } from './calendarWrite';
import { DayEventsModal } from './components/DayEventsModal';
import { SettingsModal } from './components/SettingsModal';
import { UpdateOverlay } from './components/UpdateOverlay';
import { SearchPalette } from './components/SearchPalette';
import { NotesView } from './components/NotesView';
import { IntentsView } from './components/IntentsView';
import { useIntents } from './intents';
import { ConnectorsCtx, useConnectors } from './connectors';
import { SplitCtx, useIntentSplit } from './intentSplit';
import { stripIntentsPlaceholder } from '@shared/recorderPrompt';
import { FreshCtx, IntentCtx, IntentPage } from './components/IntentsUI';
import { isFullyReadOnlyEvent, presentForVisibleCalendars } from './calRoles';

const NO_ALIASES: string[] = [];

const DEFAULT_SECTION_ORDER: SidebarSectionKey[] = [
  'almanac', 'agenda', 'calendars',
];

const DEFAULT_UI: UiSettings = {
  accountsActive: {},
  calVisible: {},
  calRoles: {},
  sectionOrder: DEFAULT_SECTION_ORDER,
  mergeCriteria: DEFAULT_MERGE_CRITERIA,
  showWeekNums: true,
  showWeather: true,
  units: 'F',
  hideReadOnly: false,
};

// Boot waits for persisted UI settings to load before mounting AppShell so
// state initializers see the saved values, not defaults.
export function App() {
  const [initialUi, setInitialUi] = useState<UiSettings | null>(null);
  useEffect(() => {
    let cancelled = false;
    void window.ycal.getUiSettings().then((ui) => {
      if (cancelled) return;
      setInitialUi({ ...DEFAULT_UI, ...ui });
    });
    return () => { cancelled = true; };
  }, []);
  if (!initialUi) return null;
  return <AppShell initialUi={initialUi} />;
}

function AppShell({ initialUi }: { initialUi: UiSettings }) {
  // `today` keeps a stable reference across renders so prop equality holds for
  // memoized children. We refresh it every minute (and on day rollover the
  // value naturally advances) — cheap, but no longer churns every keystroke.
  const [today, setToday] = useState<Date>(() => new Date());
  useEffect(() => {
    const tick = () => {
      const next = new Date();
      setToday((prev) => (
        prev.getFullYear() === next.getFullYear()
          && prev.getMonth() === next.getMonth()
          && prev.getDate() === next.getDate()
          && prev.getHours() === next.getHours()
          && prev.getMinutes() === next.getMinutes()
          ? prev
          : next
      ));
    };
    const id = window.setInterval(tick, 60_000);
    return () => window.clearInterval(id);
  }, []);
  const [anchor, setAnchor] = useState<Date>(() => new Date());
  const [selected, setSelected] = useState<Date>(() => new Date());
  const [view, setView] = useState<ViewMode>('month');
  const [acctPickerOpen, setAcctPickerOpen] = useState(false);
  const [popover, setPopover] = useState<
    { event: CalendarEvent; rect: DOMRect } | null
  >(null);
  const [signInError, setSignInError] = useState<string | null>(null);
  const [calRoles, setCalRoles] = useState<CalRoles>(() => ({ ...initialUi.calRoles }));
  // Filter out the now-removed 'forecast' section from any older saved orders,
  // then top-up with the canonical defaults so newly added sections still appear.
  const [sectionOrder, setSectionOrder] = useState<SidebarSectionKey[]>(() => {
    const allowed = new Set<SidebarSectionKey>(DEFAULT_SECTION_ORDER);
    const cleaned = (initialUi.sectionOrder as SidebarSectionKey[])
      .filter((s) => allowed.has(s));
    for (const s of DEFAULT_SECTION_ORDER) {
      if (!cleaned.includes(s)) cleaned.push(s);
    }
    return cleaned.length === DEFAULT_SECTION_ORDER.length ? cleaned : DEFAULT_SECTION_ORDER;
  });
  const [hideReadOnly, setHideReadOnly] = useState<boolean>(
    () => initialUi.hideReadOnly ?? false,
  );
  const [hideDisabledCals, setHideDisabledCals] = useState<boolean>(
    () => initialUi.hideDisabledCals ?? false,
  );
  const [weekStartPref, setWeekStartPref] = useState<WeekStartPref>(
    () => (initialUi.weekStart === 'monday' ? 'monday' : 'sunday'),
  );
  const weekStart = weekStartDay(weekStartPref);
  const [dayModal, setDayModal] = useState<Date | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [mergeCriteria, setMergeCriteria] = useState<MergeCriteria>(() => ({
    ...DEFAULT_MERGE_CRITERIA,
    ...(initialUi.mergeCriteria ?? {}),
  }));
  const [showWeekNums, setShowWeekNums] = useState<boolean>(
    () => initialUi.showWeekNums ?? true,
  );
  const [showWeather, setShowWeather] = useState<boolean>(
    () => initialUi.showWeather ?? true,
  );
  const [units, setUnits] = useState<TempUnits>(
    () => initialUi.units ?? 'F',
  );
  const [autoRolloverPastTasks, setAutoRolloverPastTasks] = useState<boolean>(
    () => initialUi.autoRolloverPastTasks ?? true,
  );
  const [autoRecordMeetings, setAutoRecordMeetings] = useState<boolean>(
    () => initialUi.autoRecordMeetings ?? false,
  );
  const [recordingConfirmBeforeStart, setRecordingConfirmBeforeStart] = useState<boolean>(
    () => initialUi.recordingConfirmBeforeStart ?? false,
  );
  const [recordingTrigger, setRecordingTrigger] = useState<'calendar' | 'activeMeet'>(
    () => initialUi.recordingTrigger ?? 'calendar',
  );
  const [recordingWhisperModel, setRecordingWhisperModel] = useState<string>(
    () => initialUi.recordingWhisperModel ?? 'large-v3-turbo',
  );
  const [recordingSummaryPrompt, setRecordingSummaryPrompt] = useState<string>(
    () => initialUi.recordingSummaryPrompt ?? '',
  );
  const [recordingUploadAudio, setRecordingUploadAudio] = useState<boolean>(
    () => initialUi.recordingUploadAudio ?? true,
  );
  const [recordingVoiceProcessing, setRecordingVoiceProcessing] = useState<boolean>(
    () => initialUi.recordingVoiceProcessing ?? false,
  );
  // Speaker diarization config. Lives in settings.json (cloud-routed) so
  // it follows the user across Macs. hfToken is legacy (pyannote-era, no
  // longer read) and is carried through untouched for older builds.
  const [recorderDiarize, setRecorderDiarize] = useState<{
    enabled: boolean;
    hfToken: string | null;
  }>(() => ({
    enabled: initialUi.recorderDiarize?.enabled ?? false,
    hfToken: initialUi.recorderDiarize?.hfToken ?? null,
  }));
  // 記住講者的聲音 (voiceprints). Undefined until the user touches it, so a
  // settings save never adds the key on its own (default off).
  const [recorderVoiceprint, setRecorderVoiceprint] = useState<{ enabled: boolean } | undefined>(
    () => initialUi.recorderVoiceprint,
  );
  // Replying to invites and creating events. Undefined until touched, like above.
  const [calendarWrite, setCalendarWrite] = useState<{ enabled: boolean } | undefined>(() => initialUi.calendarWrite);
  // Names that mean me (@shared/noteOwner). Undefined until set, like above.
  const [myAliases, setMyAliases] = useState<string[] | undefined>(() => initialUi.myAliases);
  const [loadWindow, setLoadWindow] = useState<LoadWindowSettings>(
    () => ({ ...DEFAULT_LOAD_WINDOW, ...(initialUi.loadWindow ?? {}) }),
  );
  const [loadBands, setLoadBands] = useState<LoadBands>(
    () => ({ ...DEFAULT_LOAD_BANDS, ...(initialUi.loadBands ?? {}) }),
  );
  const [customTagSuggestions, setCustomTagSuggestions] = useState<string[]>(
    () => initialUi.customTagSuggestions ?? [],
  );
  const [theme, setTheme] = useState<ThemeMode>(
    () => initialUi.theme ?? 'system',
  );

  // Resolve theme → data-theme attribute on <html>. 'system' tracks
  // prefers-color-scheme so the OS appearance leads.
  useEffect(() => {
    const root = document.documentElement;
    const apply = () => {
      const resolved = theme === 'system'
        ? (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
        : theme;
      root.setAttribute('data-theme', resolved);
    };
    apply();
    if (theme !== 'system') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, [theme]);

  const setCalRole = useCallback((key: string, role: CalRole) => {
    setCalRoles((prev) => ({ ...prev, [key]: role }));
  }, []);

  const store = useStore(anchor, initialUi, mergeCriteria);
  const tasks = useTasks(today, autoRolloverPastTasks);

  // Tasks: the B redesign removes every Tasks surface from the UI (rail,
  // sheet, timeline chips, search scope, Settings tab). The useTasks hook
  // above keeps running so the provider sync / overlay logic is untouched
  // until the owner decides whether to delete the subsystem.
  const [searchOpen, setSearchOpen] = useState(false);
  // Meeting notes store, shared by the left column and the notes view.
  const notesStore = useMeetingNotes();
  // The event whose notes the left column shows (set by clicking an event).
  const [selectedEvent, setSelectedEvent] = useState<CalendarEvent | null>(null);
  // Notes view — which meeting's minutes are open.
  const [notesNoteId, setNotesNoteId] = useState<string | null>(null);
  // Intent page: replaces the main area; `back` is the view to return to
  // (the toolbar keeps showing it). Closed by Esc, the back link, or any
  // view switch.
  const [intentPage, setIntentPage] = useState<{ id: string } | null>(null);
  const openNotesFor = useCallback((eventId: string) => {
    setNotesNoteId(eventId);
    setView('notes');
    setPopover(null);
    setIntentPage(null);
  }, []);
  const pickNote = useCallback((eventId: string) => {
    setNotesNoteId(eventId);
    setIntentPage(null);
  }, []);
  // Opening an intent page closes the popover AND the selected event, so a
  // single Esc returns (it used to clear the selection first).
  const openIntent = useCallback((id: string) => {
    setIntentPage({ id });
    setPopover(null);
    setSelectedEvent(null);
  }, []);
  useEffect(() => { setIntentPage(null); }, [view]);
  const [mapVisited, setMapVisited] = useState(false);
  useEffect(() => { if (view === 'intents') setMapVisited(true); }, [view]);

  // ── Day rhythm + cloud storage state ──────────────────────────────
  const [rhythmData, setRhythmData] = useState<RhythmData | null>(null);
  const [cloudStorage, setCloudStorageInfo] = useState<CloudStorageInfo | null>(null);
  const [driveSync, setDriveSync] = useState<DriveSyncStatus | null>(null);

  useEffect(() => {
    void window.ycal.rhythmGet().then(setRhythmData);
    void window.ycal.cloudGetStorageInfo().then(setCloudStorageInfo);
    void window.ycal.driveSyncGetStatus().then(setDriveSync);
  }, []);

  useEffect(() => {
    const off = window.ycal.onDriveSyncStatusChanged(setDriveSync);
    return off;
  }, []);

  // Cross-device sync: live-apply remote rhythm + settings edits. The
  // file watcher in main runs at ~1.5s polling — that's the worst-case
  // cross-Mac latency on top of iCloud Drive's own delivery window
  // (typically a few seconds while both Macs are awake).
  useEffect(() => {
    const off = window.ycal.onRhythmChanged((data) => setRhythmData(data));
    return off;
  }, []);
  useEffect(() => {
    const off = window.ycal.onSettingsChanged((next) => {
      // Apply only the slices the push ACTUALLY CARRIES. `raw` is the
      // pushed ui verbatim — a key absent here means the remote didn't
      // mention it, so we must leave our current value alone. Using
      // `?? <default>` instead (the old code) reset every omitted scalar
      // to its default: that's what silently turned OFF auto-record,
      // flipped recordingVoiceProcessing back off, and reset the trigger
      // when a sparse settings.json synced in (e.g. the iPhone yCal via
      // Drive, or a transient mid-sync read). The save effect then wrote
      // those defaults back to disk. Same bug class as the calVisible
      // wholesale-replace fixed in 0.8.5 — this is the scalar half.
      const raw = (next.ui ?? {}) as Partial<UiSettings>;
      if (raw.showWeekNums !== undefined) setShowWeekNums(raw.showWeekNums);
      if (raw.showWeather !== undefined) setShowWeather(raw.showWeather);
      if (raw.units !== undefined) setUnits(raw.units);
      if (raw.mergeCriteria !== undefined) {
        setMergeCriteria({ ...DEFAULT_MERGE_CRITERIA, ...raw.mergeCriteria });
      }
      // calRoles merges (safe even when omitted: spread of undefined is a no-op).
      setCalRoles((prev) => ({ ...prev, ...(raw.calRoles ?? {}) }));
      if (raw.sectionOrder !== undefined) {
        setSectionOrder(raw.sectionOrder as SidebarSectionKey[]);
      }
      if (raw.hideReadOnly !== undefined) setHideReadOnly(raw.hideReadOnly);
      if (raw.hideDisabledCals !== undefined) setHideDisabledCals(raw.hideDisabledCals);
      if (raw.weekStart !== undefined) setWeekStartPref(raw.weekStart === 'monday' ? 'monday' : 'sunday');
      if (raw.autoRolloverPastTasks !== undefined) setAutoRolloverPastTasks(raw.autoRolloverPastTasks);
      if (raw.autoRecordMeetings !== undefined) setAutoRecordMeetings(raw.autoRecordMeetings);
      if (raw.recordingConfirmBeforeStart !== undefined) {
        setRecordingConfirmBeforeStart(raw.recordingConfirmBeforeStart);
      }
      if (raw.recordingTrigger !== undefined) setRecordingTrigger(raw.recordingTrigger);
      if (raw.recordingWhisperModel !== undefined) setRecordingWhisperModel(raw.recordingWhisperModel);
      if (raw.recordingSummaryPrompt !== undefined) setRecordingSummaryPrompt(raw.recordingSummaryPrompt);
      if (raw.recordingUploadAudio !== undefined) setRecordingUploadAudio(raw.recordingUploadAudio);
      if (raw.recordingVoiceProcessing !== undefined) {
        setRecordingVoiceProcessing(raw.recordingVoiceProcessing);
      }
      if (raw.recorderDiarize !== undefined) {
        setRecorderDiarize({
          enabled: raw.recorderDiarize.enabled ?? false,
          hfToken: raw.recorderDiarize.hfToken ?? null,
        });
      }
      if (raw.recorderVoiceprint !== undefined) setRecorderVoiceprint({ enabled: raw.recorderVoiceprint.enabled === true });
      if (raw.calendarWrite !== undefined) setCalendarWrite({ enabled: raw.calendarWrite.enabled === true });
      if (raw.myAliases !== undefined) setMyAliases(raw.myAliases);
      if (raw.loadWindow !== undefined) setLoadWindow({ ...DEFAULT_LOAD_WINDOW, ...raw.loadWindow });
      if (raw.loadBands !== undefined) setLoadBands({ ...DEFAULT_LOAD_BANDS, ...raw.loadBands });
      if (raw.customTagSuggestions !== undefined) setCustomTagSuggestions(raw.customTagSuggestions);
      if (raw.theme !== undefined) setTheme(raw.theme);
      // Slices owned by the events store (account / calendar visibility) —
      // applyRemoteUi already merges + guards an empty push. Weather URL is
      // top-level; only apply when present (null is a valid "cleared" value,
      // undefined means the push omitted it).
      store.applyRemoteUi({ ...DEFAULT_UI, ...raw });
      if (next.weatherIcsUrl !== undefined) store.applyRemoteWeatherUrl(next.weatherIcsUrl);
    });
    return off;
  }, [store]);

  const setRhythmOverride = useCallback(async (
    dateStr: string, patch: { wakeMin?: number; sleepMin?: number },
  ) => {
    const res = await window.ycal.rhythmSetOverride(dateStr, patch);
    if (res.ok) setRhythmData(res.data);
  }, []);
  const clearRhythmOverride = useCallback(async (dateStr: string) => {
    const res = await window.ycal.rhythmClearOverride(dateStr);
    if (res.ok) setRhythmData(res.data);
  }, []);
  const setRhythmDefault = useCallback(async (
    fromDateStr: string, next: { wakeMin: number; sleepMin: number },
  ) => {
    const res = await window.ycal.rhythmSetDefault(fromDateStr, next);
    if (res.ok) setRhythmData(res.data);
  }, []);
  const setCloudStorage = useCallback(async (pref: 'icloud' | 'local') => {
    const res = await window.ycal.cloudSetStorage(pref);
    if (res.ok) {
      setCloudStorageInfo(res.info);
      // Files moved — re-read both rhythm and tasks-local from new location.
      const data = await window.ycal.rhythmGet();
      setRhythmData(data);
      // The tasks store internally re-fetches via its own hooks on next
      // refresh; trigger one so the panel reflects the move.
      void tasks.refresh();
    }
  }, []);

  // ── Drive sync action callbacks ────────────────────────────────────
  const setDriveSyncEnabled = useCallback(async (v: boolean) => {
    const next = await window.ycal.driveSyncSetEnabled(v);
    setDriveSync(next);
  }, []);
  const setDriveSyncAccount = useCallback(async (accountId: string | null) => {
    const next = await window.ycal.driveSyncSetAccount(accountId);
    setDriveSync(next);
  }, []);
  const driveSyncPushNow = useCallback(async () => {
    const res = await window.ycal.driveSyncPushNow();
    if (res.ok) setDriveSync(res.status);
  }, []);
  const driveSyncPullNow = useCallback(async () => {
    const res = await window.ycal.driveSyncPullNow();
    if (res.ok) {
      setDriveSync(res.status);
      // A successful pull may have rewritten rhythm.json / settings.json on
      // disk; the cloudStore watcher already broadcasts SettingsChanged /
      // RhythmChanged for those, but explicitly re-pull tasks-local since
      // its push channel is keyed off TasksLocalChanged.
      void tasks.refresh();
      const data = await window.ycal.rhythmGet();
      setRhythmData(data);
    }
  }, []);

  // Effective event list — drop read-only/subscribed and Team OOO entries when
  // the master toggle is on. Other filters (account / calendar visibility)
  // live in store. A merged event survives if any of its sources is on a
  // non-read-only calendar (dedup may have picked the read-only side as
  // canonical); when it does survive, we re-canonicalize against the visible
  // writable source so it doesn't render with the hidden read-only calendar's
  // color/link.
  const visibleEvents = useMemo(() => {
    if (!hideReadOnly) return store.events;
    const out: CalendarEvent[] = [];
    for (const e of store.events) {
      if (isFullyReadOnlyEvent(e, calRoles)) continue;
      out.push(presentForVisibleCalendars(e, calRoles));
    }
    return out;
  }, [store.events, hideReadOnly, calRoles]);

  // Filing a merged note: any day's timed events, visible calendars only.
  const eventsBetween = useCallback(async (from: number, to: number): Promise<CalendarEvent[]> => {
    const r = await window.ycal.listEvents({ timeMin: new Date(from).toISOString(), timeMax: new Date(to).toISOString() });
    if (!r.ok) return [];
    return dedupEvents(r.events.filter((e) => !e.allDay && store.accountsActive[e.accountId] && store.calVisible[calKey(e.accountId, e.calendarId)]
      && !isFullyReadOnlyEvent(e, calRoles)), store.calendars, mergeCriteria).sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  }, [store.accountsActive, store.calVisible, store.calendars, calRoles, mergeCriteria]);

  const intents = useIntents({
    calendarEvents: visibleEvents,
    calendars: store.calendars,
    accountsActive: store.accountsActive,
    calVisible: store.calVisible,
    calRoles,
    mergeCriteria,
    notes: notesStore.summaries,
    now: today,
  });
  const intentUi = useMemo(() => ({ store: intents, openIntent }), [intents, openIntent]);
  const write = useCalendarWrite({
    enabled: calendarWrite?.enabled === true,
    accounts: store.accounts,
    calendars: store.calendars,
    events: visibleEvents,
    now: today,
    applyWritten: store.applyWritten,
    refreshEvents: store.refreshEvents,
    signIn: store.signIn,
  });
  // On screen an answer counts from the click; intents wait for Google's.
  const shownEvents = write?.events ?? visibleEvents;
  const connectors = useConnectors();
  const intentSplit = useIntentSplit();
  // The intents tab is hidden with zero intents; leave it if the last one goes.
  useEffect(() => {
    if (view === 'intents' && !intents.hasIntents) setView('month');
  }, [view, intents.hasIntents]);

  // Persist the four UI slices on change. Skip the initial render so we
  // don't redundantly write the just-loaded values back to disk.
  const firstSave = useRef(true);
  useEffect(() => {
    if (firstSave.current) { firstSave.current = false; return; }
    void window.ycal.setUiSettings({
      accountsActive: store.accountsActive,
      calVisible: store.calVisible,
      calRoles,
      sectionOrder,
      mergeCriteria,
      showWeekNums,
      showWeather,
      units,
      hideReadOnly,
      hideDisabledCals,
      weekStart: weekStartPref,
      autoRolloverPastTasks,
      autoRecordMeetings,
      recordingConfirmBeforeStart,
      recordingTrigger,
      recordingWhisperModel,
      // Never persist the runtime-only __INTENTS__ line (review item 10).
      recordingSummaryPrompt: stripIntentsPlaceholder(recordingSummaryPrompt) || undefined,
      recordingUploadAudio,
      recordingVoiceProcessing,
      recorderDiarize,
      ...(recorderVoiceprint !== undefined ? { recorderVoiceprint } : {}),
      ...(calendarWrite !== undefined ? { calendarWrite } : {}),
      ...(myAliases !== undefined ? { myAliases } : {}),
      loadWindow,
      loadBands,
      customTagSuggestions,
      theme,
    });
  }, [
    store.accountsActive, store.calVisible, calRoles, sectionOrder,
    mergeCriteria, showWeekNums, showWeather, units, hideReadOnly, hideDisabledCals, weekStartPref,
    autoRolloverPastTasks, autoRecordMeetings, recordingConfirmBeforeStart,
    recordingTrigger, recordingWhisperModel, recordingSummaryPrompt,
    recordingUploadAudio, recordingVoiceProcessing, recorderDiarize, recorderVoiceprint, calendarWrite, myAliases,
    loadWindow, loadBands, customTagSuggestions, theme,
  ]);

  // Whose action items are the user's own.
  const me = useMemo<MeIdentity>(() => ({
    accounts: store.accounts.map((a) => ({ name: a.name, email: a.email })), aliases: myAliases ?? NO_ALIASES,
  }), [store.accounts, myAliases]);

  const goToDayView = useCallback((d: Date) => {
    setAnchor(d);
    setSelected(d);
    setView('day');
  }, []);

  const goToToday = useCallback(() => {
    const now = new Date();
    setAnchor(now);
    setSelected(now);
  }, []);

  // Pull fresh events when the user comes back to the window and on a slow
  // 5-minute poll. Without this, a Google Calendar edit made elsewhere never
  // appears in an open yCal session — the renderer's fetchedRangeRef thinks
  // the visible window is already covered and short-circuits.
  // A simple timestamp throttle prevents focus + visibilitychange + interval
  // from stacking redundant fetches when several fire in quick succession.
  const lastRefreshRef = useRef(0);
  const REFRESH_THROTTLE_MS = 30_000;
  const refreshEvents = store.refreshEvents;
  useEffect(() => {
    const tryRefresh = () => {
      // Don't even try when the renderer knows we're offline — the store's
      // 'online' listener fires its own refresh on reconnect.
      if (typeof navigator !== 'undefined' && !navigator.onLine) return;
      const now = Date.now();
      if (now - lastRefreshRef.current < REFRESH_THROTTLE_MS) return;
      lastRefreshRef.current = now;
      void refreshEvents();
    };
    const onFocus = () => tryRefresh();
    const onVisibility = () => {
      if (document.visibilityState === 'visible') tryRefresh();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    const id = window.setInterval(tryRefresh, 5 * 60_000);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
      window.clearInterval(id);
    };
  }, [refreshEvents]);

  // Auto-retry transient calendar fetch failures with exponential backoff
  // (8s → 24s → 72s, capped). Stops as soon as the failure list empties
  // or shrinks to needsReauth-only entries (those need user action, no
  // amount of retrying will fix them). Bypasses the 30s focus throttle
  // because the user can see they're missing data right now.
  const eventFailures = store.eventFailures;
  const retryAttemptRef = useRef(0);
  useEffect(() => {
    const transient = eventFailures.filter((f) => f.transient && !f.needsReauth);
    if (transient.length === 0) {
      retryAttemptRef.current = 0;
      return;
    }
    const attempt = retryAttemptRef.current;
    if (attempt >= 3) return;        // give up — banner sticks until user clicks Retry
    const delayMs = 8_000 * Math.pow(3, attempt);
    const timer = window.setTimeout(() => {
      retryAttemptRef.current = attempt + 1;
      lastRefreshRef.current = Date.now();
      void refreshEvents();
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [eventFailures, refreshEvents]);

  // Browser-style back/forward across (anchor, selected, view) snapshots.
  // The effect below detects user-initiated changes and pushes the previous
  // snapshot onto `back`; navigateHistory itself flips a flag so its own
  // restore does not re-enter the stack.
  type NavSnap = { anchor: Date; selected: Date; view: ViewMode };
  const historyRef = useRef<{ back: NavSnap[]; forward: NavSnap[] }>({
    back: [], forward: [],
  });
  const lastSnapRef = useRef<NavSnap>({ anchor, selected, view });
  const navigatingRef = useRef(false);
  const sameSnap = (a: NavSnap, b: NavSnap) =>
    a.view === b.view
    && a.anchor.getTime() === b.anchor.getTime()
    && a.selected.getTime() === b.selected.getTime();

  useEffect(() => {
    const next: NavSnap = { anchor, selected, view };
    if (navigatingRef.current) {
      navigatingRef.current = false;
    } else if (!sameSnap(lastSnapRef.current, next)) {
      historyRef.current.back.push(lastSnapRef.current);
      if (historyRef.current.back.length > 100) historyRef.current.back.shift();
      historyRef.current.forward = [];
    }
    lastSnapRef.current = next;
  }, [anchor, selected, view]);

  const navigateHistory = useCallback((dir: -1 | 1) => {
    const h = historyRef.current;
    const stack = dir === -1 ? h.back : h.forward;
    if (stack.length === 0) return;
    const target = stack.pop()!;
    (dir === -1 ? h.forward : h.back).push(lastSnapRef.current);
    navigatingRef.current = true;
    setAnchor(target.anchor);
    setSelected(target.selected);
    setView(target.view);
  }, []);

  // Move the selected day by `dx` days; pull anchor along only when the new
  // selection leaves the current view's visible window (otherwise stay put so
  // the user can roam across an other-month cell without flipping the page).
  const moveSelection = useCallback((dx: number) => {
    setSelected((sel) => {
      const next = addDays(sel, dx);
      setAnchor((a) => {
        if (view === 'month') {
          const gridStart = monthGridStart(a, weekStart);
          const gridEnd = addDays(gridStart, 42);
          if (next.getTime() < gridStart.getTime() || next.getTime() >= gridEnd.getTime()) {
            return next;
          }
          return a;
        }
        if (view === 'week') {
          const ws = startOfWeekOn(a, weekStart);
          const we = addDays(ws, 7);
          if (next.getTime() < ws.getTime() || next.getTime() >= we.getTime()) {
            return next;
          }
          return a;
        }
        return next;
      });
      return next;
    });
  }, [view, weekStart]);

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      const target = ev.target as HTMLElement | null;
      if (target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA' || target?.isContentEditable) return;
      // Cmd/Ctrl+, opens Settings — handle before the modifier early-return.
      if ((ev.metaKey || ev.ctrlKey) && ev.key === ',' && !ev.altKey && !ev.shiftKey) {
        ev.preventDefault();
        setSettingsOpen(true);
        return;
      }
      // Cmd/Ctrl+K opens the search palette from anywhere — also handle
      // before the modifier guard. Toggles when already open.
      if ((ev.metaKey || ev.ctrlKey) && (ev.key === 'k' || ev.key === 'K')
          && !ev.altKey && !ev.shiftKey) {
        ev.preventDefault();
        setSearchOpen((o) => !o);
        return;
      }
      if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
      if (searchOpen) {
        // SearchPalette owns its own keyboard handling once focused; here we
        // just need to keep global shortcuts (j/k/l/Esc-the-popover) from
        // stealing keystrokes meant for the search input.
        return;
      }
      if (settingsOpen) {
        if (ev.key === 'Escape') setSettingsOpen(false);
        return;
      }
      if (popover) {
        if (ev.key === 'Escape') setPopover(null);
        return;
      }
      // An open intent page takes Esc before the selected event does.
      if (intentPage && ev.key === 'Escape' && !dayModal) {
        setIntentPage(null);
        return;
      }
      if (selectedEvent && ev.key === 'Escape') {
        setSelectedEvent(null);
        return;
      }
      if (dayModal) {
        if (ev.key === 'Escape') setDayModal(null);
        return;
      }
      if (intentPage && ev.key === 'Escape') {
        setIntentPage(null);
        return;
      }
      const stepAnchor = (dir: -1 | 1) => {
        setAnchor((a) =>
          view === 'month' ? addMonths(a, dir)
          : view === 'week' ? addDays(a, 7 * dir)
          : addDays(a, dir),
        );
      };
      // Treat single-character shortcuts as case-insensitive: pressing
      // Caps-Lock or holding Shift shouldn't break navigation. Multi-char
      // keys like 'Escape' / 'ArrowLeft' pass through unchanged.
      const k = ev.key.length === 1 ? ev.key.toLowerCase() : ev.key;
      if (k === 'ArrowLeft' || k === 'u') {
        ev.preventDefault();
        stepAnchor(-1);
      } else if (k === 'ArrowRight' || k === 'i') {
        ev.preventDefault();
        stepAnchor(1);
      } else if (k === 'h') {
        ev.preventDefault();
        moveSelection(-1);
      } else if (k === 'l') {
        ev.preventDefault();
        moveSelection(1);
      } else if (k === 'j') {
        ev.preventDefault();
        moveSelection(7);
      } else if (k === 'k') {
        ev.preventDefault();
        moveSelection(-7);
      } else if (k === ' ' && target?.tagName !== 'BUTTON') {
        ev.preventDefault();
        setDayModal(selected);
      } else if (k === 's') {
        ev.preventDefault();
        setView('month');
      } else if (k === 'd') {
        ev.preventDefault();
        setView('week');
      } else if (k === 'f') {
        ev.preventDefault();
        setView('day');
      } else if (k === 't') {
        goToToday();
      } else if (k === 'w') {
        ev.preventDefault();
        setHideReadOnly((v) => !v);
      } else if (k === 'e') {
        ev.preventDefault();
        setHideDisabledCals((v) => !v);
      } else if (k === 'Escape') {
        setAcctPickerOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [view, popover, dayModal, settingsOpen, searchOpen, selected, selectedEvent, goToToday, moveSelection, intentPage]);

  // Mouse buttons 3 (XBUTTON1 / Back) and 4 (XBUTTON2 / Forward) navigate
  // the per-app history stack. Suppress on mousedown too — Electron would
  // otherwise propagate them as browser-style history events.
  useEffect(() => {
    const onMouseDown = (ev: MouseEvent) => {
      if (ev.button === 3) { ev.preventDefault(); navigateHistory(-1); }
      else if (ev.button === 4) { ev.preventDefault(); navigateHistory(1); }
    };
    const onMouseUp = (ev: MouseEvent) => {
      if (ev.button === 3 || ev.button === 4) ev.preventDefault();
    };
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('mouseup', onMouseUp);
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('mouseup', onMouseUp);
    };
  }, [navigateHistory]);

  // Capture the anchor's viewport rect synchronously — by the time
  // EventPopover runs its layout effect, the anchor element may have
  // unmounted (e.g. when clicked inside DayEventsModal, which closes
  // first). A rect is positionally stable; an HTMLElement is not.
  const onEventClick = useCallback((event: CalendarEvent, anchorEl: HTMLElement) => {
    setPopover({ event, rect: anchorEl.getBoundingClientRect() });
    // Location chips (working location / OOO markers) aren't meetings.
    if (!event.workingLocation) setSelectedEvent(event);
  }, []);

  // Picking an event from the search palette doesn't have a real DOM
  // anchor (the row that triggered the pick is about to unmount with the
  // palette). Synthesise a small rect at the top-center of the window so
  // the popover lays itself out below it without flying offscreen.
  const onPickSearchEvent = useCallback((event: CalendarEvent) => {
    const dateOnly = event.start.slice(0, 10);
    const d = new Date(dateOnly + 'T00:00:00');
    if (!Number.isNaN(d.getTime())) {
      setAnchor(d);
      setSelected(d);
      if (view === 'month') setView('day');
    }
    const rect = new DOMRect(window.innerWidth / 2 - 1, 96, 2, 2);
    setPopover({ event, rect });
  }, [view]);

  // From "Needs your reply": that week, with the event's popover beside it.
  const openInvite = useCallback((event: CalendarEvent) => {
    const d = new Date(event.start);
    setIntentPage(null);
    setAnchor(d);
    setSelected(d);
    setView('week');
    setSelectedEvent(event);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const el = document.querySelector('.tv-event.sel');
      el?.scrollIntoView({ block: 'nearest' });
      setPopover({ event, rect: el?.getBoundingClientRect() ?? new DOMRect(window.innerWidth / 2 - 1, 96, 2, 2) });
    }));
  }, []);
  // The popover holds the event as it was when opened; a reply changes it.
  const popoverEvent = popover && write
    ? shownEvents.find((e) => e.id === popover.event.id && e.accountId === popover.event.accountId) ?? popover.event
    : popover?.event;

  const openDayModal = useCallback((d: Date) => setDayModal(d), []);

  const handleSignIn = async () => {
    setSignInError(null);
    const res = await store.signIn();
    if (!res.ok) setSignInError(res.error ?? 'Sign-in failed.');
    setAcctPickerOpen(false);
  };

  const weekDays = useMemo(() => {
    const ws = startOfWeekOn(anchor, weekStart);
    return Array.from({ length: 7 }, (_, i) => addDays(ws, i));
  }, [anchor.getFullYear(), anchor.getMonth(), anchor.getDate(), weekStart]);

  // The days on screen (the month around them outside the calendar views).
  const daysOnScreen = useMemo(() => {
    if (view === 'week') return weekDays;
    if (view === 'day') return [anchor];
    const first = monthGridStart(anchor, weekStart);
    return Array.from({ length: monthGridRows(anchor, weekStart) * 7 }, (_, i) => addDays(first, i));
  }, [view, weekDays, weekStart]);
  const { coverage } = store;
  const covered = useMemo(() => {
    const first = daysOnScreen[0];
    const last = daysOnScreen[daysOnScreen.length - 1];
    return coverage(
      new Date(first.getFullYear(), first.getMonth(), first.getDate()).getTime(),
      new Date(last.getFullYear(), last.getMonth(), last.getDate() + 1).getTime(),
    );
  }, [coverage, daysOnScreen]);
  const unread = useMemo(
    () => (store.accounts.length > 0 ? unreadDays(daysOnScreen, covered) : new Set<string>()),
    [daysOnScreen, covered, store.accounts.length],
  );

  return (
    <UnreadCtx.Provider value={unread}>
    <IntentCtx.Provider value={intentUi}>
    <CalendarWriteCtx.Provider value={write}>
    <ConnectorsCtx.Provider value={connectors}>
    <SplitCtx.Provider value={intentSplit}>
    <FreshCtx.Provider value={intents.freshIds}>
    <div className="desktop">
      <div className="mac-window">
        <TopBar
          view={view}
          setView={(v) => { setIntentPage(null); setView(v); }}
          anchor={anchor}
          setAnchor={setAnchor}
          goToToday={goToToday}
          loading={store.loading}
          online={store.online}
          covered={covered}
          neverSynced={neverText(covered, store.calendars, store.accounts)}
          syncError={store.error
            ?? (store.eventFailures.length > 0
              ? `${store.eventFailures[0].accountEmail}${store.eventFailures[0].calendarName ? ' · ' + store.eventFailures[0].calendarName : ''}: ${store.eventFailures[0].message}`
                + (store.eventFailures.length > 1 ? ` (+${store.eventFailures.length - 1} more)` : '')
              : null)}
          accounts={store.accounts}
          accountsActive={store.accountsActive}
          onPickerOpen={() => setAcctPickerOpen((o) => !o)}
          onOpenSettings={() => setSettingsOpen(true)}
          onOpenSearch={() => setSearchOpen(true)}
          showIntents={intents.hasIntents}
          onNewEvent={write ? (rect) => { setPopover(null); write.openDraft({ ...defaultSlot(view === 'month' ? selected : anchor, today), rect }); } : undefined}
        />

        {store.configured === false && (
          <ConfigBanner />
        )}
        {signInError && (
          <div className="b-banner err" role="alert">
            Sign-in error: {signInError}
          </div>
        )}
        {store.error && (
          <div className="b-banner err" role="alert">
            {store.error}
          </div>
        )}
        {store.eventFailures.length > 0 && (
          <SyncFailureBanner
            failures={store.eventFailures}
            covered={covered}
            onRetry={() => { void store.refreshEvents(); }}
            busy={store.loading}
          />
        )}

        <div className="app b-body">
          <LeftColumn
            today={today}
            anchor={anchor}
            selected={selected}
            setAnchor={setAnchor}
            setSelected={setSelected}
            accounts={store.accounts}
            accountsActive={store.accountsActive}
            calendars={store.calendars}
            calVisible={store.calVisible}
            toggleCal={store.toggleCal}
            calRoles={calRoles}
            setCalRole={setCalRole}
            hideReadOnly={hideReadOnly}
            setHideReadOnly={setHideReadOnly}
            hideDisabledCals={hideDisabledCals}
            setHideDisabledCals={setHideDisabledCals}
            events={shownEvents}
            weekStart={weekStart}
            notes={notesStore}
            mode={view === 'notes' ? 'notes' : 'calendar'}
            selectedEvent={selectedEvent}
            onClearEvent={() => setSelectedEvent(null)}
            notesSelectedId={notesNoteId}
            onPickNote={pickNote}
            onOpenNotes={openNotesFor}
            intents={intents}
            me={me}
            onOpenInvite={write ? openInvite : undefined}
            keysSuspended={!!popover || !!write?.draft || settingsOpen || searchOpen || !!dayModal}
          />

          <main className="main">
            {/* Once opened, the intents tab stays mounted (hidden) under every
                other view and intent page, so a pending draft survives any
                navigation away and back — "Open page →", a meeting opened from
                the panel or a page, the view shortcuts (review item 3). */}
            {store.accounts.length > 0 && intents.hasIntents && mapVisited && (
              <div className="imap-host" style={view === 'intents' && !intentPage ? undefined : { display: 'none' }}>
                <IntentsView
                  store={intents}
                  notes={notesStore.summaries}
                  onOpenIntent={openIntent}
                  onOpenNote={openNotesFor}
                  onOpenEvent={(e, el) => setPopover({ event: e, rect: el.getBoundingClientRect() })}
                />
              </div>
            )}
            {store.accounts.length === 0 ? (
              <EmptyState onSignIn={handleSignIn} configured={store.configured ?? true} />
            ) : intentPage ? (
              <IntentPage
                store={intents}
                notes={notesStore}
                me={me}
                intentId={intentPage.id}
                backLabel={({ month: 'Month', week: 'Week', day: 'Day', notes: 'Notes', intents: 'Intents' } as Record<string, string>)[view] ?? 'Back'}
                onBack={() => setIntentPage(null)}
                onOpenNote={openNotesFor}
                onOpenEvent={(e, el) => setPopover({ event: e, rect: el.getBoundingClientRect() })}
                now={today}
              />
            ) : view === 'intents' ? null : view === 'notes' ? (
              <NotesView
                selectedId={notesNoteId}
                onSelectId={setNotesNoteId}
                store={notesStore}
                me={me}
                hideList
                eventsBetween={eventsBetween}
              />
            ) : view === 'month' ? (
              <MonthGrid
                today={today}
                anchor={anchor}
                selected={selected}
                setSelected={setSelected}
                setAnchor={setAnchor}
                events={shownEvents}
                calRoles={calRoles}
                goToDayView={goToDayView}
                onEventClick={onEventClick}
                openDayModal={openDayModal}
                showWeekNums={showWeekNums}
                showWeather={showWeather}
                units={units}
                weatherDays={store.weatherDays}
                rhythmData={rhythmData}
                loadWindow={loadWindow}
                loadBands={loadBands}
                selectedEventId={selectedEvent?.id ?? null}
                weekStart={weekStart}
              />
            ) : (
              <TimeView
                today={today}
                days={view === 'week' ? weekDays : [anchor]}
                events={shownEvents}
                calRoles={calRoles}
                onEventClick={onEventClick}
                showWeekNums={showWeekNums}
                showWeather={showWeather}
                units={units}
                weatherDays={store.weatherDays}
                rhythmData={rhythmData}
                onSetRhythmOverride={(d, p) => void setRhythmOverride(d, p)}
                onClearRhythmOverride={(d) => void clearRhythmOverride(d)}
                loadWindow={loadWindow}
                loadBands={loadBands}
                selectedEventId={selectedEvent?.id ?? null}
              />
            )}
          </main>
        </div>

        <AccountPicker
          open={acctPickerOpen}
          accounts={store.accounts}
          active={store.accountsActive}
          onClose={() => setAcctPickerOpen(false)}
          onToggle={store.toggleAccount}
          onAdd={handleSignIn}
          onRemove={store.signOut}
        />
      </div>

      {popover && (
        <EventPopover
          event={popoverEvent ?? popover.event}
          anchorRect={popover.rect}
          accounts={store.accounts}
          calendars={store.calendars}
          onClose={() => setPopover(null)}
          autoRecord={autoRecordMeetings}
          onOpenNotes={openNotesFor}
        />
      )}

      <SearchPalette
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        events={shownEvents}
        calendars={store.calendars}
        today={today}
        onPickEvent={onPickSearchEvent}
      />

      {settingsOpen && (
        <SettingsModal
          onClose={() => setSettingsOpen(false)}
          showWeekNums={showWeekNums}
          setShowWeekNums={setShowWeekNums}
          weekStart={weekStartPref}
          setWeekStart={setWeekStartPref}
          mergeCriteria={mergeCriteria}
          setMergeCriteria={setMergeCriteria}
          theme={theme}
          setTheme={setTheme}
          showWeather={showWeather}
          setShowWeather={setShowWeather}
          units={units}
          setUnits={setUnits}
          weatherUrl={store.weatherUrl}
          setWeatherUrl={store.setWeatherUrl}
          weatherError={store.weatherError}
          accounts={store.accounts}
          accountsActive={store.accountsActive}
          toggleAccount={store.toggleAccount}
          calendars={store.calendars}
          calVisible={store.calVisible}
          toggleCal={store.toggleCal}
          calRoles={calRoles}
          setCalRole={setCalRole}
          onAddAccount={handleSignIn}
          onRemoveAccount={store.signOut}
          taskProvider={tasks.provider}
          taskProviders={tasks.providers}
          setActiveTaskProvider={tasks.setActiveProvider}
          setTaskCredentials={tasks.setCredentials}
          refreshTasks={tasks.refresh}
          autoRolloverPastTasks={autoRolloverPastTasks}
          setAutoRolloverPastTasks={setAutoRolloverPastTasks}
          autoRecordMeetings={autoRecordMeetings}
          setAutoRecordMeetings={setAutoRecordMeetings}
          recordingConfirmBeforeStart={recordingConfirmBeforeStart}
          setRecordingConfirmBeforeStart={setRecordingConfirmBeforeStart}
          recordingTrigger={recordingTrigger}
          setRecordingTrigger={setRecordingTrigger}
          recordingWhisperModel={recordingWhisperModel}
          setRecordingWhisperModel={setRecordingWhisperModel}
          recordingSummaryPrompt={recordingSummaryPrompt}
          setRecordingSummaryPrompt={setRecordingSummaryPrompt}
          recordingUploadAudio={recordingUploadAudio}
          setRecordingUploadAudio={setRecordingUploadAudio}
          recordingVoiceProcessing={recordingVoiceProcessing}
          setRecordingVoiceProcessing={setRecordingVoiceProcessing}
          recorderDiarize={recorderDiarize}
          setRecorderDiarize={setRecorderDiarize}
          recorderVoiceprint={recorderVoiceprint?.enabled === true}
          setRecorderVoiceprint={(v: boolean) => setRecorderVoiceprint({ enabled: v })}
          calendarWrite={calendarWrite?.enabled === true}
          // Saved first: the window then asks main what each sign-in may do, and
          // main answers nothing while the setting it holds is off.
          setCalendarWrite={(v: boolean) => { void window.ycal.setUiSettings({ calendarWrite: { enabled: v } }).catch(() => undefined).then(() => setCalendarWrite({ enabled: v })); }}
          myAliases={myAliases ?? NO_ALIASES}
          setMyAliases={setMyAliases}
          loadWindow={loadWindow}
          setLoadWindow={setLoadWindow}
          loadBands={loadBands}
          setLoadBands={setLoadBands}
          customTagSuggestions={customTagSuggestions}
          setCustomTagSuggestions={setCustomTagSuggestions}
          rhythmData={rhythmData}
          setRhythmDefault={setRhythmDefault}
          cloudStorage={cloudStorage}
          setCloudStorage={setCloudStorage}
          driveSync={driveSync}
          setDriveSyncEnabled={setDriveSyncEnabled}
          setDriveSyncAccount={setDriveSyncAccount}
          driveSyncPushNow={driveSyncPushNow}
          driveSyncPullNow={driveSyncPullNow}
          intents={intents}
        />
      )}

      {dayModal && (
        <DayEventsModal
          date={dayModal}
          events={shownEvents}
          calendars={store.calendars}
          calRoles={calRoles}
          onClose={() => setDayModal(null)}
          onEventClick={(e, el) => {
            const rect = el.getBoundingClientRect();
            setDayModal(null);
            setPopover({ event: e, rect });
          }}
          openDayView={() => {
            const d = dayModal;
            setAnchor(d);
            setSelected(d);
            setView('day');
            setDayModal(null);
          }}
        />
      )}

      <NewEvent />
      <WriteToast />
      <UpdateOverlay />
    </div>
    </FreshCtx.Provider>
    </SplitCtx.Provider>
    </ConnectorsCtx.Provider>
    </CalendarWriteCtx.Provider>
    </IntentCtx.Provider>
    </UnreadCtx.Provider>
  );
}

/// Non-blocking banner shown when one or more calendars failed to sync.
/// Surfaces a count + the first failed target + a Retry button. Hidden
/// automatically the moment a refresh comes back clean (the store
/// replaces eventFailures wholesale on every fetch).
function SyncFailureBanner({
  failures,
  covered,
  onRetry,
  busy,
}: {
  failures: CalendarFetchFailure[];
  covered: Coverage;
  onRetry: () => void;
  busy: boolean;
}) {
  // De-dup repeated needsReauth entries (same account, every cal) into
  // one row per account. Per-calendar transient failures stay distinct
  // so the user can see which calendar is the problem.
  const reauthAccounts = new Set<string>();
  const shown: CalendarFetchFailure[] = [];
  for (const f of failures) {
    if (f.needsReauth) {
      if (reauthAccounts.has(f.accountId)) continue;
      reauthAccounts.add(f.accountId);
    }
    shown.push(f);
  }
  const needsReauth = failures.some((f) => f.needsReauth);
  const head = shown[0];
  const more = shown.length - 1;
  const target = head.calendarName
    ? `${head.accountEmail} · ${head.calendarName}`
    : head.accountEmail;
  const summary = needsReauth
    ? `${target} — sign-in expired. Reconnect in Settings → Accounts.`
    : more > 0
      ? `${target} (+${more} more) couldn't sync.`
      : `${target} couldn't sync.`;
  return (
    <div className={'b-banner' + (needsReauth ? ' warn' : ' err')} role="alert">
      <span style={{ flex: 1 }}>
        {summary}
        {covered.syncedAt !== null ? ` Showing ${syncedText(covered)}.` : covered.missing.length > 0 && ' These days were never synced.'}
      </span>
      <button
        type="button"
        className="b-banner-btn"
        onClick={onRetry}
        disabled={busy}
      >
        {busy ? 'Retrying…' : 'Retry'}
      </button>
    </div>
  );
}

function ConfigBanner() {
  return (
    <div style={{
      padding: '10px 22px',
      fontFamily: 'var(--serif-body)',
      fontSize: 12.5,
      color: 'var(--ink)',
      background: '#f6e7c1',
      borderBottom: '0.5px solid var(--rule)',
    }}>
      <strong style={{ fontFamily: 'var(--serif-display)', fontStyle: 'italic' }}>
        OAuth not configured.
      </strong>{' '}
      Place <code>oauth-client.json</code> in your userData directory. See README for steps.
    </div>
  );
}

function EmptyState({ onSignIn, configured }: { onSignIn: () => void; configured: boolean }) {
  return (
    <div style={{
      flex: 1,
      display: 'grid',
      placeItems: 'center',
      background: 'var(--paper)',
    }}>
      <div style={{ textAlign: 'center', maxWidth: 360 }}>
        <div style={{
          fontFamily: 'var(--serif-display)',
          fontStyle: 'italic',
          fontSize: 36,
          fontWeight: 700,
          marginBottom: 8,
        }}>
          yCal
        </div>
        <div style={{
          fontFamily: 'var(--serif-body)',
          fontSize: 13,
          color: 'var(--ink-mute)',
          marginBottom: 18,
        }}>
          An almanac of your days. Sign in with a Google account to load your calendars.
        </div>
        <button
          className="tb-btn primary"
          onClick={onSignIn}
          disabled={!configured}
          style={{ padding: '8px 18px', fontSize: 13 }}
        >
          {configured ? 'Sign in with Google' : 'OAuth not configured'}
        </button>
      </div>
    </div>
  );
}
