// meetDetector — polls macOS for "is the user currently in a Google
// Meet". Used by the recorder's "active Meet" trigger mode (the
// reality-detecting option from the design discussion): instead of
// starting/stopping recordings off calendar event.start/event.end times,
// we follow the actual Meet tab so meetings that delay or overrun are
// captured fully.
//
// Signal: any visible window whose title contains "Meet - " (the format
// Google Meet uses for its tab title) or the literal "meet.google.com"
// URL. AppleScript queries System Events; macOS prompts for Automation
// permission on first run (NSAppleEventsUsageDescription is already in
// our Info.plist, and the same osascript path is used elsewhere in the
// app so the user may have granted it already).
//
// Polling cadence: 20s while the OS isn't in a Meet, 10s while it is —
// faster cadence in-session so we react to the user tabbing away (i.e.
// meeting ending) within ~30s after the debounce.
//
// Second signal: a Meet tab only proves a meeting PAGE is open — Arc syncs
// tabs to the other Mac, and the "You left the meeting" page keeps the room
// URL. So once a tab is found, micUsage asks whether a browser here has the
// mic open; one that doesn't means no call, and the probe reports not-in-
// Meet. Muting keeps the capture open, leaving releases it. If the mic
// probe can't answer (null) the tab alone decides, as it always did.
//
// A tab whose browser has the mic closed still reports not-in-Meet, but the
// signal now says so: it carries `roomTab` (the room codes open in Chrome /
// Arc / Zen / Firefox, and which of them is a window's selected tab). The
// recorder's room mode decides what that means — Companion mode in a meeting
// room looks exactly like this. See @shared/roomMode.
//
// Zen and Firefox can't be scripted; their rooms come from their session file
// (firefoxTabs.ts), and only once the mic is closed. While a call holds the
// mic they are still followed by window title (@shared/backToBack).
//
// Debounce: a single negative probe doesn't stop the recording. Users
// briefly tab to another app during meetings (Slack, Notion, browser
// other tabs); without debounce we'd flicker the recording state.
// 90s sustained "no Meet" tips us into the stopped state.

import { execFile } from 'node:child_process';
import type { RecorderMeetSignal, RecorderRoomTab } from '@shared/types';
import {
  OFF_DEBOUNCE_MS, createSingleFlight, meetCodeOf, parseRoomTabs, probeErrorMeansNoBrowser, targetedProbeVerdict,
} from '@shared/roomMode';
import { pickSelectedRoomCode } from '@shared/backToBack';
import { probeFirefoxRoomTabs } from './firefoxTabs';
import { probeBrowserMic } from './micUsage';

const POLL_MS_IDLE = 20_000;
const POLL_MS_ACTIVE = 10_000;

// Detection runs as THREE separate osascript invocations rather than
// one stitched-together script. Each per-browser block references
// terminology (like `active tab`) that only resolves when the matching
// app is installed; if Chrome isn't on the machine, AppleScript fails
// at COMPILE time with "Expected end of line but found property",
// killing the entire stitched script before any conditional runs.
// Splitting lets us catch the compile error per-browser and move on.
//
// Order: System Events first (always succeeds, catches the common
// cases — bundle id, process name, title patterns), then per-browser
// URL probes for cases where the Meet PWA window is owned by the
// browser itself.

// Pass 1: System Events. No browser terminology, always loads.
const SYSTEM_EVENTS_PROBE = `tell application "System Events"
  set procs to (processes whose visible is true)
  repeat with proc in procs
    try
      set pname to (name of proc) as text
      if pname is "Meet" or pname is "Google Meet" or pname is "Meet — Google Workspace" then
        return "yes:proc:" & pname
      end if
    end try
    try
      set bid to (bundle identifier of proc) as text
      if bid contains "google.meet" then return "yes:bundle:" & bid
    end try
    try
      repeat with winRef in (every window of proc)
        set wname to (name of winRef) as text
        if wname starts with "Meet - " then return "yes:title:" & wname
        if wname contains "meet.google.com" then return "yes:url:" & wname
      end repeat
    end try
  end repeat
  return "no"
end tell`;

