// Shared types between main and renderer processes.

export interface AccountSummary {
  id: string;
  email: string;
  name: string | null;
  picture: string | null;
}

export interface CalendarSummary {
  id: string;
  accountId: string;
  name: string;
  description: string | null;
  primary: boolean;
  selected: boolean;
  // Per-Google-Calendar default. Hex string. From Google's calendarList.colorId,
  // resolved via the Colors endpoint, with backgroundColor as a fallback.
  color: string;
  foregroundColor: string;
  accessRole: string;
}

export interface CalendarEvent {
  id: string;
  // Google's parent-series id, present only on a recurring INSTANCE. The
  // instance `id` embeds the instance's ORIGINAL start time, so re-timing a
  // series changes every instance id in one go. Anything that tracks events
  // across time needs this stable series identity to tell a rescheduled series
  // apart from a batch of cancellations plus a batch of new invitations.
  recurringEventId?: string;
  calendarId: string;
  accountId: string;
  // ISO date for all-day events; ISO datetime for timed events.
  start: string;
  end: string;
  allDay: boolean;
  title: string;
  location: string | null;
  description: string | null;
  // Resolved hex color: per-event override if set, else calendar default.
  color: string;
  // Google's per-event colorId (1-11) if set, else null.
  colorId: string | null;
  htmlLink: string | null;
  status: string;
  // Google's eventType — 'default', 'workingLocation', 'outOfOffice',
  // 'focusTime', 'fromGmail', 'birthday'. Drives how we render the entry.
  eventType: string | null;
  // The current user's response to this invite, or null when there's no
  // attendee record for "self" (events you own, working location, etc.).
  // Mirrors Google's vocabulary so the renderer can switch on it directly.
  rsvp: 'accepted' | 'tentative' | 'declined' | 'needsAction' | null;
  // Resolved working-location bucket for kind='workingLocation'/'outOfOffice'.
  workingLocation?: {
    kind: 'office' | 'home' | 'ooo' | 'other';
    label: string;
  };
  // Google Meet (or other conference) URL pulled from conferenceData or
  // hangoutLink. Stored without the protocol prefix so the popover can
  // render it as a label and append "https://" when opening externally.
  meetUrl?: string;
  // Pretty-printed conference name when it isn't Google Meet (e.g. Zoom).
  // Falls back to "Video call" when Google didn't tell us the type.
  meetLabel?: string;
  // Other attendees on the invite — modeled after Google's attendee object.
  // The "self" record is excluded (RSVP is on the parent CalendarEvent),
  // but the organizer is kept even when the user is the organizer so the
  // popover can show "you · organizer".
  attendees?: EventAttendee[];
  // Google left guests out of the list above.
  guestsMissing?: true;
  // When events with the same title + slot are duplicated across calendars,
  // we collapse them into one for rendering and stash the originals here.
  // Includes the kept event itself, so length ≥ 1 after merging.
  mergedFrom?: Array<{
    id: string;
    calendarId: string;
    accountId: string;
    color: string;
    htmlLink: string | null;
  }>;
}

// Attendee on a CalendarEvent. Email is the identity key (display name may be
// missing for external invitees). `additionalGuests` mirrors Google's "+N
// guests" feature so the popover counts can include the bring-along headcount.
export interface EventAttendee {
  email: string;
  name: string | null;
  organizer: boolean;
  self: boolean;
  rsvp: 'accepted' | 'tentative' | 'declined' | 'needsAction';
  optional: boolean;
  resource: boolean;
  additionalGuests: number;
}

// Google's 11-color event palette + 24 calendar palette, fetched once per session.
export interface GoogleColors {
  event: Record<string, { background: string; foreground: string }>;
  calendar: Record<string, { background: string; foreground: string }>;
}

export interface ListEventsRequest {
  // ISO date strings, inclusive start, exclusive end.
  timeMin: string;
  timeMax: string;
  // Calendar IDs to fetch from. Empty = all selected calendars.
  calendarIds?: string[];
  // Skip the in-memory events cache. Used by the renderer's focus/poll
  // refresh so a Google-side edit shows up without a full app restart.
  force?: boolean;
  // Answer at once with the last known events, without asking Google. The
  // window paints these first, so a slow or missing network never leaves it
  // blank.
  cachedOnly?: boolean;
}

// Per-calendar (or per-account) fetch failure surfaced to the renderer so
// the UI can show "N calendars couldn't sync — retry?" rather than
// silently dropping a calendar's events when Google blips. Account-level
// failures (`calendarId: null`) happen when the OAuth refresh itself
// rejects; per-calendar failures are the common transient case (rate
// limit, 5xx, network drop).
export interface CalendarFetchFailure {
  accountId: string;
  // null = whole-account failure (auth refresh) where we never got far
  // enough to enumerate calendars.
  calendarId: string | null;
  accountEmail: string;
  calendarName: string | null;
  message: string;
  // True for failures that look retryable (HTTP 5xx, 429, transient
  // network). The renderer auto-retries these on focus + manual click.
  transient: boolean;
  // True when the failure is `invalid_grant` style — user needs to
  // remove + re-add the account in Settings before more retries make sense.
  needsReauth: boolean;
  // True when Google answered that it won't give this one out (404, no
  // access any more): it will say the same next time.
  gone: boolean;
}

// Wire shape returned by ListEvents IPC. Failures live alongside events
// so a partial fetch still renders what we have AND surfaces the missing
// calendars.
//
// A calendar in `failures` contributes nothing — unless the caller asked for
// the last known events (`keep: 'events'` in main: the window and the menu
// bar, which only show them).
export interface ListEventsResult {
  events: CalendarEvent[];
  failures: CalendarFetchFailure[];
  // What `events` rests on, per calendar asked for (@shared/eventsSnapshot).
  read: CalendarRead[];
}

/** A time range read in full, and when. Epoch ms, [min, max). */
export interface ReadSpan { min: number; max: number; at: number }
/** The ranges read of one calendar: in order, not overlapping; none = never read.
 * calendarId '' = an account whose calendars were never even listed. */
export interface CalendarRead { accountId: string; calendarId: string; spans: ReadSpan[] }

export interface WeatherDay {
  date: string; // YYYY-MM-DD
  glyph: string | null;
  hi: number | null;
  lo: number | null;
  summary: string;
}

// User-controlled UI state that survives across launches.
export type CalRolePersisted = 'normal' | 'subscribed' | 'holiday' | 'teamOoo';

// A role the user has marked as somebody else's calendar: it may sit on the
// grid, but it is not the user's own agenda and nothing in it is theirs to
// answer for. THE ONE DEFINITION — main (calendar targets, Apple mirror) and
// renderer (agenda filtering) both read it here. They drifted once: the
// watcher kept polling Team OOO feeds the agenda had already excluded, so a
// colleague's OOO moving read as the user's own meeting moving.
export function isReadOnlyRole(role: CalRolePersisted | undefined): boolean {
  return role === 'subscribed' || role === 'teamOoo';
}
export type SidebarSection = 'almanac' | 'agenda' | 'calendars';
export type TempUnits = 'F' | 'C';

// Cross-calendar merge criteria. Title (lowercased + trimmed) and start moment
// always count; the rest are user-configurable. Defaults match the loose
// "same topic + same starting slot" intuition users expect from a calendar.
export interface MergeCriteria {
  matchEnd: boolean;
  matchAllDay: boolean;
}

export const DEFAULT_MERGE_CRITERIA: MergeCriteria = {
  matchEnd: false,
  matchAllDay: true,
};

