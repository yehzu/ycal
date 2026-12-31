// The recorder on a bad network: the real meetRecorder.ts on the real
// calendar.ts, the fake Google behind it. Two ways of being wrong: recording
// (or asking about) a meeting that was cancelled, because the calendar it was
// on can't be read and an old copy still has it; and a Meet that is under way
// recorded under a made-up title, detached from its meeting — or as another
// meeting, which an old copy has at a closer time.
//
// One child process and throwaway HOME per scenario; the capture script is a
// stand-in. Nothing here touches ~/.ycal, the real userData or a microphone.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const dead = { calendar: (q) => (q.calendarId === 'family' ? 503 : 'ok'), account: (q) => (q.accountId === 'home-acct' ? 'reset' : 'ok'), reset: 'reset', hang: 'hang' };
// trigger; cancelled at Google since?; what fails; is a Meet under way? → recorded as which event, asked about?
const SCENARIOS = {
  on: { name: 'calendar trigger: the meeting is on and can be read: recorded (the control)', trigger: 'calendar', want: ['weekly', 0] },
  calendar: { name: 'calendar trigger: cancelled, its calendar unreachable: not recorded', trigger: 'calendar', cancelled: true, net: 'calendar', want: [null, 0] },
  account: { name: 'calendar trigger: cancelled, its account unreachable: not recorded', trigger: 'calendar', cancelled: true, net: 'account', want: [null, 0] },
  offline: { name: 'calendar trigger: cancelled, nothing reachable: not recorded', trigger: 'calendar', cancelled: true, net: 'reset', want: [null, 0] },
  ask: { name: 'Meet trigger, no Meet: the meeting is on and can be read: asked about (the control)', trigger: 'activeMeet', want: [null, 1] },
  askoff: { name: 'Meet trigger, no Meet: cancelled, nothing reachable: not asked about', trigger: 'activeMeet', cancelled: true, net: 'reset', want: [null, 0] },
  meet: { name: 'a Meet under way, network fine: recorded as its meeting (the control)', trigger: 'activeMeet', meet: true, want: ['weekly', 0] },
  meetcal: { name: 'a Meet under way, its calendar unreachable: recorded as its meeting', trigger: 'activeMeet', meet: true, net: 'calendar', want: ['weekly', 0] },
  meetacc: { name: 'a Meet under way, its account unreachable: recorded as its meeting', trigger: 'activeMeet', meet: true, net: 'account', want: ['weekly', 0] },
  meetoff: { name: 'a Meet under way, nothing reachable: recorded as its meeting', trigger: 'activeMeet', meet: true, net: 'reset', want: ['weekly', 0] },
  meethang: { name: 'a Meet under way, the network hangs: the same, after one timeout', trigger: 'activeMeet', meet: true, net: 'hang', want: ['weekly', 0], within: 1500 },
  // `other`: a second meeting (room ddd-eeee-fff) starts in ten minutes, on a calendar that can be read.
  early: { name: 'joined early, room known, while a cancelled meeting is closer and its calendar unreachable: recorded as the real one', trigger: 'activeMeet', meet: 'ddd-eeee-fff', other: true, cancelled: true, net: 'calendar', want: ['other', 0] },
  earlyacc: { name: 'the same, its account unreachable', trigger: 'activeMeet', meet: 'ddd-eeee-fff', other: true, cancelled: true, net: 'account', want: ['other', 0] },
  earlyno: { name: 'the same, room not known', trigger: 'activeMeet', meet: true, other: true, cancelled: true, net: 'calendar', want: ['other', 0] },
  room: { name: 'the room is that of the meeting that can not be read: recorded as it', trigger: 'activeMeet', meet: 'aaa-bbbb-ccc', net: 'calendar', want: ['weekly', 0] },
  notroom: { name: 'another room than that of the meeting that can not be read: not recorded as it', trigger: 'activeMeet', meet: 'ddd-eeee-fff', cancelled: true, net: 'calendar', want: ['ad hoc', 0] },
  nottitle: { name: 'the same, the room known only from the tab title', trigger: 'activeMeet', meet: true, tab: 'Meet - ddd-eeee-fff', cancelled: true, net: 'calendar', want: ['ad hoc', 0] },
};
const TITLES = { weekly: 'Weekly', other: 'Other' };
if (process.argv[2]) await child(process.argv[2]);
else await parent();