// Pass 2: Google Chrome. Iterate every tab of every window — the
// active-tab-only version misses Meet sessions that the user has open
// in a background tab or a non-focused Arc/Chrome split-view pane.
// Active tab gets checked first so "I'm in the Meet right now" wins
// over "I left a Meet tab open in another window".
const CHROME_PROBE = `tell application "Google Chrome"
  if not running then return "no"
  repeat with winIdx from 1 to count of windows
    try
      set urlText to (URL of active tab of window winIdx) as text
      if urlText contains "meet.google.com" then return "yes:chrome:" & urlText
    end try
    try
      repeat with tabRef in tabs of window winIdx
        try
          set urlText to (URL of tabRef) as text
          if urlText contains "meet.google.com" then return "yes:chrome:" & urlText
        end try
      end repeat
    end try
  end repeat
  return "no"
end tell`;

// Pass 3: Arc. Same shape, with the same active-tab-first + all-tabs
// fallback. The user's Arc setup uses split-view (two tabs side-by-
// side per window); active-tab only returns the focused one, but the
// Meet tab can be the OTHER half of the split — so we have to walk
// the full tab list to catch it.
const ARC_PROBE = `tell application "Arc"
  if not running then return "no"
  repeat with winIdx from 1 to count of windows
    try
      set urlText to (URL of active tab of window winIdx) as text
      if urlText contains "meet.google.com" then return "yes:arc:" & urlText
    end try
    try
      repeat with tabRef in tabs of window winIdx
        try
          set urlText to (URL of tabRef) as text
          if urlText contains "meet.google.com" then return "yes:arc:" & urlText
        end try
      end repeat
    end try
  end repeat
  return "no"
end tell`;

// Room-tab probe, run only when a Meet tab was found with the browser mic
// closed. Lists every meet.google.com tab as `tab|<url>` and each window's
// selected one as `active|<url>` too — "selected" is what separates the tab
// somebody is looking at from one Arc merely synced into the sidebar — and
// the front window's (window 1) as `front|<url>`. `|` rather than a tab
// character: inside these tell blocks `tab` is a class.
const roomTabsProbe = (app: 'Google Chrome' | 'Arc'): string => `tell application "${app}"
  if not running then return ""
  set output to ""
  repeat with winIdx from 1 to count of windows
    try
      set urlText to (URL of active tab of window winIdx) as text
      if urlText contains "meet.google.com" then
        if winIdx is 1 then
          set output to output & "front|" & urlText & linefeed
        else
          set output to output & "active|" & urlText & linefeed
        end if
      end if
    end try
    try
      repeat with tabRef in tabs of window winIdx
        try
          set urlText to (URL of tabRef) as text
          if urlText contains "meet.google.com" then set output to output & "tab|" & urlText & linefeed
        end try
      end repeat
    end try
  end repeat
  return output
end tell`;

// Which app is frontmost. With a browser's front window this says what the
// person at this Mac is looking at; a selected tab in a window on another
// Space, or behind everything, is not that.
const FRONTMOST_APP_PROBE = 'tell application "System Events" to get name of first application process whose frontmost is true';

// Is this app frontmost, then its windows' titles, front one first.
const windowsOfProbe = (app: string): string => `tell application "System Events"
  set proc to first application process whose name is "${app}"
  set output to ((frontmost of proc) as text)
  repeat with nameRef in (get name of every window of proc)
    set wname to contents of nameRef
    if class of wname is not text then set wname to ""
    set output to output & linefeed & wname
  end repeat
  return output
end tell`;

// Diagnostic dumps. Three independent osascript invocations — each
// section is reported separately so a compile failure in one (browser
// not installed) doesn't void the others.
const DIAGNOSE_SYSTEM_EVENTS = `set output to ""
tell application "System Events"
  set procs to (processes whose visible is true)
  set output to output & "=== VISIBLE PROCESSES (" & (count of procs) & ") ===" & linefeed
  repeat with proc in procs
    try
      set pname to (name of proc) as text
      set bid to ""
      try
        set bid to (bundle identifier of proc) as text
      end try
      set winSummary to ""
      try
        set winNames to name of every window of proc
        repeat with winName in winNames
          if winSummary is not "" then set winSummary to winSummary & " | "
          set winSummary to winSummary & (winName as text)
        end repeat
      end try
      set output to output & pname & "  [" & bid & "]  -- " & winSummary & linefeed
    end try
  end repeat
end tell
return output`;

