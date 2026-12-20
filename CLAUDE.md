# yCal — Claude working notes

Personal Electron app for the repo owner (a busy EM, not a primary code author). Reads Google Calendar, renders an editorial-styled month/week/day view, plus an LLM-friendly CLI. Optimize for: small reversible changes, clear release flow, never break the auth/encryption story.

User-facing docs live in `README.md`. This file is for fast onboarding when Claude is invoked into the repo.

## Stack at a glance

- **Electron 33** (main + preload + renderer separation enforced)
- **electron-vite + Vite 5 + React 18 + TypeScript**
- **googleapis** for Calendar v3 — read-only OAuth scopes
- **GitHub releases** for auto-update (custom, no electron-updater — see "Auto-update" below)
- **No tests, no lint config.** "Verified" means typecheck clean + build clean + smoke-tested manually. Don't introduce a test framework without asking.

## Layout

```
src/
├── main/         Electron main process (Node)
│   ├── index.ts          Entry point, window creation, IPC registration, --cli dispatch
│   ├── auth.ts           OAuth loopback flow (port 0, ephemeral)
│   ├── tokenStore.ts     safeStorage-backed accounts.json (Keychain on macOS)
│   ├── config.ts         Loads oauth-client.json from userData
│   ├── calendar.ts       Google Calendar API client + event shaping
│   ├── appleCalendar.ts  Canonical yCal event set → EventKit/iCloud mirror
│   ├── settings.ts       UI settings + weather URL + active task provider id (cloud-routed)
│   ├── device.ts         Per-device prefs (cloudStorage, sync/mirror/capture toggles, open-at-login — userData, never synced)
│   ├── loginItem.ts      "Open yCal at login": device.json pref → macOS login item (installed builds only)
│   ├── weather.ts        iCal-format weather feed parser + cache
│   ├── updater.ts        Custom GitHub-releases auto-updater (handles unsigned builds)
│   ├── cloudStore.ts     iCloud-Drive-or-local file router (JSON + text)
│   ├── rhythm.ts         Wake/sleep defaults (time-versioned) + per-day overrides
│   ├── tasksStore.ts     Local task overlay (schedule + done) backed by cloudStore
│   ├── taskProviders/    Pluggable task backends
│   │   ├── types.ts        TaskProvider interface
│   │   ├── labels.ts       Troika label parser (duration / energy / location)
│   │   ├── todoist.ts      Todoist /api/v1 client
│   │   ├── markdownDoc.ts  Markdown task parser + serializer + targeted edits
│   │   ├── markdown.ts     Markdown-file-backed provider (cloudStore-routed tasks.md)
│   │   └── index.ts        Registry — drop new providers here
│   ├── meetRecorder.ts    Meeting auto-record (ffmpeg + whisper.cpp + claude) + reprocess/resummarize
│   ├── meetDetector.ts    activeMeet signal: Meet tab (osascript) gated by browser mic use (micUsage.ts); a tab without the mic is reported as `roomTab`
│   ├── meetingArchive.ts  Per-event Drive appdata (audio/transcript/summary + note.json/glossary sidecars)
│   ├── recorderSetup.ts   One-click dep install + readiness probe (incl. commit-gated diarize venv)
│   ├── glossary.ts        Org terminology dictionary (feeds whisper prompt + substitution + claude)
│   ├── notesStore.ts      Builds a structured MeetingNote from the archive + meeting-notes.json overlay
│   ├── voiceprintStore.ts 記住講者的聲音: voiceprints.json + meeting-voices.json (per-key merge, learn / reject / clear)
│   ├── cli.ts            Argv-driven CLI (LLM-friendly, JSON/text/markdown)
│   ├── configKeys.ts     `ycal config` key registry: dotted keys → settings.json, types, defaults, secrets
│   └── cliServer.ts      Unix socket server bridging external clients to runCli
├── preload/      contextBridge → window.ycal; the only renderer↔main surface
├── renderer/     React UI; styled in src/renderer/src/styles.css (+ notes.css)
│   └── src/
│       ├── App.tsx              Main shell, wires all stores + panels
│       ├── store.ts             Calendar events + accounts + weather hook
│       ├── tasks.ts             Tasks store hook (provider-agnostic)
│       ├── notes.ts             Meeting-notes store hook (list + cloudStore overlay + lazy full notes)
│       ├── glossary.ts          Glossary store hook (global + per-event terminology dict)
│       ├── rhythm.ts            Pure helpers — resolveRhythm / formatRhythmTime
│       ├── dayLoad.ts           Pure helper — computeDayLoad (free / energy / intensity)
│       ├── dragController.tsx   Pointer + HTML5 hybrid drag controller
│       └── components/
│           ├── TimeView.tsx       Week/Day grid, task chips, rhythm lines, drops
│           ├── TasksPanel.tsx     Right rail + TaskCard + edge tab
│           ├── TaskSheet.tsx      Slide-in detail (description + comments)
│           ├── NotesView.tsx      Notes view — master list + editorial document (transcript review)
│           ├── TranscriptSheet.tsx  Inline transcript reader + selection→glossary correction
│           ├── EventPopover.tsx   Event detail popover (Meet link + attendees + recording row)
│           ├── PopoverAttendees.tsx  Sorted guest list for the popover
│           ├── DayLoad.tsx        DayLoadGauge / Readout / Summary (capacity bar)
│           └── SettingsModal.tsx  Tabs: General/Tasks/Day rhythm/Sync/Recording/…
└── shared/       Cross-process types and pure helpers
    ├── types.ts        IPC contract — change carefully
    ├── dedup.ts        Cross-calendar duplicate collapsing (used by both)
    └── voiceprint.ts   Voiceprint thresholds (the one place), per-key LWW merge, learn/reject ops
bin/ycal         Plain-Node CLI client (no Electron import — talks to socket)
```

## Architectural invariants — don't break these

1. **Renderer never sees Google or Todoist credentials or makes network calls.** All third-party API traffic happens in main. Renderer talks to main only via `IPC` channels declared in `@shared/types`. CSP in `index.html` blocks arbitrary network access.
2. **All credentials are encrypted at rest.** Google refresh tokens go through `tokenStore.ts`; the Todoist API key goes through `taskProviders/todoist.ts` (`todoist.key`). Both use `safeStorage` (macOS Keychain). Never write a plaintext token. `safeStorage` requires Electron runtime — that's why the CLI server lives inside the GUI process.
3. **OAuth scopes are read-only.** Adding write functionality requires dropping `.readonly` from `src/main/auth.ts` *and* re-consenting users. Don't broaden silently.
4. **`@shared/types.ts` is the IPC contract.** Adding/removing fields ripples through main, preload, renderer. CLI socket protocol is a separate contract; see below.
5. **`app.name` resolves to `"ycal"` (lowercase, from package.json `name`).** That's the userData dir name on disk: `~/Library/Application Support/ycal/`. The `productName` `"yCal"` only affects the .app bundle name. Don't call `app.setName('yCal')` — it would orphan existing users' tokens.
6. **Tasks is a pluggable provider, not a Todoist integration.** The renderer talks to `getActiveProvider()` via IPC (`tasksList`, `tasksClose`, `tasksAddComment`, …). Adding a new backend means dropping a file in `src/main/taskProviders/` that implements the `TaskProvider` interface and registering it in `taskProviders/index.ts`. The renderer is provider-agnostic.
7. **Task scheduling stays local-cloud — never round-trip to the upstream provider.** When a user drags a task onto a calendar slot, we record it in `tasks-schedule.json` (cloudStore-routed). We do NOT call Todoist's `update task due date`. Only completion (`closeTask`/`reopenTask`) and comments push upstream.
8. **`cloudStore.ts` is the only thing that knows about iCloud Drive.** Anything that wants iCloud-or-local routing should go through `readJson` / `writeJson` (or `readText` / `writeText`) and register its filename in `CLOUD_FILES` so the toggle in Settings → Sync moves it correctly. Today the routed files are `rhythm.json`, `tasks-schedule.json`, `settings.json`, `task-provider.json`, `tasks.md`, `glossary.json`, `people.md`, `meeting-notes.json` (the Notes correction overlay), the two voiceprint files `voiceprints.json` + `meeting-voices.json` (see "Voiceprints" below), and the two intents files `intents.json` + `event-intents.json` (see "Intents" below). Active task provider intentionally has its own file: an older build must not parse an unknown provider id (e.g. `things`) from settings and rewrite it to Todoist. **Synced directories** (`CLOUD_DIRS`, today `intent-ops/`) hold one file per device, `<deviceId>.json`, plus optional segments `<deviceId>.<n>.json` (id from `device.getDeviceId()`, kept in `device.json`, never synced): a device writes only its own files (`writeOwnDirFile`, `isOwnDirName` covers base + segments) and reads all (`listDirFiles`; readers union a device's segments); the toggle move, `migrateMissingToCloud`, a 1.5 s readdir poll (`pollCloudDirs`, own file skipped, 0-byte / `.icloud` ignored, `lastSeen` dedupe) and Drive sync (flat name `<dir>__<name>`, own file pushed, peers pulled via `ingestPeerDirFile`, which never truncates a longer local copy) all cover them. **Only a file's author writes it into iCloud**: in iCloud mode Drive-pulled peer files go to `<userData>/peer-cache/<dir>/` (listed alongside, so a name can appear twice — callers union content), and the toggle / startup migration copy only the own file into iCloud, never over a `.X.icloud` placeholder or a longer copy. An evicted file is present-not-readable everywhere (`readJsonStrict` → `corrupt`, `readOwnDirFileStrict` → `placeholder`, `dirPlaceholders`); `device.json` keeps a per-dir own-seq high-water mark (`dirSeqHigh`), through separate `onCloudDirChange` / `onCloudDirWrite` hooks. Read paths never mint the id and the directory exists only after the first write.
9. **The cross-device sync model is "iCloud-Drive routing for files; safeStorage credentials stay local."** All UI prefs + the day rhythm + the task schedule + the markdown task store follow the user across Macs through cloudStore. OAuth refresh tokens (`accounts.json`) and the Todoist API key (`todoist.key`) cannot — `safeStorage` keys are per-device. Each new Mac re-signs once. The `cloudStorage` pref ITSELF lives in `device.json` (userData, never synced) so we can read settings.json from the right location without circular bootstrapping. `cloudStore.migrateMissingToCloud()` runs at startup to handle the upgrade case where new files joined `CLOUD_FILES` after the user already toggled iCloud on.

   **Drive sync is the cross-platform layer** (added 2026-05-07 for iPhone parity). `src/main/driveSync.ts` mirrors every CLOUD_FILES entry through the user's Google Drive `appdata` folder, using the `https://www.googleapis.com/auth/drive.appdata` scope (added to `auth.ts` SCOPES). Layered ON TOP of cloudStore: files still live on disk per the cloudStorage pref; Drive sync shadows them via the same per-app project iOS uses. Per-device prefs (`driveSyncEnabled`, `driveSyncAccountId`) live in `device.json`. The orchestrator debounces local writes (1.5s) before pushing, polls every 5 minutes for remote pulls, and uses a per-filename `lastSeen` map to break the watcher → push → pull echo loop. Manual PUSH NOW / PULL NOW lives in Settings → Sync. Existing OAuth tokens predate the `drive.appdata` scope — users must remove + re-add a Google account once for sync to engage.
10. **Live-sync (no app restart needed) is the watcher's job.** `cloudStore.startCloudWatcher()` polls every CLOUD_FILES entry every 1.5s via `fs.watchFile` (poll-based, deliberate — `fs.watch`/FSEvents is unreliable for iCloud Drive's sync-down replacements). When a file's body differs from the per-filename `lastSeen` map (maintained on every read AND every write), the watcher pushes the relevant slice to the renderer over IPC: `SettingsChanged`, `RhythmChanged`, `TasksLocalChanged`, `TasksProviderDataChanged`. The renderer applies idempotently. Loop prevention: cloudStore's `writeJson`/`writeText` short-circuit when the new body equals `lastSeen`, so a renderer that auto-saves after applying a remote update produces no disk write — the round-trip ends at the dedupe gate. `tasksStore.setTasksLocal` ALSO dedupes ignoring `cacheAt` so the per-Mac 5-min Todoist poll doesn't churn the schedule file just to bump a timestamp.

