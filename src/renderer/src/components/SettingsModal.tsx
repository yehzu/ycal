import type { IntentsStore } from '../intents';
import { IntentsSettings } from './IntentsUI';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MeetImportStatus } from '@shared/meetImport';
import type {
  AccountSummary, AppleCalendarAutoStatus, AppleCalendarStatus,
  AttendeeSuggestion, CalendarSummary, CloudStorageInfo,
  DriveSyncStatus, GlossaryCategory, GlossaryEntry,
  LoadBands, LoadWindowSettings, LoginItemStatus,
  MergeCriteria, RecentRecording, RecorderSetupProgress, RecorderSetupStatus,
  RecordingStatus, RhythmData, TaskProviderId, TaskProviderInfo, TempUnits, ThemeMode, UpdateStatus,
  VoicePersonSummary,
} from '@shared/types';
import { useGlossary } from '../glossary';
import { DEFAULT_SUMMARY_PROMPT_FOR_SETTINGS } from '@shared/recorderPrompt';
import { WHISPER_MODELS } from '@shared/whisperModels';
import { missingNow } from '@shared/systemAudioGap';
import { DEFAULT_LOAD_BANDS } from '@shared/types';
import { ACTIVE_MEET_IDLE_THRESHOLD_SECS } from '@shared/activeMeetPresence';
import { calKey } from '../store';
import { type CalRole, type CalRoles, ROLE_OPTIONS } from '../calRoles';
import { avatarBg, initials } from './MacTitleBar';
import { fmtDate } from '../dates';
import { formatRhythmTime, resolveDefault } from '../rhythm';
import { useConnectorsStore } from '../connectors';
import { useWrite } from '../calendarWrite';
import { ConnectorsSettings } from './ConnectorsUI';

type TabId =
  | 'general' | 'tasks' | 'rhythm' | 'sync'
  | 'weather' | 'accounts' | 'recording' | 'shortcuts' | 'updates' | 'intents' | 'connectors';

interface Props {
  onClose: () => void;
  // General
  showWeekNums: boolean;
  setShowWeekNums: (v: boolean) => void;
  weekStart: 'sunday' | 'monday';
  setWeekStart: (v: 'sunday' | 'monday') => void;
  mergeCriteria: MergeCriteria;
  setMergeCriteria: (next: MergeCriteria) => void;
  theme: ThemeMode;
  setTheme: (next: ThemeMode) => void;
  // Weather
  showWeather: boolean;
  setShowWeather: (v: boolean) => void;
  units: TempUnits;
  setUnits: (u: TempUnits) => void;
  weatherUrl: string | null;
  setWeatherUrl: (url: string | null) => Promise<void>;
  weatherError: string | null;
  // Accounts
  accounts: AccountSummary[];
  accountsActive: Record<string, boolean>;
  toggleAccount: (id: string) => void;
  calendars: CalendarSummary[];
  calVisible: Record<string, boolean>;
  toggleCal: (key: string) => void;
  calRoles: CalRoles;
  setCalRole: (key: string, role: CalRole) => void;
  onAddAccount: () => void;
  onRemoveAccount: (id: string) => Promise<void> | void;
  calendarWrite: boolean;
  setCalendarWrite: (v: boolean) => void;
  // Tasks (active provider)
  taskProvider: TaskProviderInfo | null;
  taskProviders: TaskProviderInfo[];
  setActiveTaskProvider: (id: TaskProviderId) => Promise<void>;
  setTaskCredentials: (key: string | null) => Promise<void>;
  refreshTasks: () => Promise<void>;
  autoRolloverPastTasks: boolean;
  setAutoRolloverPastTasks: (v: boolean) => void;
  autoRecordMeetings: boolean;
  setAutoRecordMeetings: (v: boolean) => void;
  recordingConfirmBeforeStart: boolean;
  setRecordingConfirmBeforeStart: (v: boolean) => void;
  recordingTrigger: 'calendar' | 'activeMeet';
  setRecordingTrigger: (v: 'calendar' | 'activeMeet') => void;
  recordingWhisperModel: string;
  setRecordingWhisperModel: (v: string) => void;
  recordingSummaryPrompt: string;
  setRecordingSummaryPrompt: (v: string) => void;
  recordingUploadAudio: boolean;
  setRecordingUploadAudio: (v: boolean) => void;
  recordingVoiceProcessing: boolean;
  setRecordingVoiceProcessing: (v: boolean) => void;
  recorderDiarize: { enabled: boolean; hfToken: string | null };
  setRecorderDiarize: (v: { enabled: boolean; hfToken: string | null }) => void;
  recorderVoiceprint: boolean;
  setRecorderVoiceprint: (v: boolean) => void;
  // Day-load gauge window
  loadWindow: LoadWindowSettings;
  setLoadWindow: (next: LoadWindowSettings) => void;
  loadBands: LoadBands;
  setLoadBands: (next: LoadBands) => void;
  customTagSuggestions: string[];
  setCustomTagSuggestions: (next: string[]) => void;
  myAliases: string[];
  setMyAliases: (next: string[]) => void;
  // Day rhythm
  rhythmData: RhythmData | null;
  setRhythmDefault: (fromDateStr: string, next: { wakeMin: number; sleepMin: number }) => Promise<void>;
  // Cloud storage (rhythm + tasks schedule)
  cloudStorage: CloudStorageInfo | null;
  setCloudStorage: (pref: 'icloud' | 'local') => Promise<void>;
  // Drive sync (cross-device with iOS yCal)
  driveSync: DriveSyncStatus | null;
  setDriveSyncEnabled: (v: boolean) => Promise<void>;
  setDriveSyncAccount: (accountId: string | null) => Promise<void>;
  driveSyncPushNow: () => Promise<void>;
  driveSyncPullNow: () => Promise<void>;
  // Intents: the tab exists only once an intent does (before that, the one
  // create entry is "+ Intent" in the Notes list).
  intents?: IntentsStore;
}

const TABS: Array<{ id: TabId; label: string }> = [
  { id: 'general', label: 'General' },
  // Tasks tab hidden by the B redesign (Tasks removed from the UI); the
  // TasksTab code below is kept until the subsystem's fate is decided.
  { id: 'rhythm', label: 'Day rhythm' },
  { id: 'sync', label: 'Sync' },
  { id: 'recording', label: 'Recording' },
  { id: 'weather', label: 'Weather' },
  { id: 'accounts', label: 'Accounts' },
  { id: 'shortcuts', label: 'Shortcuts' },
  { id: 'updates', label: 'Updates' },
];

const TAB_TITLES: Record<TabId, string> = {
  general: 'General',
  tasks: 'Tasks',
  rhythm: 'Day rhythm',
  sync: 'Sync',
  recording: 'Recording',
  weather: 'Weather',
  accounts: 'Accounts',
  shortcuts: 'Shortcuts',
  updates: 'Updates',
  intents: 'Intents',
  connectors: 'Connectors',
};

export function SettingsModal(props: Props) {
  const [tab, setTab] = useState<TabId>('general');
  const connectors = useConnectorsStore(); // null while the setting is off: no tab

  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = prev; };
  }, []);

  return (
    <div
      className="prefs-backdrop"
      onClick={props.onClose}
      role="presentation"
    >
      <div
        className="prefs-modal"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
      >
        <div className="prefs-titlebar">
          <div className="prefs-traffic">
            <span
              className="t-l close"
              onClick={props.onClose}
              title="Close"
              role="button"
              aria-label="Close settings"
            />
            <span className="t-l min" />
            <span className="t-l max" />
          </div>
          <div className="prefs-title">Settings</div>
        </div>
        <div className="prefs-body">
          <nav className="prefs-tabs" aria-label="Settings categories">
            {(props.intents?.hasIntents
              ? [...TABS.slice(0, 4), { id: 'intents' as TabId, label: 'Intents' }, ...(connectors ? [{ id: 'connectors' as TabId, label: 'Connectors' }] : []), ...TABS.slice(4)]
              : TABS).map((t) => (
              <button
                key={t.id}
                className={'prefs-tab' + (tab === t.id ? ' active' : '')}
                onClick={() => setTab(t.id)}
              >
                {t.label}
              </button>
            ))}
          </nav>
          <div className="prefs-pane">
            <header className="prefs-pagehead">
              <div className="prefs-eyebrow">{TAB_TITLES[tab]}</div>
              <h2 className="prefs-display">
                <em>yCal</em> Settings
              </h2>
            </header>
            {tab === 'general' && (
              <PrefsGeneral
                showWeekNums={props.showWeekNums}
                setShowWeekNums={props.setShowWeekNums}
                weekStart={props.weekStart}
                setWeekStart={props.setWeekStart}
                mergeCriteria={props.mergeCriteria}
                setMergeCriteria={props.setMergeCriteria}
                theme={props.theme}
                setTheme={props.setTheme}
              />
            )}
            {tab === 'weather' && (
              <PrefsWeather
                showWeather={props.showWeather}
                setShowWeather={props.setShowWeather}
                units={props.units}
                setUnits={props.setUnits}
                weatherUrl={props.weatherUrl}
                setWeatherUrl={props.setWeatherUrl}
                weatherError={props.weatherError}
              />
            )}
            {tab === 'accounts' && (
              <PrefsAccounts
                accounts={props.accounts}
                accountsActive={props.accountsActive}
                toggleAccount={props.toggleAccount}
                calendars={props.calendars}
                calVisible={props.calVisible}
                toggleCal={props.toggleCal}
                calRoles={props.calRoles}
                setCalRole={props.setCalRole}
                onAddAccount={props.onAddAccount}
                onRemoveAccount={props.onRemoveAccount}
                calendarWrite={props.calendarWrite}
                setCalendarWrite={props.setCalendarWrite}
              />
            )}
            {tab === 'tasks' && (
              <PrefsTasks
                provider={props.taskProvider}
                providers={props.taskProviders}
                setActiveProvider={props.setActiveTaskProvider}
                setCredentials={props.setTaskCredentials}
                refresh={props.refreshTasks}
                autoRollover={props.autoRolloverPastTasks}
                setAutoRollover={props.setAutoRolloverPastTasks}
                loadWindow={props.loadWindow}
                setLoadWindow={props.setLoadWindow}
                loadBands={props.loadBands}
                setLoadBands={props.setLoadBands}
                customTagSuggestions={props.customTagSuggestions}
                setCustomTagSuggestions={props.setCustomTagSuggestions}
              />
            )}
            {tab === 'rhythm' && (
              <PrefsRhythm
                rhythmData={props.rhythmData}
                setDefault={props.setRhythmDefault}
              />
            )}
            {tab === 'sync' && (
              <PrefsSync
                storage={props.cloudStorage}
                setStorage={props.setCloudStorage}
                accounts={props.accounts}
                driveSync={props.driveSync}
                setDriveSyncEnabled={props.setDriveSyncEnabled}
                setDriveSyncAccount={props.setDriveSyncAccount}
                driveSyncPushNow={props.driveSyncPushNow}
                driveSyncPullNow={props.driveSyncPullNow}
              />
            )}
            {tab === 'recording' && (
              <PrefsRecording
                autoRecord={props.autoRecordMeetings}
                setAutoRecord={props.setAutoRecordMeetings}
                confirmBeforeStart={props.recordingConfirmBeforeStart}
                setConfirmBeforeStart={props.setRecordingConfirmBeforeStart}
                trigger={props.recordingTrigger}
                setTrigger={props.setRecordingTrigger}
                whisperModel={props.recordingWhisperModel}
                setWhisperModel={props.setRecordingWhisperModel}
                summaryPrompt={props.recordingSummaryPrompt}
                setSummaryPrompt={props.setRecordingSummaryPrompt}
                uploadAudio={props.recordingUploadAudio}
                setUploadAudio={props.setRecordingUploadAudio}
                voiceProcessing={props.recordingVoiceProcessing}
                setVoiceProcessing={props.setRecordingVoiceProcessing}
                diarize={props.recorderDiarize}
                setDiarize={props.setRecorderDiarize}
                voiceprint={props.recorderVoiceprint}
                setVoiceprint={props.setRecorderVoiceprint}
              />
            )}
            {tab === 'recording' && <MyNamesPrefs value={props.myAliases} setValue={props.setMyAliases} />}
            {tab === 'recording' && <MeetImportPrefs onSignInAgain={props.onAddAccount} />}
            {tab === 'shortcuts' && <PrefsShortcuts />}
            {tab === 'updates' && <PrefsUpdates />}
            {tab === 'connectors' && connectors && <ConnectorsSettings cx={connectors} />}
            {tab === 'intents' && props.intents && <IntentsSettings store={props.intents} />}
          </div>
        </div>
      </div>
    </div>
  );
}

function PrefRow({
  label, hint, children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="pref-row">
      <div className="pref-row-label">
        <div className="pref-row-name">{label}</div>
        {hint && <div className="pref-row-hint">{hint}</div>}
      </div>
      <div className="pref-row-control">{children}</div>
    </div>
  );
}

function PrefSegmented<T extends string | number>({
  value, options, onChange,
}: {
  value: T;
  options: Array<T | { value: T; label: string }>;
  onChange: (v: T) => void;
}) {
  return (
    <div className="pref-seg" role="radiogroup">
      {options.map((opt) => {
        const v = typeof opt === 'object' ? opt.value : opt;
        const lbl = typeof opt === 'object' ? opt.label : String(opt);
        return (
          <button
            key={String(v)}
            role="radio"
            aria-checked={value === v}
            className={'pref-seg-btn' + (value === v ? ' active' : '')}
            onClick={() => onChange(v)}
          >
            {lbl}
          </button>
        );
      })}
    </div>
  );
}

function PrefSwitch({
  value, onChange,
}: {
  value: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={value}
      className={'pref-switch' + (value ? ' on' : '')}
      onClick={() => onChange(!value)}
    >
      <span className="pref-switch-thumb" />
    </button>
  );
}

function PrefsGeneral({
  showWeekNums, setShowWeekNums, weekStart, setWeekStart, mergeCriteria, setMergeCriteria,
  theme, setTheme,
}: {
  showWeekNums: boolean;
  setShowWeekNums: (v: boolean) => void;
  weekStart: 'sunday' | 'monday';
  setWeekStart: (v: 'sunday' | 'monday') => void;
  mergeCriteria: MergeCriteria;
  setMergeCriteria: (m: MergeCriteria) => void;
  theme: ThemeMode;
  setTheme: (next: ThemeMode) => void;
}) {
  return (
    <div className="pref-section">
      <h3 className="pref-h">Appearance</h3>
      <PrefRow
        label="Theme"
        hint="Light, dark, or follow the system appearance."
      >
        <PrefSegmented<ThemeMode>
          value={theme}
          options={[
            { value: 'light', label: 'Light' },
            { value: 'dark', label: 'Dark' },
            { value: 'system', label: 'System' },
          ]}
          onChange={setTheme}
        />
      </PrefRow>

      <h3 className="pref-h">Startup</h3>
      <PrefOpenAtLogin />

      <h3 className="pref-h">Layout</h3>
      <PrefRow
        label="Show week numbers"
        hint="ISO week numbers in the month grid, mini-month, and week / day-view corner."
      >
        <PrefSwitch value={showWeekNums} onChange={setShowWeekNums} />
      </PrefRow>
      <PrefRow
        label="Week starts on"
        hint="First day of the week in the week view, month grid and mini-month."
      >
        <PrefSegmented<'sunday' | 'monday'>
          value={weekStart}
          options={[
            { value: 'sunday', label: 'Sunday' },
            { value: 'monday', label: 'Monday' },
          ]}
          onChange={setWeekStart}
        />
      </PrefRow>

      <h3 className="pref-h">Cross-calendar merge</h3>
      <p
        className="pref-row-hint"
        style={{ marginTop: 0, maxWidth: '60ch' }}
      >
        Events with the same title and start moment collapse into one row with an
        ×N badge. Tighten the criteria below if unrelated entries get merged.
      </p>
      <PrefRow
        label="Also match end time"
        hint="Require the end of the slot to line up too."
      >
        <PrefSwitch
          value={mergeCriteria.matchEnd}
          onChange={(v) => setMergeCriteria({ ...mergeCriteria, matchEnd: v })}
        />
      </PrefRow>
      <PrefRow
        label="Also match all-day flag"
        hint="Don't merge a timed event with an all-day one of the same name."
      >
        <PrefSwitch
          value={mergeCriteria.matchAllDay}
          onChange={(v) => setMergeCriteria({ ...mergeCriteria, matchAllDay: v })}
        />
      </PrefRow>
    </div>
  );
}