// Dump ALL tab URLs per window, not just the active one. That way the
// "google meet test" tab the user has open behind their split-view
// foreground will actually show up in the diagnostic and we can see
// whether the URL really is meet.google.com (vs. a Google search
// result for the string "google meet test").
const DIAGNOSE_CHROME = `tell application "Google Chrome"
  if not running then return "(not running)"
  set output to ""
  set winCount to count of windows
  if winCount is 0 then return "(no windows)"
  repeat with winIdx from 1 to winCount
    set output to output & "  window " & winIdx & ":" & linefeed
    try
      set urlText to (URL of active tab of window winIdx) as text
      set output to output & "    [active] " & urlText & linefeed
    end try
    try
      repeat with tabRef in tabs of window winIdx
        try
          set tabUrl to (URL of tabRef) as text
          set output to output & "    " & tabUrl & linefeed
        end try
      end repeat
    end try
  end repeat
  return output
end tell`;

const DIAGNOSE_ARC = `tell application "Arc"
  if not running then return "(not running)"
  set output to ""
  set winCount to count of windows
  if winCount is 0 then return "(no windows)"
  repeat with winIdx from 1 to winCount
    set output to output & "  window " & winIdx & ":" & linefeed
    try
      set urlText to (URL of active tab of window winIdx) as text
      set output to output & "    [active] " & urlText & linefeed
    end try
    try
      repeat with tabRef in tabs of window winIdx
        try
          set tabUrl to (URL of tabRef) as text
          set output to output & "    " & tabUrl & linefeed
        end try
      end repeat
    end try
  end repeat
  return output
end tell`;

// Re-export so the recorder module can still import MeetSignal from
// the same place. The structural type is owned by @shared/types so the
// renderer can show the same field-by-field detail in Settings.
export type MeetSignal = RecorderMeetSignal;

let pollTimer: NodeJS.Timeout | null = null;
let state: MeetSignal = { inMeet: false, title: null, source: null, lastProbedAt: 0 };
let outSince = 0;
const listeners = new Set<(s: MeetSignal) => void>();

function runScript(script: string, timeout = 5_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/osascript', ['-e', script], { timeout }, (err, stdout, stderr) => {
      if (err && (err as { killed?: boolean }).killed) {
        // Timed out: say so plainly — err.message would be the whole
        // command line, which nobody should pattern-match on.
        reject(new Error('osascript timed out'));
        return;
      }
      if (err) {
        // Surface the AppleScript compile error so callers can decide
        // whether to swallow it (per-browser probe failing because the
        // app isn't installed) or surface it (real bug).
        const detail = String(stderr || err.message || '').trim();
        reject(new Error(detail));
        return;
      }
      resolve(String(stdout).trim());
    });
  });
}

