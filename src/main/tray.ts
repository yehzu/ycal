// yCal — macOS menubar tray with next-event title + lead-time notifications.
//
// What this gives the user:
//   * A label on the menubar showing today's next non-declined timed
//     event, with a relative countdown ("12m · Standup") that turns into
//     "now (24m)" while the event is in progress. Once today is empty the
//     label reads "No upcoming" — tomorrow lives in the main window.
//   * A dropdown listing today's remaining events, clickable to jump
//     straight to Google.
//   * A native macOS notification N minutes before each event starts
//     (default 5). Clicking the notification opens the event.
//
// Filtering mirrors the GUI's "agenda" view: active accounts only,
// visible calendars only, "normal"-role calendars only (no read-only
// subscriptions, no holidays). Same shape as the CLI's default — keeps
// the menubar consistent with what you see in yCal's main window.
//
// Refresh cadence:
//   * Initial fetch on startTray().
//   * 60s poll redraws the title (so the countdown ticks down) and
//     re-runs the agenda fetch (covers Google-side changes within a few
//     minutes; the rest is the existing 30s events cache).
//   * Notifications scheduled per-event with setTimeout. We dedupe by
//     event id within a session so the 60s poll doesn't re-fire the
//     same alert. After app restart the dedupe set resets — acceptable
//     for a personal tool, and unlikely to matter since the lead-time
//     window is short.

import {
  app, BrowserWindow, Menu, Notification, Tray, nativeImage, shell,
} from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  invalidateEventsCache, listAccountSummaries, listAllCalendars, listEvents,
} from './calendar';
import { getUiSettings } from './settings';
import { dedupEvents } from '@shared/dedup';
import { DEFAULT_MERGE_CRITERIA } from '@shared/types';
import type { CalendarEvent, RecordingStatus } from '@shared/types';
import { menuBarRecording, missingNow } from '@shared/systemAudioGap';
import { getRecordings, onRecordingsChanged } from './recorderBus';
import {
  getCaptureMic, setCaptureMic, getCaptureVoiceProcessing, setCaptureVoiceProcessing,
} from './device';

const __dirname_ = path.dirname(fileURLToPath(import.meta.url));

const POLL_INTERVAL_MS = 60_000;
// Alert lead time. Hardcoded for the first cut; can move into settings
// later when there's evidence the user wants to tune it.
const NOTIFY_LEAD_MIN = 5;
const TITLE_MAX = 28;

let tray: Tray | null = null;
let pollTimer: NodeJS.Timeout | null = null;
let notifyTimers: NodeJS.Timeout[] = [];
const notifiedIds = new Set<string>();
let mainWindowRef: BrowserWindow | null = null;
let idleIcon: Electron.NativeImage | null = null;
const emptyIcon = nativeImage.createEmpty();
// Mutation-dedupe state. Menu bar managers (Thaw / Bartender / Ice) hook
// every NSStatusItem change to re-evaluate their layout — so an item that
// blindly re-sets its title/menu on every 60s poll (even when nothing
// changed) makes the manager churn, which manifests as the item getting
// "stuck" or jumping slots. We cache the last applied value and only call
// the setter when it genuinely changes.
//
// The image is deliberately NOT mutable. Switching between an empty image
// while a meeting is shown and the yCal icon after it ends makes Thaw treat
// the status item as newly classified and reapply its default hidden section,
// overriding the user's "always visible" placement. A stable image gives
// menu bar managers one durable identity for the lifetime of the Tray.
let lastTitle: string | null = null;
let lastMenuSig: string | null = null;
let menuOpenedAt = 0;

function applyTitle(title: string): void {
  if (!tray || lastTitle === title) return;
  lastTitle = title;
  tray.setTitle(title);
}