// "Open yCal at login". Self-contained: the login item is per-Mac, so it
// does not ride the synced settings props the rest of this tab uses — it
// asks main directly, like the Apple Calendar card. The switch shows what
// macOS reports, re-read whenever the window regains focus (the user may
// have just changed it in System Settings).
function PrefOpenAtLogin() {
  const [status, setStatus] = useState<LoginItemStatus | null>(null);
  useEffect(() => {
    let cancelled = false;
    const refresh = (): void => {
      void window.ycal.loginItemGetStatus().then((s) => { if (!cancelled) setStatus(s); });
    };
    refresh();
    window.addEventListener('focus', refresh);
    return () => { cancelled = true; window.removeEventListener('focus', refresh); };
  }, []);
  const supported = status?.supported ?? false;
  const hint = !status
    ? 'Start yCal when you log in to this Mac.'
    : status.unsupportedReason === 'not-in-applications'
      ? 'Move yCal to the Applications folder to open it at login — this copy runs from somewhere else.'
      : !supported
        ? 'Only the installed app can open at login — this is a development build.'
        : status.error
          ? `macOS refused the change: ${status.error}`
          : 'Start yCal when you log in, so meetings are recorded and the ycal command answers without opening it by hand. This Mac only — not synced. Shows what macOS has under System Settings → General → Login Items.';
  return (
    <PrefRow label="Open yCal at login" hint={hint}>
      <span style={supported ? undefined : { opacity: 0.45, pointerEvents: 'none' }}>
        <PrefSwitch
          value={status?.openAtLogin ?? false}
          onChange={(next) => {
            if (!supported) return;
            void window.ycal.loginItemSetEnabled(next).then(setStatus);
          }}
        />
      </span>
    </PrefRow>
  );
}

// Per-Mac like the login item, so it asks main directly too.
function PrefMicSwitch() {
  const [on, setOn] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void window.ycal.micSwitchGet().then((v) => { if (!cancelled) setOn(v); });
    return () => { cancelled = true; };
  }, []);
  return (
    <PrefRow
      label="Switch microphones when one disappears"
      hint={on
        ? 'If the microphone goes away during a recording (AirPods disconnect, a cable comes out), yCal continues on another one within a few seconds. It does not switch back by itself. With no other microphone, the others are still recorded and you are told. This Mac only; applies from the next recording.'
        : 'If the microphone goes away during a recording, the recording stalls and ends a few minutes later. Switch on to continue on another microphone instead. New: try it on a meeting you can afford to lose first. This Mac only.'}
    >
      <PrefSwitch value={on} onChange={(next) => { void window.ycal.micSwitchSet(next).then(setOn); }} />
    </PrefRow>
  );
}