export interface UiSettings {
  // accountId → on/off in the title-bar account stack
  accountsActive: Record<string, boolean>;
  // calKey (accountId|calendarId) → visible on grid
  calVisible: Record<string, boolean>;
  // calKey → display role (defaults to 'normal' when missing)
  calRoles: Record<string, CalRolePersisted>;
  // Order of sidebar sections, top to bottom
  sectionOrder: SidebarSection[];
  // Optional — older settings files may not have it; fall back to defaults.
  mergeCriteria?: MergeCriteria;
  // Show ISO week numbers in the month grid, mini-month, and time-view corner.
  showWeekNums?: boolean;
  // Show weather glyph + hi/lo on each date in month/week/day views.
  showWeather?: boolean;
  // Temperature units for in-view weather chips.
  units?: TempUnits;
  // Hide calendar rows that the user has toggled off in the sidebar.
  hideDisabledCals?: boolean;
  // First day of the week ('sunday' default). See @shared/weekStart.
  weekStart?: 'sunday' | 'monday';
  // Hide calendars classified as read-only/subscribed or Team OOO. The UI
  // presents this inversely as the "Show read-only" display preference.
  hideReadOnly?: boolean;
  // When true, unfinished scheduled tasks from previous days are
  // automatically unscheduled and returned to the inbox. When false, they
  // stay parked on their original day with a "↻ carry" indicator.
  autoRolloverPastTasks?: boolean;
  // Window used to compute the day-load gauge (free time, energy, intensity).
  loadWindow?: LoadWindowSettings;
  // Energy thresholds for the day-load gauge intensity bands.
  loadBands?: LoadBands;
  // User-defined location/context tags surfaced as ⌘⇧Y autocomplete
  // suggestions even before they appear on any task. e.g. ['home',
  // 'computer', 'office']. Merged with locations pulled from cached
  // tasks; cache wins on duplicates.
  customTagSuggestions?: string[];
  // Color scheme. 'system' follows OS appearance via prefers-color-scheme.
  theme?: ThemeMode;
  // Auto-record meetings that have a meetUrl, run them through whisper.cpp
  // for a local transcript, then claude -p for a summary. Requires the
  // helper scripts + ScreenCaptureKit permission. Defaults to false;
  // the user must complete one-time setup in Settings → Recording first.
  autoRecordMeetings?: boolean;
  // Override the LLM prompt used to summarise the transcript. Empty or
  // undefined means "use the built-in default" (DEFAULT_SUMMARY_PROMPT
  // in `@shared/recorderPrompt`). The body should keep the
  // `__TITLE__` and `__TRANSCRIPT__` placeholders — post-meet.sh
  // substitutes them per call before piping to `claude -p`.
  recordingSummaryPrompt?: string;
  // When true, the recorder doesn't auto-start at event.start; instead
  // it posts an actionable notification ("Start recording <title>?")
  // when a matching meeting begins. The user clicks Start (or the
  // popover's Start now button) to actually begin capture. Useful for
  // meetings that frequently delay so yCal doesn't record empty intro
  // time. Stops still happen automatically at event.end.
  // Ignored when recordingTrigger === 'activeMeet' (Meet presence IS
  // the explicit start signal).
  recordingConfirmBeforeStart?: boolean;
  // Which signal drives auto-record start/stop:
  //   'calendar'   — event.start / event.end (default; backwards compat)
  //   'activeMeet' — poll OS for an open Google Meet window; recording
  //                  follows the Meet's presence so late starts and
  //                  overruns are captured fully.
  recordingTrigger?: 'calendar' | 'activeMeet';
  // Which whisper.cpp ggml model post-meet.sh feeds to whisper-cli for
  // transcription. Value is a stable id from `@shared/whisperModels`'s
  // WHISPER_MODELS registry. Unset means the default
  // (DEFAULT_WHISPER_MODEL_ID) — backwards compat for installs that
  // predate the model picker. Switching this triggers a model download
  // through the regular recorder-setup runner; the .bin lives at
  // ~/.ycal/models/<filename>.
  recordingWhisperModel?: string;
  // When true (default), finished recordings push their .m4a to the
  // event-owning account's Drive `appdata` alongside the transcript +
  // summary so a future Mac can re-process (different whisper model or
  // prompt) without the audio. When false, only the transcript +
  // summary are uploaded — saves ~30–60 MB per hour-long meeting at the
  // cost of one-machine-only re-process.
  recordingUploadAudio?: boolean;
  // Email of the account that gets the notes of ad-hoc Meets (no calendar
  // event, so no owning account). Absent = the first signed-in one. No
  // Settings UI: `ycal config set recordingDefaultAccount <email>`.
  recordingDefaultAccount?: string;
  // Route the mic through Apple's Voice-Processing I/O (the AEC / noise-
  // suppression / AGC stack FaceTime & Meet use) instead of raw
  // avfoundation capture. Cancels speaker bleed so an open mic next to
  // speakers (no headphones) doesn't leak the meeting onto the "you"
  // channel — which otherwise confuses the stereo speaker-split transcript.
  // Defaults to false (raw capture) for backwards compat; the recorder
  // helper falls back to raw automatically if the voiceproc-mic binary is
  // missing. macOS-only (the binary is darwin/AVAudioEngine).
  recordingVoiceProcessing?: boolean;
  // Speaker diarization (NVIDIA Nemotron-3-Diarization, up to 8
  // speakers). When enabled AND the diarize venv is ready, post-meet.sh
  // runs the diarization Python script on the system-audio channel and
  // splices speaker labels ([SPK1]/[SPK2]/…) into the transcript before
  // claude summarisation. The summary prompt is told to map labels to
  // actual attendees from the calendar invite.
  //
  // Both fields live in settings.json (cloudStore-routed), so the toggle
  // follows the user across Macs. `hfToken` is legacy: the pyannote model
  // it unlocked is gone and Nemotron is not gated, so nothing reads it any
  // more. It is kept (not cleared) because a Mac still on a pre-Nemotron
  // build shares this settings.json and needs it. The downloaded model
  // (~379 MB) is NOT synced — it lives in the per-machine HF cache.
  recorderDiarize?: {
    enabled: boolean;
    hfToken: string | null;
  };
  // 記住講者的聲音 — cross-meeting voiceprints. Default off. Needs
  // recorderDiarize.enabled (it names [SPKn] labels). Off: no vectors are
  // computed and no voiceprint file is written (src/main/voiceprintStore.ts).
  recorderVoiceprint?: {
    enabled: boolean;
  };
  // Replying to invites and creating events (src/main/calendarWrite.ts), the
  // only thing that changes a Google calendar. Default off; needs a sign-in
  // on each Mac with one more Google permission.
  calendarWrite?: {
    enabled: boolean;
  };
  // Online meetings with somebody else in the user's room: tell the voices
  // on the mic apart ([Room·n] / [Unsure] beside [Me]). On unless switched
  // off (`ycal config set recorderRoomSpeakers.enabled false`); works only
  // with recorderVoiceprint on, which is what recognises the user.
  recorderRoomSpeakers?: {
    enabled: boolean;
  };
  // Online meetings in a room whose own device is in the call: the user is one
  // of the remote speakers there; label those lines [Me]. On unless switched
  // off (`ycal config set recorderOwnerOnline.enabled false`). Needs
  // recorderVoiceprint too.
  recorderOwnerOnline?: {
    enabled: boolean;
  };
  // No headphones: mic lines that are the loudspeakers beyond doubt are taken
  // out of the transcript (kept in <base>.removed.txt), likely ones become
  // [Me?]. Off unless switched on — it changes nearly every such meeting's
  // transcript (`ycal config set
  // recorderRelabelPlayback.enabled true`). Needs recorderVoiceprint too.
  recorderRelabelPlayback?: {
    enabled: boolean;
  };
  // Keep the display on while recording: macOS gives no system audio while it
  // sleeps. On unless switched off (`ycal config set
  // recorderKeepDisplayOn.enabled false`): it costs battery, and the Mac does
  // not lock itself during a meeting.
  recorderKeepDisplayOn?: {
    enabled: boolean;
  };
  // Continuous recording of auto-detected Meets (@shared/continuousRecording).
  // Every field optional; missing = CONTINUOUS_DEFAULTS. No Settings UI yet —
  // reached through `ycal config set recorderContinuous.<field> <n>`.
  recorderContinuous?: {
    silenceMinutes?: number;
    gapCutMinutes?: number;
    silenceDb?: number;
    graceMinutes?: number;
    mergeGapMinutes?: number;
    autoMerge?: boolean;
    gapCut?: boolean;
    graceSplit?: boolean;
  };
  // Notes from Google Meet recordings (src/main/meetImportRunner.ts):
  // meetings nobody recorded with yCal whose event later carries a Meet
  // recording are transcribed from it automatically. Default ON; absent =
  // on. Needs the drive.readonly scope (sign in again once).
  recorderMeetImport?: {
    enabled?: boolean;
  };
  // Other names the user goes by in meeting notes: an action item owned by
  // one counts as the user's own (@shared/noteOwner). Empty = only "Me" and
  // the signed-in accounts' names.
  myAliases?: string[];
  // Send messages from an intent and take the replies in (@shared/connectors).
  // Default OFF; absent = off. No Settings UI turns it on:
  // `ycal config set connectors.enabled true`.
  connectors?: {
    enabled?: boolean;
  };
  // Split the notes of format meetings by intent (@shared/intentSegments).
  // Default OFF; absent = off. No Settings UI turns it on:
  // `ycal config set intentSplit.enabled true`.
  intentSplit?: {
    enabled?: boolean;
  };
}

