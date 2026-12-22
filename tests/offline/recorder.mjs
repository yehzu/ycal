// The recorder on a bad network: the real meetRecorder.ts (calendar trigger)
// on the real calendar.ts, the fake Google behind it. Its way of being wrong
// is recording a meeting that was cancelled, because the calendar it was on
// can't be read and an old copy still has it.
//
// One child process and throwaway HOME per scenario; the capture script is a
// stand-in. Nothing here touches ~/.ycal, the real userData or a microphone.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const SCENARIOS = {
  on: ['the meeting is on and its calendar can be read: recorded (the control)', true],
  calendar: ['cancelled, its calendar unreachable: not recorded', false],
  account: ['cancelled, its account unreachable: not recorded', false],
  offline: ['cancelled, nothing reachable: not recorded', false],
};
if (process.argv[2]) await child(process.argv[2]);
else await parent();

async function parent() {
  let pass = 0, fail = 0;
  await Promise.all(Object.entries(SCENARIOS).map(([sc, [name, want]]) => new Promise((resolve) => {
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
      const ok = code === 0 && r?.known && r.asked > 0 && r.started === want;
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
    autoRecordMeetings: true, recordingTrigger: 'calendar', recordingConfirmBeforeStart: false, recordingUploadAudio: false,
  } }));
  const quiet = 'const n = () => {};';
  const bundle = await buildMain({
    also: "export * as recorder from './meetRecorder';",
    extra: {
      electron: `${quiet} const o = globalThis.__offline;
        export const app = { getPath: () => o.userData, getVersion: () => '0.0.0-test', isPackaged: false, on: n, whenReady: () => Promise.resolve(), getName: () => 'yCal' };
        export class Notification { show() {} on() {} close() {} static isSupported() { return true; } }
        export const powerSaveBlocker = { start: () => 1, stop: n, isStarted: () => false };
        export const powerMonitor = { on: n, getSystemIdleState: () => 'active', getSystemIdleTime: () => 0 };
        export const shell = {}; export const dialog = {}; export const globalShortcut = { register: n }; export const protocol = {};
        export class BrowserWindow { static getAllWindows() { return []; } }
        export const safeStorage = { isEncryptionAvailable: () => false }; export const ipcMain = { handle: n, on: n };
        export default {};`,
      './meetDetector': `const s = { inMeet: false, title: null, source: null, lastProbedAt: 0 };
        export const getMeetSignal = () => s; export const onMeetChange = () => () => {}; export const startMeetDetector = () => {}; export const stopMeetDetector = () => {};
        export const diagnoseDetection = async () => ({}); export const extractMeetCode = () => null; export const probeMeetCodeOpen = async () => null; export const probeRoomTabs = async () => null;`,
      './micUsage': "export const MIC_USAGE_BIN = '/nonexistent'; export const listAudioProcesses = async () => null; export const probeBrowserMic = async () => null;",
    },
  });
  const main = await launch(mac, bundle);
  if (main.recorder.recordingsDir() !== REC) { process.stderr.write('STOP: recordings folder not switched'); process.exit(2); }

  const iso = (min) => ({ dateTime: new Date(Date.now() + min * 60_000).toISOString() });
  G.data.events = [{ id: 'weekly', calendarId: 'family', summary: 'Weekly', status: 'confirmed', start: iso(-5), end: iso(40), hangoutLink: 'https://meet.google.com/aaa-bbbb-ccc' }];
  // The window saw it …
  const day = 24 * 60;
  const seen = await main.listEvents({ timeMin: iso(-day).dateTime, timeMax: iso(day).dateTime }, { keep: 'events' });
  // … then it was cancelled, and the network went bad.
  if (sc !== 'on') {
    G.data.events = [];
    G.set({ calendar: (q) => (q.calendarId === 'family' ? 503 : 'ok'), account: (q) => (q.accountId === 'home-acct' ? 'reset' : 'ok'), offline: 'reset' }[sc]);
  }
  main.invalidateCalendarCache(); main.invalidateEventsCache();
  const before = G.requests.length;
  main.recorder.startMeetRecorder({ isDestroyed: () => true, webContents: { send() {} } });   // looks 2 s after launch
  const started = () => main.recorder.listRecordings().some((r) => r.eventId === 'weekly');
  for (let i = 0; i < 90 && !started(); i++) await sleep(100);
  fs.writeFileSync(path.join(HOME, 'result.json'), JSON.stringify({ known: seen.events.some((e) => e.id === 'weekly'), asked: G.requests.length - before, started: started() }));
  process.exit(0);
}