function PrefsWeather({
  showWeather, setShowWeather, units, setUnits,
  weatherUrl, setWeatherUrl, weatherError,
}: {
  showWeather: boolean;
  setShowWeather: (v: boolean) => void;
  units: TempUnits;
  setUnits: (u: TempUnits) => void;
  weatherUrl: string | null;
  setWeatherUrl: (url: string | null) => Promise<void>;
  weatherError: string | null;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(weatherUrl ?? '');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    setDraft(weatherUrl ?? '');
  }, [weatherUrl, editing]);

  const valid = !draft || /^(https?:|webcal:)\/\//i.test(draft.trim());

  const save = async () => {
    if (!valid) return;
    setSaving(true);
    setSaveError(null);
    try {
      await setWeatherUrl(draft.trim() || null);
      setEditing(false);
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const clear = async () => {
    setSaving(true);
    setSaveError(null);
    try {
      await setWeatherUrl(null);
      setDraft('');
      setEditing(false);
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  // Truncate the displayed URL — keeps host visible, hides any per-user
  // hash in the path.
  const displayUrl = (u: string) => {
    try {
      const url = new URL(u.replace(/^webcal:/i, 'https:'));
      const tail = url.pathname.length > 1
        ? url.pathname.replace(/\/[^/]+\.ics$/, '/…')
        : '';
      return (u.startsWith('webcal:') ? 'webcal://' : url.protocol + '//')
        + url.host + tail;
    } catch {
      return u;
    }
  };

  return (
    <div className="pref-section">
      <h3 className="pref-h">Weather in calendar</h3>
      <PrefRow
        label="Show weather in views"
        hint="Glyph + hi/lo on each date in month, week, and day views."
      >
        <PrefSwitch value={showWeather} onChange={setShowWeather} />
      </PrefRow>
      <PrefRow label="Temperature units">
        <PrefSegmented<TempUnits>
          value={units}
          options={[{ value: 'F', label: '°F' }, { value: 'C', label: '°C' }]}
          onChange={setUnits}
        />
      </PrefRow>

      <h3 className="pref-h">Forecast feed</h3>
      <PrefRow
        label="Source"
        hint="Generate at weather-in-calendar.com, then paste the URL (https:// or webcal://)."
      >
        {!editing ? (
          <div className="pref-feed-display">
            {weatherUrl ? (
              <span className="pref-feed-url" title={weatherUrl}>
                {displayUrl(weatherUrl)}
              </span>
            ) : (
              <span className="pref-feed-empty">Not configured</span>
            )}
            <button className="pref-btn" onClick={() => setEditing(true)}>
              {weatherUrl ? 'Change…' : 'Add…'}
            </button>
          </div>
        ) : (
          <div className="pref-feed-edit">
            <input
              // Type "text" so webcal:// passes — HTML5 url validation rejects
              // it even though the scheme is registered.
              type="text"
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              className={'pref-feed-input' + (!valid ? ' invalid' : '')}
              placeholder="https:// or webcal://weather-in-calendar.com/…"
              value={draft}
              autoFocus
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void save();
                if (e.key === 'Escape') setEditing(false);
              }}
            />
            <div className="pref-feed-actions">
              {weatherUrl && (
                <button
                  className="pref-btn pref-btn-danger"
                  onClick={() => void clear()}
                  disabled={saving}
                >
                  Clear
                </button>
              )}
              <button
                className="pref-btn"
                onClick={() => setEditing(false)}
                disabled={saving}
              >
                Cancel
              </button>
              <button
                className="pref-btn pref-btn-primary"
                disabled={!valid || saving}
                onClick={() => void save()}
              >
                {saving ? 'Saving…' : 'Save'}
              </button>
            </div>
            {!valid && (
              <div className="pref-feed-error">
                Must start with https:// or webcal://
              </div>
            )}
            {saveError && (
              <div className="pref-feed-error">{saveError}</div>
            )}
          </div>
        )}
      </PrefRow>

      {weatherError && !editing && (
        <div className="pref-feed-error" style={{ marginTop: 4 }}>
          Last fetch failed: {weatherError}
        </div>
      )}

      <div className="pref-note">
        Generate a personalised feed at{' '}
        <span className="pref-feed-link">weather-in-calendar.com</span>, then
        paste the URL above. yCal refreshes the feed every 30 minutes while
        the app is running.
      </div>
    </div>
  );
}

function PrefsAccounts({
  accounts, accountsActive, toggleAccount,
  calendars, calVisible, toggleCal,
  calRoles, setCalRole,
  onAddAccount, onRemoveAccount, calendarWrite, setCalendarWrite,
}: {
  accounts: AccountSummary[];
  accountsActive: Record<string, boolean>;
  toggleAccount: (id: string) => void;
  calendars: CalendarSummary[];
  calVisible: Record<string, boolean>;
  toggleCal: (key: string) => void;
  calRoles: CalRoles;
  setCalRole: (key: string, role: CalRole) => void;
  onAddAccount: () => void;
  onRemoveAccount: (id: string) => Promise<void> | void;
  calendarWrite: boolean;
  setCalendarWrite: (v: boolean) => void;
}) {
  const write = useWrite();
  const mustSignIn = write ? accounts.filter((a) => !write.mayWrite(a.id)) : [];
  return (
    <div className="pref-section">
      <div className="pref-write">
        <h3 className="pref-h">Replying and creating</h3>
        <PrefRow
          label="Reply to invites and create events"
          hint="Off, yCal only reads your calendars. On, it can change events on calendars you own, once each account has signed in again on this Mac."
        >
          <PrefSwitch value={calendarWrite} onChange={setCalendarWrite} />
        </PrefRow>
        {mustSignIn.length > 0 && (
          <div className="wr-perm"><span>Not allowed yet on this Mac: {mustSignIn.map((a) => a.email).join(', ')}</span>
            <button onClick={write!.signInAgain}>Sign in again</button></div>
        )}
      </div>
      <h3 className="pref-h">Connected accounts</h3>
      {accounts.length === 0 && (
        <div className="pref-row-hint" style={{ margin: '4px 0 0' }}>
          No accounts yet. Add one to load your calendars.
        </div>
      )}
      <div className="pref-acct-list">
        {accounts.map((a) => {
          const cals = calendars.filter((c) => c.accountId === a.id);
          return (
            <div key={a.id} className="pref-acct">
              <div className="pref-acct-head">
                <div className="pref-acct-id">
                  <div
                    className="pref-acct-badge"
                    style={{ background: avatarBg(a.id) }}
                  >
                    {initials(a)}
                  </div>
                  <div>
                    <div className="pref-acct-name">{a.name ?? a.email}</div>
                    <div className="pref-acct-email">{a.email}</div>
                  </div>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <button
                    className="pref-btn pref-btn-danger"
                    onClick={() => void onRemoveAccount(a.id)}
                    title="Sign out and remove this account"
                  >
                    Remove
                  </button>
                  <PrefSwitch
                    value={!!accountsActive[a.id]}
                    onChange={() => toggleAccount(a.id)}
                  />
                </div>
              </div>
              <div className="pref-cal-list">
                {cals.map((c) => {
                  const k = calKey(c.accountId, c.id);
                  const role = calRoles[k] ?? 'normal';
                  const on = !!calVisible[k];
                  return (
                    <div key={k} className={'pref-cal' + (on ? '' : ' off')}>
                      <label className="pref-cal-line">
                        <input
                          type="checkbox"
                          checked={on}
                          onChange={() => toggleCal(k)}
                        />
                        <span
                          className="pref-cal-swatch"
                          style={{ background: c.color }}
                        />
                        <span className="pref-cal-name">{c.name}</span>
                      </label>
                      <select
                        className="pref-cal-role"
                        value={role}
                        onChange={(e) => setCalRole(k, e.target.value as CalRole)}
                      >
                        {ROLE_OPTIONS.map(([roleKey, label]) => (
                          <option key={roleKey} value={roleKey}>
                            {label}
                          </option>
                        ))}
                      </select>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
      <div className="pref-actions">
        <button className="pref-btn" onClick={onAddAccount}>
          + Add account…
        </button>
      </div>
    </div>
  );
}

function PrefsShortcuts() {
  const isMac = typeof navigator !== 'undefined'
    && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent || '');
  const cmd = isMac ? '⌘' : 'Ctrl';

  const SECTIONS: Array<{
    id: string;
    title: string;
    rows: Array<{ keys: Array<string | string[]>; desc: string }>;
  }> = [
    {
      id: 'navigate',
      title: 'Navigate',
      rows: [
        { keys: [['←'], 'or', ['→']], desc: 'Previous / next page (month, week, or day)' },
        { keys: [['U'], 'or', ['I']], desc: 'Previous / next page (alias for ← / →)' },
        { keys: [['H']], desc: 'Move selection one day backward' },
        { keys: [['L']], desc: 'Move selection one day forward' },
        { keys: [['K']], desc: 'Move selection one week backward' },
        { keys: [['J']], desc: 'Move selection one week forward' },
        { keys: [['T']], desc: 'Jump to today' },
        { keys: [['Mouse Back'], 'or', ['Mouse Forward']], desc: 'Step through view history' },
      ],
    },
    {
      id: 'switch-view',
      title: 'Switch view',
      rows: [
        { keys: [['S']], desc: 'Month view' },
        { keys: [['D']], desc: 'Week view' },
        { keys: [['F']], desc: 'Day view' },
        { keys: [['Space']], desc: 'Open the selected day’s full event list (press again to close)' },
      ],
    },
    {
      id: 'filters',
      title: 'Filters',
      rows: [
        { keys: [['W']], desc: 'Toggle Show read-only calendars' },
        { keys: [['E']], desc: 'Toggle Show / hide disabled calendars (persistent)' },
      ],
    },
    {
      id: 'app',
      title: 'App',
      rows: [
        { keys: [[cmd, ',']], desc: 'Open this Settings page' },
        { keys: [['Esc']], desc: 'Close popover, modal, or this page' },
      ],
    },
  ];

  return (
    <div className="pref-section">
      <div className="pref-row-hint pref-shortcuts-intro">
        Shortcuts are active whenever the calendar window has focus and you
        aren&apos;t typing into a text field.
      </div>
      {SECTIONS.map((sec) => (
        <div key={sec.id} className="pref-shortcut-group">
          <h3 className="pref-h">{sec.title}</h3>
          <dl className="pref-shortcut-list">
            {sec.rows.map((row, i) => (
              <div key={i} className="pref-shortcut-row">
                <dt className="pref-shortcut-keys">
                  {row.keys.map((k, j) => (
                    typeof k === 'string'
                      ? <span key={j} className="pref-shortcut-or">{k}</span>
                      : (
                        <kbd
                          key={j}
                          className={'pref-kbd' + (k.length > 1 ? ' pref-kbd-combo' : '')}
                        >
                          {k.map((part, p) => (
                            <Fragment key={p}>
                              {p > 0 && <span className="pref-kbd-plus">+</span>}
                              <span className="pref-kbd-part">{part}</span>
                            </Fragment>
                          ))}
                        </kbd>
                      )
                  ))}
                </dt>
                <dd className="pref-shortcut-desc">{row.desc}</dd>
              </div>
            ))}
          </dl>
        </div>
      ))}
    </div>
  );
}

function PrefsUpdates() {
  const [status, setStatus] = useState<UpdateStatus>({ state: 'idle', version: null });
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    const off = window.ycal.onUpdateStatus(setStatus);
    return off;
  }, []);

  const check = async () => {
    setChecking(true);
    try {
      const next = await window.ycal.checkForUpdates();
      setStatus(next);
    } finally {
      setChecking(false);
    }
  };

  const install = () => {
    void window.ycal.installUpdate();
  };

  // The updater pushes a `version` only when an update is found; current
  // installed version is stamped in at build time.
  const currentVersion = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : null;

  let stateMsg: { text: string; error: boolean } | null = null;
  if (status.state === 'checking' || checking) {
    stateMsg = { text: 'Checking for updates…', error: false };
  } else if (status.state === 'available' && status.version) {
    const pct = status.progress ?? 0;
    stateMsg = {
      text: pct > 0 && pct < 100
        ? `yCal ${status.version} downloading in the background… ${pct}%`
        : `yCal ${status.version} is available.`,
      error: false,
    };
  } else if (status.state === 'ready' && status.version) {
    stateMsg = {
      text: `yCal ${status.version} ready to install — click and we’re done.`,
      error: false,
    };
  } else if (status.state === 'installing') {
    stateMsg = { text: 'Installing — yCal will relaunch shortly.', error: false };
  } else if (status.state === 'error' && status.error) {
    stateMsg = { text: status.error, error: true };
  } else if (status.state === 'idle' && currentVersion) {
    stateMsg = { text: 'You’re up to date.', error: false };
  }

  return (
    <div className="pref-section">
      <h3 className="pref-h">Software updates</h3>
      <div className="pref-version-card">
        <div className="pref-version-row">
          <div>
            <div className="pref-version-label">Current version</div>
            <div className="pref-version-num">
              yCal {currentVersion ?? '—'}
            </div>
          </div>
          {(status.state === 'available' || status.state === 'ready') ? (
            <button
              className="pref-btn pref-btn-primary"
              onClick={install}
            >
              Install &amp; restart
            </button>
          ) : (
            <button
              className="pref-btn pref-btn-primary"
              onClick={() => void check()}
              disabled={checking || status.state === 'checking'}
            >
              {checking || status.state === 'checking' ? 'Checking…' : 'Check for updates'}
            </button>
          )}
        </div>
        {stateMsg && (
          <div className={'pref-version-msg' + (stateMsg.error ? ' error' : '')}>
            {stateMsg.text}
          </div>
        )}
      </div>
      <div className="pref-note">
        yCal checks GitHub releases on launch, every 30 minutes, and whenever
        you bring the window back into focus — so a new release usually shows
        up within seconds of you returning to the app. Skipping a version with
        the toast suppresses it for that release only.
      </div>
    </div>
  );
}

function PrefsTasks({
  provider, providers, setActiveProvider, setCredentials, refresh,
  autoRollover, setAutoRollover, loadWindow, setLoadWindow,
  loadBands, setLoadBands,
  customTagSuggestions, setCustomTagSuggestions,
}: {
  provider: TaskProviderInfo | null;
  providers: TaskProviderInfo[];
  setActiveProvider: (id: TaskProviderId) => Promise<void>;
  setCredentials: (key: string | null) => Promise<void>;
  refresh: () => Promise<void>;
  autoRollover: boolean;
  setAutoRollover: (v: boolean) => void;
  loadWindow: LoadWindowSettings;
  setLoadWindow: (next: LoadWindowSettings) => void;
  loadBands: LoadBands;
  setLoadBands: (next: LoadBands) => void;
  customTagSuggestions: string[];
  setCustomTagSuggestions: (next: string[]) => void;
}) {
  const isMarkdown = provider?.id === 'markdown';
  const isTodoist = provider?.id === 'todoist';
  const isThings = provider?.id === 'things';
  const hasKey = !!provider?.hasCredentials;
  const [editing, setEditing] = useState(isTodoist && !hasKey);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [switching, setSwitching] = useState(false);

  // Switching providers wipes the editing state — credentials only mean
  // anything for Todoist, and the markdown provider needs no input.
  const switchProvider = async (id: TaskProviderId) => {
    if (provider?.id === id) return;
    setSwitching(true);
    setSaveError(null);
    try {
      await setActiveProvider(id);
      setDraft('');
      setEditing(id === 'todoist');
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : String(e));
    } finally {
      setSwitching(false);
    }
  };

  const save = async () => {
    if (!draft.trim()) return;
    setSaving(true);
    setSaveError(null);
    try {
      await setCredentials(draft.trim());
      setDraft('');
      setEditing(false);
      await refresh();
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const clear = async () => {
    setSaving(true);
    setSaveError(null);
    try {
      await setCredentials(null);
      setDraft('');
      setEditing(true);
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const reveal = () => {
    void window.ycal.tasksRevealStorage();
  };

  return (
    <div className="pref-section">
      <h3 className="pref-h">Provider</h3>
      <p className="pref-row-hint" style={{ marginTop: 0, maxWidth: '60ch' }}>
        yCal can back tasks with Todoist, Things 3, or a local markdown
        file you can edit in any editor. Switching providers
        keeps the calendar schedule overlay (so a task you scheduled on
        Tuesday stays parked there) but lists tasks from the new source.
      </p>
      <PrefRow
        label="Active provider"
        hint={
          isMarkdown
            ? 'Tasks live in tasks.md, routed through your Sync setting.'
            : isThings
              ? 'Tasks come from the Things 3 app on this Mac.'
              : 'Tasks come from Todoist over the API.'
        }
      >
        <PrefSegmented<TaskProviderId>
          value={provider?.id ?? 'todoist'}
          options={providers.length > 0
            ? providers.map((p) => ({
                value: p.id,
                label: p.displayName,
              }))
            : [
                { value: 'todoist', label: 'Todoist' },
                { value: 'things', label: 'Things 3' },
                { value: 'markdown', label: 'Markdown file' },
              ]}
          onChange={(v) => void switchProvider(v)}
        />
      </PrefRow>
      {switching && (
        <div className="pref-row-hint" style={{ marginTop: 4 }}>
          Switching provider — refreshing task list…
        </div>
      )}

      {isTodoist && (
        <>
          <h3 className="pref-h" style={{ marginTop: 18 }}>Credentials</h3>
          <p className="pref-row-hint" style={{ marginTop: 0, maxWidth: '60ch' }}>
            {provider?.credentialsHint || 'Paste your personal API token.'}{' '}
            Stored encrypted in your macOS Keychain — never leaves this machine,
            so each Mac you sign in on needs its own token.
          </p>
          <PrefRow label="Token" hint={hasKey ? 'A key is currently set.' : 'Not set.'}>
            {!editing ? (
              <div className="pref-feed-display">
                <span className="pref-feed-url">{hasKey ? '••••••••••••••••' : '—'}</span>
                <button className="pref-btn" onClick={() => setEditing(true)}>
                  {hasKey ? 'Change…' : 'Add…'}
                </button>
              </div>
            ) : (
              <div className="pref-feed-edit">
                <input
                  type="password"
                  spellCheck={false}
                  autoCapitalize="off"
                  autoCorrect="off"
                  className="pref-feed-input"
                  placeholder="API token"
                  value={draft}
                  autoFocus
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void save();
                    if (e.key === 'Escape') setEditing(false);
                  }}
                />
                <div className="pref-feed-actions">
                  {hasKey && (
                    <button
                      className="pref-btn pref-btn-danger"
                      onClick={() => void clear()}
                      disabled={saving}
                    >
                      Clear
                    </button>
                  )}
                  <button
                    className="pref-btn"
                    onClick={() => setEditing(false)}
                    disabled={saving}
                  >
                    Cancel
                  </button>
                  <button
                    className="pref-btn pref-btn-primary"
                    onClick={() => void save()}
                    disabled={!draft.trim() || saving}
                  >
                    {saving ? 'Saving…' : 'Save'}
                  </button>
                </div>
                {saveError && (
                  <div className="pref-feed-error">{saveError}</div>
                )}
              </div>
            )}
          </PrefRow>
        </>
      )}

      {isMarkdown && (
        <>
          <h3 className="pref-h" style={{ marginTop: 18 }}>Storage</h3>
          <p className="pref-row-hint" style={{ marginTop: 0, maxWidth: '60ch' }}>
            Tasks are stored in <code>tasks.md</code>. The file lives wherever
            your other synced data lives (see <em>Sync</em>) — iCloud Drive
            when on, otherwise this Mac&apos;s local data dir. Edit it in any
            markdown editor and yCal picks the change up on next refresh.
          </p>
          <PrefRow label="tasks.md">
            <div className="pref-feed-display">
              <button className="pref-btn" onClick={reveal}>
                Open file…
              </button>
            </div>
          </PrefRow>
          <div className="pref-note">
            Format quick reference:
            <code style={{ display: 'block', whiteSpace: 'pre-wrap', marginTop: 6 }}>{`# Project Name {#5897c5}
- [ ] Task title  @2026-05-15 !p2 #30m #high #office
  Description on the next line, indented.
  - [ ] Subtask  ^abc12345
  > [2026-05-01] Comment about progress.`}</code>
            <div style={{ marginTop: 6 }}>
              <code>!p1</code>=highest, <code>!p4</code>=default ·{' '}
              <code>@daily</code> / <code>@weekdays</code> / <code>@every Mon Wed</code> for recurrence
            </div>
          </div>
          {saveError && (
            <div className="pref-feed-error">{saveError}</div>
          )}
        </>
      )}

      {isThings && (
        <div className="pref-note">
          yCal reads and updates Things through its official macOS automation
          interface. The first refresh may ask for permission to control
          Things 3; you can change this later in <em>System Settings → Privacy
          &amp; Security → Automation</em>. Things&apos; When date appears as
          the task date in yCal, with Deadline used as a fallback.
        </div>
      )}

      <div className="pref-note">
        Open the Tasks panel from the Week or Day view (right edge tab, or
        Shift+T). Drag a task onto the calendar to schedule it; drop it back
        into the panel to unschedule. The schedule lives in iCloud (or local,
        see <em>Sync</em>) — it&apos;s never pushed back to the provider.
      </div>

      <h3 className="pref-h" style={{ marginTop: 18 }}>Rollover</h3>
      <PrefRow
        label="Auto-rollover unfinished tasks"
        hint={
          autoRollover
            ? 'Tasks scheduled to a past day that you didn’t finish are unscheduled and returned to the inbox.'
            : 'Tasks stay parked on their original day with a “↻ carry” marker in the inbox until you reschedule or finish them.'
        }
      >
        <PrefSwitch value={autoRollover} onChange={setAutoRollover} />
      </PrefRow>

      <h3 className="pref-h" style={{ marginTop: 18 }}>Day-load gauge</h3>
      <p className="pref-row-hint" style={{ marginTop: 0, maxWidth: '60ch' }}>
        The capacity bar under each date measures committed time against an
        active window. <strong>Free</strong> = window length minus committed
        minutes. <strong>Energy</strong> = equivalent meeting hours: meetings
        count 1.0×/h; tasks weighted by label — <code>low</code> 0.5×,{' '}
        <code>mid</code> 1.0×, <code>high</code> 1.5×. Events outside the
        window are clipped — a 7am breakfast doesn&apos;t count if the window
        starts at 9.
      </p>
      <LoadWindowEditor value={loadWindow} onChange={setLoadWindow} />
      <LoadBandsEditor value={loadBands} onChange={setLoadBands} />

      <h3 className="pref-h" style={{ marginTop: 18 }}>Labels</h3>
      <p className="pref-row-hint" style={{ marginTop: 0, maxWidth: '60ch' }}>
        yCal reads provider labels for Troika-style metadata: a duration
        label like <code>30m</code> / <code>1h</code> / <code>1.5h</code> /{' '}
        <code>1h30m</code>, an energy label of <code>low</code> /{' '}
        <code>mid</code> / <code>high</code>, and any other label is
        treated as a location (<code>cafe</code>, <code>desk</code>,{' '}
        <code>home</code>, …). The first label that doesn&apos;t match
        duration or energy wins as the location.
      </p>
      <CustomTagsEditor
        value={customTagSuggestions}
        onChange={setCustomTagSuggestions}
      />
    </div>
  );
}

function CustomTagsEditor({
  value, onChange,
}: {
  value: string[];
  onChange: (next: string[]) => void;
}) {
  const [draft, setDraft] = useState(value.join(', '));
  // Re-sync the draft when value changes from outside (cross-device push,
  // initial load), but skip while the user is mid-edit so we don't clobber.
  useEffect(() => {
    setDraft(value.join(', '));
  }, [value]);

  const commit = (raw: string) => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const part of raw.split(/[,\s]+/)) {
      const t = part.trim();
      if (!t) continue;
      if (seen.has(t)) continue;
      // Only allow tag-shape strings the markdown parser will round-trip.
      if (!/^[A-Za-z0-9][\w./-]*$/.test(t)) continue;
      seen.add(t);
      out.push(t);
    }
    onChange(out);
  };

  return (
    <PrefRow
      label="Quick-add suggestions"
      hint="Comma-separated tags shown when you type # in the ⌘⇧Y popup. Existing locations on your tasks already auto-suggest; this list is for tags you haven't used yet."
    >
      <input
        type="text"
        className="pref-input"
        value={draft}
        placeholder="home, computer, errand"
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => commit(draft)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            commit(draft);
            (e.target as HTMLInputElement).blur();
          }
        }}
        spellCheck={false}
        autoComplete="off"
      />
    </PrefRow>
  );
}

function PrefsRhythm({
  rhythmData, setDefault,
}: {
  rhythmData: RhythmData | null;
  setDefault: (fromDateStr: string, next: { wakeMin: number; sleepMin: number }) => Promise<void>;
}) {
  const today = new Date();
  const todayStr = fmtDate(today);
  const cur = rhythmData
    ? resolveDefault(rhythmData, todayStr)
    : { wakeMin: 390, sleepMin: 1380 };
  const [wakeDraft, setWakeDraft] = useState(minToHHMM(cur.wakeMin));
  const [sleepDraft, setSleepDraft] = useState(minToHHMM(cur.sleepMin));
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    setWakeDraft(minToHHMM(cur.wakeMin));
    setSleepDraft(minToHHMM(cur.sleepMin));
  }, [cur.wakeMin, cur.sleepMin]);

  const save = async () => {
    const wake = hhmmToMin(wakeDraft);
    const sleep = hhmmToMin(sleepDraft);
    if (wake === null || sleep === null) {
      setSaveError('Use HH:MM format (24-hour).');
      return;
    }
    if (wake >= sleep) {
      setSaveError('Wake must be earlier than sleep.');
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      await setDefault(todayStr, { wakeMin: wake, sleepMin: sleep });
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const history = rhythmData?.defaults ?? [];
  // Skip the synthetic baseline so the history table only shows entries
  // the user actually authored.
  const userHistory = history.filter((d) => d.fromDate !== '0000-01-01');

  return (
    <div className="pref-section">
      <h3 className="pref-h">Default wake / sleep</h3>
      <p className="pref-row-hint" style={{ marginTop: 0, maxWidth: '60ch' }}>
        These set the wake and sleep lines for any day without a per-day
        override. Changing them here only affects today onwards — your past
        days keep the rhythm they were planned with.
      </p>
      <PrefRow label="Wake">
        <input
          type="time"
          className="pref-feed-input"
          value={wakeDraft}
          onChange={(e) => setWakeDraft(e.target.value)}
          step={900}
        />
      </PrefRow>
      <PrefRow label="Sleep">
        <input
          type="time"
          className="pref-feed-input"
          value={sleepDraft}
          onChange={(e) => setSleepDraft(e.target.value)}
          step={900}
        />
      </PrefRow>
      <div className="pref-feed-actions" style={{ marginTop: 6 }}>
        <button
          className="pref-btn pref-btn-primary"
          onClick={() => void save()}
          disabled={saving}
        >
          {saving ? 'Saving…' : 'Save default'}
        </button>
      </div>
      {saveError && (
        <div className="pref-feed-error">{saveError}</div>
      )}

      {userHistory.length > 0 && (
        <>
          <h3 className="pref-h" style={{ marginTop: 24 }}>History</h3>
          <p className="pref-row-hint" style={{ marginTop: 0, maxWidth: '60ch' }}>
            Each row is a default that applies to dates from <em>From</em> until
            superseded by the next entry below. Older days resolve through the
            entry above.
          </p>
          <table className="rhythm-history">
            <thead>
              <tr><th>From</th><th>Wake</th><th>Sleep</th></tr>
            </thead>
            <tbody>
              {userHistory.map((d) => (
                <tr key={d.fromDate}>
                  <td>{d.fromDate}</td>
                  <td>{formatRhythmTime(d.wakeMin)}</td>
                  <td>{formatRhythmTime(d.sleepMin)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      <div className="pref-note" style={{ marginTop: 16 }}>
        Per-day overrides (drag a wake or sleep line in week or day view)
        live alongside the defaults. Resetting an override snaps that date
        back to whatever default was active when the day occurred —
        historical dates aren&apos;t rewritten.{' '}
        Storage location is shared with task scheduling, see <em>Sync</em>.
      </div>
    </div>
  );
}

function PrefsSync({
  storage, setStorage,
  accounts, driveSync,
  setDriveSyncEnabled, setDriveSyncAccount,
  driveSyncPushNow, driveSyncPullNow,
}: {
  storage: CloudStorageInfo | null;
  setStorage: (pref: 'icloud' | 'local') => Promise<void>;
  accounts: AccountSummary[];
  driveSync: DriveSyncStatus | null;
  setDriveSyncEnabled: (v: boolean) => Promise<void>;
  setDriveSyncAccount: (accountId: string | null) => Promise<void>;
  driveSyncPushNow: () => Promise<void>;
  driveSyncPullNow: () => Promise<void>;
}) {
  return (
    <>
      <div className="pref-section">
        <h3 className="pref-h">Storage location</h3>
        <p className="pref-row-hint" style={{ marginTop: 0, maxWidth: '60ch' }}>
          These files travel with the toggle below: <code>rhythm.json</code>{' '}
          (wake/sleep defaults + per-day overrides) and{' '}
          <code>tasks-schedule.json</code> (which calendar slot you dropped
          each task into, plus the per-task &ldquo;done today&rdquo; mirror).
          OAuth tokens stay in the local Keychain on each machine — they
          don&apos;t move.
        </p>
        <PrefRow
          label="Storage"
          hint={
            storage?.icloudAvailable
              ? 'iCloud Drive mirrors yCal data across your Macs.'
              : 'iCloud Drive is not available on this machine.'
          }
        >
          <PrefSegmented<'local' | 'icloud'>
            value={storage?.preferred ?? 'local'}
            options={[
              { value: 'local', label: 'Local' },
              { value: 'icloud', label: 'iCloud Drive' },
            ]}
            onChange={(v) => void setStorage(v)}
          />
        </PrefRow>
        {storage && (
          <div className="pref-note" style={{ wordBreak: 'break-all' }}>
            Folder: <code>{storage.dir}</code>
            {storage.preferred === 'icloud' && storage.effective !== 'icloud' && (
              <>
                <br />
                <strong>Falling back to local</strong> — iCloud Drive
                folder isn&apos;t available right now. Files will move
                automatically once it is.
              </>
            )}
          </div>
        )}
        <div className="pref-note">
          Switching storage copies the existing files to the new location;
          the old file stays put as a one-shot backup so a botched move can
          be undone by hand.
        </div>
      </div>

      <div className="pref-section">
        <h3 className="pref-h">Cross-device sync · Google Drive</h3>
        <p className="pref-row-hint" style={{ marginTop: 0, maxWidth: '60ch' }}>
          Mirrors the same four files (<code>rhythm.json</code>,{' '}
          <code>tasks-schedule.json</code>, <code>settings.json</code>,{' '}
          <code>tasks.md</code>) through Google Drive&apos;s hidden{' '}
          <em>appdata</em> folder so iOS yCal sees the same state. Layered
          on top of the storage choice above — works alongside iCloud.
          Existing Google accounts authorized before yCal grew the{' '}
          <code>drive.appdata</code> scope must be removed and re-added once
          for sync to engage.
        </p>
        <PrefRow
          label="Enable Drive sync"
          hint="Auto-pushes local edits and pulls remote ones every 5 min."
        >
          <PrefSwitch
            value={driveSync?.enabled ?? false}
            onChange={(v) => void setDriveSyncEnabled(v)}
          />
        </PrefRow>
        {driveSync?.enabled && (
          <>
            <PrefRow
              label="Sync account"
              hint="Drive's appdata is per-Google-account; the iPhone uses the same Cloud project so picking any account that's connected on both devices works."
            >
              <select
                className="pref-select"
                value={driveSync.accountId ?? ''}
                onChange={(e) => void setDriveSyncAccount(e.target.value || null)}
              >
                <option value="">— select account —</option>
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>{a.email}</option>
                ))}
              </select>
            </PrefRow>
            <PrefRow label="Manual sync" hint="Use after a reconnect to seed Drive with current state.">
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  className="pref-btn"
                  onClick={() => void driveSyncPushNow()}
                  disabled={!driveSync.accountId || driveSync.state === 'syncing'}
                >
                  PUSH NOW
                </button>
                <button
                  className="pref-btn"
                  onClick={() => void driveSyncPullNow()}
                  disabled={!driveSync.accountId || driveSync.state === 'syncing'}
                >
                  PULL NOW
                </button>
              </div>
            </PrefRow>
            <PrefRow label="Status">
              <span className="pref-row-hint">
                {driveSync.state === 'syncing' && 'Syncing…'}
                {driveSync.state === 'idle' && (
                  driveSync.lastPushedAt || driveSync.lastPulledAt
                    ? `Last sync ${formatRelativeTime(Math.max(
                        driveSync.lastPushedAt ?? 0,
                        driveSync.lastPulledAt ?? 0,
                      ))}`
                    : 'Idle'
                )}
                {driveSync.state === 'error' && (
                  <span style={{ color: '#d50000' }}>{driveSync.lastError}</span>
                )}
              </span>
            </PrefRow>
          </>
        )}
      </div>

      <AppleCalendarSpikeSettings />
    </>
  );
}

function AppleCalendarSpikeSettings() {
  const [status, setStatus] = useState<AppleCalendarStatus | null>(null);
  const [autoStatus, setAutoStatus] = useState<AppleCalendarAutoStatus | null>(null);
  const [sourceId, setSourceId] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const iCloudSources = useMemo(
    () => status?.sources.filter((source) => source.isICloudCandidate) ?? [],
    [status],
  );

  const applyStatus = useCallback((next: AppleCalendarStatus) => {
    setStatus(next);
    setSourceId((current) => {
      if (current && next.sources.some((source) => source.id === current)) return current;
      return next.sources.find((source) => source.isICloudCandidate)?.id ?? '';
    });
  }, []);

  const probe = useCallback(async () => {
    setError(null);
    const result = await window.ycal.appleCalendarProbe();
    if (result.ok) applyStatus(result.status);
    else setError(result.error);
  }, [applyStatus]);

  useEffect(() => {
    void probe();
    void window.ycal.appleCalendarAutoGetStatus().then((next) => {
      setAutoStatus(next);
      if (next.sourceId) setSourceId(next.sourceId);
    });
    return window.ycal.onAppleCalendarAutoStatusChanged(setAutoStatus);
  }, [probe]);

  const configureAuto = useCallback(async (
    enabled: boolean,
    nextSourceId = sourceId,
  ) => {
    setError(null);
    if (enabled && !nextSourceId) {
      setError('Select an iCloud calendar source before enabling automatic sync.');
      return;
    }
    const next = await window.ycal.appleCalendarAutoConfigure(
      enabled,
      nextSourceId || null,
    );
    setAutoStatus(next);
  }, [sourceId]);

  const run = useCallback(async (
    action: 'access' | 'create' | 'remove' | 'sync',
  ) => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      if (action === 'access') {
        const result = await window.ycal.appleCalendarRequestAccess();
        if (!result.ok) throw new Error(result.error);
        applyStatus(result.status);
        setMessage('Calendar access granted. Select the iCloud source below.');
        return;
      }
      if (!sourceId) throw new Error('No iCloud calendar source is selected.');
      if (action === 'sync') {
        const result = await window.ycal.appleCalendarSyncNow(sourceId);
        if (!result.ok) throw new Error(result.error);
        applyStatus(result.result.status);
        setMessage(
          `Mirrored ${result.result.sourceEventCount} unified events: ` +
          `${result.result.eventsCreated} created, ` +
          `${result.result.eventsUpdated} updated, ` +
          `${result.result.eventsMoved} color moves, ` +
          `${result.result.eventsDeleted} stale copies removed, ` +
          `${result.result.calendarsCreated} color calendars created.`,
        );
        return;
      }
      const result = action === 'create'
        ? await window.ycal.appleCalendarCreateSpike(sourceId)
        : await window.ycal.appleCalendarRemoveSpike(sourceId);
      if (!result.ok) throw new Error(result.error);
      applyStatus(result.mutation.status);
      setMessage(action === 'create'
        ? 'Created “yCal · Test” and one test event. Check Apple Calendar and another iCloud device.'
        : 'Removed “yCal · Test” and its test event.');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, [applyStatus, sourceId]);

  const authorized = status?.authorization === 'fullAccess'
    || status?.authorization === 'authorized';
  const hasTestCalendar = !!sourceId
    && !!status?.testCalendarSourceIds.includes(sourceId);

  return (
    <div className="pref-section">
      <h3 className="pref-h">Apple Calendar mirror</h3>
      <p className="pref-row-hint" style={{ marginTop: 0, maxWidth: '60ch' }}>
        yCal&apos;s unified, deduplicated view across all enabled Google
        accounts and visible calendars is the source of truth. Sync creates
        one iCloud calendar per resolved event color and reconciles mirror
        copies for the past 30 through next 366 days. Apple-side edits are
        overwritten on the next sync. Working-location chips such as Office
        and Home stay in yCal and are not mirrored. Calendars classified as
        read-only/subscribed or Team OOO are excluded.
      </p>

      <PrefRow
        label="Calendar access"
        hint="Full access is required to create, update, and safely remove yCal-managed calendars."
      >
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <button
            className="pref-btn"
            onClick={() => void run('access')}
            disabled={busy || !status?.supported}
          >
            {authorized ? 'REFRESH ACCESS' : 'GRANT ACCESS'}
          </button>
          <span className="pref-row-hint">
            {status ? status.authorization : 'Checking…'}
          </span>
        </div>
      </PrefRow>

      {authorized && (
        <>
          <PrefRow
            label="iCloud source"
            hint="Only an iCloud source will make the test calendar appear on your other Apple devices."
          >
            <select
              className="pref-select"
              value={sourceId}
              onChange={(e) => {
                const nextSource = e.target.value;
                setSourceId(nextSource);
                void configureAuto(autoStatus?.enabled ?? false, nextSource);
                setMessage(null);
                setError(null);
              }}
              disabled={busy}
            >
              <option value="">— select iCloud source —</option>
              {iCloudSources.map((source) => (
                <option key={source.id} value={source.id}>
                  {source.title} · {source.type}
                </option>
              ))}
            </select>
          </PrefRow>

          <PrefRow
            label="Automatic sync"
            hint="Runs on launch, when yCal returns to the foreground, and every 5 minutes while this Mac is running."
          >
            <PrefSwitch
              value={autoStatus?.enabled ?? false}
              onChange={(enabled) => void configureAuto(enabled)}
            />
          </PrefRow>

          {autoStatus?.enabled && (
            <PrefRow label="Auto-sync status">
              <span className="pref-row-hint">
                {autoStatus.state === 'syncing' && 'Syncing…'}
                {autoStatus.state === 'idle' && (
                  autoStatus.lastSyncAt
                    ? `Last sync ${formatRelativeTime(autoStatus.lastSyncAt)}`
                    : 'Waiting for first sync…'
                )}
                {autoStatus.state === 'error' && (
                  <span style={{ color: '#d50000' }}>{autoStatus.lastError}</span>
                )}
              </span>
            </PrefRow>
          )}

          <PrefRow
            label="Sync unified events"
            hint="A partial Google refresh never writes or deletes mirror events."
          >
            <button
              className="pref-btn"
              onClick={() => void run('sync')}
              disabled={busy || !sourceId}
            >
              {busy ? 'SYNCING…' : 'SYNC YCAL NOW'}
            </button>
          </PrefRow>

          <PrefRow
            label="Diagnostic fixture"
            hint="Keeps the isolated yCal · Test calendar available for EventKit troubleshooting."
          >
            <div style={{ display: 'flex', gap: 8 }}>
              <button
                className="pref-btn"
                onClick={() => void run('create')}
                disabled={busy || !sourceId}
              >
                {busy ? 'WORKING…' : hasTestCalendar ? 'UPDATE TEST' : 'CREATE TEST'}
              </button>
              <button
                className="pref-btn"
                onClick={() => void run('remove')}
                disabled={busy || !hasTestCalendar}
              >
                REMOVE TEST
              </button>
            </div>
          </PrefRow>
        </>
      )}

      {authorized && iCloudSources.length === 0 && (
        <div className="pref-note">
          No iCloud EventKit source was found. Confirm iCloud Calendar is
          enabled in System Settings, then refresh access.
        </div>
      )}
      {message && <div className="pref-note">{message}</div>}
      {error && <div className="pref-note" style={{ color: '#d50000' }}>{error}</div>}
    </div>
  );
}

function formatRelativeTime(epochMs: number): string {
  if (!epochMs) return 'never';
  const diff = Date.now() - epochMs;
  if (diff < 60_000) return 'just now';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return new Date(epochMs).toLocaleString();
}

function LoadWindowEditor({
  value, onChange,
}: {
  value: LoadWindowSettings;
  onChange: (next: LoadWindowSettings) => void;
}) {
  const [startDraft, setStartDraft] = useState(minToHHMM(value.startMin));
  const [endDraft, setEndDraft] = useState(minToHHMM(value.endMin));
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setStartDraft(minToHHMM(value.startMin));
    setEndDraft(minToHHMM(value.endMin));
  }, [value.startMin, value.endMin]);

  const commit = (next: { startMin?: number; endMin?: number }) => {
    const startMin = next.startMin ?? value.startMin;
    const endMin = next.endMin ?? value.endMin;
    if (startMin >= endMin) {
      setError('Start must be earlier than end.');
      return;
    }
    setError(null);
    onChange({ ...value, mode: 'fixed', startMin, endMin });
  };

  const useRhythm = value.mode === 'rhythm';

  return (
    <>
      <PrefRow
        label="Use my full day rhythm"
        hint="When on, free time and energy span wake → sleep. When off, only the active window below counts."
      >
        <PrefSwitch
          value={useRhythm}
          onChange={(v) => onChange({ ...value, mode: v ? 'rhythm' : 'fixed' })}
        />
      </PrefRow>
      <PrefRow label="Active window — start">
        <input
          type="time"
          className="pref-feed-input"
          disabled={useRhythm}
          value={startDraft}
          step={900}
          onChange={(e) => setStartDraft(e.target.value)}
          onBlur={() => {
            const m = hhmmToMin(startDraft);
            if (m === null) {
              setError('Use HH:MM format (24-hour).');
              return;
            }
            commit({ startMin: m });
          }}
        />
      </PrefRow>
      <PrefRow label="Active window — end">
        <input
          type="time"
          className="pref-feed-input"
          disabled={useRhythm}
          value={endDraft}
          step={900}
          onChange={(e) => setEndDraft(e.target.value)}
          onBlur={() => {
            const m = hhmmToMin(endDraft);
            if (m === null) {
              setError('Use HH:MM format (24-hour).');
              return;
            }
            commit({ endMin: m });
          }}
        />
      </PrefRow>
      {error && <div className="pref-feed-error">{error}</div>}
    </>
  );
}

function LoadBandsEditor({
  value, onChange,
}: {
  value: LoadBands;
  onChange: (next: LoadBands) => void;
}) {
  const [calm, setCalm] = useState(String(value.calmMax));
  const [steady, setSteady] = useState(String(value.steadyMax));
  const [full, setFull] = useState(String(value.fullMax));
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setCalm(String(value.calmMax));
    setSteady(String(value.steadyMax));
    setFull(String(value.fullMax));
  }, [value.calmMax, value.steadyMax, value.fullMax]);

  const commit = (next: Partial<LoadBands>) => {
    const candidate: LoadBands = {
      calmMax: next.calmMax ?? value.calmMax,
      steadyMax: next.steadyMax ?? value.steadyMax,
      fullMax: next.fullMax ?? value.fullMax,
    };
    if (
      !Number.isFinite(candidate.calmMax)
      || !Number.isFinite(candidate.steadyMax)
      || !Number.isFinite(candidate.fullMax)
    ) {
      setError('Use a number of hours.');
      return;
    }
    if (candidate.calmMax <= 0) {
      setError('Calm cap must be greater than 0.');
      return;
    }
    if (candidate.calmMax >= candidate.steadyMax
      || candidate.steadyMax >= candidate.fullMax) {
      setError('Thresholds must increase: calm < steady < full.');
      return;
    }
    setError(null);
    onChange(candidate);
  };

  const reset = () => {
    onChange(DEFAULT_LOAD_BANDS);
  };

  return (
    <>
      <h4 className="pref-h" style={{ marginTop: 14, fontSize: 12 }}>
        Energy bands
      </h4>
      <p className="pref-row-hint" style={{ marginTop: 0, maxWidth: '60ch' }}>
        Day energy (in equivalent meeting hours) maps to a color band.
        Adjust the cutoffs to taste — the heavy band catches anything above
        the full cap.
      </p>
      <PrefRow
        label="Calm cap"
        hint="Days at or below this many energy hours read as calm (green)."
      >
        <input
          type="number"
          step={0.5}
          min={0.5}
          className="pref-feed-input"
          value={calm}
          onChange={(e) => setCalm(e.target.value)}
          onBlur={() => commit({ calmMax: parseFloat(calm) })}
        />
      </PrefRow>
      <PrefRow
        label="Steady cap"
        hint="Up to this is steady (yellow). Past it is full or heavier."
      >
        <input
          type="number"
          step={0.5}
          min={0.5}
          className="pref-feed-input"
          value={steady}
          onChange={(e) => setSteady(e.target.value)}
          onBlur={() => commit({ steadyMax: parseFloat(steady) })}
        />
      </PrefRow>
      <PrefRow
        label="Full cap"
        hint="Up to this is full (orange). Anything above tips into heavy (red)."
      >
        <input
          type="number"
          step={0.5}
          min={0.5}
          className="pref-feed-input"
          value={full}
          onChange={(e) => setFull(e.target.value)}
          onBlur={() => commit({ fullMax: parseFloat(full) })}
        />
      </PrefRow>
      {error && <div className="pref-feed-error">{error}</div>}
      <div className="pref-feed-actions" style={{ marginTop: 6 }}>
        <button className="pref-btn" onClick={reset}>
          Reset to defaults
        </button>
      </div>
    </>
  );
}

function minToHHMM(m: number): string {
  const h = Math.floor(m / 60);
  const mm = m % 60;
  return `${String(h).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

function hhmmToMin(s: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
  if (!m) return null;
  const h = parseInt(m[1], 10);
  const mm = parseInt(m[2], 10);
  if (h < 0 || h > 23 || mm < 0 || mm > 59) return null;
  return h * 60 + mm;
}

function PrefsRecording({
  autoRecord, setAutoRecord,
  confirmBeforeStart, setConfirmBeforeStart,
  trigger, setTrigger,
  whisperModel, setWhisperModel,
  summaryPrompt, setSummaryPrompt,
  uploadAudio, setUploadAudio,
  voiceProcessing, setVoiceProcessing,
  diarize, setDiarize,
  voiceprint, setVoiceprint,
}: {
  autoRecord: boolean;
  setAutoRecord: (v: boolean) => void;
  confirmBeforeStart: boolean;
  setConfirmBeforeStart: (v: boolean) => void;
  trigger: 'calendar' | 'activeMeet';
  setTrigger: (v: 'calendar' | 'activeMeet') => void;
  whisperModel: string;
  setWhisperModel: (v: string) => void;
  summaryPrompt: string;
  setSummaryPrompt: (v: string) => void;
  uploadAudio: boolean;
  setUploadAudio: (v: boolean) => void;
  voiceProcessing: boolean;
  setVoiceProcessing: (v: boolean) => void;
  diarize: { enabled: boolean; hfToken: string | null };
  setDiarize: (v: { enabled: boolean; hfToken: string | null }) => void;
  voiceprint: boolean;
  setVoiceprint: (v: boolean) => void;
}) {
  const [status, setStatus] = useState<RecorderSetupStatus | null>(null);
  const [installing, setInstalling] = useState<boolean>(false);
  const [log, setLog] = useState<string[]>([]);
  const [phase, setPhase] = useState<RecorderSetupProgress['phase']>('done');
  const [modelPct, setModelPct] = useState<number | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const logRef = useRef<HTMLPreElement | null>(null);

  // Initial probe + listener for live progress.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const s = await window.ycal.recorderGetSetupStatus();
      if (!cancelled) setStatus(s);
    })();
    const off = window.ycal.onRecorderSetupProgress((p) => {
      if (p.line) {
        setLog((prev) => {
          // Tail-cap so we don't accumulate megabytes of brew output.
          const next = [...prev, p.line!];
          return next.length > 400 ? next.slice(-400) : next;
        });
      }
      setPhase(p.phase);
      if (typeof p.modelPercent === 'number') setModelPct(p.modelPercent);
      if (p.phase === 'error') {
        setError(p.error ?? 'unknown error');
        setInstalling(false);
      }
      if (p.phase === 'done') {
        setInstalling(false);
        setError(null);
        // Re-probe so the status grid reflects what we just installed.
        void window.ycal.recorderGetSetupStatus().then((s) => setStatus(s));
      }
    });
    return () => { cancelled = true; off(); };
  }, []);

  // Auto-scroll the log to the bottom on new lines.
  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [log]);

  async function handleInstall(): Promise<void> {
    setLog([]); setError(null); setModelPct(undefined);
    setInstalling(true);
    setPhase('starting');
    await window.ycal.recorderRunSetup();
  }

  async function handleInstallDiarize(): Promise<void> {
    setLog([]); setError(null); setModelPct(undefined);
    setInstalling(true);
    setPhase('starting');
    await window.ycal.recorderRunDiarizeSetup();
  }

  const rows: Array<{
    label: string;
    ok: boolean;
    detail: string;
    note?: string;
  }> = status
    ? [
      {
        label: 'Homebrew',
        ok: status.brew.installed,
        detail: status.brew.path ?? 'not found',
        note: status.brew.installed
          ? undefined
          : 'Install Homebrew first; yCal won\'t do it for you.',
      },
      {
        label: 'ffmpeg',
        ok: status.ffmpeg.installed,
        detail: status.ffmpeg.path ?? 'not installed',
      },
      {
        label: 'whisper-cli',
        ok: status.whisperCli.installed,
        detail: status.whisperCli.path ?? 'not installed',
      },
      {
        label: 'whisper model',
        ok: status.whisperModel.installed,
        detail: status.whisperModel.installed
          ? `${(status.whisperModel.sizeBytes / 1024 / 1024 / 1024).toFixed(2)} GB at ${status.whisperModel.path}`
          : '1.5 GB download required',
      },
      {
        label: 'coreaudio-tap',
        ok: status.coreaudioTap.installed,
        detail: status.coreaudioTap.installed
          ? status.coreaudioTap.path
          : 'auto-synced from app bundle on next launch',
      },
      {
        label: 'ycal-ffmpeg',
        ok: status.recorderFfmpeg.installed,
        detail: status.recorderFfmpeg.detail,
        note: status.recorderFfmpeg.installed
          ? undefined
          : 'yCal’s own ffmpeg does not record on this Mac. Install yCal again; until then recordings may lose sound.',
      },
      {
        label: 'helper scripts',
        ok: status.scripts.installed,
        detail: status.scripts.installed
          ? '~/.ycal/record-meet.sh + post-meet.sh'
          : 'auto-synced on next launch',
      },
      {
        label: 'claude CLI',
        ok: status.claude.installed,
        detail: status.claude.path ?? 'not on PATH — ships with Claude Code',
        note: status.claude.installed
          ? undefined
          : 'Optional, but post-meet summaries skip if missing.',
      },
      {
        label: 'diarize venv',
        ok: status.diarizeVenv.installed,
        detail: status.diarizeVenv.installed
          ? `${status.diarizeVenv.venvPath} (Nemotron · transformers@${status.diarizeVenv.transformersCommit?.slice(0, 7) ?? '?'})`
          : status.diarizeVenv.stale
            ? 'outdated — built for an older diarization engine (e.g. pyannote). Re-run Setup to rebuild it for Nemotron.'
            : status.diarizeVenv.pythonPath
              ? `optional — Setup creates ${status.diarizeVenv.venvPath} from ${status.diarizeVenv.pythonPath}`
              : 'optional — no Python 3.10–3.13 with lzma found (brew install python@3.12 first)',
        note: 'Required only when "Speaker separation" is enabled below.',
      },
    ]
    : [];

  const ready = status?.ready ?? false;
  const canInstall = status?.brew.installed
    && (!status.ffmpeg.installed || !status.whisperCli.installed || !status.whisperModel.installed)
    && !installing;
  // Diarize venv install is independent of the main "install" button —
  // user may want it set up even when everything else is already in place,
  // and we don't want it gated on Homebrew (Python often comes from pyenv
  // or another source).
  const canInstallDiarize = status != null
    && status.diarizeVenv.pythonPath !== null
    && !status.diarizeVenv.installed
    && !installing;
  const installLabel = (() => {
    if (installing) {
      if (phase === 'brew') return 'Installing brew formulae…';
      if (phase === 'model') {
        return modelPct != null
          ? `Downloading model · ${modelPct.toFixed(0)}%`
          : 'Downloading model…';
      }
      if (phase === 'diarize') return 'Installing diarize venv…';
      return 'Installing…';
    }
    return 'Install missing dependencies';
  })();

  return (
    <div className="pref-section">
      <p className="pref-row-hint" style={{ marginTop: 0, maxWidth: '60ch' }}>
        Auto-records video meetings via ScreenCaptureKit (no BlackHole),
        transcribes locally with whisper.cpp, then runs <code>claude -p</code> to
        produce a meeting note. Audio + transcripts are saved in{' '}
        <code>~/Recordings/yCal/</code> on this Mac, then uploaded to your own
        Google Drive. The audio upload is on by default; turn it off under
        Cross-device storage below. The finished transcript is also sent to the
        Claude API for summarisation.
      </p>

      <h3 className="pref-h" style={{ marginTop: 18 }}>Auto-record</h3>
      <PrefRow
        label="Auto-record meetings with a video link"
        hint={
          ready
            ? (autoRecord
              ? 'yCal will react to every event with a meetUrl while it’s in progress.'
              : 'All deps in place — flip this to start recording matching events.')
            : 'Some dependencies are missing — see Setup below.'
        }
      >
        <PrefSwitch value={autoRecord} onChange={setAutoRecord} />
      </PrefRow>
      <PrefRow
        label="Trigger"
        hint={
          trigger === 'activeMeet'
            ? `Recording follows your actual Google Meet call: it starts when a Meet tab is open AND your browser has the microphone open (muted still counts), and stops ~90s after you leave — even if the tab stays open. Meetings that delay or overrun are captured fully. A Meet tab synced from another Mac never records, because that Mac's browser isn't using the mic. If the mic check isn't available, it falls back to the tab alone and only starts on a Mac you're using (not locked or untouched for ${ACTIVE_MEET_IDLE_THRESHOLD_SECS / 60} min). Needs Automation permission for System Events (macOS will prompt the first time).`
            : 'Recording uses calendar event times (start/end). Predictable but doesn\'t adapt to delays or overruns.'
        }
      >
        <PrefSegmented<'calendar' | 'activeMeet'>
          value={trigger}
          onChange={setTrigger}
          options={[
            { value: 'calendar', label: 'Calendar' },
            { value: 'activeMeet', label: 'Active Meet' },
          ]}
        />
      </PrefRow>
      {trigger === 'calendar' && (
        <PrefRow
          label="Ask before starting"
          hint={
            confirmBeforeStart
              ? 'At event start, yCal pops an actionable notification — recording only begins when you click Start (or Start now in the popover). Stops still happen automatically at event end. Good for meetings that delay.'
              : 'Recording starts immediately at event start. Switch on if your meetings frequently begin late and you don\'t want yCal capturing empty intro time.'
          }
        >
          <PrefSwitch
            value={confirmBeforeStart}
            onChange={setConfirmBeforeStart}
          />
        </PrefRow>
      )}
      {trigger === 'activeMeet' && <ActiveMeetDiagnostics />}

      <h3 className="pref-h" style={{ marginTop: 18 }}>Audio capture</h3>
      <p className="pref-row-hint" style={{ maxWidth: '60ch', marginTop: 0 }}>
        Echo-cancellation routes the mic through Apple’s Voice-Processing (the
        AEC stack Meet & FaceTime use) so meeting audio bleeding out of your
        speakers is cancelled from the “you” channel — clean capture on an open
        mic without headphones. <strong>Per-device controls (which mic + echo-cancel
        on/off) live in the menubar → <code>Capture</code> menu</strong>, because the
        right answer differs per machine (a home Yeti+speakers wants it on; an
        office laptop in a hybrid room wants it off). The switch below is just the
        default for Macs you haven’t set explicitly there.
      </p>
      <PrefRow
        label="Echo-cancel the mic — default"
        hint={
          voiceProcessing
            ? 'New/unset Macs default to echo-cancellation on. Override per machine in the menubar Capture menu.'
            : 'New/unset Macs capture the mic raw. Override per machine in the menubar Capture menu.'
        }
      >
        <PrefSwitch value={voiceProcessing} onChange={setVoiceProcessing} />
      </PrefRow>
      <PrefMicSwitch />

      <h3 className="pref-h" style={{ marginTop: 18 }}>Cross-device storage</h3>
      <p className="pref-row-hint" style={{ maxWidth: '60ch', marginTop: 0 }}>
        Finished recordings push their transcript + summary to the
        event-owning Google account’s hidden Drive <code>appdata</code> folder
        (the same scope yCal already uses for sync). That lets you read past
        meeting notes from any Mac signed in to that account — and through{' '}
        <code>ycal transcript &lt;event-id&gt;</code> /{' '}
        <code>ycal summary &lt;event-id&gt;</code> on the command line.
      </p>
      <PrefRow
        label="Also upload the .m4a recording"
        hint={
          uploadAudio
            ? 'Audio uploads after each meeting (≈30–60 MB per hour). Lets a future Mac re-transcribe with a different model or prompt.'
            : 'Only transcript + summary are uploaded. Saves bandwidth/storage; re-processing requires the audio to still be on this Mac.'
        }
      >
        <PrefSwitch value={uploadAudio} onChange={setUploadAudio} />
      </PrefRow>

      <h3 className="pref-h" style={{ marginTop: 18 }}>Speaker separation</h3>
      <p className="pref-row-hint" style={{ maxWidth: '60ch', marginTop: 0 }}>
        Upgrade the [Other] channel into per-speaker labels ([SPK1], [SPK2], …)
        using NVIDIA's Nemotron-3-Diarization model, which separates{' '}
        <strong>up to 8 speakers</strong> — beyond that, voices can't each get
        a label of their own. The summary prompt then maps
        those labels to the calendar event's actual attendees — so action
        items get attributed to real people, and Whisper-hallucinated names get
        flagged with a "?". Setup creates <code>~/.ycal/diarize-venv/</code>{' '}
        (~1.2 GB once) and downloads a ~379 MB model on first use. No
        Hugging Face token needed.
      </p>
      {status?.diarizeVenv.stale && (
        <div
          style={{
            margin: '4px 0 12px',
            padding: '8px 12px',
            border: '1px solid #e0b050',
            background: '#faf3e0',
            borderRadius: 6,
            fontSize: 12,
            lineHeight: 1.45,
            color: '#7a5510',
            maxWidth: '60ch',
          }}
        >
          ⚠ Your diarization environment is <strong>outdated</strong> — it was
          built for an older engine (e.g. pyannote), and speaker separation now
          runs on Nemotron. Speaker separation is <strong>paused</strong> —
          recordings keep [Me]/[Other] only — until you click{' '}
          <strong>Upgrade diarize venv</strong> below, which rebuilds it from
          scratch. Then re-process a meeting to get speaker labels.
        </div>
      )}
      <PrefRow
        label="Enable speaker separation"
        hint={
          diarize.enabled
            ? 'When recordings finish, post-meet.sh runs diarization before claude. Adds under a minute per hour of audio.'
            : 'Off — recordings keep the [Me]/[Other] split only.'
        }
      >
        <PrefSwitch
          value={diarize.enabled}
          onChange={(v) => setDiarize({ ...diarize, enabled: v })}
        />
      </PrefRow>
      <VoiceprintPrefs enabled={voiceprint} setEnabled={setVoiceprint} diarizeOn={diarize.enabled} />

      <h3 className="pref-h" style={{ marginTop: 18 }}>Transcription model</h3>
      <p className="pref-row-hint" style={{ maxWidth: '60ch', marginTop: 0 }}>
        whisper.cpp ggml model used to transcribe meeting audio.
        Switching here changes what the next setup run downloads and
        what post-meet.sh feeds whisper-cli at transcription time.
      </p>
      <div style={{ display: 'grid', gap: 8, marginTop: 8 }}>
        {WHISPER_MODELS.map((m) => {
          const sizeGb = (m.sizeBytes / 1024 / 1024 / 1024).toFixed(2);
          return (
            <label
              key={m.id}
              style={{
                display: 'flex', gap: 10, alignItems: 'flex-start',
                padding: '8px 10px', borderRadius: 6,
                border: '1px solid var(--rule)',
                background: whisperModel === m.id ? 'rgba(127,127,127,0.08)' : 'transparent',
                cursor: 'pointer',
              }}
            >
              <input
                type="radio"
                name="whisper-model"
                checked={whisperModel === m.id}
                onChange={() => setWhisperModel(m.id)}
                style={{ marginTop: 3 }}
              />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
                  <strong>{m.displayName}</strong>
                  {m.recommended && (
                    <span
                      style={{
                        fontSize: 10, fontWeight: 600,
                        padding: '1px 6px', borderRadius: 3,
                        background: 'var(--accent, #c4451a)',
                        color: '#fff', letterSpacing: 0.4,
                      }}
                    >
                      RECOMMENDED
                    </span>
                  )}
                  <span className="pref-row-hint" style={{ marginTop: 0, fontVariantNumeric: 'tabular-nums' }}>
                    {sizeGb} GB
                  </span>
                </div>
                <div className="pref-row-hint" style={{ marginTop: 2 }}>
                  {m.description}
                </div>
              </div>
            </label>
          );
        })}
      </div>

      <h3 className="pref-h" style={{ marginTop: 18 }}>Setup</h3>
      {status ? (
        <div style={{ display: 'grid', gap: 6, marginBottom: 10 }}>
          {rows.map((r) => (
            <div
              key={r.label}
              style={{
                display: 'flex',
                alignItems: 'baseline',
                gap: 10,
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              <span style={{ width: 18, color: r.ok ? 'var(--accent-ok, #2a9461)' : 'var(--accent-warn, #c4451a)' }}>
                {r.ok ? '✓' : '✗'}
              </span>
              <span style={{ minWidth: 140, fontWeight: 600 }}>{r.label}</span>
              <span className="pref-row-hint" style={{ flex: 1, marginTop: 0 }}>
                {r.detail}{r.note ? ` — ${r.note}` : ''}
              </span>
            </div>
          ))}
        </div>
      ) : (
        <div className="pref-row-hint">Probing…</div>
      )}

      <div style={{ display: 'flex', gap: 12, alignItems: 'center', marginTop: 6 }}>
        <button
          type="button"
          className="pref-button"
          disabled={!canInstall}
          onClick={() => void handleInstall()}
          style={{
            padding: '6px 14px',
            borderRadius: 6,
            border: '1px solid var(--accent, #c4451a)',
            background: canInstall ? 'var(--accent, #c4451a)' : 'transparent',
            color: canInstall ? '#fff' : 'inherit',
            cursor: canInstall ? 'pointer' : 'default',
            fontWeight: 600,
          }}
        >
          {installLabel}
        </button>
        {ready && (
          <span className="pref-row-hint" style={{ marginTop: 0 }}>
            All dependencies installed.
          </span>
        )}
        {!ready && !status?.brew.installed && (
          <span className="pref-row-hint" style={{ marginTop: 0 }}>
            Install Homebrew first; the button activates after.
          </span>
        )}
        <button
          type="button"
          className="pref-button"
          disabled={!canInstallDiarize}
          onClick={() => void handleInstallDiarize()}
          style={{
            padding: '6px 14px',
            borderRadius: 6,
            border: '1px solid var(--border, #d0d0d0)',
            background: 'transparent',
            cursor: canInstallDiarize ? 'pointer' : 'default',
            opacity: status?.diarizeVenv.installed ? 0.5 : 1,
          }}
          title={
            !status?.diarizeVenv.pythonPath
              ? 'Install Python 3.10–3.13 first (brew install python@3.12)'
              : status?.diarizeVenv.installed
                ? 'Diarize venv already set up'
                : status?.diarizeVenv.stale
                  ? 'Rebuild the venv for Nemotron diarization'
                  : 'Create the Nemotron diarization venv (~1.2 GB)'
          }
        >
          {status?.diarizeVenv.installed
            ? 'Diarize venv ✓'
            : status?.diarizeVenv.stale
              ? 'Upgrade diarize venv'
              : 'Setup diarize venv (~1.2 GB)'}
        </button>
      </div>

      {!status?.brew.installed && status !== null && (
        <p className="pref-row-hint" style={{ maxWidth: '70ch' }}>
          Run this in Terminal to install Homebrew, then come back to this tab:
          <pre style={{ marginTop: 4 }}>
{`/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"`}
          </pre>
        </p>
      )}

      {error && (
        <p className="pref-row-hint" style={{ color: 'var(--accent-warn, #c4451a)' }}>
          {error}
        </p>
      )}

      {log.length > 0 && (
        <details style={{ marginTop: 12 }}>
          <summary className="pref-row-hint" style={{ cursor: 'pointer', marginTop: 0 }}>
            Install log ({log.length} lines)
          </summary>
          <pre
            ref={logRef}
            style={{
              marginTop: 6,
              maxHeight: 240,
              overflow: 'auto',
              padding: 8,
              background: 'rgba(0,0,0,0.04)',
              borderRadius: 4,
              fontSize: 11,
              lineHeight: 1.4,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
            }}
          >
            {log.join('\n')}
          </pre>
        </details>
      )}

      <h3 className="pref-h" style={{ marginTop: 22 }}>Summary prompt</h3>
      <p className="pref-row-hint" style={{ maxWidth: '60ch' }}>
        Sent to <code>claude -p</code> alongside the transcript to produce
        the meeting note. Keep <code>__TITLE__</code> and{' '}
        <code>__TRANSCRIPT__</code> placeholders — <code>post-meet.sh</code>{' '}
        substitutes them on each call. Leave empty to use the built-in
        default.
      </p>
      <textarea
        value={summaryPrompt}
        onChange={(e) => setSummaryPrompt(e.target.value)}
        rows={14}
        spellCheck={false}
        placeholder="(empty → use built-in default. Click “Load default” to seed the textarea.)"
        style={{
          width: '100%',
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
          fontSize: 12,
          lineHeight: 1.45,
          padding: 10,
          borderRadius: 6,
          border: '1px solid var(--input-border, rgba(0,0,0,0.15))',
          background: 'var(--input-bg, rgba(0,0,0,0.02))',
          color: 'inherit',
          resize: 'vertical',
          whiteSpace: 'pre',
          overflowX: 'auto',
        }}
      />
      <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
        <button
          type="button"
          className="pref-button"
          onClick={() => setSummaryPrompt(DEFAULT_SUMMARY_PROMPT_FOR_SETTINGS)}
          style={{
            padding: '4px 12px',
            borderRadius: 6,
            border: '1px solid var(--input-border, rgba(0,0,0,0.15))',
            background: 'transparent',
            cursor: 'pointer',
          }}
        >
          Load default
        </button>
        <button
          type="button"
          className="pref-button"
          onClick={() => setSummaryPrompt('')}
          disabled={summaryPrompt === ''}
          style={{
            padding: '4px 12px',
            borderRadius: 6,
            border: '1px solid var(--input-border, rgba(0,0,0,0.15))',
            background: 'transparent',
            cursor: summaryPrompt === '' ? 'default' : 'pointer',
            opacity: summaryPrompt === '' ? 0.5 : 1,
          }}
        >
          Reset to default (empty)
        </button>
        <span className="pref-row-hint" style={{ marginTop: 0, alignSelf: 'center' }}>
          {summaryPrompt
            ? `Custom prompt active (${summaryPrompt.length.toLocaleString()} chars)`
            : 'Using built-in default'}
        </span>
      </div>

      <h3 className="pref-h" style={{ marginTop: 22 }}>詞庫 / Glossary</h3>
      <p className="pref-row-hint" style={{ maxWidth: '64ch' }}>
        Correct names + terms whisper mishears. Each entry feeds the
        transcription pipeline three ways: the canonical hints whisper's
        decoder, the aliases get find/replaced after, and the canonical
        is what Claude uses in the summary.
      </p>
      <GlossaryEditor />

      <h3 className="pref-h" style={{ marginTop: 22 }}>同事名冊 / People directory</h3>
      <p className="pref-row-hint" style={{ maxWidth: '64ch' }}>
        Map email → name + title so Claude knows who's in the room when
        it drafts the meeting note. One person per line, fields
        separated by <code>|</code>. Synced across Macs via iCloud.
      </p>
      <PeopleEditor />

      <h3 className="pref-h" style={{ marginTop: 22 }}>Recent recordings</h3>
      <RecentRecordings />

      <h3 className="pref-h" style={{ marginTop: 22 }}>First-run permissions</h3>
      <p className="pref-row-hint" style={{ maxWidth: '60ch' }}>
        The first time a recording starts, macOS will prompt for{' '}
        <em>Screen Recording</em> (ScreenCaptureKit) and{' '}
        <em>Microphone</em> permission. Grant both in <em>System Settings →
        Privacy &amp; Security</em>, then fully Cmd-Q + relaunch yCal — macOS
        only surfaces newly-granted permission to fresh processes.
      </p>
    </div>
  );
}