// Recording-pipeline dependency status. Surfaced to the Settings →
// Recording tab so the user can see what's missing + click "Install" to
// fix it. Each dep is independent — the user can install only the ones
// they're missing, and we re-probe after each successful install.
export interface RecorderSetupStatus {
  // Homebrew itself. If absent the user has to install brew first; we
  // refuse to do that for them (too invasive).
  brew: { installed: boolean; path: string | null };
  ffmpeg: { installed: boolean; path: string | null };
  whisperCli: { installed: boolean; path: string | null };
  // Optional but required for post-meet summarisation. We surface it so
  // the user knows what's missing, but install isn't covered by our
  // setup runner (Claude Code lives outside brew).
  claude: { installed: boolean; path: string | null };
  // ggml-large-v3-turbo (~1.5 GB). Path is checked, not contents.
  whisperModel: { installed: boolean; path: string; sizeBytes: number };
  // Bundled scripts + coreaudio-tap that yCal auto-syncs into ~/.ycal/.
  scripts: { installed: boolean };
  coreaudioTap: { installed: boolean; path: string };
  // yCal's own ffmpeg, the one that records (native/recorder-ffmpeg).
  // `installed` = it is the one that records; `detail` says which one does.
  recorderFfmpeg: { installed: boolean; detail: string };
  // Speaker-diarization Python venv at ~/.ycal/diarize-venv/. Optional —
  // recordings work without it, just with [Me]/[Other] labels only.
  // `pythonPath` reports the system Python the venv was built from, so
  // the UI can surface "needs Python 3.10–3.13" diagnostics.
  diarizeVenv: {
    installed: boolean;
    venvPath: string;
    pythonPath: string | null;
    // Commit the venv's transformers was installed from (read cheaply from
    // its dist-info direct_url.json), or null when absent/unreadable.
    transformersCommit: string | null;
    // Marker present but the venv was built for an older engine — a
    // pre-Nemotron pyannote venv, or a transformers commit other than the
    // pinned one. diarize.py cannot run on it, so we treat this as
    // "installed but needs re-setup" rather than silently falling back to
    // [Me]/[Other] on every recording.
    stale: boolean;
  };
  // Aggregate: true when everything required for auto-record (brew is
  // NOT required — we only need it to install the others; once they're
  // there, brew can disappear). Diarize is intentionally NOT included
  // in `ready` — it's opt-in.
  ready: boolean;
}

// Live progress event from the setup runner. `line` is one chunk of
// stdout/stderr from brew or curl. `phase` lets the UI label which
// step we're on without parsing free-form text.
export interface RecorderSetupProgress {
  phase: 'starting' | 'brew' | 'model' | 'diarize' | 'done' | 'error';
  line?: string;
  // Populated when phase === 'error'.
  error?: string;
  // 0..100 for the model download phase; absent for other phases.
  modelPercent?: number;
  // 0..100 for the diarize venv install phase; absent for other phases.
  diarizePercent?: number;
}

// Live "are we in a Meet right now" signal from meetDetector. Surfaced
// to Settings → Recording when trigger='activeMeet' so the user can see
// whether the AppleScript probe is firing as expected.
export interface RecorderMeetSignal {
  inMeet: boolean;
  // Window title or URL that the probe matched on. Null when inMeet
  // is false.
  title: string | null;
  // 'proc' | 'bundle' | 'title' | 'url' | 'chrome' | 'arc' — surfaced
  // in the diagnostic UI so the user can see which path caught their
  // Meet (or that nothing's firing).
  source: string | null;
  // Epoch ms of the most recent probe (whether positive or negative).
  lastProbedAt: number;
  // Whether a browser on this Mac had the mic open at the last probe that
  // saw a Meet tab (native/mic-usage). null when the probe couldn't answer
  // or no tab was seen, in which case inMeet is the tab-only signal. An
  // inMeet=false carrying micInCall=false means "the tab may still be open,
  // but the call is over": the recorder stops on it without re-probing tabs.
  micInCall?: boolean | null;
  // The room code of the Meet tab this signal is about, when the probe that
  // matched carried no URL: a window title ("Meet - …") says a Meet is on
  // screen but not which room. null/absent when it could not be resolved.
  roomCode?: string | null;
  /** Mic held, title only: the Meet room last looked at in Zen / Firefox. For judgeRoomPromotion. */
  fileRoom?: string | null;
  // Epoch ms since which every probe has found the browser holding the mic
  // (null when it doesn't, or the mic probe can't answer). A value later
  // than a recording's start means the mic was let go and taken again.
  micHeldSince?: number | null;
  // Set only on an inMeet=false signal: a Meet tab IS open, but no browser
  // here holds the mic. That is Companion mode in a meeting room, a
  // forgotten tab, a "You left the meeting" page, or a tab synced from
  // another Mac — the recorder's room mode (@shared/roomMode) tells them
  // apart. null/absent when no Meet tab was seen.
  roomTab?: RecorderRoomTab | null;
  // Could the tab probe actually look? 'unknown' when a probe failed or
  // timed out — such a signal says nothing about whether a Meet tab is
  // open, and must never be read as "the tab was closed".
  tabProbe?: 'ok' | 'unknown';
  // Set on the one signal that reports the end of a call (the detector's
  // debounced inMeet → not-inMeet transition), as opposed to the idle
  // signals that follow it.
  leftCall?: boolean;
}

// The Meet tab(s) behind a mic-closed signal. `codes` are the room codes of
// every meeting page open in a Chrome or Arc tab; `activeCodes` the subset
// that is the selected tab of its window. Both are empty when only another
// browser or the Meet PWA showed the tab (no URL to read).
export interface RecorderRoomTab {
  title: string | null;
  source: string | null;
  codes: string[];
  activeCodes: string[];
  // The subset that is the selected tab of the FRONT window of the FRONTMOST
  // app — what the person at this Mac is looking at. null when that could
  // not be determined (which is not the same as "nothing in front").
  frontCodes: string[] | null;
  /** Rooms open in a tab that is certainly on no screen, because the browser they are in said so. A room in `codes` but neither here nor in `activeCodes`: unknown. */
  behindCodes?: string[];
  /** Zen or Firefox is running and its tabs could not be read: a room missing from `codes` may be open there. */
  unanswered?: boolean;
  /**
   * Zen / Firefox: no window shows a Meet, but the mic has been closed ever
   * since it went out of sight. Enough to take a call for Companion mode,
   * not to say it was left: the signal's micInCall stays null.
   */
  hidden?: boolean;
}

// A finished recording sitting on disk under ~/Recordings/yCal/. The
// Settings → Recording "Recent recordings" list reads this and surfaces
// the .m4a / .transcript.txt / .summary.md trio so the user can find
// past meeting notes without opening Finder.
export interface RecentRecording {
  audioFile: string;
  // Base filename without the .m4a extension, e.g.
  // "2026-05-20_1400__weekly-sync__abcd1234" — what we show in the list.
  baseName: string;
  // Embedded event id (the last `__<id>` chunk in the filename) so the
  // popover can correlate a calendar event with a past recording even
  // after it's left the in-memory map.
  eventId: string | null;
  hasTranscript: boolean;
  hasSummary: boolean;
  summaryFile: string | null;
  transcriptFile: string | null;
  modifiedAt: number;      // epoch ms
  sizeBytes: number;
  // Set aside as silent, not transcribed (show it with showsNoSound).
  noSound?: import('./heardSound').NoSound;
}

// One in-flight or recently-finished recording. The recorder maintains
// an in-memory map keyed by event id; this is what gets pushed to the
// renderer so the popover/tray can show a recording indicator.
export interface RecordingStatus {
  eventId: string;
  title: string;
  // 'recording' — ffmpeg is actively writing the m4a.
  // 'processing' — recording is done, whisper + claude pipeline running.
  // 'uploading' — transcript + summary written, pushing them to the
  //               event-owning account's Drive appdata.
  // 'done' — recording finished cleanly. summaryFile + uploadedKinds set.
  // 'failed' — see `error`.
  state: 'recording' | 'processing' | 'uploading' | 'done' | 'failed';
  startedAt: number;       // epoch ms
  // When in 'recording' state, the wall-clock at which the recorder will
  // auto-stop (event.end). Renderer can use this for a countdown. May
  // get rolled forward in activeMeet mode when the meeting overruns —
  // see `originalEndsAt`.
  endsAt?: number;
  // Activemeet overrun bookkeeping: the original event.end snapshotted at
  // startRecording, immutable across endsAt extensions. Compared against
  // `endsAt` to enforce the overrun cap (don't extend beyond +60min).
  originalEndsAt?: number;
  audioFile?: string;
  // Local copy of the transcript next to the m4a (post-meet.sh writes
  // `<base>.transcript.txt`). Used by the popover's Transcript button
  // before/instead of pulling from Drive.
  transcriptFile?: string;
  summaryFile?: string;
  // Which kinds we successfully uploaded to Drive — read by the
  // popover's "Drive ✓" indicator. Empty/undefined = upload skipped or
  // failed.
  uploadedKinds?: Array<'audio' | 'transcript' | 'summary'>;
  // The Google account whose appdata holds (or will hold) the
  // archive. Surfaced so callers can pass it back to
  // fetchMeetingArtifact without re-discovering it.
  accountId?: string;
  // Google Meet room code extracted from the originating event's meetUrl
  // (e.g. "abc-defg-hij"). Used by the active-Meet stop logic to probe
  // for THIS specific URL in any browser tab — keeps the recording going
  // when the user multitasks during the meeting.
  meetCode?: string;
  // The meetCode was read off a bare-code tab title (synthesizeMeetEvent),
  // not an event's Meet link: a targeted probe that misses it is "unknown",
  // and a failed start does not block the room.
  meetCodeFromTitle?: boolean;
  // Health monitor: number of consecutive seconds the m4a has been
  // growing below the silence threshold (~1.5 kB/s for AAC at 192 kbps
  // — well below speech which lands around 24 kB/s). Surfaces in the
  // popover so the user sees ⚠ in real time instead of finding a silent
  // 44-min file post-meeting. Set only while state === 'recording'.
  silentSeconds?: number;
  // Since when (epoch ms) system audio has been missing from this live
  // recording; the microphone keeps recording (@shared/systemAudioGap).
  // Absent = it is fine, or gone for under 20 s. Set only while state === 'recording'.
  systemAudioLostSince?: number;
  // The same for the microphone, gone for 10 s or more with no other to take
  // over. Only a recording that may switch microphones can lose it and go on.
  micLostSince?: number;
  // When a recording ended although nobody asked it to (ffmpeg exited):
  // the menu bar says so for a while instead of just dropping the dot.
  stoppedItselfAt?: number;
  error?: string;
  // 'failed' because nobody was heard in it; the file is kept, and can be
  // transcribed by hand.
  noSound?: true;
  // True when the user started this recording themselves (popover/tray)
  // rather than the auto-recorder. Manual recordings are the user's to
  // run: the active-Meet detector must NOT auto-stop them (in-room or
  // Zoom meetings have no Google Meet room to detect) and the scheduled
  // end-time stop is skipped — only a manual stop or the long safety cap
  // ends them.
  manual?: boolean;
  // A room-mode session (@shared/roomMode): the browser does not hold the
  // mic for this meeting, so its release must not end the recording.
  //   'tab'    — started from (or handed over to) a Meet tab in Companion
  //              mode; ends when that tab is gone or the event is over.
  //   'prompt' — started from the "record?" prompt for a meeting with no
  //              Meet tab; ends at the event's end or by hand.
  room?: 'tab' | 'prompt';
  // Non-fatal warning attached after processing. Today this flags the case
  // where speaker separation was enabled but produced no [SPKn] labels
  // (diarization silently failed) — the recording itself is fine, the
  // result is just degraded. Surfaced in the event popover so a quiet
  // diarization failure no longer goes unnoticed.
  warning?: string;
}