// Meeting-room URLs follow the shape meet.google.com/<aaa-bbbb-ccc>
// (three lowercase-letter groups, 3-4 chars each, separated by dashes).
// Non-meeting paths like /landing, /new, /lookup, /about don't match,
// and the bare https://meet.google.com homepage has no path at all.
// Returning false for those keeps the recorder from spinning up while
// the user is just idling on the Meet home page.
function looksLikeMeetingUrl(text: string): boolean {
  const m = /meet\.google\.com\/([^\s?#]+)/i.exec(text);
  if (!m) return false;
  const first = m[1].toLowerCase().replace(/^\/+/, '').split('/')[0];
  if (!first) return false;
  return /^[a-z]{3,4}-[a-z]{3,4}-[a-z]{3,4}$/.test(first);
}

// Pull the room code out of a meet URL — the part after meet.google.com/
// that looks like aaa-bbbb-ccc. Tolerates query strings, fragments,
// trailing slashes, and various URL shapes Google emits (e.g.
// "https://meet.google.com/lookup/abc-defg-hij" or the bare code).
export function extractMeetCode(url: string | null | undefined): string | null {
  return meetCodeOf(url);
}

// "Meet - <something>" tab title — real meetings render the meeting
// subject or code here, while the PWA on its landing page shows
// "Meet - Google Workspace". Filter that one explicitly.
function isMeetingTitle(title: string): boolean {
  const m = /^Meet\s*-\s*(.+?)\s*$/.exec(title);
  if (!m) return false;
  const subject = m[1].trim();
  return !/^google workspace$/i.test(subject);
}

function parseYes(raw: string, lastProbedAt: number): MeetSignal | null {
  // Format: "yes:<source>:<detail>" — parse the two colon-separated
  // segments. Source is one of proc/bundle/title/url/chrome/arc.
  const rest = raw.slice(4);
  const colonIdx = rest.indexOf(':');
  const source = colonIdx > 0 ? rest.slice(0, colonIdx) : 'unknown';
  const title = colonIdx > 0 ? rest.slice(colonIdx + 1).trim() : rest;

  // URL-based sources: must look like a real meeting room. Without
  // this check, every visit to meet.google.com (landing, new, lookup,
  // homepage) flips the detector to "in meet" and the recorder spins
  // up against the user's intent. Returning null lets probe() fall
  // through to the next pass.
  if (source === 'chrome' || source === 'arc' || source === 'url') {
    if (!looksLikeMeetingUrl(title)) return null;
  }
  // Browser tab-title source: same idea, reject "Meet - Google
  // Workspace" (PWA landing page chrome).
  if (source === 'title') {
    if (!isMeetingTitle(title)) return null;
  }

  return { inMeet: true, source, title, lastProbedAt };
}

// The tab probe, then the mic gate on top of a hit. A tab whose browser
// has the mic closed comes back inMeet=false with micInCall=false, which
// tick() debounces like any other negative — plus `roomTab`, so the
// recorder can tell "no Meet" from "a Meet tab without the mic".
async function probe(): Promise<MeetSignal> {
  const tab = await probeTabs();
  if (!tab.inMeet) {
    micHeldSince = null;
    if (!state.inMeet) micClosedSince = null;
    // A Zen / Firefox tab behind another one has no window title. Under a
    // call known by its title until now, look for it: the green room may have
    // gone into Companion mode with the notes in front.
    const roomTab = state.inMeet && state.source === 'title' && !state.roomCode ? await hiddenRoomTab(tab) : null;
    return roomTab ? { ...tab, roomTab } : tab;
  }
  const micInCall = await probeBrowserMic();
  const firstLook = micClosedSince === null && !state.inMeet;
  if (micInCall !== false) micClosedSince = null;
  else micClosedSince ??= tab.lastProbedAt;
  if (micInCall !== true) micHeldSince = null;
  else if (micHeldSince === null) micHeldSince = tab.lastProbedAt;
  if (micInCall === false) {
    // Zen / Firefox, first look, no call before it: a page still loading has
    // no mic yet either. A second look decides, or an ordinary call would
    // start as a room session.
    const roomTab = await probeRoomTab(tab, firstLook);
    if (!roomTab) return { inMeet: false, title: null, source: null, lastProbedAt: tab.lastProbedAt, tabProbe: 'unknown' };
    return { inMeet: false, title: null, source: null, lastProbedAt: tab.lastProbedAt, micInCall, roomTab, tabProbe: 'ok' };
  }
  // The System Events pass runs first and wins whenever the Meet tab is in
  // front — and a window title names no room. Without the room, a walk from
  // one meeting straight into the next is invisible exactly when the new
  // meeting is on screen. So ask the browsers which room is selected.
  const roomCode = tab.source === 'title' ? await selectedRoomCode(tab.title) : null;
  // Zen / Firefox: for a room session that goes on as a call, nothing else —
  // whether a call moved is still told by the title.
  const fileRoom = tab.source === 'title' && !roomCode && micInCall === true ? await firefoxRoomOnScreen() : null;
  return { ...tab, micInCall, roomCode, fileRoom, micHeldSince };
}

/** Is this room, seen in Zen or Firefox before, certainly open in no tab there? Neither running: it is. */
export async function firefoxSaysClosed(code: string): Promise<boolean> {
  const { byApp, unanswered } = await probeFirefoxRoomTabs();
  return !unanswered && ![...byApp.values()].some((r) => r.codes.includes(code));
}

async function firefoxRoomOnScreen(): Promise<string | null> {
  const { byApp, unanswered } = await probeFirefoxRoomTabs();
  const latest = [...byApp.values()].map((r) => r.latest).filter((c) => c !== null);
  return !unanswered && latest.length === 1 ? latest[0] : null;
}

// Since when every look at a Meet, on screen or behind, found the mic closed.
let micClosedSince: number | null = null;

// The rooms of a Meet no window shows, if the mic was closed by the time it
// went out of sight and has stayed so; null leaves the negative as it was.
async function hiddenRoomTab(tab: MeetSignal): Promise<RecorderRoomTab | null> {
  if (await probeBrowserMic() !== false) { micClosedSince = null; return null; }
  micClosedSince ??= tab.lastProbedAt;
  if (outSince !== 0 && micClosedSince > outSince) return null;
  const roomTab = await probeRoomTab(tab);
  return roomTab && (roomTab.codes.length > 0 || roomTab.unanswered) ? { ...roomTab, hidden: true } : null;
}

// Since when every probe has found the browser holding the mic.
let micHeldSince: number | null = null;

// The room behind a "Meet - …" window title: two more osascript calls, so
// the answer is kept per title for a short while (the detector probes every
// 10 s during a call). A failure, or two candidate tabs, leaves the signal
// title-only, as it always was.
const ROOM_CODE_TTL_MS = 30_000;
let roomCodeCache: { title: string | null; code: string | null; at: number } | null = null;
async function selectedRoomCode(title: string | null): Promise<string | null> {
  const now = Date.now();
  if (roomCodeCache && roomCodeCache.title === title && now - roomCodeCache.at < ROOM_CODE_TTL_MS) {
    return roomCodeCache.code;
  }
  let code: string | null = null;
  try { code = pickSelectedRoomCode(await probeRoomTabs()); } catch { /* stays title-only */ }
  roomCodeCache = { title, code, at: now };
  return code;
}

// Which rooms are open, and which are on screen. A browser that isn't
// installed or doesn't answer contributes nothing; the tab probe's own hit
// is folded in when it carried a URL, so a room found there is never lost
// to a failed script here.
// `skipFirefox`: leave out what a session file names; null if that was all.
async function probeRoomTab(tab: MeetSignal, skipFirefox = false): Promise<RecorderRoomTab | null> {
  const [found, firefox] = await Promise.all([probeRoomTabs(), probeFirefoxRoomTabs()]);
  const codes = new Set<string>(found?.codes ?? []);
  const activeCodes = new Set<string>(found?.activeCodes ?? []);
  const behindCodes = new Set<string>(found?.codes ?? []);   // those on screen are taken out below
  const own = tab.source === 'title' ? null : meetCodeOf(tab.title);
  if (own) codes.add(own);
  let frontCodes = found?.frontCodes ?? null;
  if (skipFirefox && [...firefox.byApp.values()].some((r) => r.codes.length > 0)) {
    if (codes.size === 0) return null;
    firefox.byApp.clear();
  }
  if (firefox.byApp.size > 0) {
    frontCodes ??= [];
    for (const [app, rooms] of firefox.byApp) {
      for (const c of rooms.codes) { codes.add(c); firefoxRooms.add(c); }
      if (!rooms.latest) continue;
      try {
        const [frontmost, ...titles] = (await runScript(windowsOfProbe(app))).split(/[\r\n]+/);
        const shown = titles.filter(isMeetingTitle).length;
        if (shown > 0) activeCodes.add(rooms.latest);
        // Two Meet windows: which room the other one shows, nothing says.
        if (shown < 2) for (const c of rooms.codes) behindCodes.add(c);
        // Its first window is the front one.
        if (frontmost === 'true') frontCodes = isMeetingTitle(titles[0] ?? '') ? [rooms.latest] : [];
      } catch { firefox.unanswered = true; }
    }
  }
  return {
    title: tab.title, source: tab.source, codes: [...codes], activeCodes: [...activeCodes], frontCodes,
    behindCodes: [...behindCodes].filter((c) => !activeCodes.has(c)), unanswered: firefox.unanswered,
  };
}

// Every meeting room open in a Chrome or Arc tab, which of them is the
// selected tab of its window, and which is in front of the user. null when
// neither browser is here to ask; `unanswered` when one is but didn't answer
// (a timeout) — "no rooms" and "couldn't look" must not read the same to a
// caller that is about to end a recording on the answer.
export async function probeRoomTabs(): Promise<{
  codes: string[]; activeCodes: string[]; frontCodes: string[] | null; unanswered: boolean;
} | null> {
  const codes = new Set<string>();
  const activeCodes = new Set<string>();
  const frontByApp = new Map<string, string[]>();
  let answered = false;
  let unanswered = false;
  for (const app of ['Google Chrome', 'Arc'] as const) {
    try {
      const found = parseRoomTabs(await runScript(roomTabsProbe(app), 8_000));
      answered = true;
      for (const c of found.codes) codes.add(c);
      for (const c of found.activeCodes) activeCodes.add(c);
      frontByApp.set(app, found.frontCodes);
    } catch (e) {
      if (!probeErrorMeansNoBrowser((e as Error).message)) unanswered = true;
    }
  }
  if (!answered) return unanswered ? { codes: [], activeCodes: [], frontCodes: null, unanswered } : null;
  // A browser's front window is in front of the user only if that browser
  // is the frontmost app. If System Events can't say, frontCodes is null:
  // undetermined, which room mode treats as "do not start on your own".
  let frontCodes: string[] | null = null;
  try {
    const frontApp = await runScript(FRONTMOST_APP_PROBE);
    frontCodes = frontByApp.get(frontApp) ?? [];
  } catch { /* stays null */ }
  return { codes: [...codes], activeCodes: [...activeCodes], frontCodes, unanswered };
}

// Every "Meet - …" window title on screen, in any browser. The detector's own
// pass stops at the first one; before a recording is ended on a title alone,
// the recorder has to know that its own meeting isn't in another window.
// titles null = couldn't look, at one app's windows included (`failed` says
// which): the missing one may be this meeting's. Names are asked for an app at a time; one window at a time
// takes seconds.
const MEET_WINDOWS_PROBE = `tell application "System Events"
  set output to ""
  repeat with proc in (processes whose visible is true)
    set wnames to {}
    set pname to "?"
    try
      set pname to name of proc
      set wnames to name of every window of proc
    on error msg number num
      if exists proc then error "the windows of " & pname & " could not be read (" & num & "): " & msg
    end try
    repeat with nameRef in wnames
      set wname to contents of nameRef
      if class of wname is text and wname starts with "Meet - " then set output to output & wname & linefeed
    end repeat
  end repeat
  return output
end tell`;
export async function probeMeetWindowTitles(): Promise<{ titles: string[] | null; failed?: string }> {
  try {
    return { titles: (await runScript(MEET_WINDOWS_PROBE)).split(/[\r\n]+/).map((t) => t.trim()).filter(isMeetingTitle) };
  } catch (e) {
    const msg = (e as Error).message;
    return { titles: null, failed: (/the windows of .*?(?= \(-2700\)|$)/.exec(msg)?.[0] ?? `the windows could not be listed: ${msg}`).slice(0, 200) };
  }
}

async function probeTabs(): Promise<MeetSignal> {
  const now = Date.now();
  // Did every pass get to look? A pass that failed for any reason other
  // than "that browser isn't here" leaves the negative below unproven:
  // tabProbe 'unknown' tells the recorder not to read it as "tab closed".
  let looked = true;
  // Each pass may return a "yes" that parseYes vetoes (e.g. user is on
  // the Meet landing page) — we fall through to the next pass in that
  // case so a real meeting open in another browser still gets caught.
  try {
    const out = await runScript(SYSTEM_EVENTS_PROBE);
    if (out.startsWith('yes:')) {
      const sig = parseYes(out, now);
      if (sig) return { ...sig, tabProbe: 'ok' };
    }
  } catch (e) {
    looked = false;
    console.error('[meetDetector] System Events probe failed:', (e as Error).message);
  }
  for (const script of [CHROME_PROBE, ARC_PROBE]) {
    try {
      const out = await runScript(script);
      if (out.startsWith('yes:')) {
        const sig = parseYes(out, now);
        if (sig) return { ...sig, tabProbe: 'ok' };
      }
    } catch (e) {
      // Not installed / not running is an answer; a timeout is not.
      if (!probeErrorMeansNoBrowser((e as Error).message)) looked = false;
    }
  }
  return { inMeet: false, title: null, source: null, lastProbedAt: now, tabProbe: looked ? 'ok' : 'unknown' };
}

// Called by the "Diagnose detection" button in Settings → Recording.
// Three independent osascript invocations: System Events (always),
// Chrome (catch + report compile errors), Arc (same). The dump labels
// each section so the user can see immediately which probe(s) worked.
export async function diagnoseDetection(): Promise<string> {
  let output = '';
  try {
    output += (await runScript(DIAGNOSE_SYSTEM_EVENTS, 10_000)) + '\n';
  } catch (e) {
    output += `=== SYSTEM EVENTS — ERROR ===\n  ${(e as Error).message}\n\n`;
  }
  output += '=== GOOGLE CHROME ===\n';
  try {
    const r = await runScript(DIAGNOSE_CHROME, 8_000);
    output += r ? `${r}\n` : '(empty)\n';
  } catch (e) {
    const msg = (e as Error).message;
    if (/can.?t get/i.test(msg) || /found property/i.test(msg) || /Application is.?n.?t running/i.test(msg)) {
      output += '(not installed or terminology unavailable)\n';
    } else {
      output += `ERROR: ${msg}\n`;
    }
  }
  output += '\n=== ARC ===\n';
  try {
    const r = await runScript(DIAGNOSE_ARC, 8_000);
    output += r ? `${r}\n` : '(empty)\n';
  } catch (e) {
    const msg = (e as Error).message;
    if (/can.?t get/i.test(msg) || /found property/i.test(msg) || /Application is.?n.?t running/i.test(msg)) {
      output += '(not installed or terminology unavailable)\n';
    } else {
      output += `ERROR: ${msg}\n`;
    }
  }
  return output;
}

function reschedule(): void {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  const ms = state.inMeet ? POLL_MS_ACTIVE : POLL_MS_IDLE;
  pollTimer = setInterval(() => { void tick(); }, ms);
}

// The probes can outlast the poll interval (two 8 s browser scripts and a
// System Events call, worst case, against a 10 s interval). A tick that
// arrives while one is still running is skipped, not stacked.
const tickFlight = createSingleFlight();
async function tick(): Promise<void> {
  await tickFlight.run(runTick);
}

async function runTick(): Promise<void> {
  const next = await probe();
  const now = Date.now();
  if (next.inMeet) {
    outSince = 0;
    const changed = !state.inMeet || state.title !== next.title;
    state = next;
    // Always notify listeners (Settings UI wants the lastProbedAt
    // timestamp to refresh even when nothing changed). Recorder
    // wiring is idempotent on repeated "still in Meet" signals.
    for (const fn of listeners) fn(state);
    if (changed) reschedule();
  } else {
    if (!state.inMeet) {
      // Idle → idle: update the timestamp so the UI sees we probed
      // recently, and carry this probe's mic verdict and room tab — a
      // room-mode recording lives entirely in this state.
      state = { ...state, lastProbedAt: now, micInCall: next.micInCall ?? null, roomTab: next.roomTab ?? null, tabProbe: next.tabProbe, leftCall: false };
      for (const fn of listeners) fn(state);
      return;
    }
    if (outSince === 0) outSince = now;
    if (now - outSince >= OFF_DEBOUNCE_MS) {
      // Carry the mic verdict onto the off-transition: micInCall=false
      // tells the recorder the call ended even if the tab is still open.
      // leftCall marks this one signal as the end of a call, apart from the
      // idle signals after it.
      state = { inMeet: false, title: null, source: null, lastProbedAt: now, micInCall: next.micInCall ?? null, roomTab: next.roomTab ?? null, tabProbe: next.tabProbe, leftCall: true };
      outSince = 0;
      reschedule();
      for (const fn of listeners) fn(state);
    } else {
      // Pending off-transition: surface so UI can show "wrapping up".
      state = { ...state, lastProbedAt: now };
      for (const fn of listeners) fn(state);
    }
  }
}

export function startMeetDetector(): void {
  if (process.platform !== 'darwin') return;
  if (pollTimer) return;
  reschedule();
  setTimeout(() => { void tick(); }, 2_000);
}

export function stopMeetDetector(): void {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  state = { inMeet: false, title: null, source: null, lastProbedAt: 0 };
  outSince = 0;
  micHeldSince = null;
  micClosedSince = null;
  roomCodeCache = null;
}

export function getMeetSignal(): MeetSignal { return state; }

export function onMeetChange(fn: (s: MeetSignal) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// Targeted probe: is this specific meet room code open in any tab right
// now? Used by the recorder to decide whether a "tab-closed" debounce
// should actually stop the recording. Returns:
//   true  — at least one tab matches; the user is still in this meeting
//   false — no tab matches; the user really left (probed both browsers
//           successfully, neither saw it)
//   null  — couldn't tell (osascript error / timeout); caller should
//           fall back to a more conservative signal
//
// The room code is matched against the URL only; titles aren't reliable
// (background tabs often have stale titles).
//
// `firefox`: look in Zen / Firefox too. For room sessions only: a mic-held
// call there is followed by its title and the mic, and a tab left open must
// not keep that one going.
// Rooms seen in Zen / Firefox since yCal started.
const firefoxRooms = new Set<string>();
// `wasThere`: the room is known to be one of theirs, so an unreadable file is
// unknown even if none was ever read.
export async function probeMeetCodeOpen(code: string, opts: { firefox?: boolean; wasThere?: boolean } = {}): Promise<boolean | null> {
  if (!/^[a-z]{3,4}-[a-z]{3,4}-[a-z]{3,4}$/i.test(code)) return null;
  const needle = code.toLowerCase();
  const checkBrowser = (app: 'Google Chrome' | 'Arc') => {
    // Walk every tab of every window; bail on the first hit.
    return `tell application "${app}"
      if not running then return "no"
      repeat with winIdx from 1 to count of windows
        try
          repeat with tabRef in tabs of window winIdx
            try
              set urlText to (URL of tabRef) as text
              if urlText contains "${needle}" then return "yes"
            end try
          end repeat
        end try
      end repeat
      return "no"
    end tell`;
  };
  const answers: Array<'yes' | 'no' | 'no-browser' | 'failed'> = [];
  for (const app of ['Google Chrome', 'Arc'] as const) {
    try {
      const out = await runScript(checkBrowser(app), 8_000);
      answers.push(out.startsWith('yes') ? 'yes' : 'no');
      if (out.startsWith('yes')) break;
    } catch (e) {
      // A browser that isn't installed or running has no tab: an answer.
      // Only one that couldn't be asked (a timeout) leaves it unknown — a
      // Mac with just one of the two browsers must still be able to
      // confirm a tab closed.
      answers.push(probeErrorMeansNoBrowser((e as Error).message) ? 'no-browser' : 'failed');
    }
  }
  if (opts.firefox && !answers.includes('yes')) {
    const { byApp, unanswered } = await probeFirefoxRoomTabs();
    for (const t of byApp.values()) answers.push(t.codes.includes(needle) ? 'yes' : 'no');
    // Only for a room that was there: a Chrome tab's closing stays certain.
    if (unanswered && (opts.wasThere || firefoxRooms.has(needle))) answers.push('failed');
  }
  return targetedProbeVerdict(answers);
}