// ── People directory editor ───────────────────────────────────────────
// Lives in Settings → Recording. Three input boxes per row (email /
// name / title) so the user doesn't have to count pipes. Parses the
// people.md file on mount; serializes back to the same plaintext shape
// on save so the recorder's existing peopleStore.parsePeople reader
// keeps working unchanged. Saves on blur (any input losing focus).

interface PersonRow {
  email: string;
  name: string;
  title: string;
}

function parsePeopleRows(body: string): PersonRow[] {
  const rows: PersonRow[] = [];
  for (const line of body.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const cols = t.split('|').map((c) => c.trim());
    if (!cols[0] || !cols[0].includes('@')) continue;
    rows.push({
      email: cols[0],
      name: cols[1] ?? '',
      title: cols[2] ?? '',
    });
  }
  return rows;
}

function serializePeopleRows(rows: PersonRow[]): string {
  const header = '# yCal People Directory\n'
    + '# email | name | title — managed via Settings → Recording.\n\n';
  const lines = rows
    .filter((r) => r.email.trim().length > 0)
    .map((r) => `${r.email.trim()} | ${r.name.trim()} | ${r.title.trim()}`);
  return header + lines.join('\n') + (lines.length ? '\n' : '');
}

function PeopleEditor() {
  const [rows, setRows] = useState<PersonRow[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const dirtyRef = useRef(false);
  useEffect(() => { dirtyRef.current = dirty; }, [dirty]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const res = await window.ycal.recorderGetPeople();
      if (cancelled) return;
      if (res.ok) {
        setRows(parsePeopleRows(res.body));
        setLoaded(true);
      } else {
        setError(res.error);
        setLoaded(true);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  const persist = useCallback(async (next: PersonRow[]) => {
    const body = serializePeopleRows(next);
    const res = await window.ycal.recorderSetPeople(body);
    if (res.ok) {
      setDirty(false);
      setSavedAt(Date.now());
      setError(null);
    } else {
      setError(res.error);
    }
  }, []);

  const update = (i: number, patch: Partial<PersonRow>) => {
    setRows((prev) => {
      const next = prev.map((r, idx) => (idx === i ? { ...r, ...patch } : r));
      return next;
    });
    setDirty(true);
  };

  const addRow = () => {
    setRows((prev) => [...prev, { email: '', name: '', title: '' }]);
    setDirty(true);
  };

  const removeRow = (i: number) => {
    setRows((prev) => {
      const next = prev.filter((_, idx) => idx !== i);
      // Removing a row is an explicit user action — save immediately
      // rather than waiting for a blur that might not come.
      void persist(next);
      return next;
    });
  };

  const saveOnBlur = () => {
    if (!dirtyRef.current) return;
    void persist(rows);
  };

  if (!loaded) {
    return <p className="pref-row-hint">Loading directory…</p>;
  }

  return (
    <div className="people-editor">
      <div className="people-row people-row-head">
        <div>Email</div>
        <div>Name</div>
        <div>Title / role</div>
        <div></div>
      </div>
      {rows.length === 0 && (
        <p className="pref-row-hint" style={{ padding: '6px 0' }}>
          — empty — click "+ Add person" to start.
        </p>
      )}
      {rows.map((r, i) => (
        <div key={i} className="people-row">
          <input
            type="email"
            placeholder="alex@example.com"
            value={r.email}
            onChange={(e) => update(i, { email: e.target.value })}
            onBlur={saveOnBlur}
            spellCheck={false}
            autoCapitalize="off"
          />
          <input
            type="text"
            placeholder="Alex Chen"
            value={r.name}
            onChange={(e) => update(i, { name: e.target.value })}
            onBlur={saveOnBlur}
            spellCheck={false}
          />
          <input
            type="text"
            placeholder="Engineering Manager"
            value={r.title}
            onChange={(e) => update(i, { title: e.target.value })}
            onBlur={saveOnBlur}
            spellCheck={false}
          />
          <button
            type="button"
            className="people-del"
            onClick={() => removeRow(i)}
            title="Remove this person"
            aria-label="Remove person"
          >
            ×
          </button>
        </div>
      ))}
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 8 }}>
        <button type="button" className="gx-add" onClick={addRow}>
          + Add person
        </button>
        <span className="pref-row-hint" style={{ margin: 0 }}>
          {rows.length} {rows.length === 1 ? 'person' : 'people'} mapped
        </span>
        {dirty && (
          <span className="pref-row-hint" style={{ margin: 0, fontStyle: 'italic' }}>
            unsaved — click outside a field to save
          </span>
        )}
        {!dirty && savedAt && (
          <span className="pref-row-hint" style={{ margin: 0, fontStyle: 'italic' }}>
            saved
          </span>
        )}
        {error && (
          <span className="pref-row-hint" style={{ margin: 0, color: '#c4451a' }}>
            {error}
          </span>
        )}
      </div>
    </div>
  );
}

// ── Glossary editor ───────────────────────────────────────────────────
// Lives in Settings → Recording. Manages the global glossary (people,
// companies, products, terms, other). Two side panels: attendee
// suggestions (auto-seed candidates) and import/export.

const GLOSSARY_CATEGORIES: Array<{ id: GlossaryCategory; label: string }> = [
  { id: 'person', label: '人名' },
  { id: 'company', label: '公司' },
  { id: 'product', label: '產品' },
  { id: 'term', label: '術語' },
  { id: 'other', label: '其他' },
];

function GlossaryEditor() {
  const g = useGlossary();
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [adding, setAdding] = useState<GlossaryCategory | null>(null);

  const grouped = useMemo(() => {
    const map = new Map<GlossaryCategory, GlossaryEntry[]>();
    for (const cat of GLOSSARY_CATEGORIES) map.set(cat.id, []);
    for (const e of g.file.entries) {
      const cat = (map.get(e.category) ? e.category : 'other') as GlossaryCategory;
      map.get(cat)!.push(e);
    }
    return map;
  }, [g.file.entries]);

  if (g.loading) {
    return <p className="pref-row-hint">Loading glossary…</p>;
  }

  return (
    <div className="gx-wrap">
      {GLOSSARY_CATEGORIES.map((cat) => {
        const items = grouped.get(cat.id) ?? [];
        return (
          <div key={cat.id} className="gx-cat">
            <div className="gx-cat-head">
              <span className="gx-cat-label">
                {cat.label} ({items.length})
              </span>
              <button
                type="button"
                className="gx-add"
                onClick={() => { setAdding(cat.id); setEditingId(null); }}
                title={`Add ${cat.label}`}
              >
                + Add
              </button>
            </div>
            {items.length === 0 && adding !== cat.id && (
              <p className="pref-row-hint" style={{ paddingLeft: 8 }}>
                — empty —
              </p>
            )}
            {items.map((entry) => (
              <GlossaryRow
                key={entry.id}
                entry={entry}
                editing={editingId === entry.id}
                onStartEdit={() => { setEditingId(entry.id); setAdding(null); }}
                onCancelEdit={() => setEditingId(null)}
                onSave={async (patch) => {
                  await g.updateEntry(entry.id, patch);
                  setEditingId(null);
                }}
                onDelete={async () => {
                  await g.deleteEntry(entry.id);
                  if (editingId === entry.id) setEditingId(null);
                }}
              />
            ))}
            {adding === cat.id && (
              <GlossaryRowEdit
                initial={{ canonical: '', aliases: [], category: cat.id }}
                onCancel={() => setAdding(null)}
                onSave={async (data) => {
                  await g.addEntry({
                    canonical: data.canonical,
                    aliases: data.aliases,
                    category: cat.id,
                    source: 'manual',
                  });
                  setAdding(null);
                }}
              />
            )}
          </div>
        );
      })}

      <div className="gx-actions">
        <button
          type="button"
          className="pref-button gx-btn"
          onClick={() => setShowSuggestions((v) => !v)}
        >
          {showSuggestions ? 'Hide suggestions' : '從近期 attendees 找候選人 →'}
        </button>
        <button
          type="button"
          className="pref-button gx-btn"
          onClick={() => setShowImport((v) => !v)}
        >
          {showImport ? 'Hide import' : '匯入詞庫…'}
        </button>
        <button
          type="button"
          className="pref-button gx-btn"
          onClick={() => {
            const body = JSON.stringify(g.file, null, 2);
            void navigator.clipboard.writeText(body);
          }}
          title="Copies the full glossary.json to your clipboard"
        >
          匯出 (clipboard)
        </button>
      </div>

      {showSuggestions && <SuggestionsDrawer g={g} onClose={() => setShowSuggestions(false)} />}
      {showImport && <ImportPanel g={g} onClose={() => setShowImport(false)} />}
    </div>
  );
}

function GlossaryRow({
  entry, editing, onStartEdit, onCancelEdit, onSave, onDelete,
}: {
  entry: GlossaryEntry;
  editing: boolean;
  onStartEdit: () => void;
  onCancelEdit: () => void;
  onSave: (patch: { canonical: string; aliases: string[] }) => Promise<void>;
  onDelete: () => Promise<void>;
}) {
  if (editing) {
    return (
      <GlossaryRowEdit
        initial={{ canonical: entry.canonical, aliases: entry.aliases, category: entry.category }}
        onCancel={onCancelEdit}
        onSave={onSave}
      />
    );
  }
  return (
    <div className="gx-row">
      <div className="gx-canonical">{entry.canonical}</div>
      <div className="gx-aliases">
        {entry.aliases.length === 0
          ? <span className="pref-row-hint" style={{ marginTop: 0 }}>—</span>
          : entry.aliases.join(' · ')}
      </div>
      <div className="gx-row-actions">
        <button type="button" className="gx-icon" onClick={onStartEdit} title="Edit">✎</button>
        <button type="button" className="gx-icon" onClick={() => void onDelete()} title="Delete">⊖</button>
      </div>
    </div>
  );
}

function GlossaryRowEdit({
  initial, onCancel, onSave,
}: {
  initial: { canonical: string; aliases: string[]; category: GlossaryCategory };
  onCancel: () => void;
  onSave: (data: { canonical: string; aliases: string[] }) => Promise<void>;
}) {
  const [canonical, setCanonical] = useState(initial.canonical);
  const [aliasText, setAliasText] = useState(initial.aliases.join(', '));
  const [saving, setSaving] = useState(false);

  async function commit(): Promise<void> {
    const c = canonical.trim();
    if (!c) { onCancel(); return; }
    setSaving(true);
    try {
      const aliases = aliasText
        .split(/[,，、]/)
        .map((a) => a.trim())
        .filter((a) => a.length > 0);
      await onSave({ canonical: c, aliases });
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="gx-row gx-row-edit">
      <input
        className="gx-input"
        type="text"
        placeholder="Canonical (正確寫法)"
        autoFocus
        value={canonical}
        onChange={(e) => setCanonical(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') void commit();
          if (e.key === 'Escape') onCancel();
        }}
      />
      <input
        className="gx-input"
        type="text"
        placeholder="Aliases (comma-separated)"
        value={aliasText}
        onChange={(e) => setAliasText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') void commit();
          if (e.key === 'Escape') onCancel();
        }}
      />
      <div className="gx-row-actions">
        <button type="button" className="gx-icon" onClick={onCancel}>×</button>
        <button
          type="button"
          className="gx-icon gx-icon-strong"
          onClick={() => void commit()}
          disabled={saving}
        >
          ✓
        </button>
      </div>
    </div>
  );
}

function SuggestionsDrawer({
  g, onClose,
}: {
  g: ReturnType<typeof useGlossary>;
  onClose: () => void;
}) {
  const [loading, setLoading] = useState(true);
  const [suggestions, setSuggestions] = useState<AttendeeSuggestion[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [adding, setAdding] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const list = await g.suggestAttendees(60);
      if (cancelled) return;
      // Filter out attendees already in the glossary by name.
      const existing = new Set(g.file.entries.map((e) => e.canonical.toLowerCase()));
      const fresh = list.filter((s) => !existing.has(s.name.toLowerCase()));
      setSuggestions(fresh);
      setLoading(false);
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const toggle = (email: string): void => {
    const next = new Set(selected);
    if (next.has(email)) next.delete(email);
    else next.add(email);
    setSelected(next);
  };

  const addSelected = async (): Promise<void> => {
    setAdding(true);
    try {
      // Batch save in a SINGLE writeJson — sequential addEntry() calls
      // each read the same stale `file` closure inside useGlossary,
      // so each write would clobber the previous (only the last would
      // survive on disk). Build the merged list once, then saveAll.
      const newEntries: GlossaryEntry[] = suggestions
        .filter((s) => selected.has(s.email))
        .map((s) => ({
          id: typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
            ? crypto.randomUUID()
            : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
          canonical: s.name,
          aliases: [],
          category: 'person',
          addedAt: Date.now(),
          source: 'attendee-seed',
        }));
      if (newEntries.length > 0) {
        await g.saveAll([...g.file.entries, ...newEntries]);
      }
      onClose();
    } finally {
      setAdding(false);
    }
  };

  return (
    <div className="gx-drawer">
      <div className="gx-drawer-head">
        <strong>近期 60 天的 attendees</strong>
        <button type="button" className="gx-icon" onClick={onClose}>×</button>
      </div>
      {loading && <p className="pref-row-hint">Loading attendees…</p>}
      {!loading && suggestions.length === 0 && (
        <p className="pref-row-hint">沒有新候選人 — 詞庫已涵蓋最近的 attendees。</p>
      )}
      {!loading && suggestions.length > 0 && (
        <>
          <div className="gx-suggest-list">
            {suggestions.slice(0, 50).map((s) => (
              <label key={s.email} className="gx-suggest-row">
                <input
                  type="checkbox"
                  checked={selected.has(s.email)}
                  onChange={() => toggle(s.email)}
                />
                <span className="gx-suggest-name">{s.name}</span>
                <span className="gx-suggest-meta">
                  {s.count} × · {s.email}
                </span>
              </label>
            ))}
          </div>
          <div className="gx-drawer-actions">
            <button
              type="button"
              className="pref-button gx-btn gx-btn-strong"
              disabled={selected.size === 0 || adding}
              onClick={() => void addSelected()}
            >
              {adding ? '加入中…' : `加入 ${selected.size} 個到詞庫`}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function ImportPanel({
  g, onClose,
}: {
  g: ReturnType<typeof useGlossary>;
  onClose: () => void;
}) {
  const [body, setBody] = useState('');
  const [result, setResult] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function doImport(): Promise<void> {
    if (!body.trim()) return;
    setBusy(true);
    setResult(null);
    try {
      const r = await g.importGlossary(body, 'auto');
      if ('error' in r) {
        setResult(`✗ ${r.error}`);
      } else {
        setResult(`✓ Parsed ${r.parsed}, added ${r.added}, updated ${r.updated}.`);
        setBody('');
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="gx-drawer">
      <div className="gx-drawer-head">
        <strong>匯入詞庫</strong>
        <button type="button" className="gx-icon" onClick={onClose}>×</button>
      </div>
      <p className="pref-row-hint" style={{ maxWidth: '60ch' }}>
        Paste JSON, markdown, or CSV. Format is auto-detected. Existing
        canonical entries gain new aliases (no overwrite); brand-new
        canonicals are added.
      </p>
      <textarea
        className="gx-textarea"
        rows={10}
        placeholder={`# 人名\n- Alex Chen :: 陳, Alex\n- Sam Smith :: Sammy\n\n# 公司\n- Acme Corp :: Acme\n`}
        value={body}
        onChange={(e) => setBody(e.target.value)}
      />
      {result && (
        <p className="pref-row-hint" style={{ color: result.startsWith('✓') ? 'var(--accent-ok, #2a9461)' : '#c4451a' }}>
          {result}
        </p>
      )}
      <div className="gx-drawer-actions">
        <button
          type="button"
          className="pref-button gx-btn gx-btn-strong"
          disabled={busy || !body.trim()}
          onClick={() => void doImport()}
        >
          {busy ? 'Importing…' : 'Import'}
        </button>
      </div>
    </div>
  );
}

function ActiveMeetDiagnostics() {
  // Live signal from the meetDetector + on-demand diagnostic dump. When
  // active-Meet detection isn't firing for the user, this panel shows
  // (a) what the probe last saw + when, and (b) a "Diagnose" button
  // that prints every visible process + bundle id + window title so we
  // can teach the detector new patterns without shipping a release.
  const [signal, setSignal] = useState<{ inMeet: boolean; title: string | null; source: string | null; lastProbedAt: number; micInCall?: boolean | null } | null>(null);
  const [diag, setDiag] = useState<string>('');
  const [diagBusy, setDiagBusy] = useState(false);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    let cancelled = false;
    void window.ycal.recorderMeetSignal().then((s) => { if (!cancelled) setSignal(s); });
    const off = window.ycal.onRecorderMeetSignalChanged((s) => setSignal(s));
    const tick = setInterval(() => setNow(Date.now()), 1_000);
    return () => { cancelled = true; off(); clearInterval(tick); };
  }, []);

  async function runDiagnose(): Promise<void> {
    setDiagBusy(true);
    const r = await window.ycal.recorderDiagnoseDetection();
    setDiagBusy(false);
    if (r.ok) setDiag(r.dump);
    else setDiag(`Error: ${r.error}`);
  }

  const stale = signal ? Math.round((now - signal.lastProbedAt) / 1000) : null;

  return (
    <div className="pref-section" style={{ marginTop: 14 }}>
      <h4 className="pref-h" style={{ marginTop: 0 }}>Live detection</h4>
      {signal ? (
        <div style={{
          display: 'grid', gap: 4, fontSize: 12,
          padding: '8px 10px',
          background: 'rgba(127,127,127,0.08)',
          borderRadius: 4,
        }}>
          <div>
            <span style={{ display: 'inline-block', width: 14,
              color: signal.inMeet ? 'var(--accent-ok, #2a9461)' : 'var(--ink-soft, #888)' }}>
              {signal.inMeet ? '●' : '○'}
            </span>
            <strong>{signal.inMeet ? 'In a Meet' : 'Not in a Meet'}</strong>
            {stale != null && (
              <span className="pref-row-hint" style={{ marginTop: 0, marginLeft: 8 }}>
                {stale === 0 ? 'just probed' : `last probed ${stale}s ago`}
              </span>
            )}
          </div>
          {signal.inMeet && (
            <div className="pref-row-hint" style={{ marginTop: 0, paddingLeft: 18 }}>
              source: <code>{signal.source}</code> · matched: <code>{signal.title}</code>
            </div>
          )}
          <div className="pref-row-hint" style={{ marginTop: 0, paddingLeft: 18 }}>
            browser mic: <code>{signal.micInCall == null ? 'n/a (tab only)' : signal.micInCall ? 'open' : 'closed'}</code>
          </div>
        </div>
      ) : (
        <div className="pref-row-hint">Loading…</div>
      )}

      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 10 }}>
        <button
          type="button"
          className="pref-button"
          disabled={diagBusy}
          onClick={() => { void runDiagnose(); }}
          style={{
            padding: '4px 12px', borderRadius: 6,
            border: '1px solid var(--input-border, rgba(0,0,0,0.15))',
            background: 'transparent', cursor: diagBusy ? 'default' : 'pointer',
            fontSize: 12,
          }}
        >
          {diagBusy ? 'Probing…' : 'Diagnose detection'}
        </button>
        <span className="pref-row-hint" style={{ marginTop: 0 }}>
          Lists every visible window so we can teach the detector new Meet apps.
        </span>
      </div>

      {diag && (
        <details open style={{ marginTop: 10 }}>
          <summary className="pref-row-hint" style={{ cursor: 'pointer', marginTop: 0 }}>
            Visible windows ({diag.split('\n').filter(Boolean).length} processes)
          </summary>
          <pre style={{
            marginTop: 6, maxHeight: 220, overflow: 'auto',
            padding: 8, background: 'rgba(0,0,0,0.04)', borderRadius: 4,
            fontSize: 11, lineHeight: 1.4, whiteSpace: 'pre-wrap', wordBreak: 'break-word',
          }}>
            {diag}
          </pre>
        </details>
      )}
    </div>
  );
}

function RecentRecordings() {
  // Two parallel lists: in-flight recordings (live state from the recorder
  // bus, push-updated) and finished recordings on disk (scanned once on
  // mount + every time a recording transitions through 'done'). The two
  // get merged for display so a recording shows up the moment it starts
  // and stays visible after it finishes, without flashing through gaps.
  const [active, setActive] = useState<RecordingStatus[]>([]);
  const [recent, setRecent] = useState<RecentRecording[]>([]);

  useEffect(() => {
    let cancelled = false;
    const reload = async (): Promise<void> => {
      const [a, r] = await Promise.all([
        window.ycal.recorderList(),
        window.ycal.recorderListRecent(20),
      ]);
      if (cancelled) return;
      setActive(a);
      setRecent(r);
    };
    void reload();
    const off = window.ycal.onRecorderStatusChanged((list) => {
      setActive(list);
      // When something transitions away from 'recording'/'processing',
      // re-scan the disk so finished items appear in the bottom list
      // even though the in-memory map drops them after 30 min.
      const anyTransitioned = list.some(
        (r) => r.state === 'done' || r.state === 'failed',
      );
      if (anyTransitioned) {
        void window.ycal.recorderListRecent(20).then((r) => setRecent(r));
      }
    });
    return () => { cancelled = true; off(); };
  }, []);

  // De-dupe: any recent file whose event id matches an in-flight recording
  // is omitted from the finished list (the in-flight row already covers it).
  const activeEventIds = new Set(active.map((r) => r.eventId));
  const finished = recent.filter((r) => !r.eventId || !activeEventIds.has(r.eventId));

  if (active.length === 0 && finished.length === 0) {
    return (
      <p className="pref-row-hint" style={{ maxWidth: '60ch' }}>
        No recordings yet. The first one will appear here as soon as a
        meeting with a video link starts.
      </p>
    );
  }

  return (
    <div>
      {active.length > 0 && (
        <div style={{ display: 'grid', gap: 4, marginBottom: 8 }}>
          {active.map((r) => (
            <ActiveRecordingRow key={r.eventId} rec={r} />
          ))}
        </div>
      )}
      {finished.length > 0 && (
        <div style={{ display: 'grid', gap: 2 }}>
          {finished.slice(0, 20).map((r) => (
            <FinishedRecordingRow key={r.audioFile} rec={r} />
          ))}
        </div>
      )}
      <button
        type="button"
        className="pref-button"
        onClick={() => { void window.ycal.recorderRevealFolder(); }}
        style={{
          marginTop: 10,
          padding: '4px 12px',
          borderRadius: 6,
          border: '1px solid var(--input-border, rgba(0,0,0,0.15))',
          background: 'transparent',
          cursor: 'pointer',
          fontSize: 12,
        }}
      >
        Reveal recordings folder
      </button>
    </div>
  );
}

function ActiveRecordingRow({ rec }: { rec: RecordingStatus }) {
  // Ticks every second only while state === 'recording' so the elapsed
  // counter is live. Other states are static labels.
  const [, setNow] = useState(Date.now());
  useEffect(() => {
    if (rec.state !== 'recording') return undefined;
    const id = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(id);
  }, [rec.state]);

  const elapsedSec = Math.max(0, Math.floor((Date.now() - rec.startedAt) / 1000));
  const mm = Math.floor(elapsedSec / 60);
  const ss = elapsedSec % 60;
  const elapsed = `${mm}:${String(ss).padStart(2, '0')}`;

  let glyph: string; let color: string; let label: string;
  // Surface the silent-warning while recording — the popover shows the
  // same flag, but this rail is where the user lives day-to-day.
  const silent = rec.state === 'recording' && (rec.silentSeconds ?? 0) >= 60;
  if (rec.state === 'recording' && silent) {
    glyph = '⚠'; color = '#b58605';
    label = `Recording · ${elapsed} · silent ${rec.silentSeconds}s?`;
  }
  else if (rec.state === 'recording' && missingNow(rec)) {
    glyph = '⚠'; color = '#b58605'; label = `Recording · ${elapsed} · ${missingNow(rec)?.short}`;
  }
  else if (rec.state === 'recording')      { glyph = '●'; color = '#c4451a'; label = `Recording · ${elapsed}`; }
  else if (rec.state === 'processing'){ glyph = '⋯'; color = 'inherit'; label = 'Transcribing'; }
  else if (rec.state === 'done')      { glyph = '✓'; color = '#2a9461'; label = 'Notes ready'; }
  else                                { glyph = '✗'; color = '#c4451a'; label = rec.error ?? 'Failed'; }

  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '4px 0' }}>
      <span style={{ width: 16, color, fontVariantNumeric: 'tabular-nums' }}>{glyph}</span>
      <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {rec.title}
      </span>
      <span className="pref-row-hint" style={{ marginTop: 0, fontVariantNumeric: 'tabular-nums' }}>
        {label}
      </span>
      {rec.state === 'recording' && (
        <button
          type="button"
          onClick={() => { void window.ycal.recorderStop(rec.eventId); }}
          style={{
            padding: '2px 10px',
            borderRadius: 4,
            border: '1px solid var(--input-border, rgba(0,0,0,0.15))',
            background: 'transparent',
            cursor: 'pointer',
            fontSize: 11,
          }}
        >
          Stop
        </button>
      )}
      {rec.state === 'done' && rec.summaryFile && (
        <button
          type="button"
          onClick={() => { void window.ycal.recorderOpenFile(rec.summaryFile!); }}
          style={{
            padding: '2px 10px',
            borderRadius: 4,
            border: '1px solid var(--input-border, rgba(0,0,0,0.15))',
            background: 'transparent',
            cursor: 'pointer',
            fontSize: 11,
          }}
        >
          Open notes
        </button>
      )}
    </div>
  );
}

function FinishedRecordingRow({ rec }: { rec: RecentRecording }) {
  // Prefer summary > transcript > audio when the row is "opened" — the
  // human almost always wants the synthesised note, not the raw m4a.
  const primary = rec.summaryFile ?? rec.transcriptFile ?? rec.audioFile;
  const niceTitle = humaniseBaseName(rec.baseName);
  const sizeMb = (rec.sizeBytes / 1024 / 1024).toFixed(1);
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '3px 0', fontSize: 12 }}>
      <span style={{ width: 16, color: rec.hasSummary ? '#2a9461' : '#888', fontVariantNumeric: 'tabular-nums' }}>
        {rec.hasSummary ? '✓' : '·'}
      </span>
      <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {niceTitle}
      </span>
      <span className="pref-row-hint" style={{ marginTop: 0, fontVariantNumeric: 'tabular-nums' }}>
        {sizeMb} MB
      </span>
      <button
        type="button"
        onClick={() => { void window.ycal.recorderOpenFile(primary); }}
        style={{
          padding: '2px 10px',
          borderRadius: 4,
          border: '1px solid var(--input-border, rgba(0,0,0,0.15))',
          background: 'transparent',
          cursor: 'pointer',
          fontSize: 11,
        }}
      >
        Open
      </button>
    </div>
  );
}