export type ThemeMode = 'light' | 'dark' | 'system';

// Energy bands for the day-load intensity color. Thresholds are in
// equivalent-meeting-hours: meetings count 1.0×/h, tasks scale by their
// declared energy (low 0.5×, mid 1.0×, high 1.5×). A day's energyScore
// falls into:
//   ≤ calmMax    → calm   (green)
//   ≤ steadyMax  → steady (yellow)
//   ≤ fullMax    → full   (orange)
//   > fullMax    → heavy  (red)
export interface LoadBands {
  calmMax: number;    // hours
  steadyMax: number;
  fullMax: number;
}

export const DEFAULT_LOAD_BANDS: LoadBands = {
  calmMax: 3,
  steadyMax: 6,
  fullMax: 9,
};

// Day-load calculation window. Two modes:
//   'rhythm'  — wake→sleep from the per-day rhythm. Largest window, ~16h.
//   'fixed'   — a fixed start/end (minutes from midnight). Defaults to
//               9 AM – 6 PM so the gauge reflects "work hours" rather than
//               whole-day capacity, which makes packed work days actually
//               read as packed.
export interface LoadWindowSettings {
  mode: 'rhythm' | 'fixed';
  startMin: number;  // 0..1440, only used when mode === 'fixed'
  endMin: number;
}

export const DEFAULT_LOAD_WINDOW: LoadWindowSettings = {
  mode: 'fixed',
  startMin: 9 * 60,
  endMin: 18 * 60,
};

// Auto-update lifecycle. The updater (src/main/updater.ts) maps its
// internal phases onto this renderer-friendly union. `idle` is the boot
// state and what we fall back
// to after a dismissal or an error.
// `available` means "we found an update and the background prefetch is
// in progress" — toast appears immediately so the user knows about it,
// but clicking Install will block on the in-flight download.
// `ready` means "prefetch finished, the zip is on disk" — clicking
// Install jumps straight to extract + swap, so it feels instant.
// `installing` means "user clicked, splash is up, app is about to quit".
export type UpdateState =
  | 'idle'
  | 'checking'
  | 'available'
  | 'ready'
  | 'installing'
  | 'error';

export interface UpdateStatus {
  state: UpdateState;
  version: string | null;
  // 0–100 during 'downloading'.
  progress?: number;
  // Populated when state === 'error'.
  error?: string;
}

// ── Tasks (provider-backed) ──────────────────────────────────────────
// A task provider is a backing store for tasks. The renderer doesn't
// know which provider is active — it just sees `TaskItem`s flowing through
// IPC. To swap providers, drop a new file under `src/main/taskProviders/`
// implementing the same interface and register it in the index.
//
// Providers shipped today:
//   * todoist  — talks to Todoist's API v1; credentials are an API key.
//   * markdown — reads/writes a `tasks.md` file in cloudStore. No auth;
//                the file is created on demand and follows the user across
//                devices via iCloud Drive (or stays local-only).
//   * things   — controls the installed Things 3 app through its supported
//                macOS AppleScript dictionary. No token required.
export type TaskProviderId = 'todoist' | 'markdown' | 'things';

export interface TaskProviderInfo {
  id: TaskProviderId;
  displayName: string;
  // True when credentials are configured (e.g. an API key has been set).
  // Markdown provider returns true once the file is reachable.
  hasCredentials: boolean;
  // Human-friendly hint shown alongside the credentials field. Empty
  // string when the provider doesn't need credentials (markdown).
  credentialsHint: string;
  // Marks the provider that's actively serving IPC right now. Renderer
  // uses this for the segmented control + the panel's "no credentials"
  // state. Exactly one provider in `listProviders()` will be active.
  active?: boolean;
}

// We don't try to model every Todoist field. Just what the panel + sheet
// need to render, plus whatever round-trips back to the provider's API.
export interface TaskItem {
  id: string;          // Todoist task id, kept as string
  projectId: string | null;
  // Parent task id when this is a subtask, else null. Provider-supplied —
  // the renderer builds the nesting tree from this. Children inherit
  // `project` from their parent on the wire.
  parentId: string | null;
  project: string;     // resolved project name (used for grouping + color)
  title: string;
  description: string;
  // Energy is purely a yCal nicety — the user can prefix the title with
  // [low]/[mid]/[high] to drive the chip color. Default is 'mid'.
  energy: 'low' | 'mid' | 'high';
  location: string;    // pulled from a `@<text>` chunk in the Todoist content
  // Estimated duration in minutes. Pulled from a `~30m` / `~1h` chunk in the
  // Todoist content. 0 means "no estimate" — chip will use a default height.
  dur: number;
  // Todoist's due date string (YYYY-MM-DD) when present, else null.
  due: string | null;
  // recur.dow: array of 0–6 (Sun–Sat) when the task is a Todoist recurring
  // task that fires on specific weekdays. null when either non-recurring OR
  // when the recurrence cadence isn't parsable as a weekday set ("every 3
  // days", "every 2 weeks") — those still set `isRecurring` below so the
  // panel can fold them away.
  recur: { dow: number[] } | null;
  // True when Todoist marks this task as recurring (regardless of whether
  // we managed to parse a dow). The Routines fold uses this so cadences
  // like "every 3 days" don't leak into the regular project sections.
  isRecurring: boolean;
  // Todoist priority on the wire: 1 = none/default, 2 = P3, 3 = P2,
  // 4 = P1 (highest). We pass it through unchanged so the Todoist user's
  // mental model stays intact.
  priority: 1 | 2 | 3 | 4;
  // Comments inlined from Todoist's /comments endpoint.
  comments: TaskComment[];
  // True if Todoist marks the task complete. The panel hides these.
  done: boolean;
  // The local-only schedule slot, mirrored back to settings.json so it
  // survives reloads and so the renderer doesn't need to refetch every time.
  // null = unscheduled (lives in the inbox).
  scheduledAt: { date: string; start: string } | null;
}

export interface TaskComment {
  id: string;
  author: string;
  authorColor: string;
  at: string;        // ISO datetime
  text: string;
}