11. **The task overlay is merged per-entry, NEVER overwritten wholesale.** `tasks-schedule.json` is synced by TWO last-write-wins channels at once (iCloud Drive + Drive appdata). A stale peer that rewrote the whole blob used to silently revert every schedule/done entry another device added since its snapshot — the "checked todos vanished, only Monday survived" data-loss bug. The fix lives entirely in `tasksStore.ts`: (a) every tracked key (`scheduled`/`doneOn`/`completed`) carries a logical clock and deletes leave a tombstone, so combining two versions is a per-key LWW-element-set union (`mergeOverlay`) — see also `clocks`/`tombstones` on `TasksLocalState`; (b) the renderer no longer writes whole maps — it sends `TaskOverlayOp`s via `tasksApplyOps` and MAIN is the sole stamper of clocks, so a stale full-map write can't revert a key it hadn't heard about; (c) main keeps an in-memory `authoritative` copy, and `ingestRemoteOverlay` (called from the iCloud watcher case AND the Drive `pullAll`) merges any incoming body against it and **writes the recovered union back to disk** so disk + peers converge instead of adopting the stale snapshot. `cache`/`cacheAt` are deliberately device-local — `mergeOverlay` always keeps the local side's cache so a peer's 5-min Todoist poll can't churn the file across the network. Legacy (pre-merge) entries are treated as clock 0: they survive against a peer that simply lacks the key, but lose to any timestamped change.
12. **Apple Calendar is a derived mirror; yCal stays canonical.** The EventKit
    bridge consumes the same active-account + visible-calendar set as the
    renderer, then applies shared `dedupEvents()` before writing. It may mutate
    only exact `yCal · #RRGGBB` calendars in the selected iCloud source and
    exact events carrying a `ycal-mirror://event/<sha256>` marker. A partial
    Google fetch aborts before the helper runs, so missing remote data can
    never become mass deletion. Apple-side edits are not authoritative.
    EventKit requires positive durations: zero/negative source intervals are
    mirrored as one minute (timed) or one day (all-day), never dropped.
    Google all-day ends are exclusive, but Calendar.app renders the date
    containing EventKit's end as part of the ribbon; the mirror moves only
    all-day end boundaries one second inward so Apple shows the same days.
    Google descriptions are HTML, but EventKit notes are plain text: mirror
    notes must pass through shared `htmlToPlainText()`, preserving block
    breaks and visible link destinations rather than exposing raw tags.
    Google `workingLocation` entries are intentionally excluded from the
    mirror; `outOfOffice` events remain included.
    Calendars whose persisted yCal role is `subscribed` are excluded before
    dedup; the same event can still survive through a normal-role source.
    Auto-sync is per-device (`device.json` source + enabled flag), runs on
    launch/focus/every five minutes, and uses the same complete-refresh safety
    gate as manual sync. It is polling, not Google webhook push.

## Common commands

```bash
npm run dev              # hot-reload dev (opens GUI window)
npm run build            # type-check + bundle to ./out  ← run this before commit
npm run typecheck        # tsc --noEmit on both projects (fast feedback loop)
npm run typecheck:node   # main/preload/shared only
npm run typecheck:web    # renderer only
npm run package          # build ./release/mac-arm64/yCal.app (no signing)
npm run dist             # build signed dmg + zip (needs codesign setup)

# Run the in-process CLI from a built tree:
./node_modules/.bin/electron . --cli accounts
./node_modules/.bin/electron . --cli today --format markdown

# The standalone Node client (talks to socket; no Electron flash):
./bin/ycal today
```

**The validation loop is `npm run typecheck && npm run build`.** No test runner, no linter — keep changes small enough to verify by reading and by running the result.

**The exceptions are the thirteen suites under `tests/` (plus one Electron e2e script), all frameworkless, and all covering the same failure mode: silent and wrong rather than loud and broken.**

- **`npm run test:watch`** — the change detection behind `ycal watch`, whose way of being wrong is reporting a cancellation that never happened. 19 golden-file cases in `tests/watch/`: each is a `.jsonl` of recorded snapshots plus the events they must produce, replayed through the real code by `ycal watch --replay`. Run after touching `src/shared/calendarWatch.ts`.
- **`npm run test:targets`** — which (account, calendar) pairs a query reads, whose way of being wrong is the watcher watching a wider set than the agenda shows, so somebody else's calendar churn arrives as your own. `tests/targets/check.mjs` calls the pure `resolveTargets` directly (esbuild supplies only the `@shared/*` alias). Run after touching `src/main/calendarTargets.ts` or the role predicates in `@shared/types`.
- **`npm run test:notes-overlay`** — the per-key merge of the Notes correction overlay (`@shared/notesOverlayMerge`), whose way of being wrong is an edit silently reverted by the other Mac's older copy. It covers concurrent edits to different fields or segments, field and note deletes against older and newer edits, tombstone pruning, clockless bodies from older builds, a peer clock running ahead, and the renderer's diff. Run after touching that file or `src/main/notesOverlayStore.ts`.
- **`npm run test:presence`** — whether an activeMeet auto-start goes ahead on this Mac, whose way of being wrong is either an empty duplicate recording on the Mac that only received a synced Meet tab (Arc), a forgotten tab that re-records forever, or — worse — skipping a real meeting. **The primary signal is the browser holding the mic**, not the tab: `native/mic-usage` (CoreAudio process objects, macOS 14+) → `src/main/micUsage.ts` → `browserCapturingMic` (`@shared/activeMeetPresence`, bundle-id allowlist of browsers; yCal's own ffmpeg has no bundle id). The detector reports a Meet only when a meeting tab exists AND a browser has the mic open (muting keeps it open, leaving releases it — verified on Arc 2026-10-22); `micInCall=false` on an `inMeet=false` stops the recording without the tab probe or calendar-window fallback (unless room mode takes it over — next suite), and overrun extends only while the mic stays open (ceiling `ACTIVE_MEET_MAX_SECS`, also ffmpeg's `-t`). `micInCall=true` passes the gate as reason `mic`. A stop in `LATCHING_STOP_REASONS` (cap, manual, toggle-off) latches activeMeet until the signal drops — the fix for the 2026-10-21 forgotten tab that re-recorded every two hours — and every stop starts the cooldown. The health monitor finalizes a recording whose ffmpeg has been dead for two heartbeats (non-latching, so a live call restarts). Everything below is the FALLBACK used when the mic probe answers null: `tests/presence/check.mjs` calls the pure `judgeActiveMeetPresence` (`@shared/activeMeetPresence`) with sampled `powerMonitor` values: locked or idle ≥ `ACTIVE_MEET_IDLE_THRESHOLD_SECS` skips, `unknown` starts, and a restart for a meeting this Mac recorded within `ACTIVE_MEET_RESUME_WINDOW_MS` (4 h) — same Meet room code or same `Meet - …` tab title, since the System Events pass often reports only that title (title source only: a PWA's `proc`/`bundle` "title" is the same for every meeting, so it is never a key) — starts whatever the presence: a listener is hands-off by the time a mid-meeting stop is retried. The resume lookup is in-memory only; nothing on that path may call Google, because it runs every detector tick on the Mac that should stay quiet. Source-level tripwires also check that `handleMeetSignal` calls the gate before `startRecording` with no calendar lookup ahead of it, that start/stop remember the meeting (the stop refreshing the start's title key too), and that the `inMeet=false` branch never forgets it (the memory is located through `rememberMeet`, not by name). Run after touching that file or the gate in `meetRecorder.ts#handleMeetSignal`.
- **`npm run test:room-mode`** — recording a meeting the browser never holds the mic for (a meeting room: Companion mode, or no Meet tab at all), whose way of being wrong is, in one direction, the office meeting that never records or dies ~100 s in when the green room lets go of the mic, and in the other a tab left open after the meeting — or one Arc synced onto the other Mac, or yesterday's stand-up tab — recording the room. **It records audio: when in doubt, room mode does not record on its own; it asks.** The rules are pure (`@shared/roomMode`), the recorder calls them at each decision, and the suite drives those same functions (every start case has its negative twin). The detector reports a Meet tab whose browser has the mic closed as `roomTab` on an `inMeet=false` signal: room codes open in Chrome / Arc, which are a window's selected tab, and which are the selected tab of the frontmost window of the frontmost app (`frontCodes`, null when that can't be determined); `tabProbe: 'unknown'` marks a probe that failed or timed out, and `leftCall` the one signal that ends a call. **Start** needs all of: the room's tab selected in a window here, that tab seen in front at least once since `ROOM_FRONT_EARLY_MS` before the event began (`roomFrontSeen`), this Mac in use (`'unknown'` does NOT start, unlike the mic-held gate), and a calendar event carrying that room code in progress. Nothing bypasses these — a room this Mac recorded before gets no shortcut. **Stop**: the tab gone from every window for `ROOM_TAB_GONE_DEBOUNCE_MS`, or the event's end, extended while the tab stays open up to `ROOM_OVERRUN_MAX_MS` past the event's REAL end (`initialEnds` keeps `originalEndsAt` there for a room session). **No loop, but no dead end either**: every stop records how the room's recording ended (`stopLeaves` → `roomModeEndedCodes`). A stop is DELIBERATE by default — it closes the room (`roomEndBlocks`) and the prompt for that event (`promptOpenFor`); that default is what keeps a call left by closing its tab from being followed by "record?". INCIDENTAL is an explicit list (`ROOM_INCIDENTAL_STOP_REASONS`: `system-suspend`, `room-tab-gone`, `room-probe-unknown-at-end`, `ffmpeg-exited`, `mic-released-early`) — a new stop reason must be added there on purpose to leave anything open. After an incidental stop the room starts again only when a fresh start passes every check, at most `ROOM_AUTO_START_MAX` automatic starts per event (`takeRoomAutoStart`). `mic-released-early` is the mic released inside the handover window when only "tab selected" or "Mac in use" was missing (`judgeMicReleased` → `stop-early`). A call left with its tab open closes only rooms known to be that call's (`roomsClosedByLeaving`: the recording it ended, or a recent mic recording on record), never "whatever tab is selected". At an event's end an inconclusive tab probe is retried by `tick()` (`judgeRoomOverrun` → `retry`) and the signal path leaves it alone meanwhile (`unknownProbeLeftToTick`); the targeted probe counts a browser that isn't installed as "no tab" (`targetedProbeVerdict`). The prompt's Start is refused while an earlier take of the same event is still in the pipeline (`mayStartFromPrompt`). **Next room**: a room session past its event's end, behind another room's selected tab for `ROOM_HANDOVER_DEBOUNCE_MS`, with an event for that room running or starting within `ROOM_NEXT_EVENT_LEAD_MS`, and that tab seen in front, hands over to it at once — no cooldown, idle allowed, locked not, the old recording's stop awaited for a bounded time (`judgeRoomHandOver` + `findRoomHandOverEvent`); never before its own event has ended, never while its own tab is still selected anywhere. The detector runs one tick at a time (`createSingleFlight`). The table is forgotten only after the tab probe has CONFIRMED no Meet tab for the whole debounce (`trackTabAbsence`; a failed probe restarts the count) or after `ROOM_BLOCK_TTL_MS`, and it lives on disk — `recorder-state.json` in userData, with the prompted and manually-stopped event ids (`recorderMemory.ts`) — so a relaunch forgets none of it. **Handover**: a mic-held recording whose mic is released within `ROOM_HANDOVER_MAX_MS` of its start becomes a room session only if the tab is selected, the Mac in use and its event running (`judgeMicReleased`); it is looked at again `ROOM_HANDOVER_CHECK_MS` later (`judgeHandoverCheckpoint`) and stopped if the tab is no longer selected or the Mac is locked — never for input idleness alone, which is the normal state of a laptop in a meeting room (only a START needs the Mac actively in use). Anything else is somebody leaving the call and stops as before. A room (or prompt-started) session follows the mic only once the browser has held it in the session's own room for `ROOM_PROMOTE_DEBOUNCE_MS` (`judgeRoomPromotion`), and goes back to its own rules when the mic is released. **Never silent**: each automatic move into room mode shows a notification with a Stop button (`notifyRoomMode`). **Prompt**: in activeMeet mode `tick()` asks once (`askToStart`, never a silent start) about a not-declined event with other attendees that is a few minutes in with nothing recording, on the Mac in use — the only start a meeting without a Meet tab can get, and the fallback for every refusal above. `RecordingStatus.room` (`'tab'` / `'prompt'`) marks these sessions. Every "Meet seen, not recording" reason is logged once per Meet session (`logMeetSkip`). Run after touching that file, the `roomTab` probe in `meetDetector.ts`, or `handleMeetSignal` / `considerRoomModeStart` / `promptForRoomMeetings` in `meetRecorder.ts`.
- **`npm run test:back-to-back`** — one recording making way for the next (`@shared/backToBack`, pure), whose way of being wrong is meeting B starting 10-17 minutes late or being recorded into meeting A's file, and in the other direction two whispers at once, a post-process writing `done` onto a live capture, or a recording cut in half because the next meeting's tab was opened early. The suite drives the functions the recorder calls at each decision. **Only a live capture blocks a new recording** (`blocksNewRecording`); the previous meeting's whisper / summary / upload run beside it. What keeps that safe: the SCRIPT part of every post-process — a stopped recording, Reprocess, Re-summarize, backfill — runs on one serial queue (`postProcessQueue`), while the Drive upload runs outside it so a hung upload holds nothing up; a recording waiting for its turn leaves `<base>.post-pending.json`, and `resumePendingPostProcess` picks up at launch what a quit left behind; after the awaited calendar lookup every start re-checks through `mayStartAfterPick` (nothing capturing, and no take of the same event capturing or still in the pipeline — the status row is keyed by event id); and one flag, `recordingStartInFlight`, covers mic-held starts, room-mode starts and hand-overs alike. **A room change splits a recording** (`evaluateMeetSwitch` → `judgeMeetSwitch`): mic held, the signal's room code is none of the recording's (`sessionRoomCodes`: its event's, and the ones seen for it), that room is open, the recording's own room is not the selected tab of any window, activeMeet is not latched and the new room has no failed start, and this has lasted `MEET_SWITCH_DEBOUNCE_MS`. The detector resolves the room behind a window-title signal (`roomCode`, via `pickSelectedRoomCode`), or the split could never happen while the new meeting is frontmost. A recording that STARTED from a title-only signal adopts the first room code seen while the mic has been held without a break (`judgeCodeAdoption`, `micHeldSince`) instead of splitting on it. A hand-over (`handOverRecording`) waits only for the old recording's stop script, at most `HAND_OVER_STOP_TIMEOUT_MS`, so its audio tap is gone; the silence gates then run without blocking and the next recording starts with no cooldown, attributed to the event carrying the new room (`pickEventForRoom`) or to an ad-hoc Meet, never to "the nearest event". It never splits back to a room it left (`MEET_SWITCH_BACK_TTL_MS`), never on a signal with no room, and never a manual recording. **The scheduled end asks the same question through the same guard** (`judgeMicOverrun`): an open mic extends unless `evaluateMeetSwitch` says split — a room code alone ends nothing. Run after touching that file, the blocking loop or the overrun branch in `meetRecorder.ts`, `stopRecording`, or `postProcess`.