// Tease "weekly-sync" out of "2026-05-20_1400__weekly-sync__<id>" into
// "May 20 14:00 · weekly sync" for the recordings list. The filename is
// already user-readable but display formatting helps when the list grows.
function humaniseBaseName(base: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})_(\d{2})(\d{2})__(.+?)__[^_]+$/.exec(base);
  if (!m) return base;
  const [, , mo, d, hh, mm, slug] = m;
  const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
                 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][parseInt(mo, 10) - 1] ?? mo;
  const title = slug.replace(/-/g, ' ');
  return `${month} ${parseInt(d, 10)} ${hh}:${mm} · ${title}`;
}

// Notes from Google Meet recordings (src/main/meetImportRunner.ts). Self-
// contained: it reads the importer's status from main and writes its one
// setting straight through setUiSettings (main merges per key, so App's own
// settings saves never touch it).
function MeetImportPrefs({ onSignInAgain }: { onSignInAgain: () => void }) {
  const [st, setSt] = useState<MeetImportStatus | null | undefined>(undefined);
  const [checking, setChecking] = useState(false);
  useEffect(() => {
    let live = true;
    void window.ycal.meetImportStatus().then((s) => { if (live) setSt(s); });
    const off = window.ycal.onMeetImportStatusChanged((s) => setSt(s));
    return () => { live = false; off(); };
  }, []);
  if (st === undefined) return null;
  if (st === null) {
    return (
      <>
        <h3 className="pref-h" style={{ marginTop: 18 }}>Notes from Meet recordings</h3>
        <p className="pref-row-hint">Not running on this Mac.</p>
      </>
    );
  }
  const setEnabled = async (v: boolean): Promise<void> => {
    await window.ycal.setUiSettings({ recorderMeetImport: { enabled: v } });
    setSt({ ...st, enabled: v });
  };
  const checkNow = async (): Promise<void> => {
    setChecking(true);
    try {
      const r = await window.ycal.meetImportScanNow();
      if (r.ok && r.status) setSt(r.status);
    } finally { setChecking(false); }
  };
  const missing = st.accounts.filter((a) => a.scope === 'missing');
  const stateLabel: Record<string, string> = {
    queued: 'Queued', downloading: 'Downloading', extracting: 'Extracting audio', processing: 'Transcribing',
    done: 'Done', waiting: 'Will retry', failed: 'Failed', 'gave-up': 'Gave up', skipped: 'Skipped',
    'needs-permission': 'Needs permission',
  };
  const when = (ms?: number | null) => (ms ? new Date(ms).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
  return (
    <>
      <h3 className="pref-h" style={{ marginTop: 18 }}>Notes from Meet recordings</h3>
      <PrefRow
        label="Make notes from Meet recordings"
        hint={st.enabled
          ? 'When a meeting nobody recorded with yCal gets a Google Meet recording, it is downloaded once (by one of your Macs), transcribed and summarised like a recording, then the video and audio are deleted.'
          : 'Off — Meet recordings are never downloaded.'}
      >
        <PrefSwitch value={st.enabled} onChange={(v) => { void setEnabled(v); }} />
      </PrefRow>
      {st.enabled && (
        <>
          {st.accounts.map((a) => (
            <PrefRow
              key={a.accountId}
              label={a.email}
              hint={a.scope === 'ok'
                ? 'Can read Meet recordings.'
                : a.scope === 'missing'
                  ? 'Signed in before this feature existed — sign in again to enable it for this account.'
                  : 'Permission not checked yet.'}
            >
              {a.scope === 'missing' && (
                <button className="pref-btn" onClick={onSignInAgain}>Sign in again to enable</button>
              )}
            </PrefRow>
          ))}
          {!st.capable && (
            <p className="pref-row-hint" style={{ color: 'var(--warn, #b5532a)' }}>
              This Mac can’t transcribe ({st.capableReason ?? 'recorder not set up'}); another Mac will handle the recordings.
            </p>
          )}
          {st.lastScanError && <p className="pref-row-hint" style={{ color: 'var(--warn, #b5532a)' }}>Last check: {st.lastScanError}</p>}
          <PrefRow
            label="Recent"
            hint={`Meetings that ended after ${when(st.since)} · last checked ${when(st.lastScanAt)}${st.scanning ? ' · checking now' : ''}`}
          >
            <button className="pref-btn" disabled={checking || st.scanning || missing.length === st.accounts.length}
              onClick={() => { void checkNow(); }}>Check now</button>
          </PrefRow>
          {st.jobs.length > 0 && (
            <div className="pref-row-hint" style={{ display: 'grid', gap: 4, marginTop: 4 }}>
              {st.jobs.slice(0, 8).map((j) => (
                <div key={j.eventId} style={{ display: 'flex', gap: 8, alignItems: 'baseline' }}>
                  <span style={{ minWidth: 110, fontWeight: 600 }}>
                    {stateLabel[j.state] ?? j.state}
                    {j.state === 'downloading' && j.received !== undefined
                      ? (j.total ? ` ${Math.floor((j.received / j.total) * 100)}%` : ` ${Math.round(j.received / 1e6)} MB`)
                      : ''}
                  </span>
                  <span>{j.title}</span>
                  <span style={{ color: 'var(--ink-mute)' }}>
                    {[j.retryAt ? `retry ${when(j.retryAt)}` : '', j.detail ?? ''].filter(Boolean).join(' · ')}
                  </span>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </>
  );
}

// Names that mean the user in meeting notes, besides "Me" and the signed-in
// accounts' own (@shared/noteOwner). Synced with the other settings.
function MyNamesPrefs({ value, setValue }: { value: string[]; setValue: (v: string[]) => void }) {
  const [draft, setDraft] = useState(value.join(', '));
  useEffect(() => { setDraft(value.join(', ')); }, [value]);
  const commit = (): void => {
    const next = [...new Set(draft.split(/[,，、;；\n]/).map((x) => x.trim()).filter(Boolean))];
    if (next.join('\n') !== value.join('\n')) setValue(next);
    else setDraft(value.join(', '));
  };
  return (
    <>
      <h3 className="pref-h" style={{ marginTop: 18 }}>Meeting notes</h3>
      <PrefRow
        label="Names that mean me"
        hint="Action items with one of these owners count as yours, like “Me” and your account name. Separate names with commas."
      >
        <input
          className="pref-input"
          aria-label="Names that mean me"
          value={draft}
          placeholder="Nickname, 中文名"
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); commit(); } }}
        />
      </PrefRow>
    </>
  );
}

// 記住講者的聲音 — cross-meeting voiceprints. Default off; needs speaker
// separation. Clear-all and per-person delete go through main, which leaves
// synced tombstones so another Mac's older copy cannot bring them back.
function VoiceprintPrefs({ enabled, setEnabled, diarizeOn }: {
  enabled: boolean; setEnabled: (v: boolean) => void; diarizeOn: boolean;
}) {
  const [people, setPeople] = useState<VoicePersonSummary[] | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const reload = useCallback(() => {
    void window.ycal.voiceprintList().then((r) => setPeople(r.ok ? r.people : []));
  }, []);
  useEffect(() => { if (enabled) reload(); }, [enabled, reload]);
  const clearAll = async (): Promise<void> => {
    if (!window.confirm('Clear every voiceprint on all your Macs? Names already in notes stay.')) return;
    const r = await window.ycal.voiceprintClear();
    setMsg(r.ok ? 'All voiceprints cleared.' : `Clear failed: ${r.error}`);
    reload();
  };
  const remove = async (p: VoicePersonSummary): Promise<void> => {
    const r = await window.ycal.voiceprintDeletePerson({ id: p.id });
    setMsg(r.ok ? `Forgot ${p.owner ? 'your own voice' : p.name}.` : `Delete failed: ${r.error}`);
    reload();
  };
  return (
    <>
      <PrefRow
        label="記住講者的聲音"
        hint={!diarizeOn
          ? 'Needs speaker separation (above). Off: nothing is computed or stored.'
          : enabled
            ? 'Names you give speakers in Notes are learned and filled in for later meetings. Voiceprints sync with your notes.'
            : 'Off — no voiceprints are computed or stored.'}
      >
        <PrefSwitch value={enabled} onChange={setEnabled} />
      </PrefRow>
      {enabled && people && people.length > 0 && (
        <div className="pref-row-hint" style={{ display: 'grid', gap: 4, marginTop: 4 }}>
          {people.map((p) => (
            <div key={p.id} style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <span>{p.owner ? 'Me (your voice)' : p.name}</span>
              <span style={{ color: 'var(--ink-mute)' }}>{p.vectors} sample{p.vectors === 1 ? '' : 's'}</span>
              <button className="pref-btn" onClick={() => { void remove(p); }}>Forget</button>
            </div>
          ))}
        </div>
      )}
      <PrefRow label="Clear voiceprints" hint={msg ?? 'Removes every voiceprint and per-meeting voice sample, on every Mac.'}>
        <button className="pref-btn" onClick={() => { void clearAll(); }}>Clear all</button>
      </PrefRow>
    </>
  );
}