// Tasks store on disk — local schedule overlay + last-known cached tasks
// so we can render instantly before the Todoist fetch resolves.
export interface TasksLocalState {
  // taskId → { date, start } (15-min snap)
  scheduled: Record<string, { date: string; start: string }>;
  // taskId → 'YYYY-MM-DD' the user marked it done (mirror of Todoist's
  // completion state for the "Done today" footer; rebuilt on each fetch).
  doneOn: Record<string, string>;
  // Cache of last fetched tasks so the panel renders without a flash on
  // restart. Refreshed in the background by the Todoist client.
  cache?: TaskItem[];
  cacheAt?: string;  // ISO timestamp
  // Snapshots of completed tasks so the calendar grid keeps showing their
  // chips even after the upstream provider drops them from the active list.
  // We keep these for ~30 days post-completion (see COMPLETED_RETAIN_DAYS),
  // pruning lazily on each write.
  completed?: Record<string, { snapshot: TaskItem; completedOn: string }>;
  // ── Cross-device merge metadata (additive; absent on pre-0.8.20 files) ──
  // The overlay is synced by iCloud Drive AND Google Drive appdata, both
  // last-write-wins at FILE granularity. A stale peer that rewrote the
  // whole blob used to revert every per-entry change another device had
  // made since (the "checked todos vanished, only Monday survived" bug).
  // To make merges per-entry, each tracked key carries a logical clock and
  // deletions leave a tombstone, so combining two versions is an
  // LWW-element-set union instead of a blind overwrite. Keys are
  // `"<map>:<taskId>"` where <map> ∈ scheduled | doneOn | completed.
  clocks?: Record<string, number>;      // key → epoch-ms of last local set
  tombstones?: Record<string, number>;  // key → epoch-ms of deletion
}

// A single intent against the schedule/done overlay. The renderer sends
// these (instead of writing whole maps) so main is the sole authority that
// stamps merge clocks/tombstones — a stale full-map write can no longer
// silently revert another device's entries. See tasksStore.applyOps.
export type TaskOverlayOp =
  | { kind: 'schedule'; id: string; date: string; start: string }
  | { kind: 'unschedule'; id: string }
  | { kind: 'close'; id: string; completedOn: string; snapshot: TaskItem | null }
  | { kind: 'reopen'; id: string };

// Project node from the provider. Todoist supports nested projects up to
// ~4 levels; we model the tree as a flat list with parentId pointers so the
// renderer can walk it without round-tripping recursive payloads. Order is
// the user's manual ordering inside their parent (Todoist's `child_order`).
export interface TaskProjectNode {
  id: string;
  name: string;
  color: string;
  parentId: string | null;
  childOrder: number;
}

// Input for adding a task. Quick-add carries the title plus an optional
// due date (resolved YYYY-MM-DD by the popup so providers don't have to
// re-interpret "today"/"tomorrow" against shifting clocks). Both providers
// route the task to the user's Inbox / default project.
export interface TaskAddInput {
  title: string;
  // ISO date YYYY-MM-DD. Set when the user typed @today / @tomorrow /
  // @YYYY-MM-DD in the quick-add popup. Providers translate to their
  // native due-date field — Todoist's `due_date`, markdown's `@<date>`
  // token. Without it, no due is set.
  due?: string;
}

// Result of a Todoist fetch — note it returns ALL tasks regardless of
// whether they're complete; renderer filters via the `done` flag.
export interface TaskFetchResult {
  // Filled by main at the IPC boundary. Providers themselves may omit it.
  // The renderer uses it to discard a slow response from the provider that
  // was active before the user switched.
  providerId?: TaskProviderId;
  tasks: TaskItem[];
  // Project tree (flat list with parentId). The renderer walks this to
  // render nested folds. Includes every project the user has, even empty
  // ones — the renderer skips them when their subtree count is zero.
  projects: TaskProjectNode[];
  // Top-level project name list — kept for legacy callers (drag preview,
  // day detail panel) that still group by name. New code should walk the
  // `projects` tree instead.
  projectOrder: string[];
  // project → hex color, keyed by both project name (legacy) and project
  // id, so callers can index by whichever they have.
  projectColor: Record<string, string>;
}

// ── Day rhythm (wake / sleep) ─────────────────────────────────────────
// Rhythm changes are time-versioned: the user can swap their default at
// any point and dates BEFORE the change keep their old default. Days
// after the change pick up the new one. Per-day overrides win above both.
export interface RhythmDefault {
  // YYYY-MM-DD; this default applies to dates >= fromDate, until superseded
  // by a later entry. The first entry in the list is the historical
  // baseline (typically fromDate '0000-01-01').
  fromDate: string;
  wakeMin: number;   // minutes from midnight (0..1440)
  sleepMin: number;
}

export interface RhythmOverride {
  wakeMin?: number;
  sleepMin?: number;
}

export interface RhythmData {
  defaults: RhythmDefault[];                 // sorted ascending by fromDate
  overrides: Record<string, RhythmOverride>; // YYYY-MM-DD → override
}

// Push payload for `IPC.SettingsChanged`. We send the full settings.json
// shape so the renderer can apply slices without bouncing back to fetch.
export interface SettingsPushPayload {
  ui: UiSettings;
  weatherIcsUrl: string | null;
  taskProviderId: TaskProviderId;
}

// Where to keep yCal's cloud-synced files (rhythm.json, tasks-schedule.json).
// iCloud Drive on macOS lets the files follow the user across devices via
// the system iCloud sync. Falls back to the local userData dir when
// unavailable (non-macOS, or iCloud Drive disabled).
export type CloudStorage = 'icloud' | 'local';

export interface CloudStorageInfo {
  // Effective storage in use right now. May differ from preference if iCloud
  // Drive isn't available.
  effective: CloudStorage;
  // Preference the user picked. Always reflects the toggle's state.
  preferred: CloudStorage;
  // Resolved absolute directory holding cloud-stored yCal files.
  dir: string;
  // True if the iCloud Drive folder exists and is writable on this machine.
  icloudAvailable: boolean;
}

/// "Open yCal at login" — the macOS login item, per Mac. See
/// main/loginItem.ts.
export interface LoginItemStatus {
  /// False unless this is the installed app under /Applications on macOS:
  /// the toggle is shown disabled and the login item is never touched.
  supported: boolean;
  unsupportedReason?: 'not-macos' | 'dev-build' | 'not-in-applications';
  /// What the toggle shows: whether macOS has yCal as a login item NOW.
  openAtLogin: boolean;
  /// The same, raw; null when unsupported or unreadable.
  registered: boolean | null;
  /// Set when applying the preference failed.
  error?: string;
}

/// Status of cross-device Drive sync. Mirrors what iOS DriveSyncStore
/// surfaces so the desktop and iOS panels can read consistently. Drive
/// sync is layered on top of cloudStore — files still live on disk per
/// cloudStorage, this struct just describes the round-trip with Drive.
export interface DriveSyncStatus {
  enabled: boolean;
  accountId: string | null;
  state: 'idle' | 'syncing' | 'error';
  lastError: string | null;
  lastPushedAt: number | null;   // epoch ms
  lastPulledAt: number | null;
}

// EventKit bridge status for the Apple Calendar mirror. The first shipped
// slice is deliberately a spike: it proves yCal can create a colored calendar
// in an iCloud source before the real unified-event reconciler is enabled.
export type AppleCalendarAuthorization =
  | 'notDetermined' | 'restricted' | 'denied'
  | 'authorized' | 'fullAccess' | 'writeOnly' | 'unknown';

export interface AppleCalendarSource {
  id: string;
  title: string;
  type: string;
  isICloudCandidate: boolean;
}

export interface AppleCalendarStatus {
  supported: boolean;
  authorization: AppleCalendarAuthorization;
  sources: AppleCalendarSource[];
  testCalendarSourceIds: string[];
}

export interface AppleCalendarMutation {
  status: AppleCalendarStatus;
  calendarIdentifier: string | null;
  eventIdentifier: string | null;
}

export interface AppleCalendarSyncResult {
  status: AppleCalendarStatus;
  rangeStart: string;
  rangeEnd: string;
  sourceEventCount: number;
  calendarsCreated: number;
  eventsCreated: number;
  eventsUpdated: number;
  eventsMoved: number;
  eventsDeleted: number;
}

export interface AppleCalendarAutoStatus {
  enabled: boolean;
  sourceId: string | null;
  state: 'idle' | 'syncing' | 'error';
  lastSyncAt: number | null;
  nextSyncAt: number | null;
  lastError: string | null;
}