- **`npm run test:continuous`** — one auto-detected Meet staying ONE recording (`@shared/continuousRecording`, pure; `src/main/recordingMerge.ts`, Electron-free), whose way of being wrong is a two-hour call split into three recordings, three transcripts and three notes. **A Meet the detector follows is never stopped by its schedule** (`overrunPath`): past `endsAt` an activeMeet recording extends by `OVERRUN_EXTEND_MS` while the mic is held (`mic`, no room code needed any more — an off-calendar Meet has none), the room's tab is open (`tab-probe`) or the detector still reports a Meet (`signal`), up to `ACTIVE_MEET_MAX_SECS` from the start (also ffmpeg's `-t`; the old 60-min tab-probe overrun cap is gone); with the signal lost, `tick()` leaves the stop to the signal handler. Calendar trigger and prompt sessions still end at the event's end; room sessions keep `judgeRoomOverrun`. **What ends a forgotten tab now is silence**: once a minute the health monitor reads the last 60 s of the growing fMP4 per channel (`-sseof -60`, volumedetect on L = mic and R = system, the silenceGateDb measurement, ~0.1 s) and logs `levels(<id>) micDb=… sysDb=… silentMin=…`; both channels under `recorderContinuous.silenceDb` (−45) for `silenceMinutes` (10) → `silence-timeout` (activeMeet trigger only; under the calendar trigger levels are only logged), the tail is cut to the speech + 30 s by stream copy before the silence gates (`silentTailCut`), and an unmeasurable minute neither counts nor resets. Manual recordings are never measured. `silence-timeout` LATCHES: nothing can hear the room after the stop without re-opening the mic and the tap (reasoning in `recordingMerge.ts`). **A lost signal waits out a grace** (`judgeSignalLoss`, `graceMinutes`, 2): the `inMeet-false-no-calendar-window` and `inMeet-false-targetedProbe-confirmed-gone` stops of a mic-following session (not room sessions; not `inMeet-false-mic-released`, which stays immediate) first log `grace(<id>) enter` with the signal fields, a signal back inside it logs `recovered` and the same file continues (no stop, no cooldown), and past it `expired` and the old stop. **What still splits is merged** after a fresh transcription (`autoMergeAfter`): same room code else same title, same local day, gaps ≤ `mergeGapMinutes` (20; 0 = off) → the earliest segment's `transcript.txt` becomes the merged one (stamps offset by segment start, `[gap HH:MM–HH:MM]` lines, which `notesStore` skips; its own kept as `.segment-transcript.txt`, which every re-merge reads), `merge.json` / `merged-into.json` record it, and one summary-only run re-summarizes it. Any segment whose Notes overlay holds a hand edit (`overlayHasEdits`: title / summary / decisions / actions / speakers / segments / terms / transcript touch — not status, ticks or context) refuses with one `merge(…) not merged` line. `ycal recordings merge <id...> [--dry-run] [--force]` does the same for chosen segments; `--into <calendarEventId> [--title …]` gives the merged note to that calendar event instead (a new `<stamp>__<title>__<calendarEventId>` record whose audio is a hard link to the first segment's, `merge.json` `into: true`), and marks every segment `merged-into` with `hidden: true` — `notesStore` drops them from the Notes list, local and Drive rows alike; `ycal recordings unmerge <primary-id>` restores (Drive uploads of the merged note are not deleted). Titles match normalized (case, spaces / hyphens / underscores — `normalizeMeetTitle`), and `titleFromAudioFile` (meetRecorder + summaryRetrySweep) reads `context.json` first and keeps a room-code filename title's hyphens (`titleFromSafeName`) — it used to turn `tcb-hwaf-dzn` into `tcb hwaf dzn`. Every stop writes `<base>.segment.json` (start, end, room code, reason, manual). Synthetic events whose title is a bare room code take it as their code (`bareMeetCode`). The audio half builds a stereo recording with ffmpeg (tone, then near-silence) and measures it minute by minute. Run after touching that file, `recordingMerge.ts`, the overrun branch of `tick()`, the `inMeet=false` branch of `handleMeetSignal`, the health monitor or `stopRecording`.
- **`npm run test:speakers`** — who said what in a transcript (`tools/recording/post-meet.sh` + `diarize.py`), whose way of being wrong is a transcript that always comes out, just with the wrong names on it — or, worse, with something the user said missing. `tests/speakers/check.mjs` runs the REAL post-meet.sh end to end on synthetic stereo recordings it builds itself (PCM synthesised in the test, encoded by ffmpeg — needs `ffmpeg` + `python3` on PATH, takes a couple of minutes) with whisper-cli, claude and the diarization model stubbed; diarize.py's splicing is real, fed canned turns through `--turns`. The speaker logic is one python program embedded in post-meet.sh as a heredoc (`SPEAKERS_PY`), not a sibling file, because `ensureHelpersInstalled` copies a fixed list of scripts into `~/.ycal`. **The rule: text is removed only where nothing was said; an audio heuristic that could be wrong about real speech MARKS the line, it does not drop it.** What it decides: **room mode** when the busiest 5 s of the system channel holds under 2 s of audio (chimes, not speech — never a total or a share of the recording) — mic lines become `Other`/`SPKn` and diarization runs on the mic, never `Me`; an auto room guess is corrected back to remote at merge time when whisper leaves ≥ 3 segments with ≥ 3 distinct texts on the system channel (`modeSource: "auto-corrected"`; distinct because on real room recordings whisper writes the same stock phrase around every chime), and `YCAL_SPEAKER_MODE=room|remote` overrides the guess and is never corrected (script hook only, no UI). A channel is kept from whisper only when it is digital silence throughout (no frame above −70 dBFS). A whisper segment is dropped only with under 0.1 s above −70 dBFS within ±5 s of it (absolute — never relative to the noise floor, or speech in hiss is dropped); 5+ identical lines collapse only when back to back (≤ 2 s apart), never on the room's mic. The pre-existing text-similarity bleed drop is unchanged and runs first; a mic segment the AUDIO judges to be loudspeaker playback (system channel under ≥ 85 % of it, level tracks correlate ≥ 0.40, ≤ 15 % of it more than 6 dB louder than playback) is kept and labelled **`Me?`**, with a note in the summary prompt — dropped only under `YCAL_BLEED_DROP=1` — and not judged at all when the learned gain is above −6 dB (that is the far end echoing the user, not playback). `YCAL_SPEAKER_AUDIO=0` must stay byte-identical to the pre-change script (the suite diffs against it from git), and an exception in the audio path re-runs the merge that way. Every decision goes to `<audio>.speakers.log`; the outcome, including `diarization: "ok" | "disabled" | "skipped:<reason>"`, to `<audio>.speakers.json`, written at processing time and copied verbatim into `meta.json` by `meetingArchive.ts#uploadMeetingArtifacts` — never inferred from current settings at upload, or a re-upload rewrites history. `meetRecorder.ts` passes `YCAL_DIARIZE_REQUESTED=1` whenever the toggle is on so the script can record `skipped:venv-not-ready`. The thresholds were calibrated on a handful of real recordings and are NOT proven across rooms and microphones. Run after touching either script, `@shared/diarizationStatus`, or the meta write.
- **`npm run test:recorder`** — which microphone a recording opens and, in the opt-in feeder layout, whether it survives that microphone going away; its way of being wrong is a meeting recorded from the wrong device, cut short, or with its two channels slid seconds apart. `tests/recorder/check.mjs` sources `tools/recording/record-meet.sh` (`YCAL_RECORD_MEET_LIB=1`) to drive its pickers with canned `ffmpeg -list_devices` and `system_profiler` output, then runs real `start`/`stop` in a throwaway HOME with every device replaced by a stand-in (a wrapper `ffmpeg` on PATH, a fake tap that back-fills by wall clock like the real `writerLoop`). It first pins the DEFAULT layout to the exact pre-feeder mux command plus `-flush_packets 1`, then switches `YCAL_MIC_FEEDER=1` on, kills and freezes the feeder, removes the device for a minute, and measures the L/R offset each time by correlating envelopes (drift must stay ≤ 100 ms). It opens no microphone; the second half needs ffmpeg and takes about three minutes. Run after touching `record-meet.sh`.
- **`npm run test:summary-retry`** — when a failed summary is run again, whose way of being wrong is a note that keeps its transcript and never gets a summary. Covers the schedule in `@shared/summaryRetry`; runs the real `post-meet.sh` in summary-only mode against a stub `claude` to check the failure reason lands in `summary.log` and that none of claude's output reaches stderr; runs the sweep (`src/main/summaryRetrySweep.ts`, Electron-free) against a real directory of markers, including that an automatic retry never changes the skip list; and holds source tripwires on `postProcess` / `noteSummaryFailure` / `retryPendingSummaries`. Run after touching any of those or the summary step of `post-meet.sh`.
- **`npm run test:voiceprint`** — 記住講者的聲音, whose way of being wrong is a stranger silently given a colleague's name (and the summary written around it), a cleared or rejected voiceprint coming back from the other Mac's older copy, or — with the setting off — any difference at all from before. Layers: the pure merge + learning rules (`@shared/voiceprint`), the python matcher fed a snapshot built by the TS side, the main store (`src/main/voiceprintStore.ts`) in a throwaway userData with `electron` stubbed, and the real `post-meet.sh` + `diarize.py` on synthetic audio with a spectral stand-in embedder (`YCAL_VOICEPRINT_FAKE_EMBED=1`) — plus, setting off, a byte-for-byte comparison of transcript, speakers.json, summary, prompt and file list against the pre-feature scripts from git (needs full history). Optional real-model checks with `VOICEPRINT_TEST_VENV_PY` + `VOICEPRINT_TEST_WEIGHTS`. Run after touching any of those files, `recorderPrompt.ts`, or the voiceprint branches of `meetRecorder.ts` / `driveSync.ts` / `index.ts`.
- **`npm run test:intents`** — the intents data layer (`@shared/intents`, `@shared/intentOps`, `src/main/intentsStore.ts`), whose way of being wrong is a filing, rename or archive silently reverted by the other Mac's older copy, the history deciding (or blocking) what the current state is, or a recurring meeting filed in one place and not the others. Covers tree ops (no depth limit), archive, assignment + series rule (first confirmation only; per-instance override wins), inbox selection + series grouping, the per-entry clock merge, note.json guess parsing (`check.mjs`); the pure history layer — Apply translation, merge alias, walk-back, undo stacks, conditional revert, toast text (`history.mjs`); the store against a stubbed cloudStore: the INVARIANT that a deleted / corrupt / placeholder / wild-clock history leaves state byte-identical and every write command succeeding exactly as on a control Mac, one entry per command, undo keeping a field edited since, backup once (`store-history.mjs`); a mixed fleet and write-path parity against the ACTUAL 0.8.58 store extracted with `git show 05eb86f:…` (`compat-0858.mjs`, needs full history); the PR #18 reviewer scenarios R1–R7 (`review-r1-r7.mjs`); the 0.8.58 store rules (`store.mjs`); `ycal intents` output + alias (`cli-report.mjs`); fork carry (`fork-carry.mjs`); synced-directory sync for `intent-ops/` with the real cloudStore / device / driveSync in a scratch HOME + userData (`oplog-sync.mjs`, `review-cloud.mjs`); the real post-meet.sh prompt (`prompt.mjs`); goal / description — prompt assembly, 0.8.60-identical prompt when empty, write + read validation, main's per-recording wiring (`prompt-context.mjs`), per-field merge, store (no history entry, Apply's undo / redo untouched), Re-summarize plan (`goal-description.mjs`), the Re-summarize batch (`resummarize-batch.mjs`), summary-only end to end through the real meetRecorder + post-meet.sh in a temp HOME (`summary-only.mjs`), to-do ticks + legacy unfreeze (`action-done.mjs`), mixed fleet against the actual 0.8.58 / 0.8.59 / 0.8.60 stores (`compat-goal-0858-0860.mjs`, needs full history); the side panel by behaviour (`side-panel.mjs`; plus `npm run test:intents-ui` = `panel-ui.mjs`, the real renderer in the browser harness under headless Chrome — focus back on the map after a changed-value save, also with `?latency=` simulating the IPC round trip, and read-only history via the map's onPast; needs Chrome + puppeteer-core like the e2e, so it is not part of `test:intents`); renderer tripwires (`ui-tripwires.mjs`); the demo-mode gate (`demo-gate.mjs`). Run after touching any of those files.
- **`tests/e2e/intents-electron.cjs`** (not an npm script — needs a display, a built tree and `puppeteer-core`, which is not a dependency: `npm i --no-save puppeteer-core` or `PUPPETEER_MODULE=/abs/path`) — the intents feature in the REAL Electron app, whose way of being wrong is a gesture that looks right on the canvas but writes something else (or several steps). It launches through `tests/e2e/launch.cjs`, which enforces the isolated-run rules below (scratch HOME + `--user-data-dir`, demo data, dummy `YCAL_CONFIG`, storage forced local, port 9355, socket path < 104 bytes, root under /tmp) and aborts unless the app reports its storage dir inside scratch and `lsof` of its own PID shows nothing under the real userData or iCloud; it only ever kills the PID it spawned. Checks: continuous-mouse drags (rebase, reorder, merge with dwell + confirm, fork via handle) stage four draft rows and Apply writes intents.json (merged source archived, name kept) plus exactly one `group` entry in `intent-ops/<deviceId>.json`; ⌘Z / ⇧⌘Z on an empty draft; fork carry round trip; ⌘Z after a later edit keeps it and says so in the toast; a Settings → Intents rename = one entry; history scrub read-only + N; `ycal intents --format json` over the isolated socket counts the merged source's meeting under the target; month/week/day/notes and s/d/f/t; then a second launch seeded with the first run's 0.8.58-format backups checks the upgrade (both backups once, files untouched, no history written). `YCAL_E2E_ROOT=/private/tmp/ycal-e2e YCAL_E2E_SHOTS=/private/tmp/ycal-e2e-shots node tests/e2e/intents-electron.cjs` (also uses `<root>-up`); screenshots `e2e-*.png`. Run after touching the intents canvas, draft, history or store.
- **`npm run test:launch`** — whether yCal is running when needed and whether asking it a question may start it: the open-at-login rules (`@shared/loginItem` — register once, `/Applications` only), tripwires that only the GUI launch path touches login items and that the pref stays in `device.json`, and `bin/ycal --no-launch` run for real with the app path and `open` replaced by stand-ins (`YCAL_APP_PATH`, `YCAL_OPEN_BIN`) so no case can start the installed app. Run after touching `bin/ycal`'s launch path or `src/main/loginItem.ts`.

## Voiceprints (記住講者的聲音)

Opt-in (`recorderVoiceprint.enabled`, default **off**; needs diarization). Off means byte-identical behaviour: `meetRecorder` never sets `YCAL_VOICEPRINT`, `diarize.py` never imports `voiceprint.py`, no voiceprint file is written, and Notes shows nothing new.

- **Compute** (`tools/recording/voiceprint.py`, called by `diarize.py --voices-out`): CAM++ Chinese (`funasr/campplus`, revision + sha256 pinned; network vendored from 3D-Speaker as `campplus_dtdnn.py` / `campplus_layers.py`, Apache-2.0, `LICENSE.3D-Speaker.txt`), on the diarize venv's torch with an in-house Kaldi fbank (no torchaudio). A vector per `[SPKn]` with ≥ 8 s of non-overlapping speech; in a remote meeting also `[Me]` from the mic — only lines labelled exactly `Me`, minus any moment the system channel speaks at the aligned time or `merge.bleed.lagMs` later. Writes `<base>.voices.json`; any failure leaves the transcript untouched.
- **Match** happens in python, against a library snapshot main writes (`YCAL_VOICE_LIBRARY`). **The thresholds live only in `@shared/voiceprint.ts`** and travel inside the snapshot: auto ≥ 0.65 and lead ≥ 0.20; candidate 0.50–0.65; one name per meeting; a person is skipped for a voice closer to one the user rejected for them than to their own print. In a remote meeting the owner is never matched to an `[SPKn]`; in room mode the owner print (accumulated from online meetings' `[Me]`) labels the user.
- **Prompt**: only `auto` names go to claude, as FIXED, through the `__VOICES__` line in both templates (`post-meet.sh` heredoc and `recorderPrompt.ts`; removed when empty, appended to the context for custom templates without it).
- **Store** (`src/main/voiceprintStore.ts`): `voiceprints.json` (people, ≤ 30 vectors each with source meeting, negatives) and `meeting-voices.json` (per meeting, per speaker vector + seconds + match, 30 days, pruned) — both in `CLOUD_FILES`, both merged per key with clocks and an authoritative copy in main (same pattern as invariant #11). Clear-all and person deletes are NOT timestamp tombstones: every entry carries the file epoch and group generation it was written under, and a clear / delete kills those generations (grow-only sets, never GC'd; first generation is a fixed id shared by all Macs) — so a peer with a fast clock or unsynced offline writes cannot resurrect anything this Mac had seen. Generation ids are random per Mac: a clear / forget removes what the clearing Mac knew at that moment, so a fresh Mac never loses its learning to an old clear — and, accepted, data written under a generation the clearing Mac never saw (e.g. concurrent clears during a network partition, then a re-clear) survives. Only per-key deletes in meeting-voices.json are compacted after 60 days. With the setting off, a Mac with no voiceprint file neither stores nor relays a remote copy, and clear / forget create no file. The sidecar is ingested and deleted after each run, so the synced store is the only copy "clear" has to reach.
- **Learning** happens only in the `NotesSetOverlay` handler for `speakerNames` ops that actually change the name (the user's rename or 是他; Rename with the shown name submits nothing; default labels like "Speaker 2" are never learned; removing or replacing a manual name unlearns that meeting+speaker's vector from the previous person); Claude's `speakerMap` is never learned. Names: manual > voice auto > Claude. 不是他 (`VoiceprintReject`) records a negative and unlearns the vector.
- **CLI**: `ycal voiceprint list | status | clear --yes | forget <name> | backfill [--dry-run]`. Backfill is manual, re-diarizes recent diarized local recordings to get vectors, and never re-summarises.

## CLI architecture (the recently-added bit)

Two execution modes share `runCli()` from `src/main/cli.ts`:

| Mode | Trigger | When to use | Cost |
| --- | --- | --- | --- |
| **Socket** (default) | `bin/ycal <args>` (plain Node) | Every interactive call. GUI auto-launches if not running. | ~50ms + Google API time. No dock flash. |
| **In-process** | `yCal --cli <args>` (Electron) | CI / headless / fallback | Bounces Electron, dock icon flashes briefly. |

**The socket client launches the GUI as a side effect unless told not to.** `--no-launch` (or `YCAL_NO_LAUNCH=1`) makes an unreachable socket an immediate exit 3 with a message, for callers that poll (agents, cron, status lines). The flag is the client's own: `bin/ycal` strips the exact token before the request, so the app never sees it. Keeping the app running is the other half — "Open yCal at login" (`src/main/loginItem.ts`). macOS owns the login item and the user can remove it in System Settings, so yCal registers itself **at most once**: when `device.json` has no `openAtLogin` yet it stores `true` and registers; after that launch never touches the login item, and only the Settings switch does. The switch shows what macOS reports, not the stored value. Only the copy under `/Applications` does any of this — not dev, not `--cli` mode, not a build run from `release/` or a dmg (it would register that path). `openAsHidden` does nothing on macOS 13+; a login-item launch shows the window with `showInactive()` instead (`wasOpenedAtLogin`).

**Wire protocol on the socket** (`<userData>/cli.sock`, mode 0600):
- Client → server: `{"args": ["today", "--format", "markdown"]}` then half-close write side
- Server → client: `{"stdout": "...", "stderr": "...", "code": 0}`
- `update` / `upgrade`, `watch` and `recorder setup` opt into streaming with
  `"stream": true`. The server then writes newline-delimited frames —
  `progress` (updater status), `out` (a stdout line, `watch`), `err` (a stderr
  line, `recorder setup`'s log) — and finishes with one
  `{"type":"result","stdout":...,"stderr":...,"code":...}` frame. The
  launcher keeps progress on stderr so stdout remains pipe-safe. Both
  directions are backward-compatible: clients ignore frame types they don't
  know, old clients still get the original single response, and new clients
  accept that legacy response.
- Which commands stream, and their read budgets, are decided **client-side**
  in `bin/ycal` (30 s default; `update` 10 min; `recorder setup` 60 min;
  `watch` none). So a new long-running command needs a `bin/ycal` change —
  and `bin/ycal` is not in the dmg (see "Auto-update"). An old client running
  `recorder setup` times out at 30 s while the setup carries on inside the
  app; re-running follows the in-flight run (`getRecorderSetupInFlight`).

**Two non-obvious gotchas live here:**

1. **`net.createServer({ allowHalfOpen: true }, ...)` is required.** Default is `false`, which auto-FINs the server's writable side as soon as the client half-closes — racing the async `runCli` and dropping responses on the floor. Symptom: client connects, gets `end` and `close` with zero `data` events.
2. **Connect and read timeouts must be split.** A unified 2s budget worked for `--version` (instant) but cut off `today`/`events` mid-Google-API-call. Current split: 1s connect, 30s read.

`runCli(argv, out, err)` writes to injected `Writable` streams — don't go back to `process.stdout.write`. The same function serves stdio (in-process mode) and `StringSink` buffers (socket mode), and the server can serve concurrent connections safely.

**`ycal config` writes must be broadcast.** It writes through the GUI's own
setters (`setUiSettings` / `setWeatherUrl`), then pushes `SettingsChanged`
itself (`broadcastSettingsChange` in `cli.ts`). The push is not optional:
the write updates cloudStore's `lastSeen`, so the file watcher never reports
it, and the renderer's save effect sends *every* slice on its next change —
without the push, the GUI would silently revert the CLI's edit. The keys are
a closed registry in `configKeys.ts` (unknown key = error, never a new field);
secrets (`secret: true`, or a name matching token/key/password) are only ever
reported as set + length. `recorder status` / `recorder setup` call the
Settings → Recording probe and runners directly; the runners return
`{ ok, error }` and fan progress out to both the window and
`onRecorderSetupProgress` listeners.

**CLI mirrors GUI filtering by default.** `src/main/cli.ts` reads `settings.json` UI prefs (`accountsActive`, `calVisible`, `calRoles`) and applies them like the renderer's agenda would: only active accounts × visible calendars × `normal` or `teamOoo` role calendars. Opt-in flags widen the set: `--include-read-only` (subscribed), `--include-holidays`, `--all-calendars` (full bypass). `--calendar <id>` always wins. Calendar-set filtering is account-scoped (pair-based) so a shared calendar visible on account A but hidden on account B fetches only the A copy.

## Caching layers in main

Two TTL'd caches live in `src/main/calendar.ts`:

- `CALENDAR_CACHE_TTL_MS` (5 min) — `listAllCalendars()` result. Calendar lists rarely change; this kills the dominant per-call cost when the user has multiple accounts. Per-account fetch is parallelised.
- `EVENTS_CACHE_TTL_MS` (30 s) — `listEvents()` keyed by `(timeMin|timeMax|sorted account|cal pairs)`. Lets back-to-back CLI calls and same-window UI re-renders skip Google.

Both expose `invalidateCalendarCache()` / `invalidateEventsCache()` and are busted on AddAccount / RemoveAccount. `ListEventsRequest.force` lets the renderer's auto-refresh skip the events cache while still re-warming it.

## Renderer auto-refresh

`useStore.refreshEvents()` re-fetches the held range with `force: true` (busts both renderer-side `fetchedRangeRef` and main-side events cache). `App.tsx` wires three triggers, all gated by a 30 s timestamp throttle:

- `window` `focus` — switch back to yCal after editing in Google Calendar.
- `document` `visibilitychange` (visible) — covers macOS Spaces / minimised window cases that don't always fire `focus`.
- 5-minute `setInterval` — slow poll for users who leave yCal in the foreground all day.

An `inFlightRef` guard inside `useStore` blocks overlapping fetches if multiple triggers fire close together despite the throttle.

## Watch subsystem (`ycal watch`)

Three files, split so the judgement is testable without Electron:

| File | Role |
| --- | --- |
| `src/shared/calendarWatch.ts` | **Pure.** No Electron, no I/O, no clock — every function is `(state, snapshot, now) -> events`. All the guard rails live here. |
| `src/main/watchRunner.ts` | Supplies what the engine deliberately lacks: a clock, Google, a disk. Poll loop, `watch-state.json` persistence, subscriber fan-out. |
| `src/main/cli.ts` (`cmdWatch`) | Streams events to the caller, and hosts `--replay` for offline testing. |

`src/main/calendarTargets.ts` (extracted from `cli.ts`) resolves which
(account, calendar) pairs to read. **`ycal events`, `ycal watch` and the GUI
agenda all go through it** — if the watcher watched a different set from the
one you see, every sidebar toggle would look to a consumer like a batch of
events appearing or disappearing. Its `calKey` must stay byte-identical to the
renderer's (`src/renderer/src/store.ts`); those strings index the persisted
`calVisible` / `calRoles` maps, so a different separator silently reads every
calendar as un-configured.

**Why the guard rails dominate the code.** `events.list` runs with
`singleEvents: true` and no `showDeleted`, so a cancelled event is not flagged
— it is simply absent. Cancellation is therefore only ever *inferred* from an
absence, and a 429'd calendar, a hidden calendar, a re-timed series (whose
instance ids all change at once, because an instance id embeds its ORIGINAL
start) and the window rolling forward at midnight are indistinguishable from
one. Same doctrine as invariant #12 for the Apple mirror: missing remote data
must never become mass deletion.

**An absence you can attribute is not an absence.** Two are known and both are
silent: an event ageing off the near edge, and an event on a calendar that has
left the watched set (`evictUnwatched`, called from the runner BEFORE `ingest`
with `resolveTargets`' `pairKeys` — which is why `WatchRecord` carries
`accountId`/`calendarId` and not just the display name). The second is not
merely noisy when you get it wrong: the breaker does catch the phantom
cancellations, but the orphans stay in the baseline and re-trip it every poll
after, so the watcher stops reporting real cancellations permanently. Seen in
the wild as "206 of 281 tracked events vanished", once a minute — see
`tests/watch/untick-a-calendar-is-silent.jsonl`, whose tail cancels an event on
a calendar still watched so that muting the quarantine wholesale cannot pass.

**A breaker that never un-trips is its own silent failure.** After
`breakerReseedPolls` (5) consecutive trips on the SAME absence set — compared
by signature, so a flapping or growing set restarts the count — `ingest` drops
those ids and emits `watch-error` / `baseline-reset`. It still never says
"cancelled": adopting a smaller world and inventing 206 cancellations are very
different admissions. `state.breaker` holds the counter, cleared by any poll
that judges normally and by any eviction.

**Both window edges need guarding, and they are not symmetric.** The far edge
catches a reschedule past the horizon (`moved-out-of-window`). The near edge
catches nothing changing at all: a `-1d..+14d` window moves its start forward
every midnight, so yesterday's meetings leave the snapshot as a batch. Shipped
without that guard in 0.8.41 and it reported every one of them as cancelled,
once a night — see `tests/watch/near-edge-ages-out-silently.jsonl`, whose
second half deletes a future event in the same roll so that muting the
quarantine wholesale cannot pass.

Two decisions worth not re-litigating:

- **Detection runs only while a consumer is attached**, and state is persisted.
  That combination is what makes consumer downtime lossless — on reattach the
  first poll diffs against the saved snapshot. A loop running with nobody
  attached would advance the snapshot past changes no one ever heard.
- **A late reminder is sent, not withheld.** Every reminder states the time
  remaining as measured at send, so it is true whenever it arrives. An earlier
  version suppressed "stale" reminders and thereby killed the most common case
  there is: an invite that arrives less than its lead time before the meeting,
  whose 24h RSVP reminder is "overdue" 23 hours before we ever saw the event.
  Lateness is measured from `max(due, first seen)` and reported in
  `reminderLateMinutes`.

## Where to put new code

- **Shared by main and renderer (types, pure helpers)** → `src/shared/`. Both ts-projects alias `@shared/*` here.
- **Renderer-only (React component, hook, dates helper)** → `src/renderer/src/`. Aliased as `@renderer/*` in renderer-only.
- **Main-only (Google API, IPC handler, OS integration)** → `src/main/`. Register IPC channel name in `@shared/types#IPC` first.
- **CLI subcommand** → add a `cmdFoo(args, io)` to `src/main/cli.ts`, wire into `runCli`'s switch, document in the `helpText` string and in `README.md`. If it can outlast 30 s, `bin/ycal` needs to know (streaming + budget).
- **A new setting the CLI should reach** → an entry in `src/main/configKeys.ts` (type, default mirroring `App.tsx`, `secret` if it is a credential). The setter branch in `settings.ts#setUiSettings` must exist too, or the write is silently dropped.
- **Change-detection rule** → `src/shared/calendarWatch.ts`, plus a case in `tests/watch/` (add it to `build-cases.mjs`, review the output, then bless).
- **When an activeMeet auto-start is allowed** → `src/shared/activeMeetPresence.ts` (pure; main samples `powerMonitor` and `native/mic-usage`), plus a case in `tests/presence/check.mjs`. A browser that should count as "in a call" goes in `MEET_BROWSER_BUNDLE_PREFIXES`. Rebuild the helper with `npm run build:native:mic-usage` (the binary in `build/native/` is committed). Manual starts, the calendar trigger and every stop path stay outside it.
- **When a meeting without the browser's mic is recorded** (meeting room: Companion mode, no Meet tab) → `src/shared/roomMode.ts` (pure; main samples the tab probe, presence and calendar), plus a case in `tests/room-mode/check.mjs`. Every start rule there needs a bound that ends the recording — the calendar event, the tab, a cap.
- **What may run beside a recording, and when one recording ends for another** → `src/shared/backToBack.ts` (pure), plus a case in `tests/back-to-back/check.mjs`. Anything long-running after a recording stops belongs inside `runPostProcess`, behind the queue.
- **When an auto recording follows the Meet past its schedule, stops on silence or on a lost signal, and which segments merge** → `src/shared/continuousRecording.ts` (pure) and `src/main/recordingMerge.ts` (files, Electron-free), plus a case in `tests/continuous/check.mjs`. Tunables are `recorderContinuous.*` in `settings.json` (`ycal config`; no Settings UI).
- **Which calendars a query reads** → `src/main/calendarTargets.ts`, plus a case in `tests/targets/check.mjs`. A role that means "somebody else's calendar" belongs in `isReadOnlyRole` (`@shared/types`), which main and renderer both read — never re-tested inline.

## Release flow

Encapsulated in `scripts/release.sh` (run via `npm run release`). Pre-conditions: `package.json` `version` is bumped, the bump commit is HEAD, working tree is clean.

```bash
# 1. Bump version + commit
#    (use the Bump format the project's commits follow):
#      Bump X.Y.Z: <one-line summary>
#
#      <multi-line reasoning>

# 2. Ship it
npm run release
```

`scripts/release.sh` then: typechecks + builds → tags `vX.Y.Z` if not present → pushes `main` and the tag → `npm run dist -- --publish always` (uploads dmg + zip to a draft GitHub release using `gh auth token` for `GH_TOKEN`) → `gh release edit vX.Y.Z --draft=false` to promote the draft to live. Existing installs auto-update within minutes via the in-app updater (poll on launch / focus / every 30 min).

## Auto-update — why we rolled our own (and the gotchas)

This app is **not** signed with an Apple Developer ID, so `electron-updater`'s normal swap-and-relaunch dies the moment Gatekeeper inspects the new bundle. We replaced it with a custom flow in `src/main/updater.ts`:

1. Poll `https://api.github.com/repos/yehzu/ycal/releases/latest` (no auth — well under the 60-rps anonymous rate limit at our cadence).
2. Pick the arch-matched zip asset (`yCal-X.Y.Z-arm64-mac.zip` on Apple Silicon, `yCal-X.Y.Z-mac.zip` on Intel — `.blockmap` files share the prefix and must be skipped).
3. **Pre-fetch the zip in the background** as soon as the version is detected, into `<userData>/update-cache/yCal-<version>.zip`, broadcasting progress as `state: 'available'` with a `progress` field. When the file lands, transition to `state: 'ready'` so the toast can read "Update ready" and the user's eventual click is essentially free. The cache holds at most one zip — `pruneCache(keepVersion)` runs on every successful check.
4. Download via Node `https` (which doesn't add `com.apple.quarantine`, unlike Safari/Chrome).
5. When the user clicks Install, `performInstall` awaits any in-flight prefetch (its progress callback re-routes from 'available' → 'installing' so the splash shows real bytes-on-the-wire instead of a frozen 0%), then skips the download entirely if the cached zip is intact. Falls back to a foreground download if the cache is missing or the prefetch errored.
6. Extract with `/usr/bin/ditto` — the same tool electron-builder uses on the producing side; preserves resource forks and xattrs better than `unzip`.
7. Write a detached bash helper script and `app.quit()`. The helper waits for the old process to exit, **moves the running bundle aside (not delete-first)**, moves the new bundle into place, runs `xattr -cr` to strip Gatekeeper attrs, sanity-checks the executable, then `lsregister -f`s the path and `open -n`s it (with retries). On any failure path it restores the aside-bundle so the user is never appless.

**Why `lsregister -f` + `open -n` instead of plain `open`:** after we replace the bundle on disk, LaunchServices can hold a stale entry pointing at the (just-deleted) inode, which makes the subsequent `open` resolve to nothing and the relaunch silently fail. Re-registering the path forces LSi to pick up the new Info.plist; `-n` then forces a fresh instance instead of reusing the (no-longer-valid) record.

**The swap helper logs to `~/Library/Logs/yCal/swap.log`** in addition to the temp dir. The temp dir gets `rm -rf`'d ten seconds after the script finishes, so without the persistent copy a failed relaunch leaves no trace. If the user reports "didn't relaunch", check that file first.

**Don't try to make electron-updater work for unsigned builds again.** That was the bug we're working around: Gatekeeper requires either notarisation OR a missing quarantine bit, and electron-updater can't help with either. The bundle path is found via `process.execPath` so this works regardless of whether yCal lives in `/Applications`, `~/Applications`, or a custom location.

**Renderer contract is unchanged.** `UpdateOverlay.tsx` and `SettingsModal.tsx`'s update card still drive the lifecycle through the existing `UpdateStatus` IPC stream + `installUpdate()` channel — only the main-side mechanics changed.

**`bin/ycal` is not in the dmg.** It's a checkout-only script. If a fix lives in `bin/ycal`, users with `~/.local/bin/ycal` already symlinked or copied need to re-copy. A version bump still helps signal that.

## User preferences (from session memory)

- **Match the user's input language.** Chinese in → Chinese out, English in → English out.
- **Direct, concise.** Lead with the answer; expand only on follow-up.
- **Frame technical decisions in business terms** when they affect users / release scope.
- **Auto mode is the norm.** Don't ask before reading, building, committing, pushing to main, tagging, or publishing a release — those are all pre-authorized in `.claude/settings.json` for this repo. Solo personal project; the user wants velocity over ceremony.
- **The full release flow is one autonomous block.** When the user says "ship X.Y.Z" or "release", the expected sequence is: bump → typecheck+build → commit → push main → tag → push tag → `npm run dist -- --publish always` → `gh release edit vX.Y.Z --draft=false`. No checkpoints.
- **Force-push, hard reset, rm -rf, killing processes — still denied.** Those are how you lose work, and irreversible. Stop and ask.

## Tasks subsystem — quick mental model

The Tasks rail in Week + Day views is glued together by three files:

- `src/main/taskProviders/<provider>.ts` — talks to the upstream backend (today: Todoist `/api/v1`). Implements the `TaskProvider` interface. Only the active provider runs.
- `src/main/tasksStore.ts` — local schedule + done overlay, cloudStore-backed. Lives in iCloud Drive when preferred and available; falls back to userData. Migrates from a legacy `tasks` block in `settings.json` once.
- `src/renderer/src/tasks.ts` — the `useTasks` hook. Hydrates tasks with the local overlay, computes `carryoverIds` (scheduled-in-the-past + not-done), surfaces `inboxTasks` and `scheduledById` for the calendar.

**Tasks panel layout (top → bottom):** `TasksPanel.tsx` splits the inbox into three buckets — `Today` (anything firing today: scheduled-today, due-today, or a recurring task whose cadence hits today), the regular project sections, and a collapsed `Routines` fold at the bottom for every recurring task that *isn't* firing today. The fold uses `task.isRecurring` (from Todoist's `due.is_recurring`) rather than the parsed `recur.dow`, so cadences like "every 3 days" don't leak into the project sections — only weekday-shaped recurrences populate `recur.dow`. Each card shows a colored priority pip for Todoist priority 2/3/4 (P3/P2/P1); priority 1 = default = no flag.

**Auto-rollover** is gated by the `autoRolloverPastTasks` UI setting (default on). When on, `useTasks` runs an idempotent sweep: any past-dated scheduled entry whose task isn't done has its slot cleared via `persistLocal`, so the chip vanishes from the calendar grid and the task surfaces as a regular inbox row. When off, the schedule entry stays parked on its original day and `carryoverIds` flags it in the inbox with a soft "↻" hint. Either way the panel shows the task — the toggle just decides whether the calendar chip lingers.

**Troika labels.** `parseTaskMeta` in `taskProviders/labels.ts` reads provider labels (and a few legacy inline tags in titles) and pulls out:
- duration: `30m` / `1h` / `1h30m` / `2h`
- energy: `low` / `mid` / `high` (optional `-energy` suffix)
- location: anything else, first wins

Pure-numeric labels are explicitly rejected as durations so a "2026" project label doesn't become 2026 minutes.

## Markdown task provider — file format

The markdown provider stores everything yCal needs in a single `tasks.md` file under `cloudStore` (so it follows the user across Macs through iCloud Drive when enabled). Reference the parser in `src/main/taskProviders/markdownDoc.ts` if you need the gritty details — here's the user-facing shape:

```markdown
# Project Name {#5897c5}        ← top-level project; trailing {#hex} is optional
## Section Name                 ← nested project (any depth)

- [ ] Task title  @2026-05-15 !p2 #30m #high #office  ^abc12345
  Indented plain text becomes the description.
  Multiple lines OK; blank lines are paragraph breaks.
  - [ ] Subtask  ^def67890
  > [2026-05-01] First comment.
  > [2026-05-02] Second.

- [x] Done task  ^xyz98765
```

**Token grammar after the title:**
- `@YYYY-MM-DD` — due date (one). Also accepts `@today`, `@tomorrow`.
- `@daily` / `@weekdays` / `@every Mon Wed Fri` — weekday recurrence. Cadences that don't reduce to a weekday set (e.g. "every 3 days") set `isRecurring=true` but leave `recur.dow=null`, mirroring the Todoist provider so the Routines fold behaves identically.
- `!p1` … `!p4` — priority. **!p1 = highest = wire-priority 4** (matches Todoist's mental model where the user calls it "P1"). Default = 1.
- `#30m`, `#1h`, `#1h30m` — duration label.
- `#low`, `#mid`, `#high` — energy label.
- `#anything-else` — location label (first one wins).
- `^xxxxxxxx` — Obsidian-style block id. **Auto-assigned on first save when missing**, and the file is rewritten to make the id stick. Block ids survive title renames; without them, schedule overlay entries would orphan whenever the user edited a title.

**Why ids matter:** local schedule + done overlay (`tasks-schedule.json`) keys by task id. So the markdown file is *the* source of truth for what a task is, but the schedule of when it's planned lives separately. This is the same split the Todoist provider uses — `closeTask`/`reopenTask`/`addComment` write through to the markdown file, but `scheduleTask` does not (drag-to-schedule never round-trips to the markdown).

**Targeted-edit invariant:** the provider does line-level patches for close/reopen/addComment rather than re-emitting the whole document. That's deliberate — the user can keep arbitrary prose between blocks (HTML comments for help text, free-form notes, code fences) and yCal won't munge it. Re-serialization only happens on `needsRewrite` (new ids).

**Provider switching:** Settings → Tasks offers Todoist, Things 3, and Markdown. Switching does NOT migrate tasks between providers — each backend remains its own canonical source. The selected provider follows the user through `task-provider.json`; keeping it separate from legacy `settings.json` prevents pre-Things builds from normalizing `things` back to `todoist`. The local schedule overlay is shared, so a chip dropped on Tuesday stays on Tuesday across a switch (though the id won't resolve to the new provider's tasks until the user moves it).

## Day rhythm — time-versioned defaults

`rhythm.json` (cloudStore-routed) holds:
- `defaults: RhythmDefault[]` — sorted ascending by `fromDate`. Every default-change appends a new entry; **historical days resolve through the previous entry**, so changing wake/sleep today does not rewrite last week's planning.
- `overrides: Record<dateStr, RhythmOverride>` — per-day explicit values from dragging the wake/sleep line in week or day view. These win over the default.

`resolveDefault(data, dateStr)` walks the list and returns the latest entry whose `fromDate ≤ dateStr`. `resolveEffective` layers the override on top. The renderer mirrors these helpers in `src/renderer/src/rhythm.ts` so a frame can paint without bouncing off IPC.

## Day-load gauge — energy + free-time indicator

`src/renderer/src/dayLoad.ts#computeDayLoad` is the single source of truth for the capacity bar that appears under each date (month cell, week/day column header) and as a richer summary in the day detail panel. Three rendering surfaces in `components/DayLoad.tsx`: `DayLoadGauge` (compact bar + head variant), `DayLoadReadout` ("5h free" / "PACKED"), `DayLoadSummary` (free + committed + meta block).

Two metrics come out of one pass over a configurable **active window**:

- `occupiedMin` — timed events + scheduled tasks, clipped to the window. RSVP-declined / holiday / location events don't count.
- `energyScore` — equivalent meeting hours: meetings 1.0×/h, tasks weighted by their declared energy (low 0.5×, mid 1.0×, high 1.5×).

**Active window** is the `loadWindow` UI setting:
- `mode: 'fixed'` (default) — `startMin` / `endMin` from midnight. Default is **9 AM – 6 PM** so packed work days actually read as packed instead of looking 60% free against a 16-hour wake-to-sleep span.
- `mode: 'rhythm'` — falls back to wake → sleep from the per-day rhythm.

**Energy bands** are the `loadBands` UI setting (default 3 / 6 / 9 equivalent meeting hours = calm / steady / full / heavy). `resolveBands` snaps misordered values up so calm < steady < full always holds and no bucket is unreachable. Color ramp is green → yellow → orange → red (calm → heavy), driven by the `i-<intensity>` class on each component. Don't change the order without updating the CSS variables in `styles.css` (search for `.day-load-gauge.i-`).

A null return from `computeDayLoad` means "nothing scheduled" — callers skip rendering the gauge entirely so empty days stay quiet on the page.

## Event popover — Meet link + attendees

`EventPopover.tsx` renders the "Video" row when `event.meetUrl` is set and the "Guests" row via `PopoverAttendees.tsx` when `event.attendees` is non-empty. Both fields are populated in `main/calendar.ts`:

- `meetUrl` comes from `conferenceData.entryPoints[type=video].uri` (preferred — carries the conference solution name) or the legacy `hangoutLink`. We strip `https://` so the popover can render it as a compact label and re-add the protocol when opening externally.
- `attendees` mirrors Google's attendee object, including `additionalGuests` so "+47 others" rows roll up correctly into the count pills.

`PopoverAttendees` sorts organizer → self → accepted → tentative → needsAction → declined and folds long lists past 5 with an expand/collapse. Avatar background is a stable hash of the email clamped to the 130–290 hue range so dots never collide with the warm calendar palette.

## Meeting notes subsystem (the Notes view)

A fourth top-level view (`view === 'notes'` in `MainToolbar`'s `ViewMode`) that turns recorded meetings into a structured, correctable editorial note. The sidebar steps aside (`.app--notes` → single column) so the document gets full width. Entry points: the **notes** tab in the view switcher, and **"View minutes →"** in the event popover's recording row (`onOpenNotes`).

**It's a review surface over the REAL recording pipeline — not a separate data store.** The chain is: auto-record (`meetRecorder.ts`: ffmpeg → whisper.cpp → `claude -p` via `tools/recording/*.sh`) → per-event archive on the event-owning account's Drive appdata (`meetingArchive.ts`) → structured note built in `notesStore.ts`. Don't reinvent any of that; the Notes view consumes its output.

**Where a note's fields come from (`notesStore.getNote`):**
- `note.json` (preferred) — the structured note the summary step emits. `post-meet.sh` (+ `@shared/recorderPrompt`'s `DEFAULT_SUMMARY_PROMPT` — keep the two in sync) asks claude for the markdown note, then a `===YCAL-NOTE-JSON===` sentinel + a JSON object (`summary`/`decisions`/`actions`/`speakerMap`/`terms`). The script splits them: markdown → `summary.md`, JSON → `<base>.note.json`. **Defensive:** if the sentinel/parse fails or python3 is absent, `summary.md` keeps the whole output and note.json is simply absent.
- else parse `summary.md` headings (TL;DR / Decisions / Action-items table / Speaker mapping / …) deterministically. **This path is mandatory** — every recording made before note.json existed has only `summary.md` + `transcript.txt` and must still appear in the Notes view.
- `transcript.txt` (`[MM:SS] Label: text`, Label = `Me`/`Other`/`SPKn`) → timed speaker segments + the roster.
- the glossary supplies term suggestions; in the markdown-fallback path it also derives "terms to confirm" (any alias still present verbatim in the transcript).

**Corrections live in an overlay, NOT in the base note.** `meeting-notes.json` (cloudStore-routed, in `CLOUD_FILES`, keyed by eventId) holds status / inline edits / speaker renames / resolved-term ids / edited segment HTML. The renderer merges it over the base (`effectiveNote` in `NotesView.tsx`) — the same base+overlay split the Tasks subsystem uses. **This is deliberate: reprocessing regenerates the base note without clobbering the user's edits.**

**The overlay merges per key, never wholesale** — the task overlay's model (invariant #11) applied to notes, because the file rides the same two last-write-wins channels and a stale copy used to revert the other Mac's edits. The pure merge is `@shared/notesOverlayMerge`: a key is one scalar field of one note, or one entry of a map field (`segHtml.<segId>`, `speakerNames.<id>`, `segSpeakers.<segId>`), so two Macs editing different segments both survive. Each key carries a clock in the note's `clocks`; a clock without a value is a deletion, and deleting a note leaves a file-level `tombstones[eventId]` (pruned after 60 days). Higher clock wins; on a tie the note with the later `updatedAt` wins — that is how a clockless edit from an older build still lands — and legacy keys without clocks count as 0. The renderer never ships whole notes: `patchOverlay` sends `diffNoteOverlay` ops over `NotesSetOverlay` (`{ eventId, ops }`; the legacy `{ eventId, overlay }` is still accepted and diffed against main's copy), and `src/main/notesOverlayStore.ts` is the sole stamper. It keeps an in-memory authoritative copy; every read merges disk against it and writes the union back, and `ingestRemoteNotesOverlay` handles both the iCloud watcher case and Drive's `pullAll` (which pushes the union back when it is ahead). A Drive-pulled merge goes through `writeJson`, which updates `lastSeen`, so the watcher stays quiet; the store announces it through `onRemoteNotesOverlay` and `index.ts` forwards it as `NotesOverlayChanged`. `npm run test:notes-overlay` covers the merge.

**The list refreshes itself.** `useMeetingNotes` re-lists on window focus, on visibility, and on `NotesOverlayChanged`, throttled to once per 30 s. Each summary carries `updatedAt` (the newest local artifact mtime, or the Drive archive's modifiedTime), and a cached full note whose row signature moved is refetched in place. Drive-only rows derive status, term count and initials the way local rows do (`rowSignals`), reading the copy in `meeting-cache` when this Mac has opened the note before.

**IPC:** `notesList` (lightweight `MeetingNoteSummary[]` — local recordings ∪ Drive archives, deduped by eventId), `noteGet` (one full `MeetingNote`), `notesGetOverlay` / `notesSetOverlay`. Reprocess reuses the existing `recorderReprocess` / `recorderResummarize`; "Apply dictionary" rewrites terms in the overlay locally (instant, no re-run) AND teaches the glossary. The Notes view shows reprocess progress for any in-flight recording (overlay + list `↻` badge), driven by a single `onRecorderStatusChanged` subscription in `NotesView`, and auto-refreshes the note + list on `done`.

**Audio playback** streams the m4a through a custom `ycal-media://` scheme (`protocol.handle` in `index.ts`, registered privileged before `app.ready`; honours HTTP Range → 206 so seeking works) — every path validated through `safeRecordingPath`. CSP `media-src` allows the scheme. The scrubber's `⤢` reveals the file in Finder (`recorderRevealFile` → `shell.showItemInFolder`).

**Gotchas:**
- **The Drive archive is the only way a recording reaches the other Mac, so an upload must never be skipped silently.** `postProcess` uploads whatever exists even when it fails; any failed upload leaves `<base>.upload-pending.json` next to the audio, swept by `retryPendingUploads` (launch + every 30 min); every outcome is an `upload(…)` line in `recorder.log`; `ycal recorder backfill` repairs the backlog through a serial in-app queue. **An upload whose accountId was lost (retry, backfill) resolves the owner with `calendar.findEventAccount` — never "the first account"**: 0.8.47 did that and archived work meetings in a personal Drive (`ycal recorder rehome <eventId>` moves such archives back). Only a synthetic `meet-…` id, which no event owns, still falls back to the first account. `DriveAppDataAPI.upsert` budgets its timeout by body size (256 KB/s floor-to-10 s): the flat 10 s ceiling failed every 20-200 MB audio upload. Drive names are keyed by eventId, so `uploadMeetingArtifacts` refuses to replace an archived take more than 5% bigger (`audioBytes` in meta, or the audio file's size) unless `force` — set only by an explicit Reprocess / Re-summarize. The dB silence gate measures the LOUDER channel: one dead channel (-91 dB) drags a stereo mean ~3 dB down and once sank a real meeting.
- **Which mic, and what happens when it goes away.** "System default" means the macOS default input (`system_profiler SPAudioDataType -json`, name matched exactly to ffmpeg's listing), not avfoundation index 0; pinned mic → default → first device, each fallback logged. The lookup is abandoned after 2 s of wall clock (nothing records while it runs), and choosing the default must never fail a start `main` would have carried: if the mux ffmpeg dies on startup on a device that came from the lookup and is not the first device, `start` tries once more on the first device before exiting 3 (a pinned mic is never swapped). The mic line goes to `recorder.log` as `record-meet(<id>) mic: …`, written by the script itself because yCal drops its stderr on success. **The mux needs `-flush_packets 1`:** without it ffmpeg 8 buffers fragments 256 KiB at a time, so a quiet recording's file does not grow for minutes and reads as frozen to the 240 s watchdog. **By default the mux opens the mic itself**, as it always has, and that layout cannot survive the mic going away: `join` is a hard sync, the mux stalls, the watchdog ends the recording. `YCAL_MIC_FEEDER=1` opts into a layout that can — a replaceable *feeder* opens the mic, and a *pump* (a perl program embedded in `record-meet.sh`) sits between it and the mux, emitting at wall-clock rate: the feeder's samples while they arrive, silence while they don't. The pump is the point: the tap is wall-clock paced and back-fills after a block, so a mic stream that merely paused during a swap would leave L and R sliding apart for good (measured: ~5.6 s after a few swaps). With it the mux never stalls on the mic, and a mic that is gone for good costs the mic channel, not the recording. The watcher (`record-meet.sh _watch`) replaces a feeder that exited or went quiet; only a feeder that had delivered audio uses the restart budget, with backoff — "no device" retries every 10 s for free. **It is opt-in because it has never recorded a real meeting**; a recording is the only copy.
- **A failed summary is retried; a transcript must not sit without one.** `postProcess`'s failure path leaves `<base>.summary-pending.json` when a transcript exists that the summary on disk does not cover (missing, or older than the transcript). `retryPendingSummaries` (3 min after launch, then every 10 min) re-runs the summary step alone for each marker that is due — waits of 10 min, 30 min, 2 h, 6 h, 24 h, six attempts in all (`@shared/summaryRetry`; the sweep is `summaryRetrySweep.ts`) — and a successful summary step, automatic or an explicit Re-summarize, removes the marker. Automatic retries are **silent** (`postProcess`'s `background` flag: no notifications, no re-upload when they fail) except one "summary failed" notification when the last attempt fails, never run beside another `post-meet.sh` on the same recording (the sweep's `isBusy` sees any recording / processing / uploading row — a job waiting on `postProcessQueue` is already `processing` — and leaves a recording with a `post-pending.json` marker to `resumePendingPostProcess`; a background run writes no such marker itself; manual Reprocess / Re-summarize refuse while that recording is processing or uploading), and they **never touch `skipped`** — clearing it, as the user-initiated Re-summarize does on purpose, would let `tick()` restart a meeting the user stopped by hand. `post-meet.sh` writes claude's exit code and the head of its stdout into `<base>.summary.log` (`claude -p` reports most failures on stdout, which is why that log used to be 0 bytes) and puts only the exit code and one short ASCII line on stderr: that stderr is copied into `recorder.log`, the marker and the status row, and a half-written summary is meeting content.
- **Don't display `meta.json`'s `startedAt`.** A reprocess used to stamp it with "now". The fix: `uploadMeetingArtifacts` derives `startedAt` from the immutable filename stamp `<YYYY-MM-DD_HHMM>__…`, and `notesStore.getNote` prefers that stamp over meta. The filename stamp is the one source never rewritten.
- **Diarization runs NVIDIA Nemotron-3-Diarization through Hugging Face Transformers, pinned to an unreleased commit.** PyPI Transformers (≤5.17) lacks the model, so `recorderSetup.ts` installs `transformers @ git+…@<full SHA>` + `librosa` + `torch` into `~/.ycal/diarize-venv`. The model is not gated (no HF token — the old `recorderDiarize.hfToken` setting is kept but unread, because a Mac on a pre-Nemotron build shares `settings.json`) and separates **at most 8 speakers** (fixed output channels). `diarize.py` also pins the model revision, runs MPS with CPU fallback, and drops "phantom" channels made only of sub-2 s fragments (`MIN_TURN_S` / `MIN_SPEAKER_S` measured after joining ≤`MERGE_GAP_S` gaps — 0.3 s, because 0.5 s stitches the trial's phantom into a "person"; reasoning in the file). Speech inside a dropped channel stays `[Other]` rather than borrowing a nearby speaker's label, and if every channel fails the filter the busiest is kept so the run doesn't read as a failed setup. **The readiness gate is the pin itself:** ready = sentinel marker + the venv's transformers `direct_url.json` commit equals `DIARIZE_TRANSFORMERS_COMMIT` (no slow import). Anything else with a marker — a pre-Nemotron pyannote venv, or an older pin — is `stale`: Settings → Recording shows the outdated banner. Setup rebuilds *any* existing venv that isn't ready (stale, or left by an unfinished setup) from scratch with `python -m venv --clear`, after first checking `git --version` (the git+ pin needs it; failure points at `xcode-select --install`). Bumping the pin therefore forces every Mac through re-setup; that is the point. `findCompatiblePython` (3.12 → 3.13 → 3.11 → 3.10) also rejects any Python that can't `import lzma` — pyenv builds made without xz lack it, librosa needs it via pooch, and because librosa imports lazily a venv built on such a Python passes a plain import check and then fails every recording; the Setup smoke test imports `librosa.filters` for the same reason. With the toggle on and the venv not ready, a recording skips diarization with a `warning` on its `RecordingStatus` (never silently, never on the old stack); a run that produced no `[SPKn]` labels gets the same kind of warning. To get speaker labels on an existing recording: Settings → "Setup/Upgrade diarize venv" (or `ycal recorder setup`), then Reprocess. `ycal recorder status` shows the venv's commit against the pin.
- Segment text is rendered as HTML via `contentEditable` (`Editable`). `notesStore` escapes the transcript text and only injects its own markup (`<span class="nt-lc">` flagged terms, `<mark class="nt-hl">` highlights), so it round-trips through the `segHtml` overlay safely.

## Intents (what a meeting was for)

A tree (any depth, one colour each) plus a per-event assignment. **With zero intents the UI is 0.8.57 plus one "+ Intent" entry in the Notes list**; once one exists, creation lives only in Settings → Intents (that tab is hidden before). Pure logic in `@shared/intents` (tested by `test:intents`), store in `src/main/intentsStore.ts`, renderer in `intents.ts` + `components/IntentsUI.tsx` + `intents.css`.

- **Current state = the two LWW files, written exactly as 0.8.58 writes them.** `intents.json` (key `i|<id>|<field>`) and `event-intents.json` (`e|<eventId>` → `{ids}` / `{none:true}`, `s|<recurringEventId>` → `{ids}` series rule, `m|inboxFrom` backfill), both in CLOUD_FILES, merged per entry with clocks — invariant #11's three parts; renderer and CLI send `IntentCommand`s (`IntentsCommand` IPC), main validates and stamps. Never written to Google. `src/main/intentsStore.ts`'s write path is 0.8.58's plus exactly three deltas: no depth limit, the key `i|<A>|mergedInto`, and the optional text keys `i|<id>|goal` (one line, ≤ 200) / `i|<id>|description` (multi-line, ≤ 2000) — written only by the `goal` / `description` commands (never by create; clearing is an LWW remove; no `__PLACEHOLDER__`; re-checked on READ with the same cleaning, caps and placeholder rule, so a synced value can't bypass them). They are descriptive text, not tree structure: **never recorded in the history** — no entry, no undo-stack slot, redo untouched, no timeline marker; their undo is the input's own ⌘Z. 0.8.58–0.8.60 keep unknown keys through their merge and ignore them when reading (`compat-goal-0858-0860.mjs`). Nothing about the history can block, delay or change a write.
- **Merge A→B** = three kinds of LWW write: A archived (name unchanged), `i|A|mergedInto = B`, A's active children re-parented to B. Event resolution follows the alias those keys form (`aliasFromLww` → `IntentState.alias`, chains followed); `event-intents.json` is never rewritten for a merge. 0.8.58 ignores the alias (A's meetings keep showing A there).
- **History** (`@shared/intentOps`, best effort, display + undo only): `intent-ops/<deviceId>.json`, one file per device (CLOUD_DIRS, only the author writes it), `{version:2, entries}`. One entry per intents-tab Apply (`group`, with the draft ops), per Settings tree command (`command`), per undo / redo; assignments are not recorded. Each entry lists every key it changed as `{f:'i'|'a', key, prev, next}` (absent = no value), fork-carry assignment keys included. Ids `<device>:<seq>`, seq past everything seen and device.json's high-water mark. An unreadable own file defers the write (entries wait in memory, never written over a placeholder); an own file that reads as MISSING after this device wrote before is never recreated — entries go to a new segment `<deviceId>.<n>.json` and later writes to the newest readable segment; a failed history write still lands the Apply and returns `unrecorded` (toast "Applied, but this step can’t be undone"); garbage / old-format files are ignored. Apply = `translateGroup` (draft → ordinary LWW writes, in order, refused whole on the first invalid op) + one entry. **Undo / redo** (⌘Z on an empty draft: only THIS device's newest step, and the tab only sends a group it applied; ⇧⌘Z its newest undone step) issue reverse LWW writes per key, only where the key still holds what the entry wrote (undo) / replaced (redo); a key changed since is kept and counted in the result's `notice` (`keptNotice`, shown in the toast). Undo of a create archives the node instead of tombstoning it; children another Mac added under it since are counted in the toast ("N more child intents archived with it"). Unarchive (Settings or canvas) of a merged intent also clears `mergedInto`. Ids on an alias CYCLE (concurrent opposite merges) count as not merged (`resolveAlias`, `aliasCycleIds`); the canvas marks them and offers Resolve (`cycleResolveBodies`: unarchive each, one Apply). **Past view** = `historyAt`: the current files with every later entry's `prev` values put back — no replay, so an unrecorded edit (older build, a Mac whose history hasn't synced) is simply not walked back. First run of this version copies both files once to userData (`<name>.backup-<version>.json`, never synced); an unreadable source leaves it not done. IPC: `IntentsApplyGroup` / `IntentsUndo` / `IntentsRedo` / `IntentsHistory`.
- **Intents tab** (`view === 'intents'`, after notes; hidden with zero intents, no single-key shortcut): `components/IntentsView.tsx` feeds the current files + history (`IntentsHistory`) into an imperative canvas engine, `components/intentsMap.ts` (styles `intents-map.css`), ported from the approved prototype. Mind map = `stateFromLww(intents.json)`; meeting counts = assignments resolved through the alias. Every edit stages into a draft (the current tree with the draft applied on top, `applyBodies`); Apply sends the draft as one batch (edits staged while it is in flight stay in the draft — only the sent ops leave), Discard asks first, ⌘Z pops the draft before `IntentsUndo`, same-node back-and-forth edits cancel. Forking lists the parent's meetings (stepper = the N newest, checkbox rows say exactly which; a series governed by an `s|` rule is ONE row, "Entire series (N occurrences)", never a single occurrence); the choice is staged with the fork and goes out with Apply. The timeline has one marker per recorded entry (undone ones faded) and scrubs read-only to `historyAt` (tree, alias and assignments of that moment), the draft kept but hidden, with the `HISTORY_NOTICE` line (unrecorded edits may be missing; counts only from loaded meetings, ~60 days). Keys bind to the tab's root element only, never while an input is focused. **Side panel** (`components/IntentSidePanel.tsx`, outside the map root so its keys never reach the engine; pure parts in `intentPanelState.ts`): a single click selects a node and opens it — breadcrumb, name + colour, "N events · Xh" counted like the map node (filed directly) plus "N with sub-intents" when the subtree has more, Goal / Description edited with the same `goal` / `description` commands as the intent page (a save / cancel hands focus back to the map), recent meetings (note, else the event), "Open page →". The engine reports user selection changes through `MapHost.onSelect` (`setSel`; a history view clears the selection silently) and playback through `onPast`; `panelReduce` keeps the panel open and read-only during playback and pushes its intent back into the map on the way back to now, so the next Esc closes it; × / Esc close it and clear the selection (`MapHandle.select(null)`); the canvas shrinks by the panel's width so Fit / zoom stay visible. **Once opened, the map stays mounted (hidden) under every other view and intent page**, so a pending draft survives any navigation; while hidden, `render()` is skipped (sizes would read 0) and runs again when the ResizeObserver sees it shown. Double-click / Enter rename, drag, fork handle, ⌫, ⌘Z and Apply are unchanged (`side-panel.mjs`, `ui-tripwires.mjs`).
- **Resolution**: an event's own entry wins (an explicit `{ids:[]}` = un-filed instance), else its series rule, else unfiled. The series rule is written only on a series' FIRST confirmation; later single-instance edits write only that instance. Unfiled instances of a rule-less series show as one inbox row (newest, ×N). An unreadable intents file at cold start (no in-memory copy yet) refuses commands rather than overwrite it; `ycal intents` reads through `peekIntentState` (never writes). Inbox, filed list and own fetch are capped at 60 days; the intent page loads older on demand. With zero intents `useIntents` returns a stable object and the red dot rides its own `FreshCtx`, so calendar cells re-render as in 0.8.57.
- **Inbox** = the Notes left list: ended, timed, not declined/cancelled, not OOO/workingLocation/birthday, not holiday/read-only calendars, visible calendars only, ended after the first intent was created (or the 14-day backfill). Red dot (row + calendar event) = unfiled and ended < 3 h ago. Keys only while the list has focus (a row clicked); a capture-phase window listener stops consumed keys, everything else falls through to App.
- **Guesses + goal context**: recorded meetings — the summary prompt's `__INTENTS__` line (both templates; filled from `YCAL_INTENTS_BLOCK`, built by `buildIntentPromptBlock`, removed when no intents so the prompt is byte-identical) asks for `"intents": [{"id"}]` in note.json → `MeetingNoteSummary.intentGuesses`. When any live intent has a goal / description, the block also lists them per intent (a child carries its ancestors' first), says "already filed under …" when the event (or its series rule, via `seriesIdFromEventId` on the Google instance id) was filed before summarizing — else the guessing ask stays — and tells the model to keep in Decisions, Action items, Open questions and Follow-ups only items relevant to that goal and worth following up (omit only clearly unrelated ones; when unsure, or when someone was named to do it, keep it), never fabricating; TL;DR and the rest are unchanged. Main builds it per recording with `intentPromptBlockForEvent(state, eventId)`. With no goal / description anywhere the block is the 0.8.60 one byte for byte (`prompt-context.mjs`). The intent page edits goal / description in place under the title (empty = one faint inline hint on the title line) and has **Re-summarize notes**: the page's past meetings with notes (child intents and "Show older" meetings included, and said so; the number is emphasised above 10), after a confirm listing the count, the skipped ones with their reason (`intentResummarize.ts`: no local audio / no transcript / note not loaded) and how many have hand-edited Decisions / To do (those edits win). The run is a MAIN-side batch (`@shared/resummarizeBatch`, IPC `RecorderResummarizeBatch*`): summary only, one item at a time and only when the post-process queue is idle (a meeting that just ended goes first), cancellable, deduped in main (already queued / processing = "already processing", not a failure); the page shows progress, Cancel, failures, and reloads each re-summarized note so Decisions / To do update. Batch items carry the note's edited title and reprocess context. **To-do ticks** (intent page and note) record only the done state (`actionDone`, keyed by normalized text + ordinal among identical texts, `@shared/noteActionDone`) — never the whole list — so a re-summary still replaces the list; a tick follows an item whose text is unchanged, a dropped item never comes back, records matching nothing in this Mac's note are kept (another Mac's items), and a hand-edited list (`actions` in the overlay) still wins. A legacy list frozen by ticks alone (differs from the summary only in done states) is unfrozen when the note is loaded (`notesOverlayStore.unfreezeLegacyActions`, previous value appended first to `<userData>/meeting-notes.unfreeze-backup.json`); only truly hand-edited lists count as "hand-edited" in the confirm. No recording — `heuristicGuesses` (series, title, attendee overlap, name words). Order only, never percentages.
- **CLI**: `ycal intents [--from --to] [--include-archived]`, read-only.
- **Demo / UI check without Electron**: `YCAL_HARNESS_DEMO=intents npx vite --config tools/ui-harness/vite.config.mjs` (fictional data, `?intents=empty` for the zero-intent look).
- **Demo in the real Electron app (no Google sign-in)**: `YCAL_DEMO_DATA=1` on an UNPACKAGED build (`app.isPackaged` → ignored; `@shared/demoData#demoDataActive`, tripwired by `test:intents`). Main serves accounts / calendars / events / notes from the same `tools/ui-harness/demo-intents.mjs` dataset (`src/main/demoData.ts`), shifted so its pinned now (2026-12-18 17:05) becomes the real now — the red dot, Unfiled rows and Backfill all show whenever it runs; clock times move, relative timings don't. No Google, OAuth, Drive sync, Apple mirror, recorder or updater. First launch seeds `intents.json` / `event-intents.json` + calendar visibility/roles into the isolated userData when absent; `YCAL_DEMO_EMPTY=1` skips the intents seed (empty state). Writes go through the real stores.
  ```bash
  npm run build
  rm -rf /tmp/ycdemo && mkdir -p "/tmp/ycdemo/Library/Application Support/ycal"
  HOME=/tmp/ycdemo YCAL_DEMO_DATA=1 ./node_modules/.bin/electron . \
    "--user-data-dir=/tmp/ycdemo/Library/Application Support/ycal" --remote-debugging-port=9355
  # CLI against it (bin/ycal is CJS; --no-launch + bogus app path so it can never open /Applications):
  cp bin/ycal /tmp/ycdemo/ycal.cjs && HOME=/tmp/ycdemo YCAL_NO_LAUNCH=1 YCAL_APP_PATH=/nonexistent node /tmp/ycdemo/ycal.cjs intents --format json
  ```

## Drag-and-drop bug to remember

The task-drag system uses a custom pointer + HTML5 hybrid controller (`src/renderer/src/dragController.tsx`). The bug from the original prototype was: `useDragTarget`'s effect depended on inline arrow callbacks, so every render tore down + rebuilt the listeners, and a render landing between pointerup and the rebuild swallowed the drop. **The fix is to read callbacks through a `cbRef`** — see the comment block at the top of `dragController.tsx`. Don't undo this when refactoring.

## Things I learned the hard way (so future Claude doesn't have to)

- **Don't `pkill -f yCal`** — the user's GUI is part of "shared/external state" and the harness will refuse. If you need the GUI to restart, ask the user to Cmd-Q it.
- **The installed app at `/Applications/yCal.app` is the auto-update target,** so `bin/ycal`'s default behavior of preferring it over the dev checkout is almost always what's wanted.
- **`open -a yCal` activates the running instance,** it doesn't spawn a second one. Good for the "launch if not running" path.
- **`fs.existsSync` on socket files reports the file, not a live listener.** A stale socket file + no listener still passes existsSync; you have to actually try `connect()`.
- **macOS APFS is case-insensitive by default,** so `ycal/cli.sock` and `yCal/cli.sock` resolve identically — but case-sensitive volumes exist. Use the lowercase canonical path.
- **Smoke testing the socket end-to-end requires the new app to be installed.** Typecheck + build catch type errors but not runtime protocol bugs. Plan for "release a fix and iterate" rather than expecting first-shot perfection on socket changes.
- **The dev-tree `bin/ycal` is CommonJS but the project is `"type": "module"`,** so `node ./bin/ycal …` from this checkout fails with "require is not defined". Drive the in-process CLI via `./node_modules/.bin/electron . --cli …` for local smoke tests, or copy the client to a `.cjs` file and run that against the socket. The installed `/Applications/yCal.app` binary is unaffected.
- **Smoke-testing without touching the real install needs BOTH `HOME=<scratch>` and `--user-data-dir=<scratch>/Library/Application Support/ycal`.** On macOS Electron resolves `userData` from the real home, ignoring `$HOME` — a HOME override alone still reads and writes the real `settings.json`. HOME is still needed for `~/.ycal` (venv, scripts, models) and the iCloud root. Set `YCAL_CONFIG` to a dummy oauth-client.json, or the blocking "OAuth not configured" dialog stops startup before the socket exists. A copied client must also get its `APP_PATH` pointed somewhere nonexistent, or an unreachable socket makes it `open` the real `/Applications/yCal.app`. Keep the scratch HOME short: a socket path over macOS's 104-byte `sun_path` is bound at a truncated path, which `startCliServer`'s unlink-then-listen can't clean up, so the next launch fails with `EADDRINUSE`.
