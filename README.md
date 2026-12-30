# yCal

An editorial-styled macOS calendar with multi-Google-account support and per-event colors.

Stack: Electron + Vite + React + TypeScript. Uses the Google Calendar API directly (the same approach Notion Calendar takes), so per-event color overrides work.

---

## One-time setup (developer)

End-users of a release `.dmg` don't need this section — the OAuth client is bundled into `Contents/Resources/oauth-client.json` at package time, so they just install yCal and click *Sign in*. This setup is only for cutting your own builds.

### 1. Install dependencies

```bash
cd /Users/yehzu/github/yCal
npm install
```

### 2. Create a Google Cloud OAuth client

1. Go to <https://console.cloud.google.com/> and create a project (e.g., `yCal`).
2. **Enable the Google Calendar API:** APIs & Services → Library → search *Google Calendar API* → Enable.
3. **Configure the OAuth consent screen:** APIs & Services → OAuth consent screen.
   - User type: **External**
   - App name: `yCal`
   - Support email + developer contact: your email
   - Scopes: `.../auth/calendar.readonly`, `.../auth/calendar.events.readonly`, `.../auth/calendar.events.owned` (only asked for with *Reply to invites and create events* on), `.../auth/userinfo.email`, `.../auth/userinfo.profile`, `openid`
   - **Publishing status: In production.** This is the key step that kills the 7-day refresh-token TTL that "Testing" mode imposes. Unverified-but-published apps still work — first sign-in shows a "Google hasn't verified this app" warning and the user clicks Advanced → Go to yCal. Cap is 100 users; for personal/team use that's plenty. Submit for verification later if you want to remove the warning.
4. **Create the OAuth client:** APIs & Services → Credentials → Create credentials → OAuth client ID.
   - Application type: **Desktop app**
   - Name: `yCal desktop`
5. Download the JSON.

### 3. Place `oauth-client.json` where the build can find it

```bash
mv ~/Downloads/client_secret_*.json build/oauth-client.json
```

That single location now feeds both flows:

- **`npm run dev`** reads `build/oauth-client.json` directly via `loadOAuthConfig`'s dev-mode candidate.
- **`npm run dist` / `npm run package`** copies it into the `.app`'s `Contents/Resources/` via `extraResources`. Installed users get it automatically.

`.gitignore` excludes `build/oauth-client.json`, so the credentials never enter the public repo. The file is still embedded in every release artifact — that's fine for desktop OAuth clients, where Google's docs explicitly note the `client_secret` isn't a real secret.

`loadOAuthConfig` resolution order (highest priority first):

1. `$YCAL_CONFIG` env var (full path) — explicit override
2. `~/Library/Application Support/yCal/oauth-client.json` — per-machine override (drop a file here to point a single Mac at a different OAuth client without rebuilding)
3. **Bundled credentials**: `Contents/Resources/oauth-client.json` (packaged) or `build/oauth-client.json` (dev)
4. App-path / cwd fallbacks (legacy)

The file's shape (Google Cloud Console downloads it wrapped in `{ "installed": { ... } }` — that's fine, the app accepts both):

```json
{
  "installed": {
    "client_id": "XXXXXXXXX.apps.googleusercontent.com",
    "client_secret": "YYYYYY",
    "redirect_uris": ["http://127.0.0.1"]
  }
}
```

---

## Run

```bash
npm run dev          # development with hot reload
npm run build        # type-check + bundle to ./out
npm run start        # preview the production build
npm run package      # build a .app bundle (./release)
npm run dist         # build a signed .dmg (requires codesigning setup)
npm run typecheck    # tsc --noEmit on both projects
```

On first run:

1. The window opens with an empty state.
2. Click **Sign in with Google** (or the **+** in the title bar).
3. Your default browser opens Google's consent screen.
4. After consent, the browser redirects to `http://127.0.0.1:<random>/oauth2callback`, the app captures the code, exchanges it for tokens, and the window populates.
5. Refresh tokens are encrypted via Electron's `safeStorage` (Keychain-backed on macOS) and stored in `accounts.json` in userData.

Add more accounts via the **+** in the account stack. Each account's calendars appear in the sidebar grouped by email.

---

## What works

- Multi-Google-account sign-in via OAuth 2.0 loopback flow
- Calendar list per account, with each calendar's user-customized color
- Events for the visible month range, fetched in parallel across calendars
- **Per-event color overrides** resolved through Google's `/colors` endpoint
- **Color-preserving Apple Calendar mirror.** Settings → Sync can select an
  iCloud EventKit source and manually reconcile yCal's unified, deduplicated
  event set into one `yCal · #RRGGBB` calendar per resolved event color. The
  mirror covers the past 30 through next 366 days; a partial Google refresh
  aborts before any Apple-side write or delete. An isolated `yCal · Test`
  fixture remains available for EventKit diagnostics. Google working-location
  chips (Office/Home/custom location) stay in yCal and are not mirrored; OOO
  events remain included. Calendars classified in yCal as read-only/subscribed
  or Team OOO are excluded. Optional per-device auto-sync runs at launch, on foreground,
  and every five minutes.