// IPC channel names — typed once, shared.
export const IPC = {
  AddAccount: 'ycal:addAccount',
  RemoveAccount: 'ycal:removeAccount',
  ListAccounts: 'ycal:listAccounts',
  ListCalendars: 'ycal:listCalendars',
  ListEvents: 'ycal:listEvents',
  CalendarWriteStatus: 'ycal:calendarWriteStatus',
  CalendarReply: 'ycal:calendarReply',
  CalendarFollowing: 'ycal:calendarFollowing',
  CalendarRepliesMissed: 'ycal:calendarRepliesMissed',
  CalendarReplyMissed: 'ycal:calendarReplyMissed',  // main → renderer push
  CalendarCreate: 'ycal:calendarCreate',
  CalendarEdit: 'ycal:calendarEdit',
  CalendarGuests: 'ycal:calendarGuests',
  GetColors: 'ycal:getColors',
  IsConfigured: 'ycal:isConfigured',
  GetWeatherUrl: 'ycal:getWeatherUrl',
  SetWeatherUrl: 'ycal:setWeatherUrl',
  GetWeather: 'ycal:getWeather',
  GetUiSettings: 'ycal:getUiSettings',
  SetUiSettings: 'ycal:setUiSettings',
  // Auto-update.
  UpdateCheck: 'ycal:updateCheck',
  UpdateInstall: 'ycal:updateInstall',
  UpdateStatus: 'ycal:updateStatus', // main → renderer push
  // Tasks (active provider does the talking)
  TasksGetProviderInfo: 'ycal:tasksGetProviderInfo',
  TasksListProviders: 'ycal:tasksListProviders',
  TasksSetActiveProvider: 'ycal:tasksSetActiveProvider',
  TasksSetCredentials: 'ycal:tasksSetCredentials',
  TasksList: 'ycal:tasksList',
  TasksClose: 'ycal:tasksClose',
  TasksReopen: 'ycal:tasksReopen',
  TasksAddComment: 'ycal:tasksAddComment',
  TasksAdd: 'ycal:tasksAdd',
  // Quick-add tag autocomplete pulls labels from the active provider
  // (Todoist /labels, or unique labels mined from tasks.md). Cached in
  // main with a short TTL so the popup feels instant.
  TasksListLabels: 'ycal:tasksListLabels',
  // Quick-add popup uses these to know the active provider's display name
  // (for the placeholder text), to dismiss itself, and to grow/shrink as
  // the suggestion dropdown opens / closes.
  WindowClose: 'ycal:windowClose',
  WindowResize: 'ycal:windowResize',
  TasksGetLocal: 'ycal:tasksGetLocal',     // schedule + done overlay (cloud)
  TasksSetLocal: 'ycal:tasksSetLocal',     // cache/cacheAt only (internal)
  TasksApplyOps: 'ycal:tasksApplyOps',     // per-entry schedule/done mutations

  TasksRevealStorage: 'ycal:tasksRevealStorage',  // markdown provider only
  // Day rhythm
  RhythmGet: 'ycal:rhythmGet',
  RhythmSetOverride: 'ycal:rhythmSetOverride',
  RhythmClearOverride: 'ycal:rhythmClearOverride',
  RhythmSetDefault: 'ycal:rhythmSetDefault',
  // Cloud (iCloud / local) — covers rhythm + task schedule + future files.
  CloudGetStorageInfo: 'ycal:cloudGetStorageInfo',
  CloudSetStorage: 'ycal:cloudSetStorage',
  // Open-at-login: per-Mac pref + the macOS login item. See main/loginItem.ts.
  LoginItemGetStatus: 'ycal:loginItemGetStatus',
  LoginItemSetEnabled: 'ycal:loginItemSetEnabled',
  // Switch microphones when one disappears mid-recording: per-Mac (main/device.ts).
  MicSwitchGet: 'ycal:micSwitchGet',
  MicSwitchSet: 'ycal:micSwitchSet',
  // Cross-device sync via Google Drive's appdata folder. Layered on top
  // of cloudStore so users can keep iCloud (Mac↔Mac) AND Drive (Mac↔
  // iPhone) sync at once. See main/driveSync.ts.
  DriveSyncGetStatus: 'ycal:driveSyncGetStatus',
  DriveSyncSetEnabled: 'ycal:driveSyncSetEnabled',
  DriveSyncSetAccount: 'ycal:driveSyncSetAccount',
  DriveSyncPushNow: 'ycal:driveSyncPushNow',
  DriveSyncPullNow: 'ycal:driveSyncPullNow',
  DriveSyncStatusChanged: 'ycal:driveSyncStatusChanged',  // main → renderer push
  // Apple Calendar EventKit bridge. These channels only manage the explicit
  // yCal · Test spike until the unified-event mirror reconciler is added.
  AppleCalendarProbe: 'ycal:appleCalendarProbe',
  AppleCalendarRequestAccess: 'ycal:appleCalendarRequestAccess',
  AppleCalendarCreateSpike: 'ycal:appleCalendarCreateSpike',
  AppleCalendarRemoveSpike: 'ycal:appleCalendarRemoveSpike',
  AppleCalendarSyncNow: 'ycal:appleCalendarSyncNow',
  AppleCalendarAutoGetStatus: 'ycal:appleCalendarAutoGetStatus',
  AppleCalendarAutoConfigure: 'ycal:appleCalendarAutoConfigure',
  AppleCalendarAutoStatusChanged: 'ycal:appleCalendarAutoStatusChanged',
  // Cross-device sync — main → renderer pushes when a synced file changes
  // on disk (typically because iCloud Drive just delivered an edit from
  // another Mac). Payload is the new state for the affected slice; the
  // renderer applies it idempotently. cloudStore dedupes by content so
  // we don't churn writes when a remote update equals what we already
  // have. See `cloudStore.startCloudWatcher()`.
  SettingsChanged: 'ycal:settingsChanged',
  RhythmChanged: 'ycal:rhythmChanged',
  TasksLocalChanged: 'ycal:tasksLocalChanged',
  TasksProviderDataChanged: 'ycal:tasksProviderDataChanged',
  // Sent to the persistent quick-add popup when it's about to be re-shown,
  // so the renderer can clear the input field and reset suggestion state
  // before the user sees the window again.
  QuickAddReset: 'ycal:quickAddReset',
  // Meeting auto-recording (src/main/meetRecorder.ts). The renderer can
  // query/list current recordings, and gets push updates whenever a
  // recording's state transitions.
  RecorderList: 'ycal:recorderList',
  RecorderStart: 'ycal:recorderStart',
  RecorderStop: 'ycal:recorderStop',
  RecorderStatusChanged: 'ycal:recorderStatusChanged',  // main → renderer push
  // Auto-setup: probe what's missing, install in one shot via brew + curl.
  RecorderGetSetupStatus: 'ycal:recorderGetSetupStatus',
  RecorderRunSetup: 'ycal:recorderRunSetup',
  RecorderRunDiarizeSetup: 'ycal:recorderRunDiarizeSetup',
  RecorderSetupProgress: 'ycal:recorderSetupProgress',  // main → renderer push
  // Browse finished recordings on disk.
  RecorderListRecent: 'ycal:recorderListRecent',
  // Re-run transcription + summary on an existing .m4a. Triggered from
  // the popover when the user has changed model / prompt and wants to
  // regenerate the meeting note without re-recording.
  RecorderReprocess: 'ycal:recorderReprocess',
  // Re-run ONLY the claude summarization step on an existing transcript.
  // Skips whisper entirely — for the case where the transcript is fine
  // but the user wants a new note (different prompt, updated glossary).
  RecorderResummarize: 'ycal:recorderResummarize',
  // Intent page "Re-summarize notes": a main-side batch (summary only,
  // behind foreground post-processing, cancellable, deduped).
  RecorderResummarizeBatch: 'ycal:recorderResummarizeBatch',
  RecorderResummarizeBatchCancel: 'ycal:recorderResummarizeBatchCancel',
  RecorderResummarizeBatchStatus: 'ycal:recorderResummarizeBatchStatus',
  RecorderResummarizeBatchChanged: 'ycal:recorderResummarizeBatchChanged',  // main → renderer push
  // Joining recordings of one meeting (src/main/recordingMerge.ts): what can
  // be joined with a recording, the merge itself (`dryRun` = preview), undo.
  RecordingsMergeCandidates: 'ycal:recordingsMergeCandidates',
  RecordingsMerge: 'ycal:recordingsMerge',
  RecordingsUnmerge: 'ycal:recordingsUnmerge',
  RecordingsAddToMerge: 'ycal:recordingsAddToMerge',
  // People directory — plaintext (email | name | title per line) the
  // recorder consults to add job titles to the summary prompt context.
  RecorderGetPeople: 'ycal:recorderGetPeople',
  RecorderSetPeople: 'ycal:recorderSetPeople',
  // Open a recording-related file (m4a / transcript / summary). Restricted
  // server-side to paths under ~/Recordings/yCal so the renderer can't
  // ask main to open arbitrary files.
  RecorderOpenFile: 'ycal:recorderOpenFile',
  RecorderRevealFolder: 'ycal:recorderRevealFolder',
  // Reveal a specific recording file in Finder (showItemInFolder), so the
  // Notes view can locate a meeting's m4a on disk.
  RecorderRevealFile: 'ycal:recorderRevealFile',
  // Active-Meet detection diagnostics. The renderer reads the current
  // signal (and subscribes to changes) so Settings → Recording can show
  // "live status" + dump visible processes for debugging.
  RecorderMeetSignal: 'ycal:recorderMeetSignal',
  RecorderMeetSignalChanged: 'ycal:recorderMeetSignalChanged',   // main → renderer push
  RecorderDiagnoseDetection: 'ycal:recorderDiagnoseDetection',
  // Notes from Google Meet recordings (src/main/meetImportRunner.ts).
  MeetImportStatus: 'ycal:meetImportStatus',
  MeetImportScanNow: 'ycal:meetImportScanNow',
  MeetImportReprocess: 'ycal:meetImportReprocess',   // re-download a Meet-recording note's source
  MeetImportStatusChanged: 'ycal:meetImportStatusChanged',   // main → renderer push
  // Per-event meeting archive on the event-owning account's Drive
  // appdata. Used by the popover + CLI to read transcripts/summaries
  // from any Mac signed in to that same Google account.
  MeetingArchiveFetch: 'ycal:meetingArchiveFetch',
  MeetingArchiveList: 'ycal:meetingArchiveList',
  // Glossary — user-curated 名詞表 that feeds into the three layers of
  // the transcription pipeline (Whisper --prompt, post-substitution,
  // Claude summary). Global glossary lives in cloudStore (cross-device);
  // per-event override travels with the meeting archive in Drive appdata.
  GlossaryGet: 'ycal:glossaryGet',
  GlossarySet: 'ycal:glossarySet',
  GlossaryImport: 'ycal:glossaryImport',
  GlossarySuggestAttendees: 'ycal:glossarySuggestAttendees',
  // Per-event glossary read/write (sidecar next to a recording).
  EventGlossaryGet: 'ycal:eventGlossaryGet',
  EventGlossarySet: 'ycal:eventGlossarySet',
  GlossaryChanged: 'ycal:glossaryChanged',   // main → renderer push
  // Read transcript file contents into the renderer (the in-app
  // TranscriptSheet displays it; opening in TextEdit stays available
  // via the existing RecorderOpenFile path).
  TranscriptRead: 'ycal:transcriptRead',
  // ── Meeting notes (the editorial review surface) ────────────────────
  // The Notes view reads structured meeting notes built in main from the
  // recording archive (transcript + summary + note.json + glossary +
  // meta). Corrections (status, inline edits, speaker renames, resolved
  // terms, highlights) live in a cloudStore overlay keyed by eventId.
  NotesList: 'ycal:notesList',          // lightweight rows for the master list
  NotesListLocal: 'ycal:notesListLocal', // local-only fast path (no Drive)
  NoteGet: 'ycal:noteGet',              // full structured note for one event
  NotesGetOverlay: 'ycal:notesGetOverlay',
  NotesSetOverlay: 'ycal:notesSetOverlay',
  NotesOverlayChanged: 'ycal:notesOverlayChanged',  // main → renderer push
  // 記住講者的聲音 (src/main/voiceprintStore.ts).
  VoiceprintList: 'ycal:voiceprintList',
  VoiceprintClear: 'ycal:voiceprintClear',
  VoiceprintDeletePerson: 'ycal:voiceprintDeletePerson',
  VoiceprintReject: 'ycal:voiceprintReject',   // 不是他
  // Permanently delete one meeting note: local recording files, the
  // meeting-cache, the Drive appdata copy, and the correction overlay.
  NotesDelete: 'ycal:notesDelete',
  // Intents (src/main/intentsStore.ts): read both files, run one command
  // (main validates + stamps), and the push when another Mac changed them.
  IntentsGet: 'ycal:intentsGet',
  IntentsCommand: 'ycal:intentsCommand',
  IntentsChanged: 'ycal:intentsChanged',   // main → renderer push
  // Intents tab (@shared/intentOps): Apply a draft as one batch, undo / redo,
  // and the history (recorded entries + the current files they walk back from).
  IntentsApplyGroup: 'ycal:intentsApplyGroup',
  IntentsUndo: 'ycal:intentsUndo',
  IntentsRedo: 'ycal:intentsRedo',
  IntentsHistory: 'ycal:intentsHistory',
  // Connectors (src/main/connectorService.ts): messages sent from an intent.
  ConnectorsGet: 'ycal:connectorsGet',
  ConnectorsChanged: 'ycal:connectorsChanged',   // main → renderer push
  ConnectorsTargets: 'ycal:connectorsTargets',
  ConnectorsSaveDraft: 'ycal:connectorsSaveDraft',
  ConnectorsDiscardDraft: 'ycal:connectorsDiscardDraft',
  ConnectorsSend: 'ycal:connectorsSend',
  ConnectorsCommand: 'ycal:connectorsCommand',
  ConnectorsFocus: 'ycal:connectorsFocus',
  ConnectorsConnect: 'ycal:connectorsConnect',
  ConnectorsDisconnect: 'ycal:connectorsDisconnect',
  // Notes split by intent (src/main/intentSplitRunner.ts).
  IntentSplitGet: 'ycal:intentSplitGet',
  IntentSplitChanged: 'ycal:intentSplitChanged',   // main → renderer push
  IntentSplitCommand: 'ycal:intentSplitCommand',
  IntentSplitRun: 'ycal:intentSplitRun',
} as const;

