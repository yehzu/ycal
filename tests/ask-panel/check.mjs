// The "record?" question as a window that stays — framework-free.
//
//   npm run test:ask-panel
//
// 2026-12-30: a meeting joined from Zen in a meeting room stopped recording two
// minutes in, when the page let go of the mic, and nothing asked. Another was
// asked about by a notification, which a Focus kept off the screen. The other
// ways to be wrong: asking about a call left long after it began, a Start that
// records nothing, a question lost in a relaunch or put again once answered.
//
// The REAL detector and the REAL recorder, one child process and throwaway HOME
// per scenario. Stubs: `electron` (its windows can be clicked), osascript (one
// Zen window, described by the scenario), ./micUsage, ./calendar, a fake
// record-meet.sh. The clock is moved by hand. Nothing here touches the real
// userData, ~/.ycal or a browser.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '../..');
const SEC = 1000, MIN = 60 * SEC;
const ROOM = 'abc-defg-hij', NEXT = 'xyz-abcd-efg';
const LEFT = 'inMeet-false-mic-released', GONE = 'inMeet-false-targetedProbe-confirmed-gone', END = 'tick-endsAt-reached';

// step: [until minute, what changes at its beginning, recording at its end?, questions on screen at its end]
// What changes carries over to the next step:
//   on — Zen's tab in front ('meet', 'next', 'docs'), or 'app': Meet's own app; app — the frontmost app; mic — a browser holds it (null: can't tell)
//   chrome — the room of a Chrome tab in front ('' = none, 'stuck' = no answer; not running unless given)
//   stop — stopped by hand; auto — auto-record switched off or on
//   sleep — the Mac sleeps and wakes; relaunch — yCal quits and starts again
//   through — with slow: the processing of the first part is over
//   late — the clock already there, nothing looked at since
//   click — answer the first question
//   hold — calendar reads begun now don't come back until letGo
const JOINED = [0, { on: 'meet', mic: true }, true, 0];
const SCENARIOS = {
  // ── Zen lets go of the mic within minutes ─────────────────────────────
  early: {
    name: 'Zen lets go of the mic after a minute: stops as before, then asks; Start records to the event\'s end, whatever the tab and the mic do',
    steps: [JOINED, [1, {}, true, 0], [6, { mic: false }, false, 1], [7, { click: 'start' }, true, 0], [20, { on: 'docs' }, true, 0], [22, { on: 'meet', mic: true }, true, 0], [24, { mic: false }, true, 0], [59, {}, true, 0], [63, {}, false, 0]],
    starts: ['ev', 'ev'], stops: [LEFT, END],
  },
  earlyByHand: {
    name: '…and a stop by hand ends that one, and is not asked about',
    steps: [JOINED, [1, {}, true, 0], [6, { mic: false }, false, 1], [7, { click: 'start' }, true, 0], [20, { stop: true }, false, 0], [30, {}, false, 0]],
    starts: ['ev', 'ev'], stops: [LEFT, 'manual-ipc'],
  },
  thenNext: {
    name: '…the next meeting joined two minutes before that end: recorded, as a recording of its own',
    next: true, steps: [JOINED, [1, {}, true, 0], [6, { mic: false }, false, 1], [7, { click: 'start' }, true, 0], [58, {}, true, 0], [63, { on: 'next', mic: true }, true, 0], [80, {}, true, 0]],
    starts: ['ev', 'ev', 'nx'], stops: [LEFT, 'meet-room-changed'],
  },
  thenNextNoLink: {
    name: '…also when the first has no Meet of its own: it stops at its end, and the next is recorded at once',
    next: true, noLink: true, steps: [[5, {}, false, 1], [6, { click: 'start' }, true, 0], [58, {}, true, 0], [61.5, { on: 'next', mic: true }, true, 0], [80, {}, true, 0]],
    starts: ['ev', 'nx'], stops: [END],
  },
  thenNextAfter: {
    name: '…and when the next is joined just after that end',
    next: true, steps: [JOINED, [1, {}, true, 0], [6, { mic: false }, false, 1], [7, { click: 'start' }, true, 0], [58, {}, true, 0], [60.7, {}, false, 0], [62, { on: 'next', mic: true }, true, 0]],
    starts: ['ev', 'ev', 'nx'], stops: [LEFT, END],
  },
  micUnknownThen: {
    name: '…but with no word on the mic, its own tab still up is not taken for a next meeting: the usual pause',
    steps: [JOINED, [1, {}, true, 0], [6, { mic: false }, false, 1], [7, { click: 'start' }, true, 0], [58, {}, true, 0], [59, { mic: null }, true, 0], [62, {}, false, 0]],
    starts: ['ev', 'ev'], stops: [LEFT, END],
  },
  runsOver: {
    name: '…back on the mic and running over: goes on past the end, and stops when the call is left',
    steps: [JOINED, [1, {}, true, 0], [6, { mic: false }, false, 1], [7, { click: 'start' }, true, 0], [40, { mic: true }, true, 0], [85, {}, true, 0], [92, { mic: false }, false, 0]],
    starts: ['ev', 'ev'], stops: [LEFT, LEFT],
  },
  earlyHidden: {
    name: 'the same with another tab in front by then: stops after the usual grace, then asks',
    steps: [JOINED, [1, {}, true, 0], [9, { mic: false, on: 'docs' }, false, 1]], starts: ['ev'], stops: [GONE],
  },
  sixMinutes: {
    name: 'let go of after six minutes: still asks',
    steps: [JOINED, [6, {}, true, 0], [12, { mic: false }, false, 1]], starts: ['ev'], stops: [LEFT],
  },
  eightMinutes: {
    name: '…after eight: a call that was left, nothing asks',
    steps: [JOINED, [8, {}, true, 0], [20, { mic: false }, false, 0]], starts: ['ev'], stops: [LEFT],
  },
  eightHidden: {
    name: '…after eight, by closing the tab: the same',
    steps: [JOINED, [8, {}, true, 0], [20, { mic: false, on: 'docs' }, false, 0]], starts: ['ev'], stops: [GONE],
  },
  sixHidden: {
    name: 'let go of after six minutes with another tab in front: still asks, the grace not counted',
    steps: [JOINED, [6, {}, true, 0], [15, { mic: false, on: 'docs' }, false, 1]], starts: ['ev'], stops: [GONE],
  },
  heldHidden: {
    name: '…but not a call kept up behind another tab since the third minute and left at twenty',
    steps: [JOINED, [3, {}, true, 0], [20, { on: 'docs' }, true, 0], [30, { mic: false }, false, 0]], starts: ['ev'], stops: [GONE],
  },
  askedBefore: {
    name: 'already asked about before it was joined: asks again',
    steps: [[5, {}, false, 1], [6, { on: 'meet', mic: true }, true, 0], [12, { mic: false }, false, 1]], starts: ['ev'], stops: [LEFT],
  },
  skippedBefore: {
    name: '…and answered Skip then: asks again, once',
    steps: [[5, {}, false, 1], [6, { click: 'skip' }, false, 0], [7, { on: 'meet', mic: true }, true, 0], [13, { mic: false }, false, 1], [14, { click: 'skip' }, false, 0], [30, {}, false, 0]], starts: ['ev'], stops: [LEFT],
  },
  handStop: {
    name: 'stopped by hand in the first minutes: nothing asks',
    steps: [JOINED, [2, {}, true, 0], [3, { stop: true }, false, 0], [12, { mic: false }, false, 0]], starts: ['ev'], stops: ['manual-ipc'],
  },
  chromeLeft: {
    name: 'Chrome, left in the first minutes by closing the tab: nothing asks, as before',
    steps: [[0, { chrome: 'meet', app: 'Google Chrome', mic: true }, true, 0], [2, {}, true, 0], [14, { chrome: '', mic: false }, false, 0]], starts: ['ev'], stops: [GONE],
  },
  appLeft: {
    name: 'the Meet app, left in the first minutes: nothing asks, as before',
    steps: [[0, { on: 'app', mic: true }, true, 0], [2, {}, true, 0], [14, { on: 'docs', mic: false }, false, 0]], starts: ['ev'], stops: [GONE],
  },
  chromeSilent: {
    name: 'a Meet title while Chrome does not answer: may be its own, so nothing asks',
    steps: [[0, { on: 'meet', chrome: 'stuck', mic: true }, true, 0], [2, {}, true, 0], [14, { mic: false }, false, 0]], starts: ['ev'], stops: [LEFT],
  },
  // ── An earlier part still being processed ─────────────────────────────
  busy: {
    name: 'the first part still being processed: not asked; asked once it is through, and Start records at once',
    slow: true, steps: [JOINED, [1, {}, true, 0], [10, { mic: false }, false, 0], [12, { through: true }, false, 1], [12.2, { click: 'start' }, true, 0]],
    starts: ['ev', 'ev'], stops: [LEFT],
  },
  busyRelaunch: {
    name: '…also when yCal is started again meanwhile',
    slow: true, steps: [JOINED, [1, {}, true, 0], [6, { mic: false }, false, 0], [7, { relaunch: true }, false, 0], [10, {}, false, 0], [13, { through: true }, false, 1]],
    starts: ['ev'], stops: [LEFT],
  },
  // ── Asked just as a recording begins ──────────────────────────────────
  startsMeanwhile: {
    name: 'a recording begins while the calendar is being read for a question: the other meeting then is not asked about',
    twin: true, steps: [[1.5, {}, false, 0], [4, { hold: true }, false, 0], [5, { hold: false, on: 'meet', mic: true }, true, 0], [6, { letGo: true }, true, 0]],
    starts: ['ev'], stops: [],
  },
  // ── The window itself ─────────────────────────────────────────────────
  askSkip: {
    name: 'a meeting with no tab: asked in a window that stays; Skip closes it for good, over a relaunch too',
    steps: [[2, {}, false, 0], [5, {}, false, 1], [20, {}, false, 1], [30, { click: 'skip' }, false, 0], [40, { relaunch: true }, false, 0]], starts: [], stops: [],
  },
  relaunch: {
    name: 'a relaunch with the question unanswered: asked again, and Start records',
    steps: [[5, {}, false, 1], [8, { relaunch: true }, false, 1], [9, { click: 'start' }, true, 0]], starts: ['ev'], stops: [],
  },
  relaunchLeft: {
    name: '…but not one a recording withdrew, whose call was then left',
    steps: [[5, {}, false, 1], [6, { on: 'meet', mic: true }, true, 0], [20, {}, true, 0], [26, { mic: false }, false, 0], [36, { relaunch: true }, false, 0]], starts: ['ev'], stops: [LEFT],
  },
  askIgnored: {
    name: 'never answered: gone when the meeting is over',
    steps: [[5, {}, false, 1], [63, {}, false, 0]], starts: [], stops: [],
  },
  askJoined: {
    name: 'the meeting joined while the question is up: recorded, the question gone',
    steps: [[5, {}, false, 1], [6, { on: 'meet', mic: true }, true, 0]], starts: ['ev'], stops: [],
  },
  askSleep: {
    name: 'the Mac asleep and awake again with the question up: still there, once',
    steps: [[5, {}, false, 1], [6, { sleep: true }, false, 1], [15, {}, false, 1]], starts: [], stops: [],
  },
  askOff: {
    name: 'auto-record switched off while the question is up: gone; switched on again: asked again',
    steps: [[5, {}, false, 1], [8, { auto: false }, false, 0], [11, { auto: true }, false, 1]], starts: [], stops: [],
  },
  // ── Calendar mode, "ask before starting": the same window ─────────────
  askTwo: {
    name: 'calendar mode, two meetings at once: two questions, not on top of each other; Start on each records it',
    calendar: true, twin: true, steps: [[1, {}, false, 2], [2, { click: 'start' }, true, 1], [3, { click: 'start' }, true, 0], [8, {}, true, 0]],
    starts: ['ev', 'nx'], stops: [],
  },
  askLate: {
    name: 'calendar mode, Start pressed just after the meeting is over: nothing recorded',
    calendar: true, steps: [[1, {}, false, 1], [59, {}, false, 1], [63, { late: 60.1, click: 'start' }, false, 0]], starts: [], stops: [],
  },
  // ── No window: a notification asks ────────────────────────────────────
  noteStart: {
    name: 'no window opens, so a notification asks: its Start records',
    window: 'none', steps: [[5, {}, false, 1], [6, { click: 'start' }, true, 0]], starts: ['ev'], stops: [],
  },
  noteJoined: {
    name: '…withdrawn when the meeting is recorded',
    window: 'none', steps: [[5, {}, false, 1], [6, { on: 'meet', mic: true }, true, 0]], starts: ['ev'], stops: [],
  },
  noteOver: {
    name: '…and when the meeting is over, the window having failed only while loading',
    window: 'fails', steps: [[5, {}, false, 1], [63, {}, false, 0]], starts: [], stops: [],
  },
  noteOverCalendar: {
    name: '…in calendar mode too',
    calendar: true, window: 'none', steps: [[1, {}, false, 1], [63, {}, false, 0]], starts: [], stops: [],
  },
  noteOff: {
    name: '…and when auto-record is switched off',
    window: 'fails', steps: [[5, {}, false, 1], [8, { auto: false }, false, 0]], starts: [], stops: [],
  },
};