// Structural fingerprint of a menu template: labels + type + enabled +
// checked, recursing into submenus. Click handlers are intentionally
// excluded — they capture per-refresh event objects that differ by
// identity but point at the same htmlLink, so skipping a rebuild when the
// fingerprint matches keeps behaviour identical while avoiding the churn.
function menuSignature(items: Electron.MenuItemConstructorOptions[]): string {
  return JSON.stringify(items.map((it) => [
    it.label ?? '', it.type ?? '', it.enabled ?? true, it.checked ?? false,
    it.submenu ? menuSignature(it.submenu as Electron.MenuItemConstructorOptions[]) : '',
  ]));
}
// Cached at module load so stop() can SIGTERM in-flight ffmpeg from the
// tray menu. Resolved lazily to dodge the meetRecorder ↔ tray import
// cycle that would otherwise need an explicit bus for one function.
let stopFn: ((eventId: string) => Promise<void>) | null = null;
// Lazily-resolved audio-device helpers (same cycle-break as stopFn). The
// getter returns the cached device-name list synchronously for menu build;
// the refresher re-warms it on a TTL when the menu is rebuilt.
let listAudioDevicesFn: (() => string[]) | null = null;
let refreshAudioDevicesFn: ((force?: boolean) => Promise<string[]>) | null = null;
let unsubscribeBus: (() => void) | null = null;

// Resolve a bundled tray asset. In dev we sit at <repo>/out/main/index.js,
// so build/tray/* is three dirs up. In a packaged build electron-builder's
// extraResources put the same files at <Resources>/tray/*.
function loadIdleIcon(): Electron.NativeImage | null {
  const candidates = [
    path.join(process.resourcesPath ?? '', 'tray', 'tray-iconTemplate.png'),
    path.join(__dirname_, '..', '..', 'build', 'tray', 'tray-iconTemplate.png'),
  ];
  for (const p of candidates) {
    try {
      if (!p || !fs.existsSync(p)) continue;
      const img = nativeImage.createFromPath(p);
      if (img.isEmpty()) continue;
      img.setTemplateImage(true);
      return img;
    } catch { /* try next */ }
  }
  return null;
}

export function startTray(mainWindow: BrowserWindow): void {
  // Tray API ships on all three desktop platforms but our visual + UX
  // assumptions (top-of-screen menubar, NSStatusItem-style dropdown) only
  // hold on macOS. Skip elsewhere rather than ship a half-broken UI.
  if (process.platform !== 'darwin') return;
  if (tray) return;
  mainWindowRef = mainWindow;

  // Keep one stable image for the lifetime of this Tray. Thaw and similar
  // menu bar managers persist section placement against the status item's
  // observed identity; swapping image modes after a meeting can cause them
  // to classify yCal again and move it back into their default hidden area.
  // Upcoming/recording state is expressed only through the adjacent title.
  idleIcon = loadIdleIcon();
  tray = new Tray(idleIcon ?? emptyIcon);
  const initialTitle = idleIcon ? '' : ' yCal';
  tray.setTitle(initialTitle);
  lastTitle = initialTitle;
  tray.setToolTip('yCal — upcoming events');

  // Left-click should open the dropdown (default macOS behaviour for
  // tray icons with a context menu). Double-click brings the main
  // window forward — handy when the user just wants to hop back.
  tray.on('double-click', () => focusMainWindow());

  // Resolve the stop fn lazily to break the meetRecorder ↔ tray cycle.
  // import() is async + cached; we drop the result into a module ref so
  // the menu item handler can fire it synchronously without awaiting.
  void import('./meetRecorder').then((m) => {
    stopFn = m.stopRecordingManual;
    listAudioDevicesFn = m.getAudioInputDevices;
    refreshAudioDevicesFn = m.refreshAudioInputDevices;
    void m.refreshAudioInputDevices(true);   // warm before first menu open
  });
  // Refresh whenever the recording state transitions — that's how the
  // "● Rec" title and the menu's recording rows stay live without our
  // 60s poll.
  unsubscribeBus = onRecordingsChanged(() => { void refresh(); });

  void refresh();
  pollTimer = setInterval(() => { void refresh(); }, POLL_INTERVAL_MS);
}

export function stopTray(): void {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  if (unsubscribeBus) { unsubscribeBus(); unsubscribeBus = null; }
  for (const t of notifyTimers) clearTimeout(t);
  notifyTimers = [];
  notifiedIds.clear();
  if (tray) { tray.destroy(); tray = null; }
  mainWindowRef = null;
  idleIcon = null;
  stopFn = null;
  lastTitle = null;
  lastMenuSig = null;
}

// External hook: call when the user adds/removes an account or toggles
// calendars so the next refresh reflects it immediately. The main IPC
// handlers can wire this in if they want — for now we rely on the 60s
// poll, which is fast enough for personal use.
export function refreshTraySoon(): void {
  if (!tray) return;
  void refresh();
}

