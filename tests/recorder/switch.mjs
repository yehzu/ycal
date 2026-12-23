// The microphone goes away and another one takes over (YCAL_MIC_FEEDER=1,
// "Switch microphones when one disappears") — run by npm run test:recorder.
//
// check.mjs measures that a swap does not slide the two channels apart. This
// file is about which microphone is opened next, how soon, with which ffmpeg,
// and what is written down about the time without one. The ways to be wrong:
// a recording that does not start although the default layout would have
// recorded, minutes on a microphone that is listed but dead, a pause taken for
// a loss, an ffmpeg that loses sound taking over without a word, and a stretch
// without the user that nobody hears of.
//
// Real record-meet.sh start / stop, one scratch HOME per scenario, four at once.
// Every device is a stand-in; nothing opens a microphone. Needs ffmpeg.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPT = path.join(ROOT, 'tools/recording/record-meet.sh');
const NODE = process.execPath;
const which = spawnSync('/bin/bash', ['-c', 'command -v ffmpeg'], { encoding: 'utf8' });
const FFMPEG = which.status === 0 ? which.stdout.trim() : '';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) pass++; else fail++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !detail ? '' : `\n       ${detail}`}`);
};
const same = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `got  ${JSON.stringify(got)}\n       want ${JSON.stringify(want)}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

const SCRATCH = fs.mkdtempSync('/tmp/ycal-sw-');
const P = '[AVFoundation indev @ 0x1] ';

// ── the pickers ──────────────────────────────────────────────────────────
const lib = (body, stdin, ...args) => spawnSync('/bin/bash', ['-c', `source "$S"; set +e; ${body}`, 'x', ...args],
  { input: stdin, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: SCRATCH, S: SCRIPT, YCAL_RECORD_MEET_LIB: '1' } }).stdout.trimEnd();
const LIST = `${P}[0] Built-in\n${P}[1] USB [2] Mic  \n${P}[2] Twin\n${P}[3] Twin\n`;
same('skip: the devices named are out, the others keep their index', lib('drop_devices "$1"', LIST, 'Built-in\nTwin'), `${P}[1] USB [2] Mic`);
same('skip: a part of a name is not the name', lib('drop_devices "$1"', LIST, 'Built'), LIST.trimEnd());
same('names: without index and padding, sorted', lib('device_names', LIST), 'Built-in\nTwin\nTwin\nUSB [2] Mic');
const left = (a, b) => lib('device_left "$1" "$2" && echo gone || echo same', '', a.sort().join('\n'), b.sort().join('\n'));
same('left the list: one missing; none missing; one of two twins; only a new one; all of them',
  [left(['A', 'B'], ['A']), left(['A', 'B'], ['B', 'A']), left(['A', 'A'], ['A']), left(['A'], ['A', 'B']), left(['A'], [])], ['gone', 'same', 'gone', 'same', 'gone']);

if (!FFMPEG) { console.log('skip the rest: ffmpeg is not on PATH'); finish(); }

// ── a Mac whose microphones do as they are told ──────────────────────────
// dead/<n>: opening device n fails at once. mute/<n>: it opens and stays
// silent for as long as the file is there. Both are read by the stand-in.
const GEN = path.join(SCRATCH, 'gen.cjs');
fs.writeFileSync(GEN, `
const fs = require('node:fs');
const [rate, freq, mute] = [+process.argv[2], +process.argv[3], process.argv[4]];
const t0 = Date.now(); let sent = 0;
setInterval(() => {
  let need = Math.floor((Date.now() - t0) * rate / 1000) - sent; if (need <= 0) return;
  if (mute && fs.existsSync(mute)) { sent += need; return; }
  if (need > rate) { if (mute) sent += need - rate; need = rate; }
  const b = Buffer.alloc(need * 4);
  for (let i = 0; i < need; i++) b.writeFloatLE(0.3 * Math.sin(2 * Math.PI * freq * (sent + i) / rate), i * 4);
  sent += need;
  try { let o = 0; while (o < b.length) o += fs.writeSync(1, b, o); } catch (e) { if (e.code !== 'EAGAIN') process.exit(0); }
}, 20);
`);
const exe = (f, body) => { fs.writeFileSync(f, body, { mode: 0o755 }); return f; };