// Lightweight wire shape for the renderer / CLI to know which artifacts
// exist for an event without forcing it to download them first.
export interface MeetingArchiveSummary {
  eventId: string;
  accountId: string;
  title: string | null;
  startedAt: number | null;
  endsAt: number | null;
  // Whether each artifact kind is present on Drive right now.
  hasAudio: boolean;
  hasTranscript: boolean;
  hasSummary: boolean;
  // ISO of the most recent file in the trio (used for ordering).
  modifiedAt: string | null;
}

export type MeetingArtifactKind = 'audio' | 'transcript' | 'summary';

// ── Glossary ─────────────────────────────────────────────────────────
// User-curated correction dictionary. Three layers consume this when
// the recorder runs post-meet.sh:
//   1. Whisper `--prompt` — the canonical entries (capped to ~224
//      tokens) hint the decoder toward the user's regular vocabulary.
//      Names + jargon improve mid-stream when the model has been told
//      what to expect.
//   2. Post-whisper substitution — for each entry, `aliases[i] → canonical`
//      runs as a deterministic find/replace on the raw transcript text.
//      Catches the explicit "Brian 應該是 Bryan" pattern that whisper still
//      missed even with the prompt.
//   3. Claude summary prompt — the glossary block is appended to the
//      Claude system prompt so the note doesn't propagate raw errors
//      and uses canonical names in the markdown output.

export type GlossaryCategory = 'person' | 'company' | 'product' | 'term' | 'other';

export interface GlossaryEntry {
  id: string;                       // stable uuid; survives renames
  canonical: string;                // what it SHOULD say
  aliases: string[];                // what Whisper hears instead
  category: GlossaryCategory;
  caseSensitive?: boolean;          // default false
  addedAt: number;                  // epoch ms
  source: 'manual' | 'inline' | 'import' | 'attendee-seed';
}

export interface GlossaryFile {
  version: 1;
  entries: GlossaryEntry[];
  updatedAt: number;
}

// Per-event glossary override — additive to the global glossary for
// names that only matter for one meeting (客戶名, one-off terms). Lives
// next to the audio/transcript/summary in Drive appdata as the sidecar
// `meet__<eventIdSafe>.glossary.json`, AND mirrored locally next to the
// `.m4a` so re-process picks it up offline.
export interface EventGlossary {
  eventId: string;
  entries: GlossaryEntry[];
}

// Suggested attendee — derived from the last N days of calendar
// attendees. The Settings UI offers these as one-click adds. Once
// promoted the entry's `source` becomes 'attendee-seed'.
export interface AttendeeSuggestion {
  // displayName or email-local-part — what the UI shows.
  name: string;
  email: string;
  // How many meetings in the look-back window this attendee appeared on.
  count: number;
  // Last meeting the user saw them on, for sort + display.
  lastSeen: string;  // ISO date
}

// ── Meeting notes (Notes view) ─────────────────────────────────────────
// The structured, editorial form of a recorded meeting. Built in main
// (src/main/notesStore.ts) from the recording archive — `transcript.txt`
// (timed speaker segments), `summary.md` / `note.json` (the AI note), the
// glossary (terms to confirm), and `meta.json` (title + timing). The base
// note is read-only; user corrections live in a separate cloudStore
// overlay (`meeting-notes.json`) keyed by eventId and merged over the base
// in the renderer — so reprocessing the recording never clobbers edits.

export type NoteStatus = 'raw' | 'review' | 'corrected';

// One participant. `label` is the raw transcript token (Me / Other /
// SPK1…); `name` is the display name (diarization map, overlay rename, or
// a sensible default). `hue` drives the accent color (shared L/C in oklch,
// only hue varies — one editorial family).
export interface NoteSpeaker {
  id: string;
  label: string;
  name: string;
  initials: string;
  role: string | null;
  hue: number;
  // 記住講者的聲音: what the voice matched. `auto` already supplied `name`
  // (over Claude's guess); `candidate` is only a "可能是某某？" suggestion and
  // never fills the name. Absent with the setting off.
  voice?: NoteSpeakerVoice;
}

export interface NoteSpeakerVoice {
  status: 'auto' | 'candidate';
  name: string;
  personId: string;
  score: number;
  owner?: boolean;
}

export interface VoicePersonSummary {
  id: string;
  name: string;
  owner: boolean;
  vectors: number;
  negatives: number;
}

// One transcript line. `html` is pre-escaped text with our own markup
// only: low-confidence terms wrapped in <span class="nt-lc" data-term> and
// user highlights in <mark class="nt-hl">. `t` is the start offset (sec).
export interface NoteSegment {
  id: string;
  speakerId: string;
  t: number;
  html: string;
}