function focusMainWindow(): void {
  const win = mainWindowRef;
  if (!win || win.isDestroyed()) {
    // Re-launch the main window if it's been closed (Cmd-W on macOS).
    // We don't track this here — let the existing `activate` handler in
    // index.ts do it by emitting `app.activate`.
    if (process.platform === 'darwin') app.dock?.show();
    app.emit('activate');
    return;
  }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

async function fetchAgenda(): Promise<CalendarEvent[]> {
  const accounts = listAccountSummaries();
  if (accounts.length === 0) return [];
  const allCals = await listAllCalendars({ keep: 'events' });
  const ui = getUiSettings();

  const targets = allCals.filter((c) => {
    if (ui.accountsActive[c.accountId] === false) return false;
    const k = `${c.accountId}|${c.id}`;
    const visible = ui.calVisible[k] ?? c.selected;
    if (!visible) return false;
    const role = ui.calRoles[k] ?? 'normal';
    return role === 'normal';
  });
  if (targets.length === 0) return [];

  const calendarIds = Array.from(new Set(targets.map((c) => c.id)));
  const pairKeys = new Set(targets.map((c) => `${c.accountId}|${c.id}`));

  // Look ahead 36 hours so the menubar still has something useful right
  // before midnight (the next morning's first meeting, for example).
  const now = new Date();
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const end = new Date(now.getTime() + 36 * 60 * 60 * 1000);

  const fetch = await listEvents({
    timeMin: start.toISOString(),
    timeMax: end.toISOString(),
    calendarIds,
  }, { keep: 'events' });
  // Tray surfaces the next event; failures don't need a banner here, the
  // main window already shows them. Silently consume the failure array.
  let events = fetch.events.filter((ev) => pairKeys.has(`${ev.accountId}|${ev.calendarId}`));
  events = dedupEvents(events, allCals, ui.mergeCriteria ?? DEFAULT_MERGE_CRITERIA);
  events = events.filter((ev) => ev.rsvp !== 'declined');
  // All-day events are noise on the menubar — they don't have a "starts
  // in N min" semantic. The dropdown still includes them under their
  // calendar source if the user opens it.
  const timed = events.filter((ev) => !ev.allDay);
  // Sort by epoch ms, not lexicographically: ISO strings with different
  // timezone offsets (e.g. "T10:00+08:00" vs "T05:00Z") would otherwise
  // come out in the wrong order even when they represent the same wall
  // moment relative to each other.
  timed.sort((a, b) => new Date(a.start).getTime() - new Date(b.start).getTime());
  return timed;
}

function findCurrentOrNext(events: CalendarEvent[]): CalendarEvent | null {
  const now = Date.now();
  const todayKey = new Date().toLocaleDateString();
  // Restrict to today: an empty afternoon shouldn't make the menubar
  // surface tomorrow morning's first meeting. "No upcoming" is the right
  // signal — tomorrow lives in the main calendar window.
  const onToday = events.filter(
    (ev) => new Date(ev.start).toLocaleDateString() === todayKey,
  );
  // Prefer "in progress right now" — it's what the user is actually in.
  for (const ev of onToday) {
    const startMs = new Date(ev.start).getTime();
    const endMs = new Date(ev.end).getTime();
    if (startMs <= now && endMs > now) return ev;
  }
  for (const ev of onToday) {
    if (new Date(ev.start).getTime() > now) return ev;
  }
  return null;
}

function formatTime(iso: string): string {
  return new Date(iso).toLocaleTimeString(undefined, {
    hour: 'numeric', minute: '2-digit',
  });
}

function recordingWords(rec: RecordingStatus): string {
  const missing = missingNow(rec)?.short;
  if (!missing) return '● Recording';
  if (missing === 'mic only') return '⚠ Recording the microphone only';
  return missing === 'no mic' ? '⚠ Recording without your microphone' : '⚠ Recording, but no sound comes in';
}

function truncate(s: string, n: number): string {
  if (s.length <= n) return s;
  return s.slice(0, n - 1).trimEnd() + '…';
}

function formatTrayLabel(next: CalendarEvent | null): string {
  if (!next) return ' No upcoming';
  const now = Date.now();
  const startMs = new Date(next.start).getTime();
  const endMs = new Date(next.end).getTime();
  let prefix: string;
  if (startMs <= now && endMs > now) {
    const minsLeft = Math.max(1, Math.round((endMs - now) / 60_000));
    prefix = `now ${minsLeft}m`;
  } else {
    const minsTo = Math.round((startMs - now) / 60_000);
    if (minsTo <= 0) prefix = 'now';
    else if (minsTo < 60) prefix = `${minsTo}m`;
    else if (minsTo < 24 * 60) prefix = formatTime(next.start);
    else prefix = `tomorrow ${formatTime(next.start)}`;
  }
  return ` ${prefix} · ${truncate(next.title, TITLE_MAX)}`;
}

async function refresh(): Promise<void> {
  if (!tray) return;
  // Bust the events cache once per minute so we pick up Google-side
  // edits without waiting for the next renderer focus event. The cache
  // exists to amortize back-to-back calls within a single user gesture,
  // not to defer long-running periodic refreshes.
  invalidateEventsCache();

  let events: CalendarEvent[] = [];
  try {
    events = await fetchAgenda();
  } catch (e) {
    console.error('[yCal tray] fetch failed', e);
  }

  const recordings = getRecordings();
  const rec = menuBarRecording(recordings, menuOpenedAt, Date.now());

  if (rec) {
    // Keep the stable yCal icon and add a leading dot to make recording
    // state unmistakable. The icon costs a little width, but avoiding an
    // image swap is what preserves the user's Thaw placement after the
    // meeting ends.
    applyTitle(` ${rec.mark} ${truncate(rec.title, TITLE_MAX)}`);
  } else {
    const next = findCurrentOrNext(events);
    if (next) {
      applyTitle(formatTrayLabel(next));
    } else if (idleIcon) {
      applyTitle('');
    } else {
      // Icon failed to load (shouldn't happen in a packaged build) — fall
      // back to the original text-only label so the menubar still works.
      applyTitle(formatTrayLabel(null));
    }
  }
  const template = buildMenu(events, recordings);
  const sig = menuSignature(template);
  if (sig !== lastMenuSig) {
    lastMenuSig = sig;
    const menu = Menu.buildFromTemplate(template);
    // Opening the menu is how the user has seen "✗ Rec stopped".
    menu.on('menu-will-show', () => { menuOpenedAt = Date.now(); });
    // Not at once: the click on an item arrives after this, and a new menu
    // would take the item away from under it.
    menu.on('menu-will-close', () => { setTimeout(() => { void refresh(); }, 500); });
    tray.setContextMenu(menu);
  }
  scheduleNotifications(events);
}

function buildMenu(
  events: CalendarEvent[], recordings: RecordingStatus[],
): Electron.MenuItemConstructorOptions[] {
  const todayKey = new Date().toLocaleDateString();
  const items: Electron.MenuItemConstructorOptions[] = [];

  // Recording state goes at the very top so it's the first thing the
  // user sees when the menu opens. Mix of states (recording in progress,
  // post-process still running, recently done) all show with the right
  // verb + action.
  if (recordings.length > 0) {
    for (const rec of recordings) {
      const t = truncate(rec.title || 'Meeting', 36);
      if (rec.state === 'recording') {
        const mins = Math.max(0, Math.round((Date.now() - rec.startedAt) / 60_000));
        items.push({
          label: `${recordingWords(rec)} — ${t} · ${mins}m`,
          enabled: false,
        });
        items.push({
          label: '    Stop recording',
          click: () => { if (stopFn) void stopFn(rec.eventId); },
        });
      } else if (rec.state === 'processing') {
        items.push({ label: `⋯ Transcribing — ${t}`, enabled: false });
      } else if (rec.state === 'done') {
        const summary = rec.summaryFile;
        items.push({
          label: `✓ Notes ready — ${t}`,
          click: () => { if (summary) void shell.openPath(summary); },
          enabled: !!summary,
        });
      } else if (rec.state === 'failed') {
        items.push({
          label: `✗ Failed — ${t}`,
          enabled: false,
        });
      }
    }
    items.push({ type: 'separator' });
  }

  // Per-device capture controls — pick the mic + toggle echo-cancellation
  // for the NEXT recording (changes lock in at each recording's start, so
  // set this before a meeting begins). Fire a stale-refresh of the device
  // list so it stays current without blocking the menu build.
  if (refreshAudioDevicesFn) void refreshAudioDevicesFn();
  const curMic = getCaptureMic();
  const vpDevice = getCaptureVoiceProcessing();
  const effVoiceProc = vpDevice === undefined
    ? (getUiSettings().recordingVoiceProcessing ?? false)
    : vpDevice;
  const devices = listAudioDevicesFn ? listAudioDevicesFn() : [];
  const capSub: Electron.MenuItemConstructorOptions[] = [
    {
      label: 'System default',
      type: 'radio',
      checked: !curMic,
      click: () => { setCaptureMic(null); void refresh(); },
    },
  ];
  for (const name of devices) {
    capSub.push({
      label: name,
      type: 'radio',
      checked: curMic === name,
      click: () => { setCaptureMic(name); void refresh(); },
    });
  }
  if (devices.length === 0) {
    capSub.push({ label: 'Detecting microphones…', enabled: false });
  }
  capSub.push({ type: 'separator' });
  capSub.push({
    label: 'Echo-cancel (Voice Isolation)',
    type: 'checkbox',
    checked: effVoiceProc,
    click: () => { setCaptureVoiceProcessing(!effVoiceProc); void refresh(); },
  });
  items.push({
    label: `Capture: ${curMic ?? 'System default'}${effVoiceProc ? ' · echo-cx' : ''}`,
    submenu: capSub,
  });
  items.push({ type: 'separator' });

  // Today only, and only events that haven't ended yet — past entries
  // are noise, and tomorrow's events live in the main calendar window.
  const now = Date.now();
  const todayUpcoming = events.filter((ev) => {
    if (new Date(ev.end).getTime() <= now) return false;
    return new Date(ev.start).toLocaleDateString() === todayKey;
  });

  if (todayUpcoming.length === 0) {
    items.push({ label: 'No more events today', enabled: false });
  } else {
    for (const ev of todayUpcoming.slice(0, 12)) {
      const time = formatTime(ev.start);
      items.push({
        label: `${time}  ${truncate(ev.title, 36)}`,
        click: () => {
          if (ev.htmlLink) void shell.openExternal(ev.htmlLink);
          else focusMainWindow();
        },
      });
      // Indented "Join" sub-item for events with a video conference link.
      // meetUrl is stored protocol-stripped, so re-add https:// before
      // handing it to the OS.
      if (ev.meetUrl) {
        const url = /^https?:\/\//i.test(ev.meetUrl) ? ev.meetUrl : `https://${ev.meetUrl}`;
        const label = ev.meetLabel ? `Join ${ev.meetLabel}` : 'Join Meet';
        items.push({
          label: `    ↳ ${label}`,
          click: () => { void shell.openExternal(url); },
        });
      }
    }
  }

  items.push({ type: 'separator' });
  items.push({ label: 'Open yCal', click: () => focusMainWindow() });
  items.push({ label: 'Quit yCal', role: 'quit' });
  return items;
}

function scheduleNotifications(events: CalendarEvent[]): void {
  for (const t of notifyTimers) clearTimeout(t);
  notifyTimers = [];
  if (!Notification.isSupported()) return;

  const now = Date.now();
  const cutoff = now + 24 * 60 * 60 * 1000;
  for (const ev of events) {
    if (notifiedIds.has(ev.id)) continue;
    const startMs = new Date(ev.start).getTime();
    if (startMs <= now) continue;        // already started; no lead-time ping
    if (startMs > cutoff) continue;       // far future; reschedule on next poll
    const fireAt = startMs - NOTIFY_LEAD_MIN * 60_000;
    const delay = Math.max(0, fireAt - now);
    const id = ev.id;
    const captured = ev;
    const timer = setTimeout(() => {
      notifiedIds.add(id);
      try {
        const n = new Notification({
          title: captured.title,
          body: `Starts in ${NOTIFY_LEAD_MIN} min · ${formatTime(captured.start)}`,
          silent: false,
        });
        n.on('click', () => {
          if (captured.htmlLink) void shell.openExternal(captured.htmlLink);
          else focusMainWindow();
        });
        n.show();
      } catch (e) {
        console.error('[yCal tray] notification failed', e);
      }
    }, delay);
    notifyTimers.push(timer);
  }
}