class Mac {
  constructor(name, mics, def) {
    this.id = `ev-${name}`;
    this.dir = path.join(SCRATCH, name);
    for (const d of ['bin', 'dead', 'mute', 'home']) fs.mkdirSync(path.join(this.dir, d), { recursive: true });
    this.state = path.join(this.dir, 'home/.ycal/recordings');
    this.list(mics); this.default(def);
    const D = this.dir;
    // yCal's own ffmpeg, and an old one on PATH: both write down what they open.
    const ff = (who, version) => `#!/bin/bash
[[ "$1" == -version ]] && { [[ -e "${D}/no-${who}" ]] && exit 1; echo "ffmpeg version ${version} x"; exit 0; }
case " $* " in
  *" -list_devices "*) cat "${D}/list" >&2; exit 1 ;;
  *" -filter_complex "*) exec "${FFMPEG}" "$@" ;;
esac
for a in "$@"; do [[ "$a" == :* ]] && n="\${a#:}"; done
echo "${who} $n" >> "${D}/opened"
[[ -e "${D}/dead/$n" ]] && exit 1
exec "${NODE}" "${GEN}" 48000 440 "${D}/mute/$n"
`;
    this.own = exe(path.join(D, 'own-ffmpeg'), ff('own', '9.1-ycal1'));
    exe(path.join(D, 'bin/ffmpeg'), ff('path', '8.1.1'));
    this.tap = exe(path.join(D, 'tap'), `#!/bin/bash\nexec "${NODE}" "${GEN}" 16000 220\n`);
    this.profiler = exe(path.join(D, 'profiler'), `#!/bin/bash\ncat "${D}/default"\n`);
    this.env = {
      PATH: `${D}/bin:${path.dirname(FFMPEG)}:/usr/bin:/bin`, HOME: path.join(D, 'home'), TMPDIR: D,
      YCAL_RECORDING_DIR: path.join(D, 'out'), YCAL_RECORDER_LOG: path.join(D, 'log'), YCAL_COREAUDIO_TAP: this.tap,
      YCAL_RECORDER_FFMPEG: this.own, YCAL_SYSTEM_PROFILER: this.profiler, YCAL_VPIO_BIN: path.join(D, 'vpio'),
      YCAL_MIC_FEEDER: '1', YCAL_MIC_START_SECS: '2', YCAL_MIC_OPEN_SECS: '3', YCAL_MIC_RETRY_SECS: '2', YCAL_MIC_FREEZE_SECS: '600',
    };
  }
  list(mics) { fs.writeFileSync(path.join(this.dir, 'list'), `${P}AVFoundation audio devices:\n${mics.map((m, i) => `${P}[${i}] ${m}\n`).join('')}`); }
  default(name) { fs.writeFileSync(path.join(this.dir, 'default'), `{\n  "_name" : "${name}",\n  "coreaudio_default_audio_input_device" : "spaudio_yes"\n}\n`); }
  set(kind, n, on = true) { const f = path.join(this.dir, kind, String(n)); if (on) fs.writeFileSync(f, ''); else fs.unlinkSync(f); }
  run(argv, env = {}) {
    return new Promise((done) => {
      const p = spawn('/bin/bash', [SCRIPT, ...argv], { env: { ...this.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '', err = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
      p.on('exit', (code) => done({ code, out: out.trim(), err }));
    });
  }
  async start(env) { const t = Date.now(); const r = await this.run(['start', this.id, 'T', '300'], env); this.file = r.out; return { ...r, ms: Date.now() - t }; }
  stop() { return this.run(['stop', this.id]); }
  read(f) { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } }
  opened() { return this.read(path.join(this.dir, 'opened')).trim().split('\n').filter(Boolean); }
  log() { return this.read(path.join(this.dir, 'log')); }
  gaps() { return this.read(path.join(this.state, `${this.id}.mic-gap.log`)); }
  pid(x) { return Number.parseInt(this.read(path.join(this.state, `${this.id}.${x}`)), 10); }
  async until(cond, ms) { const end = Date.now() + ms; while (Date.now() < end) { if (cond()) return true; await sleep(100); } return cond(); }
  /** Seconds without sound on a channel (0 = mic, 1 = system audio), and how long the file is. */
  silences(channel) {
    const e = spawnSync(FFMPEG, ['-hide_banner', '-nostats', '-i', this.file, '-af', `pan=mono|c0=c${channel},silencedetect=n=-50dB:d=0.5`, '-f', 'null', '-'], { encoding: 'utf8' }).stderr;
    const len = [...e.matchAll(/time=(\d+):(\d+):([\d.]+)/g)].map((m) => +m[1] * 3600 + +m[2] * 60 + +m[3]).pop() ?? 0;
    const starts = [...e.matchAll(/silence_start: (-?[\d.]+)/g)].map((m) => Math.max(0, +m[1])), ends = [...e.matchAll(/silence_end: ([\d.]+)/g)].map((m) => +m[1]);
    return { len, gaps: starts.map((s, i) => (ends[i] ?? len) - s) };
  }
}
const macs = [];
const mac = (...a) => { const m = new Mac(...a); macs.push(m); return m; };
const seconds = (line) => { const [, a, b] = /^gap (\d+) (\d+)$/m.exec(line) ?? []; return b - a; };

const SCENARIOS = {
  // The AirPods case: the feeder stays alive and silent, its device is gone.
  async vanished() {
    const m = mac('vanished', ['AirPods', 'Built-in'], 'AirPods');
    const s = await m.start();
    same('vanished: the default input records', [s.code, m.opened()], [0, ['own 0']]);
    await sleep(4000);
    // From here on yCal's ffmpeg no longer says its version: asking again
    // would end on the old one on PATH.
    fs.writeFileSync(path.join(m.dir, 'no-own'), '');
    m.set('mute', 0); m.set('mute', 0); m.list(['Built-in']); m.default('Built-in');
    // Index 0 is now the built-in mic, so the mute goes as soon as the old feeder has.
    const old = m.pid('mic.pid');
    check('vanished: replaced without waiting for the long limit', await m.until(() => !alive(old), 9000), m.log());
    m.set('mute', 0, false);
    check('vanished: the other one delivers', await m.until(() => /^gap /m.test(m.gaps()), 8000), m.gaps() + m.log());
    same('vanished: opened with the ffmpeg the recording started with', m.opened(), ['own 0', 'own 0']);
    check('vanished: the log says why', /feeder stalled after \d+s without audio, a device has left the list/.test(m.log()), m.log());
    await sleep(2500);
    const pids = ['pid', 'tap.pid', 'mic.pid', 'mic.pump.pid', 'watch.pid'].map((x) => m.pid(x));
    await m.stop();
    const mic = m.silences(0), sys = m.silences(1);
    console.log(`     without the microphone: ${mic.gaps.map((g) => g.toFixed(1)).join(', ')} s of ${mic.len.toFixed(1)} s; written down as ${seconds(m.gaps())} s`);
    check('vanished: one gap, under 8 s', mic.gaps.length === 1 && mic.gaps[0] < 8, JSON.stringify(mic));
    check('vanished: written down as long as it was, to 2 s', Math.abs(seconds(m.gaps()) - mic.gaps[0]) <= 2, m.gaps());
    same('vanished: system audio without a hole', sys.gaps, []);
    check('vanished: nothing left running', pids.every((p) => !alive(p)), pids.filter(alive).join());
  },
  // The same silence with every device still there is not a loss yet.
  async pause() {
    const m = mac('pause', ['AirPods', 'Built-in'], 'AirPods');
    await m.start(); await sleep(3000);
    const feeder = m.pid('mic.pid');
    m.set('mute', 0); await sleep(7000);
    check('a pause of 7 s with every device listed: the feeder is left alone', alive(feeder) && m.opened().length === 1, m.log());
    m.set('mute', 0, false);
    check('…it goes on by itself, and the pause is on record', await m.until(() => /^gap /m.test(m.gaps()), 5000) && alive(feeder), m.gaps());
    m.list(['AirPods', 'Built-in', 'New']); m.set('mute', 0); await sleep(6000);
    check('…a device that is new to the list is no reason either', alive(feeder) && m.opened().length === 1, m.log());
    m.set('mute', 0, false); await m.stop();
  },
  async stalled() {
    const m = mac('stalled', ['AirPods', 'Built-in'], 'AirPods');
    await m.start({ YCAL_MIC_FREEZE_SECS: '6' }); await sleep(3000);
    const feeder = m.pid('mic.pid');
    m.set('mute', 0);   // listed, the default input, and silent for good
    check('listed but silent for good: replaced after the long limit', await m.until(() => !alive(feeder), 12_000), m.log());
    check('…and when it stays silent, the next device', await m.until(() => /^gap /m.test(m.gaps()), 12_000), m.log());
    same('…in that order', m.opened(), ['own 0', 'own 0', 'own 1']);
    check('…and the log says which one was passed over', /mic: "Built-in" .* — no audio from AirPods/.test(m.log()), m.log());
    await m.stop();
  },
  async nothingLeft() {
    const m = mac('nothing', ['AirPods'], 'AirPods');
    await m.start(); await sleep(3000);
    process.kill(m.pid('mic.pid'), 'SIGKILL'); m.list([]);
    check('no microphone left: it is written down as lost', await m.until(() => /^lost \d+\n$/.test(m.gaps()), 5000), m.gaps());
    await sleep(6000);
    check('…the recording goes on', alive(m.pid('pid')));
    m.list(['Webcam']); m.default('Webcam');
    check('…and picks up one that is plugged in later', await m.until(() => /^gap /m.test(m.gaps()), 8000), m.gaps() + m.log());
    await m.stop();
    same('…with system audio whole', m.silences(1).gaps, []);
  },
  // ── the start: whatever the default layout records must be recorded ────
  async startDead() {
    const m = mac('startdead', ['First', 'Second', 'Default'], 'Default');
    m.set('dead', 2);
    const s = await m.start();
    same('start: the default input cannot be opened, the first device records', [s.code, m.opened()], [0, ['own 2', 'own 0']]);
    await sleep(2500); await m.stop();
    same('…nothing is noted as lost', m.gaps(), '');
  },
  async startMute() {
    const m = mac('startmute', ['Lid closed', 'Webcam'], 'Lid closed');
    m.set('mute', 0);
    const s = await m.start();
    same('start: the default input opens and stays silent, the next device records', [s.code, m.opened()], [0, ['own 0', 'own 1']]);
    await m.stop();
  },
  async startSlow() {
    const m = mac('startslow', ['Slow'], 'Slow');
    m.set('mute', 0);
    const s = await m.start();
    same('start: the only microphone is slow — recording all the same', [s.code, alive(m.pid('pid')), m.opened()], [0, true, ['own 0']]);
    check('…with the microphone on record as missing', await m.until(() => /^lost /.test(m.gaps()), 3000), m.gaps());
    m.set('mute', 0, false);
    check('…until it delivers', await m.until(() => /^gap /m.test(m.gaps()), 8000), m.gaps() + m.log());
    await m.stop();
  },
  async startPinned() {
    const m = mac('startpinned', ['Pinned', 'Built-in'], 'Built-in');
    m.set('dead', 0);
    const s = await m.start({ YCAL_MIC_NAME: 'Pinned' });
    same('start: a chosen microphone that cannot be opened is not swapped, as in the default layout', [s.code, m.opened()], [3, ['own 0']]);
  },
  async startNone() {
    const m = mac('startnone', ['A', 'B', 'C', 'D'], 'A');
    for (const n of [0, 1, 2, 3]) m.set('dead', n);
    const s = await m.start();
    same('start: none can be opened — it fails, after three', [s.code, s.out, m.opened()], [3, '', ['own 0', 'own 1', 'own 2']]);
    same('…leaving nothing but logs', fs.readdirSync(m.state).filter((f) => !f.endsWith('.log')), []);
  },
  async voice() {
    const m = mac('voice', ['Built-in'], 'Built-in');
    exe(path.join(m.dir, 'vpio'), '#!/bin/bash\nexit 3\n');
    const s = await m.start({ YCAL_MIC_VPIO: '1' });
    same('start: voice processing does not run, the plain microphone records', [s.code, m.opened()], [0, ['own 0']]);
    process.kill(m.pid('mic.pid'), 'SIGKILL');
    check('…and stays the way to record it', await m.until(() => m.opened().length === 2, 8000), m.log());
    await m.stop();
  },
  // Off: the watcher of the default layout must not know any of this.
  async off() {
    const m = mac('off', ['Built-in'], 'Built-in');
    exe(path.join(m.dir, 'own-ffmpeg'), `#!/bin/bash\n[[ "$1" == -version ]] && { echo "ffmpeg version 9.1-ycal1 x"; exit 0; }\n[[ " $* " == *" -list_devices "* ]] && { echo asked >> "${m.dir}/asked"; cat "${m.dir}/list" >&2; exit 1; }\nexec "${NODE}" -e "process.on('SIGINT',()=>process.exit(0));setInterval(()=>{},1000)"\n`);
    await m.start({ YCAL_MIC_FEEDER: '', YCAL_WATCH_POLL_SECS: '1' });
    const env = spawnSync('ps', ['eww', '-o', 'command=', '-p', String(m.pid('watch.pid'))], { encoding: 'utf8' }).stdout;
    await sleep(5000);
    same('switched off: devices listed once, nothing written down, nothing extra for the watcher',
      [m.read(path.join(m.dir, 'asked')), m.gaps(), /_watch/.test(env), /YCAL_WATCH_(FFMPEG|MIC)=/.test(env)], ['asked\n', '', true, false]);
    await m.stop();
  },
};

try {
  const todo = Object.entries(SCENARIOS);
  await Promise.all([1, 2, 3, 4].map(async () => {
    for (let next = todo.shift(); next; next = todo.shift()) {
      try { await next[1](); } catch (e) { check(`${next[0]} ran`, false, String(e?.stack ?? e)); }
    }
  }));
} finally {
  await Promise.all(macs.map((m) => m.stop()));
  finish();
}

function finish() {
  fs.rmSync(SCRATCH, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