- Month / Week / Day views with column-sweep layout for overlapping events
- Tiny / short / regular event rendering modes (so 15-min events don't crash into each other)
- Mini-month sidebar with event-day dots
- Today's agenda summary
- Calendar visibility toggles (per calendar and per account)
- Click event → detail popover with metadata + "Open in Google" link
- Keyboard navigation: ←/→ to step, T jumps to today, Esc closes
- Refresh tokens encrypted at rest via Electron `safeStorage`
- **A recording that ran into the next meeting.** When a call is over but its tab
  still holds the microphone, and the next meeting on your calendar goes on in
  the room, the note says that it may hold two meetings and where to cut. 切開
  shows the times first; 不用 turns it down for good. Nothing is cut by itself,
  the original is kept, and 還原成一份 joins the two again.
- **Merging recordings of one meeting.** A note's *Merge with…* joins recordings
  of the same day into one note, optionally filed under a calendar event. Your
  edits come along — speaker names, corrected lines, confirmed terms — and a new
  summary is written from the corrected transcripts and notes. **Unmerge** on the
  merged note gives each recording its own note and earlier edits back. Merging works on
  the Mac that has the recordings; what the others see is under *Several Macs*
  below.
  Keep all Macs on the same version: one older than 0.8.72 leaves lines given
  to an added speaker ("Someone else…") out of a merge it makes.
  A merge never replaces a note another Mac put on Drive for the same event: it
  is refused with the reason, also when the note there does not say which Mac it
  is from. To use this Mac's recordings instead, Re-summarize
  the event's own recording here first, then merge. If the other note only turns
  up when the merged one is uploaded (you merged offline, or yCal merged by
  itself), the merged note stays on this Mac and a notification says so. A note
  made from the Meet recording is replaced, as by any real recording.
  Known limits, to be fixed in a later version:
  - After merging two recordings of the same event, Drive holds the first one's
    audio: the merged transcript counts its times from there. This Mac keeps
    both audio files.

  Recording the same event again after merging doesn't touch the merged note.
  The new recording waits on this Mac: its row shows *+1*, and *Add to this note*
  puts it at the end and writes the summary again.
- **Quiet meetings, and silent recordings.** A recording is transcribed when
  somebody can be heard in it, however quiet it is overall. One in which next to
  nobody is heard is not: Notes marks it *no sound* on the Mac that recorded it,
  the audio stays there, and *Transcribe anyway* has it done all the same. The
  same goes for a very quiet one whose transcript is one line over and over.
- **Notes from Google Meet recordings.** A meeting nobody recorded with yCal
  whose calendar event later carries a Meet recording (Meet attaches it
  minutes to hours after the call) is downloaded once, transcribed and
  summarised by the normal pipeline (speakers, voiceprints, intents), and
  shows in Notes as *Meet recording*. Checked every 15 minutes for meetings
  that ended at least an hour ago and after the feature first ran on that
  Mac; one of your Macs takes each meeting (a claim in Drive appdata), a
  failure is retried 3 times over ~5 hours, and the video and the audio are
  deleted afterwards. The note keeps no audio: its Reprocess downloads the
  recording again (and says why when it can't — deleted, no longer shared).
  A note you delete is not brought back by the recording.
  Needs Drive read permission: accounts signed in before it existed show
  *Sign in again to enable* in Settings → Recording. Off with
  `ycal config set recorderMeetImport.enabled false`.
- **Deleting a note** — Google Drive holds one note per meeting for all your
  Macs. When another Mac recorded the meeting too and the note on Drive is that
  one's, deleting here removes only this Mac's recording, and yCal says whose
  note stays; delete it again to remove that one as well. It also stays when
  Drive can't be reached or doesn't say which Mac it is from.
- **Cross-calendar duplicate merging.** Events with the same title and time slot across multiple calendars collapse into a single rendering with a `×N` badge; the popover lists all source calendars. Duplicates are matched on `title + start + end + allDay` (case-insensitive title, trimmed). Color of the kept rendering prefers the primary calendar's.
- **Seven-day weather strip** powered by [weather-in-calendar.com](https://weather-in-calendar.com). Generate your per-location iCal feed at that site, paste the URL into the sidebar's *Forecast · Seven Days* section, and the strip updates with daily glyph + high/low. Click the **✎ change** link to update the location (re-generate at the site → paste new URL). The feed is cached for 30 minutes per fetch.
- **Auto-update against GitHub releases.** On startup, every 30 minutes, and whenever the window comes back into focus, yCal polls the repo's latest release via the GitHub API. When a newer version is found a toast appears; clicking **Install & restart** downloads the arch-matched `.zip`, extracts it, strips macOS' Gatekeeper quarantine attribute, swaps the bundle in place, and relaunches — no manual `xattr -cr` or drag-into-Applications step. The flow is robust against unsigned builds (no Apple Developer Program required); on failure the previous bundle is restored so the user is never appless. Skipping a version with **Later** suppresses the toast for that version only.

### Cutting a release

`electron-builder` is configured with `publish: { provider: "github" }`, so:

```bash
GH_TOKEN=<token> npm run dist -- --publish always
```

bumps the artifacts to a draft GitHub release for the version in `package.json`. Tag the commit, publish the draft, and existing installs pick it up on next launch.

---

## CLI (LLM-friendly)

yCal ships a small, headless CLI that reuses the same auth and Google Calendar code as the GUI. Designed for piping into LLMs and other automations: stable JSON output, no TTY-only ANSI escapes, stderr-vs-stdout discipline.

### How it works

`bin/ycal` is a tiny Node script (no Electron). It connects to a Unix socket the GUI yCal exposes at `~/Library/Application Support/ycal/cli.sock` and exchanges one JSON request/response per invocation. Because no second Electron process is started, the macOS Dock never flashes — typical roundtrip is ~50ms.

If yCal isn't already running, the client launches it via `open -a yCal` and polls the socket for up to 15 seconds. The window appears once; subsequent CLI invocations go straight through the socket with the GUI still in the background.

Pass `--no-launch` (or set `YCAL_NO_LAUNCH=1`) when you would rather have no answer than an app started as a side effect — a status line, a cron check, an agent polling the calendar. With yCal not running the command then fails at once with exit code 3 and a message on stderr, and nothing is launched. With yCal running the flag changes nothing. To keep yCal running in the first place, leave **Settings → General → Open yCal at login** on. The copy in `/Applications` registers itself as a login item once, the first time it runs; after that only this switch changes it, so removing yCal under System Settings → General → Login Items sticks. It is a per-Mac setting and is not synced.

The CLI can also update the installed app from the latest GitHub release.
`update` and `upgrade` are aliases; both download the architecture-matched
release, show live download/install progress in an interactive terminal,
safely replace the current app bundle, and restart yCal:

```bash
ycal update
# or
ycal upgrade
```

The same `runCli` code path also still works as `yCal --cli <args>` (in-process Electron mode) — useful for CI/headless contexts where the GUI can't display.

### Install

```bash
# from the repo
npm install
npm run build           # produces out/main/index.js
ln -s "$PWD/bin/ycal" /usr/local/bin/ycal   # optional — put it on PATH
```

A symlink follows the checkout; a **copied** `bin/ycal` does not. Re-copy it
after pulling a change to the client. An older copy keeps working for every
command, but `ycal recorder setup` needs the current one for live progress
and its one-hour budget: an older client gives up after 30 s (the setup
itself keeps running inside yCal, and re-running the command follows it).

The launcher in `bin/ycal` prefers the installed `/Applications/yCal.app` binary, falling back to the local checkout. To force a specific binary set `YCAL_BIN=/path/to/yCal`.

For dev work, `npm run ycal -- <args>` runs the CLI from the freshly built source.

### Commands

| Command | Description |
| --- | --- |
| `ycal accounts` | Signed-in Google accounts. |
| `ycal calendars` | All calendars across all accounts. Filter with `--account <id>`. |
| `ycal events` | Events in a date range (default: today + 7d). |
| `ycal today` | Shortcut for `--from today --to today`. |
| `ycal tomorrow` | Shortcut for tomorrow. |
| `ycal week` | Current Mon–Sun. |
| `ycal next [N]` | Next N upcoming events (default 5). |
| `ycal find <query>` | Search events `-7d` to `+90d`. |
| `ycal watch` | **Stream calendar changes as they happen.** Never exits; one event per line. See "Watch". |
| `ycal weather` | Forecast from the configured weather iCal feed. |
| `ycal update` / `ycal upgrade` | Install the latest release and restart yCal. |
| `ycal recordings` | List archived meeting recordings (Drive appdata). `--limit <n>`. |
| `ycal recordings add <merged-note-id> <file-stem>` | Add a later recording of a merged note's event at the end of the note and summarize again (the app's *Add to this note*). Lines, names and edits already in the note stay where they are. Refuses one that overlaps the note's recordings, was started by hand or has no transcript. `--dry-run`. |
| `ycal recordings split <id> --at <time> --into <calendar-event-id>` | Cut a recording that holds two meetings in two: up to `--at` (`mm:ss` or `h:mm:ss` into it) it stays this meeting's, from there on it is the other event's. The first part keeps its transcript and gets a new summary; the second is transcribed afresh. Corrections stay on the first part's lines, and those after the cut are looked for in the new transcript (a notification says how many were not found). The original is kept whole in `split-originals/` in the recordings folder, until both notes are deleted for good: it goes with the last one, and the delete dialog says so first. `--until <time>` ends the second part earlier; `--dry-run` says what would happen. Refuses, changing nothing, when the other meeting has anything already, on this Mac or on Drive (sound alone or half an upload counts), when Drive holds something else for the first one, or when Drive can't be asked. |
| `ycal recordings unsplit <id>` | Undo a split: the one recording again, with its transcript, summary and edits as they were. Refuses, touching nothing, when either meeting has anything here or on Drive that the split did not make, and says where things are; no flag gets past that. What it takes off Drive is kept in `split-originals/` first. Also refuses when the two notes were edited since; `--force` undoes it anyway and keeps a copy of those edits. `--dry-run`. |
| `ycal recordings unmerge <primary-id>` | Undo a merge, as the app's Unmerge does (primary = the earliest segment, or the `--into` event): segments shown again with their own edits as they were, a `--into` record and the note it uploaded removed (a recording of that event made since stays, here and on Drive). Refuses, changing nothing, when the merged note was edited since the merge or Drive can't be asked; `--force` (in the app: Unmerge again when asked) unmerges an edited one and keeps those edits in `<first segment>.unmerged-edits-<time>.json`, in the recordings folder beside that segment's audio. No note shows them again: open the file in a text editor and copy what you need (`overlay.summary` is the edited summary, `overlay.speakerNames` the names, `overlay.segHtml` the edited lines). `--dry-run`. |
| `ycal recordings merge <id> <id> [...]` | Experimental — run with `--dry-run` first. Join segments of one Meet recorded separately (local files; id = the event id after the last `__` in the `.m4a` name): one merged transcript with `[gap HH:MM–HH:MM]` markers and one new summary (one extra summary run). Audio stays separate. `--dry-run` prints the plan and a transcript preview without writing. Hand edits are kept: speaker names, transcript lines and confirmed terms move to the merged note, edited summaries are given to the new summary (`--dry-run` lists them). A merge that kept hand edits is made once: to add a recording or re-process one, unmerge it first. `--force` rebuilds a merge that has none. `--into <calendar-event-id> [--title "…"] [--account <email>]` gives the merged note to that calendar event and hides the segments from Notes (files kept); it refuses when Drive already holds a note for that event from another Mac (or can't be checked) unless `--force`, and `--dry-run` shows that check. Without `--into`, a merge is refused when Drive holds the event's note from another Mac; `--force` then merges on this Mac only and leaves that note on Drive. A segment without a transcript is skipped and shown as a gap. The note goes to the Drive of the account the event belongs to; when that can't be told the merge is refused, and `--account <email>` names it. The command answers once the recordings are merged; the summary follows in the background. |
| `ycal recordings check-playback <event-id>` | Which lines from your microphone are really the loudspeakers (`--format markdown`): what would be taken out of the transcript, what would become "Me?", and what is too short to check (stays "Me"). Changes nothing; transcribes a copy again, so it takes minutes, and a meeting that ends meanwhile is transcribed after it. `ycal config set recorderRelabelPlayback.enabled true` applies it to recordings transcribed from then on; the lines taken out are kept in `<recording>.removed.txt` beside the recording. |
| `ycal recordings fix-times [<event-id> …]` | Recordings made up to 0.8.80 are missing 10-20 % of the sound, and the times in their transcripts are early by minutes. Lists what would change on this Mac and on Drive, in the background (`--status` is the report); `--apply` writes, for the recordings you name or, with `--all`, for every one. Only the times change, never a line or a word, so your corrections stay where they are. Each file is kept first in `~/Library/Application Support/ycal/transcript-times-backup/`, and `--restore <event-id>` puts one meeting back as it was, here and on Drive or not at all (`--only <file-stem>` or `--only drive` for one copy when another can't be). Run it on every Mac that recorded; `--from-drive` also does those recorded elsewhere, with the audio on Drive. Merged notes are left alone. While a recording plays, the highlighted line still falls behind little by little (the sound itself has the holes); clicking a time puts it right. |
| `ycal recordings from-meet <event-id>` | Make the note from the Google Meet recording attached to that event (a meeting nobody recorded with yCal) now, instead of waiting for the automatic check. Starts it in the running app and returns; `--status` shows what the importer is doing (per-account permission, downloads, retries), `--scan` checks for new recordings now. Refused when the meeting already has a note, a take on this Mac, or another Mac is on it; `--force` redoes an earlier import (never a recorded note). |
| `ycal transcript <event-id>` | Raw transcript text. Or `--query "<title>"`. |
| `ycal summary <event-id>` | Raw summary artifact (Markdown note). Or `--query "<title>"`. |
| `ycal note <event-id>` | **Structured** meeting note for AI use (summary / decisions / actions / open questions / follow-ups / speakers / terms). JSON by default. `--include-transcript` folds in timed lines. Or `--query "<title>"`. |
| `ycal audio <event-id>` | Local cache path to the `.m4a` (no binary inlined). Or `--query "<title>"`. |
| `ycal config list [prefix]` / `get <key>` / `set <key> <value>` | Read and change Settings-window prefs without opening Settings. See "Settings and the recording setup". |
| `ycal recorder status` | Recording-pipeline readiness (ffmpeg, whisper, model, tap, scripts, diarize venv + its transformers commit). |
| `ycal recorder setup [--all]` | Build / upgrade the diarize venv — the Settings "Setup/Upgrade diarize venv" button. `--all` first installs ffmpeg / whisper-cpp and the model. |
| `ycal recorder backfill [--dry-run] [--reprocess]` | Upload local recordings that never reached Drive (so your other Macs see them), after retrying failed uploads. `--reprocess` also re-runs the pipeline on ones with no transcript. |
| `ycal voiceprint list` / `status` | 記住講者的聲音: who the voiceprint library knows (and backfill progress). |
| `ycal voiceprint clear --yes` / `forget <name>` | Delete every voiceprint, or one person's (`me` = your own), on all your Macs. |
| `ycal voiceprint samples <name>` / `forget-sample <name> <id>` / `restore-sample <name> <id>` | One person's stored voice samples and how alike they are (for `me` also the last ones this Mac did not store because they did not sound like you); delete a single bad one, on all your Macs; put a deleted one back (only on the Mac it was deleted on: the copy is kept there). Reprocessing that meeting on any Mac stores its sample again, unless it is refused. |
| `ycal voiceprint backfill [--dry-run]` | Compute voiceprints for recent diarized meetings that lack them. Never re-summarises. |
| `ycal intents [--from --to] [--include-archived]` | Read-only: the intent tree, each intent with the events filed under it (id, title, start/end, hasNote). Default range -30d → +30d. |
| `ycal recorder rehome <eventId>... [--dry-run]` | Move a meeting's Drive archive to the account that owns the calendar event, then remove the copies other accounts hold. A copy that is a merged note from another Mac stays, and nothing is moved: run it on the Mac that merged. |
| `ycal --help` | Full reference. |

### Flags

```
--from <when>            Start of range. See "Date shorthand".
--to <when>              End of range.
--calendar <id>          Repeatable; restrict to specific calendar IDs.
--account <id>           Repeatable; restrict to specific account IDs.
--search <text>          Substring match against title/description/location.
--limit <n>              Cap result count after sorting by start.
--include-declined       Keep events you've declined (default: drop).
--include-attendees      Add the invite list to each event (default: drop).
--include-read-only      Include read-only / subscribed calendars (default: drop).
--include-holidays       Include calendars marked as holiday (default: drop).
--all-calendars          Bypass GUI filters; mirror only Google's `selected` flag.
--no-dedup               Disable cross-calendar duplicate collapsing.
--format json|text|markdown    Default: json.
```

### Calendar filtering

By default the events commands mirror the GUI agenda — only your active accounts, only the calendars you have visible in the sidebar, and normal plus Team OOO marker calendars (read-only / subscribed and holidays excluded). This keeps `ycal today` focused on the same context the app shows you.

When planning your schedule and you want to see colleague availability, add `--include-read-only`:

```bash
ycal week --include-read-only
```

`--calendar <id>` always wins — passing an explicit calendar bypasses every GUI filter.

#### Date shorthand

```
today | tomorrow | yesterday | now
+Nd | +Nw | +Nm | +Nh    (also -Nd, etc.)
YYYY-MM-DD               (local midnight)
YYYY-MM-DDTHH:MM[:SS]    (local time, or include offset)
```

### JSON shape

Every JSON document has at minimum `{ "command", "count" }` and a payload array named after the command. All times are ISO 8601 (timed events carry the originating timezone offset; all-day events are naive YYYY-MM-DDT00:00:00). Durations are in minutes. Descriptions are plain text — HTML is stripped and entities decoded.

Event commands (`events`, `today`, `tomorrow`, `week`, `next`, `find`) additionally carry `partial` and `failures`. **`"partial": true` means at least one calendar could not be read on this call**, so the event array is an incomplete view of the window — an event that is absent may simply be one we could not see. Anything that diffs two snapshots over time must check this before concluding an event was cancelled. The exit code stays 0 (partial data is still useful) and the same failures are printed on stderr.

```jsonc
{
  "command": "events",
  "params": {
    "from": "2026-04-27T00:00:00.000Z",
    "to":   "2026-05-04T23:59:59.999Z",
    "search": null, "limit": null, "includeDeclined": false,
    "calendarIds": null, "accountIds": null
  },
  "count": 1,
  "partial": false,
  "failures": [],                          // [{ account, calendar, message, transient, needsReauth }]
  "events": [
    {
      "id": "abc123",
      "title": "Standup",
      "start": "2026-04-27T09:00:00+08:00",
      "end":   "2026-04-27T09:30:00+08:00",
      "allDay": false,
      "duration_minutes": 30,
      "location": "Zoom",
      "description": null,
      "rsvp": "accepted",                    // accepted | tentative | declined | needsAction | null
      "status": "confirmed",
      "eventType": "default",                // default | workingLocation | outOfOffice | focusTime | birthday | fromGmail
      "recurringEventId": "abc123",          // only on a recurring instance; see below
      "meetUrl": "meet.google.com/xxx-yyyy", // protocol-less; omitted when there's no conference
      "meetLabel": "Google Meet",
      "attendees": [                         // only with --include-attendees
        { "email": "her@x.com", "name": "Her", "rsvp": "accepted",
          "organizer": false, "self": false, "optional": false, "resource": false }
      ],
      "calendar": { "id": "...", "name": "Work", "account": "you@gmail.com", "primary": true },
      "url": "https://www.google.com/calendar/event?..."
    }
  ]
}
```

### Examples

```bash
# What's on today, as Markdown for pasting into chat:
ycal today --format markdown

# Next three upcoming events:
ycal next 3

# Install the latest release and restart:
ycal update

# Pipe to an LLM:
ycal events --from today --to +14d | llm -m claude-opus-4-7 \
  "Summarise my next two weeks. Flag any conflicts."

# Find every "1:1" in the last month:
ycal find "1:1" --from -30d --to today --format text

# Just one calendar, declined included:
ycal events --calendar primary@gmail.com --include-declined

# Pull a meeting's structured note (summary/decisions/actions) for an AI follow-up:
ycal note --query "Q3 DevOps" | llm -m claude-opus-4-8 \
  "Draft a Slack update from these minutes and list each action item with its owner."

# The whole note as Markdown, transcript included:
ycal note <event-id> --include-transcript --format markdown
```

### Watch

`ycal events` answers "what is on my calendar". `ycal watch` answers "what just
changed" — for a program that has to react rather than read: reschedule a task
it created, cancel one, hand you a link as a meeting starts.

```bash
ycal watch                       # NDJSON on stdout, one event per line, forever
ycal watch --format text         # human-readable lines
ycal watch --interval 30 --to-days 30
```

| Event | Meaning |
| --- | --- |
| `watch-armed` | State was seeded. Changes from **before** this moment were not replayed and will never arrive. |
| `new-invite` | Somebody put a meeting on your calendar. An event you created yourself is not an invitation. Carries attendees (rooms excluded), `meetUrl`, and the times. |
| `time-changed` | It moved. Carries **both** old and new — a consumer has to find the deadline it wrote and replace it. |
| `cancelled` | It is gone, confirmed over consecutive clean polls. |
| `moved-out-of-window` | It left the watched window. **Not** a cancellation. |
| `rsvp-due` | `--rsvp-lead-hours` (24) before it starts, RSVP still `needsAction`. |
| `starting` | `--prep-lead-minutes` (10) before it starts. |
| `watch-error` | Something went wrong — **including what was deliberately not concluded, and why**. |

**Why most of this feature is guard rails.** Google's `events.list` omits
cancelled events rather than flagging them, so a cancellation can only ever be
observed as an *absence* — and a rate-limited calendar, a calendar you hid in
the sidebar, a re-timed recurring series, and the window rolling forward at
midnight all look exactly like one. A naive differ reports phantom
cancellations constantly. So before the word "cancelled" is used, an absence
passes a partial-fetch gate, series pairing on `recurringEventId`, checks
against **both** edges of the window, eviction of calendars no longer watched,
a quarantine of `--quarantine-polls` (2) clean polls, and a mass-vanish
circuit breaker.

Both edges matter, for different reasons. Past the *far* edge is a reschedule
beyond the horizon, reported as `moved-out-of-window`. Off the *near* edge is
not an event at all: a `-1d..+14d` window moves its start forward every
midnight, so everything on the day that drops off the back vanishes at once —
nothing about those meetings changed, your view moved past them. A meeting
still inside the window that disappears is reported normally, whatever else
rolled that night.

Unticking a calendar in the sidebar is the same kind of non-event, and is
passed over in the same silence: your view changed, the calendar did not. That
one is worth spelling out because getting it wrong is not merely noisy — the
mass-vanish breaker does catch the phantom cancellations, but the orphaned
events stay in the baseline and re-trip it on every later poll, so the watcher
stops reporting real cancellations for good. As a backstop for absences
nothing can attribute (an account removed, a shared calendar revoked), the
breaker gives up after 5 consecutive trips on the same absences and adopts the
smaller world as the new baseline — announced as a `watch-error`, and still
without calling any of it a cancellation.

Those two silences are the only ones. Everything else that was deliberately
not concluded arrives as a `watch-error` saying so.

Detection runs only while at least one `ycal watch` is attached, and the
snapshot is persisted to `watch-state.json` in userData. Together those make a
consumer's downtime lossless: on reattach, the first poll diffs against the
last saved snapshot, so everything that changed while it was away arrives at
once rather than being missed.

Multiple watchers share one loop and one state file, and all receive the same
events. The first one's window and interval win; a later watcher asking for
different settings is told so in a `watch-error` rather than silently getting
someone else's.

#### Testing it

```bash
npm run test:watch               # 19 golden-file cases, no GUI/Google/network
npm run test:watch -- bless      # rewrite expectations after a deliberate change
```

Each case in `tests/watch/` is a `.jsonl` of recorded snapshots plus the events
they must produce. `ycal watch --replay <file>` runs the same detection code
offline, with a `"now"` per snapshot so the timers are reproducible. Every case
encodes one way to report a change that never happened — read the diff before
blessing one away.

### Settings and the recording setup

`ycal config` reads and writes the same `settings.json` as the Settings
window, through the same setters, and pushes the change to an open window —
the UI updates live instead of reverting on its next save.

```bash
ycal config list --format text              # every key, current value, "(default)" when unset
ycal config list recorder --format text     # keys starting with "recorder"
ycal config get recorderDiarize.enabled --format text    # → true
ycal config set recorderDiarize.enabled true
ycal config set loadWindow.startMin 480     # minutes from midnight
ycal config set recordingSummaryPrompt ""   # "" clears a text value
```

- Nested prefs use dotted keys (`recorderDiarize.enabled`, `mergeCriteria.matchEnd`,
  `loadWindow.mode`, `loadBands.calmMax`, …). `ycal config list` is the full list.
- Values are checked against the key's type: `true`/`false` (also on/off,
  yes/no, 1/0), a number within range, or one of the listed choices. An
  unknown key or a bad value is an error (exit 1) and nothing is written.
- **Secrets are never printed.** `recorderDiarize.hfToken` and
  `weatherIcsUrl` (feed URLs often carry a key) show only whether they are
  set and their length — `<set, length 37>` in text, `"configured": true,
  "length": 37` in JSON — in `list`, `get` and `set` alike.
- The per-account / per-calendar maps (visibility, roles) and list-valued
  prefs stay GUI-only.

`ycal recorder status` shows what the Settings → Recording grid shows, and
whether the diarize venv's transformers commit matches the one this build
pins. When an upgrade bumps the pin the venv reads `STALE`; rebuild it with:

```bash
ycal recorder setup          # diarize venv only; progress on stderr
ycal recorder setup --all    # + brew install ffmpeg / whisper-cpp + the model
```

Expect minutes, not seconds: a from-scratch build took ~18 min in testing,
most of it cloning the pinned Transformers commit. It runs the very function
the Settings button runs, so the Settings log fills in too. Exit code 1 with the reason on failure. If a setup is already
running (from Settings, or an earlier call), the command follows that run to
its end instead of starting a second one. Interrupting the CLI does not stop
the setup inside yCal.

A recording reaches your other Macs through the Google Drive archive. Uploads
that fail are retried every 30 minutes, and every outcome is logged in
`~/Library/Logs/yCal/recorder.log` (`upload(…)` lines). To repair recordings
from before that, run:

```bash
ycal recorder backfill --dry-run   # what is missing from Drive, and why
ycal recorder backfill             # upload the ones that have a transcript
ycal recorder backfill --reprocess # also transcribe + summarize the rest (slow)
```

The work runs inside yCal, one recording at a time, so the command returns
right away. Each recording goes to the Google account that owns its calendar
event; one no signed-in account can see stays pending instead of being
guessed (an ad-hoc Meet with no calendar event goes to the first account). An upload never replaces a clearly bigger recording of the same
meeting already in Drive (a short retake or the other Mac's stray capture).
When this Mac has a bigger recording of the event, the one Notes shows, even a
slightly bigger one in Drive stays.
Reprocess from the Notes view is the explicit way to replace it; if that upload
fails, the retry replaces it too, unless the note in Drive was uploaded again
in the meantime.

**Several Macs.** A merge made on one Mac shows as one note on the others too,
once its summary is on Drive. Unmerge it on the Mac that merged it, which has the
recordings; the others say which one that is.

- When two Macs merge into the same calendar event, the first one wins and the
  other changes nothing. One that merged offline finds out later: its merged note
  waits on that Mac and goes to Drive once the first is unmerged — unless the
  first Mac's own recording of the event takes the place; then it stays where it
  is, with a notice, and Re-summarize puts it there.
- The others hide recordings only behind the very merged note they are in. When
  another note takes its place on Drive, they are listed again.
- When another Mac has its own recording of a merged event, that recording
  stays there, with a notice, and goes to Drive by itself after the unmerge. If
  the merged note never reaches Drive (its Mac is off), it waits a day at most.
  Deleting it there deletes that recording only: the merged note stays on Drive,
  with its edits, unless you delete it again.
- A recording of the same event made on another Mac is never hidden: only the
  very recordings that are in the merged note are.
- Every Mac needs this version. An older yCal still lists every recording
  beside the merged note, and does not wait with its upload.
- If the Mac that made a merge is gone for good, delete the merged note on any
  other: its recordings, whose own notes are still on Drive, are listed again.

### Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Success |
| 1 | Usage / runtime error (details on stderr) |
| 2 | Not configured, or no accounts signed in |
| 3 | yCal is not running and `--no-launch` / `YCAL_NO_LAUNCH` said not to start it (`bin/ycal` only) |

### Notes

- **Cross-calendar duplicates are collapsed by default.** Same `(title + start)` events on multiple calendars become one row. Pass `--no-dedup` to see all rows.
- **Declined events are hidden by default.** Pass `--include-declined` to include them.
- **Attendees are opt-in.** Pass `--include-attendees`; an invite list is long and most callers never read it. Meeting rooms and equipment arrive as attendees with `"resource": true` — filter them out before calling them people.
- **`recurringEventId` is the stable half of a recurring event's identity.** An instance's `id` embeds its *original* start time, so re-timing a series changes every instance id at once. Anything comparing snapshots over time should pair on `recurringEventId`, or it will read one rescheduled series as a batch of cancellations plus a batch of new invitations.
- **GUI filters apply by default** (read-only, holidays, hidden calendars are dropped). See "Calendar filtering" above for the opt-in flags.
- **Stderr is for diagnostics only.** stdout receives exactly one JSON document (or one text/markdown block). Pipe-safe.
- **A partial fetch is never silent.** If a calendar rate-limits or its account's sign-in expired, the affected calendars are named on stderr *and* in the JSON's `failures`, with `partial: true`. Cancellation can only be observed as an event's *absence* (Google's list omits cancelled events entirely), so a consumer that treats a partial result as authoritative will report phantom cancellations.
- **Default range** for `events` is today through 7 days out. Override with `--from`/`--to`.
- **Caching:** the GUI process keeps a 5-minute calendar-list cache and a 30-second events cache, so back-to-back CLI calls in interactive use are near-instant. Caches are busted on account add/remove.

---

## What's not built (yet)

- Editing, moving or deleting events, and creating all-day or repeating ones (yCal replies to invites and creates single events: see below)
- Google webhook/push-driven Apple Calendar mirroring. Background sync polls
  on launch/focus/every five minutes rather than receiving instant Google
  change notifications.
- Real-time push notifications via Google's webhook channels
- Offline cache / persistent event storage between launches
- Recurring-event editing UI
- Time-zone handling beyond the system zone
- Reminders, adding a video call to a new event
- Search
- Holidays / journal sidebar sections (those were prototype-only mock content)

## Replying to invites and creating events

Off by default: yCal then only reads your calendars. Switch it on in Settings → Accounts (or `ycal config set calendarWrite.enabled true`), then sign in to each Google account again **on each Mac**: Google has to allow one more permission, `calendar.events.owned`, which covers calendars you own and no others.

- **Reply**: Yes / Maybe / No in an event's popover, or in the *Needs your reply* list in the left column. Of a repeating event you choose *This event* or *This and following*. The second says first how many dates it answers (the next 12 months, or the whole series if you haven't said anything to it and it hasn't begun) and which ones stay: earlier dates, and dates you answered by themselves. Google doesn't say which those are, so yCal goes by this: a date you answered with *This event* since the window was opened stays, until you answer from it on. Of the others, these change: dates without an answer, dates with the answer the series itself has, and dates with the same answer as this one if most of the dates after it have it. The rest stay, and so does a date with a note of its own. Over 60 dates, a link opens it in Google Calendar instead.
- **Create**: drag on an empty part of the week or day view, or press + in the toolbar. The guest field suggests people from your own past meetings; anybody else needs a full email address.
- **Undo**: an event with guests waits 5 seconds before anything is sent; closing the window or quitting yCal within them sends nothing. A reply is sent as soon as you press it, also if you close yCal right after. If it can't be sent, your old answer is shown again and a message says so.
- **Note to the organizer**: after Maybe or No, *Add a note* appears under the buttons. It is sent as a second reply.
- When something could not be sent, yCal says so, in the left column too, and keeps showing what Google has.

---

## Project layout

```
src/
├── main/                 # Electron main process (Node)
│   ├── index.ts          # window + IPC registration
│   ├── config.ts         # loads oauth-client.json
│   ├── auth.ts           # OAuth loopback flow
│   ├── tokenStore.ts     # safeStorage-backed account persistence
│   └── calendar.ts       # Google Calendar API client
├── preload/
│   ├── index.ts          # contextBridge → window.ycal
│   └── index.d.ts        # window.ycal type declaration
├── renderer/
│   ├── index.html
│   └── src/
│       ├── main.tsx
│       ├── App.tsx
│       ├── store.ts      # accounts/calendars/events state
│       ├── dates.ts
│       ├── styles.css    # editorial CSS, ported from the design prototype
│       └── components/   # MacTitleBar, Sidebar, MonthGrid, TimeView, …
└── shared/
    └── types.ts          # IPC contract
```

### Intents tests

`npm run test:intents` covers the intents data layer, the summary prompt and the side panel's logic; it needs nothing beyond `npm ci`.
The side panel's in-browser checks (focus back on the map after saving a field, read-only history playback) run separately, because they drive the real renderer in headless Chrome and need `puppeteer-core`, which is not a dependency:

```bash
npm i --no-save puppeteer-core        # or point PUPPETEER_MODULE at an existing install
npm run test:intents-ui
```

It uses the installed Google Chrome and a temporary profile; set `CHROME_PATH` if Chrome is elsewhere.

---

## Privacy & security notes

- The app has read-only access to your Google Calendar unless you switch on *Reply to invites and create events*, and read-only access to your Google Drive, used only to download the Meet recording of a meeting nobody recorded (Notes from Meet recordings); the downloaded video and its audio are deleted once the note is made.
- `ycal config` never prints a secret setting's value — only whether it is set and its length.
- Refresh tokens are encrypted via the OS keystore (Keychain on macOS) before being written to disk.
- The renderer process runs with `contextIsolation: true` and `nodeIntegration: false`. All Google API calls happen in the main process; the renderer only sees event objects via IPC.
- Content Security Policy in the renderer disallows arbitrary network calls — events come from main, fonts from Google Fonts, nothing else.
- 記住講者的聲音 (Settings → Recording, off by default) stores speaker voice vectors — biometric data that can identify a person, though not reconstruct their voice — in `voiceprints.json` and `meeting-voices.json`, which sync like your notes (iCloud / Drive appdata). Clear them in Settings or with `ycal voiceprint clear --yes`. A clear or a forgotten person is synced as a generation marker that is kept forever, so no other Mac — however long it was offline, whatever its clock says — can bring back what that Mac knew when it cleared. (Data another Mac learned that the clearing Mac had never seen — e.g. while the two were out of sync — is not affected; clear again once both are synced.) The only garbage collection: in `meeting-voices.json`, a deleted per-meeting vector's delete marker is dropped after 60 days (`VOICE_TOMBSTONE_RETAIN_MS`); those meetings are past the 30-day window by then and are pruned again if a long-offline Mac re-sends them. The voice model (~28 MB) is downloaded once from Hugging Face when first used.
- The app makes one outbound connection on sign-in (to `accounts.google.com`) and ongoing connections to `googleapis.com`. No telemetry.

To revoke access entirely: <https://myaccount.google.com/permissions>.