// A noun the pipeline (or glossary) flagged as possibly mis-heard.
// `suggestion` is the canonical spelling when the glossary knows it, else
// null (the user adds it manually).
export interface NoteTerm {
  id: string;
  heard: string;
  suggestion: string | null;
  type: string;
}

export interface NoteAction {
  id: string;
  text: string;
  owner: string | null;
  done: boolean;
  due?: string | null;   // as the note's table writes it ("1/18", "Q1", "明天")
}

// Lightweight row for the master list — no segments/transcript, so the
// list can render without reading every transcript file.
export interface MeetingNoteSummary {
  id: string;          // = eventId
  eventId: string;
  accountId: string | null;
  title: string;
  date: string;        // YYYY-MM-DD (local)
  startedAt: number | null;
  durationSec: number;
  status: NoteStatus;
  speakerInitials: string[];
  pendingTermCount: number;
  stale: boolean;
  hasAudio: boolean;
  hasTranscript: boolean;
  hasSummary: boolean;
  // Stable hue (0–360) derived from the eventId for the list/document
  // accent — meetings rarely carry a usable calendar color this far from
  // the loaded window, so we fingerprint the id instead.
  hue: number;
  // Newest modification (ms) of the note's artifacts — local transcript /
  // summary / note.json, or the Drive archive. The renderer refetches a
  // cached full note when this moves (another Mac reprocessed it).
  updatedAt?: number | null;
  // Intents: the summary's guesses (note.json `intents`, ≤ 3 ids in
  // claude's order, unvalidated — the renderer drops unknown / archived
  // ones) and the note's first summary point, for the inbox / intent page.
  // Absent when note.json is absent or carries none.
  intentGuesses?: string[];
  summaryHead?: string;
  // 'meet-recording' = made from the Google Meet recording attached to the
  // event (nobody recorded it with yCal) — @shared/meetImport. Absent for
  // every note yCal recorded itself.
  origin?: 'meet-recording';
  // A merged note: how many recordings of its event are not in it (recorded
  // after the merge, or left out). They are on this Mac only. Absent = none.
  outsideCount?: number;
  // This Mac's recording was set aside as silent, not transcribed (show it
  // with showsNoSound: another Mac's transcript may be there all the same).
  noSound?: import('./heardSound').NoSound;
  // A merged note whose recordings are on another Mac: only there can it be
  // unmerged.
  mergedOn?: { hostname: string };
  // No recording of it on this Mac: the row is the note on Drive, and deleting
  // it deletes that. `from` = the Mac that recorded it, when it says another;
  // `at` = Drive's time for it, so that a newer one is not deleted unseen.
  driveOnly?: { from?: string; at?: string };
}

/** Notes split by intent, as main has it. `running`: meetings waiting for their split. */
export type IntentSplitState = { enabled: false } | { enabled: true; file: import('./intents').LwwFile; running: string[] };

// The full structured note for one meeting (base, pre-overlay).
export interface MeetingNote extends MeetingNoteSummary {
  audioFile: string | null;     // local m4a path when this Mac has it
  summary: string[];
  decisions: string[];
  actions: NoteAction[];
  openQuestions: string[];
  followups: string[];
  speakers: NoteSpeaker[];
  segments: NoteSegment[];
  terms: NoteTerm[];
  transcribedAt: number | null;
  noteAt: number | null;
  modelVer: string | null;
  correctedBy: string | null;
  source: 'note-json' | 'parsed-markdown' | 'transcript-only';
  // summary.md as written, for the note's full text. Only when asked for
  // (NoteGet); absent = there is none, and the lists above are all there is.
  markdown?: string;
  // Asked for with it: the corrections the glossary knows (global and this
  // meeting's) for words in the lists above, to recognize the copies older
  // builds stored on a term fix; and the user's name as the recording has it.
  glossaryFixes?: Array<{ heard: string; correct: string }>;
  meName?: string;
  peaks: number[];              // 0..1 pseudo-waveform for the scrubber
  merged?: MergedPart[];        // a merged note: the recordings behind it, in time order
  // Loudspeaker lines the transcript was cleared of, per recording (@shared/playbackCheck). Absent = none.
  linesLeftOut?: import('./playbackCheck').RemovedLines[];
  outside?: OutsideTake[];      // …and the recordings of its event that are not in it
}

// A recording of a merged note's event that is not in the note.
export interface OutsideTake {
  key: string;                  // the take's file stem
  startedAt: number;
  endedAt: number;
  blocked: string | null;       // why it can't be added; null = it can
}

// One recording behind a merged note: its own note as the user left it.
export interface MergedPart {
  startedAt: number;
  endedAt: number;
  edited: string[];             // fields edited by hand before the merge
  summary: string[];
  decisions: string[];
  actions: Array<{ text: string; owner: string | null; done: boolean }>;
}

// One recording the Merge dialog can offer.
export interface MergeCandidate {
  key: string;                  // the take's file stem
  eventId: string;
  title: string;
  startedAt: number;
  endedAt: number;
  edited: string[];
  sameMeet: boolean;            // same room as the opened one: ticked to begin with
  blocked: string | null;       // why it can't be merged; null = it can
}

// What a merge keeps of one recording's hand edits.
export interface MergeKept { key: string; text: string }

export interface MergeRequest {
  keys: string[];
  // The calendar event the merged note belongs to; absent = the first recording's.
  into?: { eventId: string; title: string; accountId?: string };
  dryRun?: boolean;
}
export type MergeResult =
  | { ok: true; eventId: string; kept: MergeKept[]; terms: number; notes: string[] }
  | { ok: false; error: string };
// `edited` = refused only because the merged note was edited since the merge
// (overlay fields); asked again with force, unmerge keeps a copy of those edits.
// `notes` = unmerged, but the user should know this (Drive, a summary still missing).
// Adding a recording to a merged note. `frozen` = lists the user edited on the
// note: they stay as they are, so the new summary's version of them won't show
// (asked first: `ask` = nothing was done yet).
export type AddToMergeResult = { ok: true } | { ok: false; error: string; ask?: string[] };
export type UnmergeResult = { ok: true; notes?: string[] } | { ok: false; error: string; edited?: string[] };

// Per-note correction overlay. Mirrors the design's localStorage
// `noteEdits` — every field is optional and merged over the base note.
export interface NoteOverlay {
  status?: NoteStatus;
  title?: string;
  summary?: string[];
  decisions?: string[];
  actions?: NoteAction[];
  // To-do ticks by action text (@shared/noteActionDone) — a tick no longer
  // freezes the whole list, so a re-summary still updates it.
  actionDone?: Record<string, boolean>;
  speakerNames?: Record<string, string>;   // speakerId → renamed display name
  segSpeakers?: Record<string, string>;     // segId → reassigned speakerId
  segHtml?: Record<string, string>;         // segId → edited HTML (incl. highlights)
  resolvedTermIds?: string[];
  // Words the user corrected in this note, applied when it is shown
  // (@shared/noteMarkdown) — a fix no longer freezes the lists above. One
  // scalar field (whole list, LWW), like `actionDone`: older builds merge and
  // keep it as an unknown scalar, and ignore it on read.
  textFixes?: Array<{ heard: string; correct: string }>;
  // The user wrote the list of that name (set with every edit). Without it a
  // list equal to the summary's own is taken for the copy older builds stored
  // on a term fix (@shared/noteActions).
  summaryOwn?: boolean;
  decisionsOwn?: boolean;
  actionsOwn?: boolean;
  correctedBy?: string | null;
  noteAt?: number;                          // baseline note generation time
  transcriptTouchedAt?: number;             // last manual transcript/term edit
  // Free-text context the user supplies for the AI (who was in the room,
  // acronyms, what to focus on). Persisted here so it survives and is fed
  // into the summary prompt on every reprocess. Empty/absent = none.
  reprocessContext?: string;
  updatedAt?: number;
  // Merge clocks (ms), stamped by main only: one per scalar field, and one
  // per ENTRY of a map field ("segHtml.<segId>"). A clock with no value is
  // a deletion of that key. Absent = legacy clock 0. See
  // @shared/notesOverlayMerge.
  clocks?: Record<string, number>;
}

export interface NotesOverlayFile {
  version: 1;
  notes: Record<string, NoteOverlay>;       // eventId → overlay
  updatedAt: number;
  // Deleted notes: eventId → ms of the delete. Wipes keys stamped at or
  // before it, so a stale peer can't resurrect a deleted note.
  tombstones?: Record<string, number>;
}

// One change to one note's overlay, sent renderer → main (main stamps the
// clock). `key` addresses one entry of a map field (segHtml / speakerNames
// / segSpeakers); `remove` deletes the field or entry.
export interface NoteOverlayOp {
  field: keyof NoteOverlay;
  key?: string;
  value?: unknown;
  remove?: boolean;
}