async function parent() {
  let pass = 0, fail = 0;
  await Promise.all(Object.entries(SCENARIOS).map(([sc, { name, want, within }]) => new Promise((resolve) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), `ycal-or-${sc}-`));
    const p = spawn(process.execPath, [SELF, sc], {
      cwd: home, stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, HOME: home, CFFIXED_USER_HOME: home, YCAL_RECORDING_DIR: path.join(home, 'Recordings'), YCAL_OFFLINE_REAL_CLOCK: '1' },
    });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    const t = setTimeout(() => p.kill(), 40_000);
    p.on('exit', (code) => {
      clearTimeout(t);
      let r = null;
      try { r = JSON.parse(fs.readFileSync(path.join(home, 'result.json'), 'utf8')); } catch { /* reported below */ }
      try { process.kill(parseInt(fs.readFileSync(path.join(home, 'capture.pid'), 'utf8'), 10)); } catch { /* none */ }
      fs.rmSync(home, { recursive: true, force: true });
      const ok = code === 0 && r?.known && r.requests > 0
        && r.recorded.join().replace(/^meet-\d.*/, 'ad hoc') === (want[0] ?? '') && r.prompts === want[1] && (!TITLES[want[0]] || r.title === TITLES[want[0]]) && (!within || r.ms < within);
      if (ok) pass++; else fail++;
      console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `\n       ${JSON.stringify(r)} exit ${code} ${err.slice(-1200)}`}`);
      resolve();
    });
  })));
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

async function child(sc) {
  const HOME = process.env.HOME, REC = process.env.YCAL_RECORDING_DIR;
  if (!path.basename(HOME).startsWith(`ycal-or-${sc}-`) || os.homedir() !== HOME) { process.stderr.write('STOP: HOME not switched'); process.exit(2); }
  const { trigger, cancelled, net, meet, other, tab } = SCENARIOS[sc];
  const { buildMain, launch, newMac, sleep, startGoogle } = await import('./backend.mjs');
  const STATE = path.join(HOME, '.ycal', 'recordings'), PID = path.join(HOME, 'capture.pid');
  for (const d of [REC, STATE]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(HOME, '.ycal', 'record-meet.sh'), `#!/bin/sh
if [ "$1" = start ]; then
  f='${REC}'/"$(date +%Y-%m-%d_%H%M)__Weekly__$2.m4a"; printf audio > "$f"
  nohup sleep 60 >/dev/null 2>&1 & echo $! > '${PID}'
  cp '${PID}' '${STATE}'/"$2.pid"; echo "$f" > '${STATE}'/"$2.file"; echo "$f"
fi
exit 0
`, { mode: 0o755 });
  fs.writeFileSync(path.join(HOME, '.ycal', 'post-meet.sh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

  const G = await startGoogle();
  const mac = newMac(G.base);
  fs.writeFileSync(path.join(mac.userData, 'device.json'), JSON.stringify({ cloudStorage: 'local' }));
  fs.writeFileSync(path.join(mac.userData, 'settings.json'), JSON.stringify({ ui: {
    autoRecordMeetings: true, recordingTrigger: trigger, recordingConfirmBeforeStart: false, recordingUploadAudio: false,
  } }));
  const quiet = 'const n = () => {};';
  const bundle = await buildMain({
    also: "export * as recorder from './meetRecorder';",
    extra: {
      electron: `${quiet} const o = globalThis.__offline;
        export const app = { getPath: () => o.userData, getVersion: () => '0.0.0-test', isPackaged: false, on: n, whenReady: () => Promise.resolve(), getName: () => 'yCal' };
        export class Notification { constructor(x) { this.x = x; } show() { (globalThis.__shown ??= []).push(this.x); } on() {} close() {} static isSupported() { return true; } }
        export const powerSaveBlocker = { start: () => 1, stop: n, isStarted: () => false };
        export const powerMonitor = { on: n, getSystemIdleState: () => 'active', getSystemIdleTime: () => 0 };
        export const shell = {}; export const dialog = {}; export const globalShortcut = { register: n }; export const protocol = {};
        export class BrowserWindow { static getAllWindows() { return []; } }
        export const safeStorage = { isEncryptionAvailable: () => false }; export const ipcMain = { handle: n, on: n };
        export default {};`,
      './meetDetector': `const s = { inMeet: false, title: null, source: null, lastProbedAt: 0 };
        export const getMeetSignal = () => s; const subs = []; export const onMeetChange = (cb) => { subs.push(cb); return () => {}; };
        globalThis.__fire = (x) => { Object.assign(s, { roomCode: null, roomTab: null }, x); for (const cb of subs) cb({ ...s }); }; export const startMeetDetector = () => {}; export const stopMeetDetector = () => {};
        export const diagnoseDetection = async () => ({}); export { meetCodeOf as extractMeetCode } from '@shared/roomMode'; export const probeMeetCodeOpen = async () => null; export const probeRoomTabs = async () => null; export const firefoxSaysClosed = async () => false; export const probeMeetWindowTitles = async () => null;`,
      './micUsage': "export const MIC_USAGE_BIN = '/nonexistent'; export const listAudioProcesses = async () => null; export const probeBrowserMic = async () => globalThis.__mic ?? null;",
    },
  });
  const main = await launch(mac, bundle);
  if (main.recorder.recordingsDir() !== REC) { process.stderr.write('STOP: recordings folder not switched'); process.exit(2); }

  const iso = (min) => ({ dateTime: new Date(Date.now() + min * 60_000).toISOString() });
  G.data.events = [{ id: 'weekly', calendarId: 'family', summary: 'Weekly', status: 'confirmed', start: iso(-5), end: iso(40), hangoutLink: 'https://meet.google.com/aaa-bbbb-ccc',
    attendees: [{ email: 'me@example.com', self: true, responseStatus: 'accepted' }, { email: 'boss@example.com', organizer: true, responseStatus: 'accepted' }] }];
  // The window saw it …
  const day = 24 * 60;
  const seen = await main.listEvents({ timeMin: iso(-day).dateTime, timeMax: iso(day).dateTime }, { keep: 'events' });
  // … then it was cancelled, or not, and the network went bad.
  if (cancelled) G.data.events = [];
  if (other) G.data.events.push({ id: 'other', calendarId: 'work', summary: 'Other', status: 'confirmed', start: iso(10), end: iso(40), hangoutLink: 'https://meet.google.com/ddd-eeee-fff' });
  if (net) G.set(dead[net]);
  main.invalidateCalendarCache(); main.invalidateEventsCache();
  const before = G.requests.length;
  main.recorder.startMeetRecorder({ isDestroyed: () => true, webContents: { send() {} } });   // looks at the calendar 2 s after launch
  main.recorder.resumePendingPostProcess();   // its look a minute in; no question is put before it
  const rows = () => main.recorder.listRecordings().filter((r) => r.state === 'recording');
  const t = performance.now();
  if (meet) {
    globalThis.__mic = true;
    globalThis.__fire({ inMeet: true, title: tab ?? 'Meet - some tab', roomCode: typeof meet === 'string' ? meet : null, source: 'title', micInCall: true, micHeldSince: Date.now() - 60_000 });
  }
  let ms = null;
  for (let i = 0; i < 160; i++) {
    if (rows().length > 0) { ms = Math.round(performance.now() - t); break; }
    await sleep(50);
  }
  if (meet) await sleep(2500);                       // the look at the calendar must not ask on top
  fs.writeFileSync(path.join(HOME, 'result.json'), JSON.stringify({
    known: seen.events.some((e) => e.id === 'weekly'), requests: G.requests.length - before, ms,
    recorded: rows().map((r) => r.eventId), title: rows()[0]?.title ?? null,
    prompts: (globalThis.__shown ?? []).filter((x) => /Weekly/.test(JSON.stringify(x)) && !/· recording$/.test(x.title)).length, shown: globalThis.__shown,
  }));
  process.exit(0);
}