const URLS = { meet: `https://meet.google.com/${ROOM}?authuser=0`, next: `https://meet.google.com/${NEXT}` };

if (process.argv[2]) await child(process.argv[2]);
else await parent();

async function bundle(entry, { alias = {}, plugins = [] } = {}) {
  const esbuild = await import('esbuild');
  const built = await esbuild.build({
    ...entry, bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent',
    alias: { '@shared': path.join(ROOT, 'src/shared'), ...alias }, plugins,
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(process.argv[1]);" },
  });
  return built.outputFiles[0].text;
}

async function parent() {
  let pass = 0, fail = 0;
  const check = (name, ok, detail = '') => {
    if (ok) { pass++; console.log(`ok       ${name}`); } else { fail++; console.error(`FAIL     ${name}\n  ${detail}`); }
  };
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const run = (sc) => new Promise((resolve) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), `ycal-ask-${sc}-`));
    const p = spawn(process.execPath, [SELF, sc], {
      cwd: home, stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, HOME: home, CFFIXED_USER_HOME: home, YCAL_RECORDING_DIR: path.join(home, 'Recordings') },
    });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    const t = setTimeout(() => p.kill(), 100_000);
    p.on('exit', (code) => {
      clearTimeout(t);
      let res = null;
      try { res = JSON.parse(fs.readFileSync(path.join(home, 'result.json'), 'utf8')); } catch { /* reported below */ }
      for (const f of fs.readdirSync(home).filter((n) => n.endsWith('.capture'))) {
        try { process.kill(parseInt(fs.readFileSync(path.join(home, f), 'utf8'), 10)); } catch { /* ended */ }
      }
      fs.rmSync(home, { recursive: true, force: true });
      resolve([res, code === 0 ? '' : `exit ${code}: ${err.slice(-1500)}`]);
    });
  });
  const todo = Object.keys(SCENARIOS), results = {};
  await Promise.all(Array.from({ length: 11 }, async () => {
    for (let sc = todo.shift(); sc; sc = todo.shift()) results[sc] = await run(sc);
  }));
  for (const [sc, { name, steps, starts, stops }] of Object.entries(SCENARIOS)) {
    const [res, err] = results[sc];
    const want = { seen: steps.map(([, , rec, asks]) => [rec, asks]), starts, stops };
    const got = res && { seen: res.seen, starts: res.starts, stops: res.stops };
    check(name, !err && same(got, want), `want ${JSON.stringify(want)}\n  got  ${err || JSON.stringify(got)}\n  ${res?.log.join('\n  ')}`);
  }
  const seenAs = { type: 'panel', focusable: false, javascript: false, preload: false, onTop: 'screen-saver', everywhere: true, hiddenWhenShared: true };
  check('the window: above everything, on every desktop, never focused, no script, out of screen sharing',
    same(results.askIgnored[0]?.window, seenAs), JSON.stringify(results.askIgnored[0]?.window));
  check('with only the question open, a click on the Dock icon still opens the calendar',
    /app\.on\('activate', \(\) => \{\s*if \(BrowserWindow\.getAllWindows\(\)\.every\(isAskPanel\)\) createWindow\(\);/.test(fs.readFileSync(path.join(ROOT, 'src/main/index.ts'), 'utf8')));
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

async function child(sc) {
  const HOME = process.env.HOME, REC = process.env.YCAL_RECORDING_DIR;
  // Never run against the real folders.
  if (!path.basename(HOME).startsWith(`ycal-ask-${sc}-`) || os.homedir() !== HOME) {
    console.error(`STOP: HOME not switched (${HOME})`);
    process.exit(2);
  }
  const USERDATA = path.join(HOME, 'userData'), STATE = path.join(HOME, '.ycal', 'recordings');
  const BIN = path.join(HOME, 'bin'), STUB = path.join(HOME, 'stub'), CALLS = path.join(HOME, 'starts');
  for (const d of [USERDATA, REC, STATE, path.join(HOME, '.ycal', 'bin'), BIN, STUB]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(USERDATA, 'device.json'), JSON.stringify({ cloudStorage: 'local' }));
  fs.writeFileSync(path.join(USERDATA, 'settings.json'), JSON.stringify({ ui: {
    autoRecordMeetings: true, recordingTrigger: SCENARIOS[sc].calendar ? 'calendar' : 'activeMeet', recordingConfirmBeforeStart: true, recordingUploadAudio: false, calVisible: { 'acc-1|cal-1': true },
  } }));
  const script = (file, body) => fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const { slow } = SCENARIOS[sc], THROUGH = path.join(HOME, 'through');
  // The fake capture: a live pid and an audio file, as record-meet.sh leaves.
  script(path.join(HOME, '.ycal', 'record-meet.sh'), `case "$1" in
  start)
    f='${REC}'/"$(date +%Y-%m-%d_%H%M%S)__Meeting__$2.m4a"
    ${slow ? 'head -c 3000000 /dev/zero' : "printf 'audio'"} > "$f"
    echo "$2" >> '${CALLS}'
    nohup sleep 100 >/dev/null 2>&1 &
    echo $! > '${HOME}'/"$2.capture"
    cp '${HOME}'/"$2.capture" '${STATE}'/"$2.pid"
    echo "$f" > '${STATE}'/"$2.file"
    echo "$f" ;;
  stop)
    kill "$(cat '${HOME}'/"$2.capture")" 2>/dev/null
    rm -f '${STATE}'/"$2.pid" ;;
esac
exit 0`);
  script(path.join(HOME, '.ycal', 'post-meet.sh'), `${slow ? `n=0; while [ ! -f '${THROUGH}' ] && [ $n -lt 900 ]; do sleep 0.1; n=$((n+1)); done` : ':'}\nexit 1`);
  script(path.join(BIN, 'ffmpeg'), 'exit 1');
  // Zen as macOS shows it: one window title, and which app is in front.
  const TITLE = path.join(HOME, 'title'), FRONT = path.join(HOME, 'front'), CHROME = path.join(HOME, 'chrome');
  script(path.join(BIN, 'osascript'), `case "$2" in
  *'application "Google Chrome"'*)
    [ -f '${CHROME}' ] || { echo "Application isn't running. (-600)" >&2; exit 1; }
    u=$(cat '${CHROME}')
    [ "$u" != stuck ] || { echo 'AppleEvent timed out. (-1712)' >&2; exit 1; }
    case "$2" in
      *'front|'*) [ -z "$u" ] || printf 'front|%s\\ntab|%s\\n' "$u" "$u" ;;
      *'yes:chrome:'*) [ -n "$u" ] && echo "yes:chrome:$u" || echo no ;;
      *) [ -n "$u" ] && echo yes || echo no ;;
    esac ;;
  *'application "Arc"'*) echo "Application isn't running. (-600)" >&2; exit 1 ;;
  *'frontmost is true'*) cat '${FRONT}' ;;
  *'yes:title:'*) t=$(head -1 '${TITLE}'); case "$t" in 'Google Meet') echo "yes:proc:$t" ;; 'Meet - '*) echo "yes:title:$t" ;; *) echo no ;; esac ;;
  *) cat '${TITLE}' ;;
esac`);

  const now = Date.now();
  const events = [{
    id: 'ev', calendarId: 'cal-1', accountId: 'acc-1', start: new Date(now).toISOString(), end: new Date(now + 60 * MIN).toISOString(),
    allDay: false, title: 'Alpha weekly', location: null, description: null, color: '#000', colorId: null, htmlLink: null,
    status: 'confirmed', eventType: 'default', rsvp: 'accepted', meetUrl: `https://meet.google.com/${ROOM}`,
    attendees: [{ email: 'other@example.test', rsvp: 'accepted' }],
  }];
  if (SCENARIOS[sc].twin) events.push({ ...events[0], id: 'nx', title: 'Beta weekly', meetUrl: URLS.next });
  if (SCENARIOS[sc].next) events.push({ ...events[0], id: 'nx', title: 'Beta weekly', start: events[0].end, end: new Date(now + 120 * MIN).toISOString(), meetUrl: URLS.next });
  if (SCENARIOS[sc].noLink) events[0].meetUrl = null;
  const stub = (name, text) => { const f = path.join(STUB, name); fs.writeFileSync(f, text); return f; };
  const electron = stub('electron.mjs', `
const noop = () => {};
export const app = { getPath: () => ${JSON.stringify(USERDATA)}, getVersion: () => '0.0.0-test', isPackaged: false, on: noop, whenReady: () => Promise.resolve(), getName: () => 'yCal' };
const shown = globalThis.__asks = new Set();
export class Notification {
  static isSupported() { return true; }
  constructor(o) { this.asks = o.actions?.[0]?.text === 'Start'; }
  show() { if (this.asks) shown.add(this); }
  on(n, f) { (this.handlers ??= {})[n] = f; }
  // macOS takes a notification away once one of its buttons is pressed.
  click(what) { shown.delete(this); this.handlers.action({}, what === 'start' ? 0 : 1); }
  close() { shown.delete(this); }
}
export const powerSaveBlocker = { start: () => 1, stop: noop, isStarted: () => false };
export const powerMonitor = { on: (n, f) => { (globalThis.__power ??= {})[n] = f; }, getSystemIdleState: () => 'active', getSystemIdleTime: () => 0 };
export const shell = { openPath: async () => '', openExternal: async () => {} };
export const screen = { getCursorScreenPoint: () => ({ x: 0, y: 0 }), getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1000, height: 800 } }) };
export class BrowserWindow {
  static getAllWindows() { return []; }
  constructor(o) { if (${JSON.stringify(SCENARIOS[sc].window ?? '')} === 'none') throw new Error('no window'); globalThis.__window ??= { type: o.type, focusable: o.focusable, javascript: o.webPreferences.javascript, preload: !!o.webPreferences.preload }; this.y = o.y; const on = this.handlers = {}; this.webContents = { on: (n, f) => { on[n] = f; }, setWindowOpenHandler: noop }; }
  setAlwaysOnTop(on, level) { globalThis.__window.onTop = on && level; } setVisibleOnAllWorkspaces(on, o) { globalThis.__window.everywhere = on && o.visibleOnFullScreen; } setContentProtection(on) { globalThis.__window.hiddenWhenShared = on; } on() {}
  async loadURL(u) { if (${JSON.stringify(SCENARIOS[sc].window ?? '')} === 'fails') throw new Error('no page'); this.page = decodeURIComponent(u); }
  showInactive() { shown.add(this); }
  isDestroyed() { return !!this.gone; }
  destroy() { this.gone = true; shown.delete(this); }
  click(what) {
    const href = [...this.page.matchAll(/href="([^"]+)"/g)].map((m) => m[1]).find((h) => h.endsWith(what));
    this.handlers['will-navigate']({ preventDefault: noop }, href);
  }
}
export const safeStorage = { isEncryptionAvailable: () => false, encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() };
export const ipcMain = { handle: noop, on: noop };
export const dialog = {}; export const globalShortcut = { register: noop }; export const protocol = {};
export default { app, Notification, powerSaveBlocker, powerMonitor, shell, BrowserWindow, safeStorage, ipcMain };
`);
  const stubs = {
    './micUsage': stub('micUsage.mjs', `
export const MIC_USAGE_BIN = '/nonexistent';
export async function listAudioProcesses() { return null; }
export async function probeBrowserMic() { return globalThis.__mic; }
`),
    './calendar': stub('calendar.mjs', `
export function listAccountSummaries() { return [{ id: 'acc-1', email: 'me@example.test', name: 'Me', picture: null }]; }
export async function listAllCalendars() { return [{ id: 'cal-1', accountId: 'acc-1', summary: 'Me', selected: true, primary: true, color: '#000', accessRole: 'owner' }]; }
export async function listEvents() { if (globalThis.__hold) await new Promise((r) => (globalThis.__held ??= []).push(r)); return { events: ${JSON.stringify(events)}, errors: [] }; }
export function cachedEventSeries() { return null; }
export function findEventAccount() { return 'acc-1'; }
`),
  };
  const code = await bundle({ stdin: { contents: "export * from './src/main/meetRecorder'; export { setUiSettings } from './src/main/settings';", resolveDir: ROOT, loader: 'ts' } }, {
    alias: { electron },
    plugins: [{ name: 'stubs', setup(b) { b.onResolve({ filter: /^\.\/(micUsage|calendar)$/ }, (a) => ({ path: stubs[a.path] })); } }],
  });
  const file = path.join(STUB, 'meetRecorder.bundle.mjs');
  fs.writeFileSync(file, code.replaceAll('/opt/homebrew/bin', BIN).replaceAll('/usr/local/bin', BIN)
    .replaceAll('/usr/bin/osascript', path.join(BIN, 'osascript')));

  // macOS checks a new script for seconds the first time it runs.
  for (const f of ['osascript', 'ffmpeg']) spawnSync(path.join(BIN, f), ['-e', '']);
  spawnSync(path.join(HOME, '.ycal', 'record-meet.sh'), ['warm-up']);
  const clock = Date.now;
  let ahead = 0;
  Date.now = () => clock() + ahead;
  // Every repeating look is run by hand, on each step of the clock.
  let timers = [];
  globalThis.setInterval = (fn, ms) => { const t = { fn, ms, unref() {}, ref() {} }; timers.push(t); return t; };
  globalThis.clearInterval = (t) => { timers = timers.filter((x) => x !== t); };
  const later = globalThis.setTimeout;
  let MR, launches = 0, resume = null, launchedAt = 0;
  const launch = async () => {
    // A quit takes the windows and the timers along; what is on disk stays.
    timers = [];
    resume = null;
    globalThis.__asks?.clear();
    MR = await import(`${file}?${++launches}`);
    if (MR.recordingsDir() !== REC) { console.error('STOP: recordings folder not switched'); process.exit(2); }
    // Their first looks, seconds after the start, are left out, but for the
    // one a minute in that picks up what a quit left unprocessed.
    launchedAt = ahead;
    globalThis.setTimeout = (fn, ms) => { if (ms === MIN) resume ??= fn; return { unref() {}, ref() {} }; };
    MR.startMeetRecorder({ isDestroyed: () => true, webContents: { send() {} } });
    globalThis.setTimeout = later;
  };
  await launch();

  const LOG = path.join(HOME, 'Library', 'Logs', 'yCal', 'recorder.log');
  const log = () => { try { return fs.readFileSync(LOG, 'utf8').split('\n'); } catch { return []; } };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const zen = { on: 'docs', mic: false, app: 'zen' };
  const apply = () => {
    globalThis.__mic = zen.mic;
    fs.writeFileSync(TITLE, { meet: 'Meet - Alpha weekly', next: 'Meet - Beta weekly', app: 'Google Meet' }[zen.on] ?? 'Some page');
    fs.writeFileSync(FRONT, zen.app);
    if (zen.chrome !== undefined) fs.writeFileSync(CHROME, zen.chrome && (URLS[zen.chrome] ?? zen.chrome));
  };
  const live = () => MR.listRecordings().some((x) => x.state === 'recording' && x.audioFile);
  const seen = [];
  let at = null;
  for (const [min, { click, late, through, stop, auto, sleep: nap, relaunch, hold, letGo, ...change }, want] of SCENARIOS[sc].steps) {
    Object.assign(zen, change);
    apply();
    if (relaunch) { ahead = at ?? 0; await launch(); }
    if (nap) { globalThis.__power.suspend(); globalThis.__power.resume(); }
    if (hold !== undefined) globalThis.__hold = hold;
    if (letGo) for (const r of globalThis.__held ?? []) r();
    if (stop) await MR.stopRecordingManual('ev');
    if (auto !== undefined) MR.setUiSettings({ autoRecordMeetings: auto });
    if (through) fs.writeFileSync(THROUGH, '');
    if (late) { at = late * MIN; ahead = at; }
    if (click) [...globalThis.__asks][0]?.click(click);
    // Every 10 s for the first four minutes, as in a call; then by the minute.
    const to = min * MIN;
    for (let t = at ?? to, n = 0; ; n++) {
      ahead = t;
      if (resume && t - launchedAt >= MIN) { resume(); resume = null; }
      const asked = Date.now();
      for (const { fn, ms } of [...timers]) if (ms <= 20_000 || n % 3 === 0) fn();
      // A look skipped because the last one is still going would be a lost one.
      for (let i = 0; i < 1500 && MR.getMeetSignal().lastProbedAt < asked; i++) await sleep(15);
      await sleep(120);   // the recorder's own questions about it
      if (t >= to) break;
      t = Math.min(to, t + (n < 24 ? 10 * SEC : MIN));
    }
    for (let n = 0; n < 60 && live() !== want; n++) await sleep(30);
    await sleep(150);   // …and it stays so
    const places = [...globalThis.__asks].map((w) => w.y).filter((y) => y !== undefined);
    // On top of each other counts as one: only that many can be answered.
    seen.push([live(), globalThis.__asks.size - (places.length - new Set(places).size)]);
    at = to;
  }
  const lines = log();
  let starts = [];
  try { starts = fs.readFileSync(CALLS, 'utf8').trim().split('\n'); } catch { /* none */ }
  fs.writeFileSync(path.join(HOME, 'result.json'), JSON.stringify({
    seen, starts, window: globalThis.__window,
    stops: lines.map((l) => /stopRecording\(\w+, reason=([\w-]+)\)/.exec(l)?.[1]).filter(Boolean),
    log: lines.filter((l) => !/health|levels|freeze/.test(l)).map((l) => l.slice(11, 260)).slice(-40),
  }));
  process.exit(0);
}
