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
if (rate === 16000) {   // what coreaudio-tap says, and when
  fs.writeSync(2, 'stand-in tap: starting\\n');
  setTimeout(() => fs.writeSync(2, 'stand-in tap: capture started\\n'), 900);
}
setInterval(() => {
  let need = Math.floor((Date.now() - t0) * rate / 1000) - sent; if (need <= 0) return;
  if (mute && fs.existsSync(mute)) { sent += need; return; }
  if (need > rate) { if (mute) sent += need - rate; need = rate; }
  const b = Buffer.alloc(need * 4);
  // BEEP: loud for 100 ms every 8 s of wall time, on both sources, so the two
  // channels of a recording can be laid side by side.
  const amp = (i) => (!process.env.BEEP || (t0 + (sent + i) * 1000 / rate) % 8000 < 100 ? 0.3 : 0.01);
  for (let i = 0; i < need; i++) b.writeFloatLE(amp(i) * Math.sin(2 * Math.PI * freq * (sent + i) / rate), i * 4);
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
      YCAL_MIC_FEEDER: '1', YCAL_MIC_START_SECS: '2', YCAL_MIC_OPEN_SECS: '3', YCAL_MIC_RETRY_SECS: '2', YCAL_MIC_FREEZE_SECS: '600', YCAL_DEFAULT_INPUT_SECS: '15',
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
  /** When the beeps start on a channel, in seconds of the file. */
  beeps(channel) {
    const e = spawnSync(FFMPEG, ['-hide_banner', '-nostats', '-i', this.file, '-af', `pan=mono|c0=c${channel},silencedetect=n=-25dB:d=0.5`, '-f', 'null', '-'], { encoding: 'utf8' }).stderr;
    return [...e.matchAll(/silence_end: ([\d.]+)/g)].map((m) => +m[1]);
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
    check('vanished: the log says why', /feeder stalled after \d+s without audio, it has left the device list/.test(m.log()), m.log());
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
    m.set('mute', 0, false);
    check('…nor one that leaves while another is recorded', await m.until(() => m.gaps().match(/^gap /gm)?.length === 2, 5000), m.gaps());
    m.list(['AirPods', 'New']); m.set('mute', 0); await sleep(6000);
    check('…even in a pause', alive(feeder) && m.opened().length === 1, m.log());
    m.set('mute', 0, false); await m.stop();
  },
  // A Mac too busy to write the file in time. The channels must not slide apart
  // (they did, by up to 13 s and for good), and the user must stay on it.
  async busy() {
    const m = mac('busy', ['AirPods'], 'AirPods');
    // The log of an earlier take of the same meeting is still there.
    fs.mkdirSync(m.state, { recursive: true });
    const tapLog = path.join(m.state, `${m.id}.tap.log`);
    fs.writeFileSync(tapLog, 'earlier\n'); const earlier = fs.statSync(tapLog).ino;
    await m.start({ BEEP: '1' });
    check('busy: the log of an earlier take was gone before this one began', fs.statSync(tapLog).ino !== earlier);
    await sleep(12_000);
    const mux = m.pid('pid'), until = Date.now() + 24_000;
    while (Date.now() < until) { process.kill(mux, 'SIGSTOP'); await sleep(350); process.kill(mux, 'SIGCONT'); await sleep(6); }
    await sleep(18_000); await m.stop();
    // Whole beeps only: not one the recording starts or ends in.
    const { len } = m.silences(1);
    const [mic, sys] = [0, 1].map((c) => m.beeps(c).filter((t) => t > 1 && t < len - 1.5));
    const apart = mic.map((t, i) => Math.round((t - sys[i]) * 1000));
    console.log(`     busy Mac: beeps on mic at ${mic.map((t) => t.toFixed(1)).join(' ')}, mic−system ${apart.join(' ')} ms`);
    check('busy: every beep is on both channels', mic.length >= 4 && mic.length === sys.length, `${mic}\n       ${sys}`);
    check('busy: before, during and after it the channels are together, to 150 ms', apart.every((x) => Math.abs(x) <= 150), apart.join());
    check('busy: the microphone was heard throughout', m.silences(0).gaps.length === 0, JSON.stringify(m.silences(0)));
    same('busy: no loss is noted, the microphone is left alone', [m.gaps(), m.opened()], ['', ['own 0']]);
  },
  // The pump alone, where the reader and the start of system audio can be set.
  // However the file is written, the mic must sit on the tap's clock.
  async pump() {
    const dir = path.join(SCRATCH, 'pump'); fs.mkdirSync(dir);
    const f = path.join(dir, 'run.cjs');
    fs.writeFileSync(f, `
const fs = require('node:fs'), { spawn, spawnSync } = require('node:child_process'), C = fs.constants;
const [, , program, name, spec] = process.argv, R = 48000;
const [src, out, state, log] = ['src', 'out', 'state', 'log'].map((x) => ${JSON.stringify(dir)} + '/' + name + '.' + x);
const { tap, due: body, held } = JSON.parse(spec), due = new Function('t', 'return ' + body);
spawnSync('mkfifo', [src, out]);
const rd = fs.openSync(out, C.O_RDONLY | C.O_NONBLOCK), wr = fs.openSync(src, C.O_RDWR | C.O_NONBLOCK);
let said = ''; const pump = spawn('perl', ['-e', program, src, out, state, log], { env: { ...process.env, PUMP_TAP_WAIT_SECS: '3' } }); pump.stderr.on('data', (d) => { said += d; });
const t0 = performance.now(), b = Buffer.alloc(R * 4);
let sent = 0, pos = 0, off = 0, began = null, lines = 0, waited = false;
setInterval(() => {              // every sample says when it was made
  const t = (performance.now() - t0) / 1000, n = Math.min(R, Math.floor(t * R) - sent), w = Buffer.alloc(n * 4);
  // The helper's log: a first line as its clock starts, two more 0.9 s later.
  // \`held\`: the pump does not run for that long from then on.
  if (began === null && tap !== null && t >= tap) {
    if (held) { pump.kill('SIGSTOP'); setTimeout(() => pump.kill('SIGCONT'), held * 1000); }
    fs.writeFileSync(log, 'starting\\n'); began = t;
  }
  if (began !== null && !lines && t >= began + 0.9) { lines = 1; fs.appendFileSync(log, 'capture started\\nmore\\n'); }
  if (!waited) try { waited = / 1\\n$/.test(fs.readFileSync(state, 'utf8')); } catch { /* not yet */ }
  for (let i = 0; i < n; i++) w.writeFloatLE((sent + i) / R, i * 4);
  // What finds no room is gone, as with a device. (Waiting for room would hang
  // this process, which has a pump to wake up.)
  if (n > 0) { try { fs.writeSync(wr, w); } catch { /* full */ } sent += n; }
  for (;;) {                     // due(t): seconds of audio the reader has taken by t
    const want = Math.min(4800, Math.floor(due(t) * R) - pos); if (want < 1) break;
    let k; try { k = fs.readSync(rd, b, 0, want * 4); } catch { break; }
    if (k < 4) break;            // the pump writes whole samples, so what is read is whole too
    const v = b.readFloatLE(0); if (v > 0) off = v - pos / R; pos += k / 4;
  }
  if (t > 21) { pump.kill(); console.log(JSON.stringify({ off: Math.round((off - (began ?? 0)) * 1000), said, waited, pos })); process.exit(0); }
}, 10);
`);
    const cases = {
      'written at 0.85x for 12 s': [0, 't < 4 || t > 16 ? 1e6 : 4 + (t - 4) * 0.85'],
      '1 s behind for 12 s': [0, 't > 6 && t < 18 ? t - 1 : 1e6'],
      '1 s behind from the start, for 14 s': [0, 't < 14 ? Math.max(0, t - 1) : 1e6'],
      ...Object.fromEntries(['1.00', '1.02', '1.03', '1.05'].map((x) => [`stuck for 3 s at the start, then ${x}x`, [0, `t < 3 ? 0 : (t - 3) * ${x}`]])),
      'system audio 1 s late': [1, 't < 1 ? 0 : t - 1'],
      'system audio 4 s late, the file stuck for 2 s more': [4, 't < 6 ? 0 : (t - 6) * 1.02'],
      'system audio 1 s late, the queue short for a moment': [1, 't < 1 ? 0 : t - 1 + (t > 2.5 ? 0.9 * Math.max(0, 1 - (t - 2.5) / 0.9) : 0)'],
    };
    Object.assign(cases, {
      'the pump held up for 1.5 s as system audio begins': [1, 't < 1 ? 0 : t - 1', { held: 1.5 }],
      '…for 3 s, 2 s late': [2, 't < 2 ? 0 : t - 2', { held: 3 }],
      'system audio later than the pump waits': [6, 't < 6 ? 0 : t - 6'],
    });
    const run = (name, [tap, due, more]) => new Promise((done) => {
      let o = ''; const p = spawn(NODE, [f, lib('mic_pump_program'), name.replace(/\W/g, ''), JSON.stringify({ tap, due, ...more })]);
      p.stdout.on('data', (d) => { o += d; }); p.stderr.on('data', (d) => { o += d; });
      p.on('exit', () => { try { done(JSON.parse(o)); } catch { done({ off: NaN, said: o }); } });
    });
    const got = await Promise.all([...Object.entries(cases), ['silent', [null, '1e6']]].map((c) => run(...c)));
    Object.keys(cases).forEach((name, i) => check(`pump: ${name}: the mic is on the clock of system audio, to 120 ms`, Math.abs(got[i].off) <= 120, JSON.stringify(got[i])));
    const none = got.at(-1);
    check('pump: system audio that never begins: the mic is recorded all the same, and that is on record', none.off > 2500 && none.off < 4500 && none.waited, JSON.stringify(none));
    // Over the 3 s it waits here: 4 s late, 6 s late, never.
    check('pump: …as is every wait that long, and no shorter one', got.filter((g) => g.waited).length === 3, JSON.stringify(got.map((g) => g.waited)));
  },
  // System audio that takes long to begin: said, and over when it begins.
  async tapLate() {
    const m = mac('taplate', ['AirPods'], 'AirPods');
    exe(m.tap, `#!/bin/bash\nsleep 16\nexec "${NODE}" "${GEN}" 16000 220\n`);
    await m.start({ BEEP: '1', PUMP_TAP_WAIT_SECS: '3' });
    const missing = () => m.read(path.join(m.state, `${m.id}.system-audio.log`));
    check('system audio does not begin: on record as missing', await m.until(() => /^lost \d+\n$/.test(missing()), 9000) && /system audio has not started — the microphone is recorded/.test(m.log()), missing() + m.log());
    check('…and over once it does', await m.until(() => /^gap /m.test(missing()), 20_000), missing() + m.log());
    await sleep(13_000); await m.stop();
    same('…the microphone left alone meanwhile', [m.opened(), m.gaps()], [['own 0'], '']);
    const { len } = m.silences(1), [mic, sys] = [0, 1].map((c) => m.beeps(c).filter((t) => t > 1 && t < len - 1.5));
    check('…and both channels together, to 150 ms', mic.length >= 1 && mic.length === sys.length && mic.every((t, i) => Math.abs(t - sys[i]) <= 0.15), JSON.stringify([mic, sys]));
  },
  // A helper that gives sound and never says so: the microphone is recorded.
  async tapMute() {
    const m = mac('tapmute', ['AirPods'], 'AirPods');
    exe(m.tap, `#!/bin/bash\nexec "${NODE}" "${GEN}" 16000 220 2>/dev/null\n`);
    await m.start({ PUMP_TAP_WAIT_SECS: '3' }); await sleep(14_000); await m.stop();
    const { len, gaps } = m.silences(0);
    check('system audio that never says it began: the microphone is recorded after the wait', len > 9 && gaps.reduce((a, b) => a + b, 0) < 5, JSON.stringify({ len, gaps }));
  },
  // The file not written at all for a while says nothing about the microphone.
  async muxStuck() {
    const m = mac('muxstuck', ['AirPods', 'Built-in'], 'AirPods');
    await m.start({ PUMP_QUEUE_SECS: '1', YCAL_MIC_FREEZE_SECS: '5' }); await sleep(4000);
    const mux = m.pid('pid'), feeder = m.pid('mic.pid');
    process.kill(mux, 'SIGSTOP'); await sleep(12_000); process.kill(mux, 'SIGCONT'); await sleep(4000);
    same('mux stuck for 12 s: the feeder is left alone, no loss is noted', [alive(feeder), m.opened(), m.gaps()], [true, ['own 0'], '']);
    m.set('dead', 0); process.kill(feeder, 'SIGKILL');
    check('…and a loss after it is seen', await m.until(() => /feeder exited/.test(m.log()), 5000), m.log());
    await m.stop();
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
  // The one the user expects gets longer than those tried after it.
  async startSlowFirst() {
    const m = mac('startslowfirst', ['Built-in', 'AirPods'], 'AirPods');
    m.set('mute', 1); setTimeout(() => m.set('mute', 1, false), 3500);
    const s = await m.start();
    same('start: the default input is slow to open — it is waited for', [s.code, m.opened()], [0, ['own 1']]);
    await m.stop();
  },
  // `stop` while `start` is still trying one microphone after the other.
  async stopWhileStarting() {
    const m = mac('stopearly', ['AirPods', 'Built-in'], 'AirPods');
    m.set('mute', 0); m.set('mute', 1);
    const started = m.start();
    check('stop during the start: it is under way', await m.until(() => Number.isFinite(m.pid('pid')), 8000));
    await sleep(500);
    const pids = ['starting', 'pid', 'tap.pid', 'keep.pid', 'mic.pid', 'mic.pump.pid'].map((x) => m.pid(x));
    const t = Date.now(), r = await m.stop();
    check('stop during the start: works, within what quitting yCal allows', r.code === 0 && r.out.endsWith('.m4a') && Date.now() - t < 7500, `${r.code} ${r.err} ${Date.now() - t} ms`);
    const s = await started;
    check('…and ends the start', s.code !== 0, `${s.code}`);
    await sleep(3000);
    check('…nothing goes on recording', pids.every((p) => p > 0 && !alive(p)) && m.opened().length === 1, `${pids} alive: ${pids.filter(alive)} opened: ${m.opened()}`);
    same('…leaving nothing but logs', fs.readdirSync(m.state).filter((f) => !f.endsWith('.log')), []);
    // Without a mux yet: the devices are still being looked at.
    fs.writeFileSync(m.profiler, '#!/bin/bash\nsleep 5\n', { mode: 0o755 });
    const again = m.start();
    check('stop before the file exists: under way', await m.until(() => Number.isFinite(m.pid('mic.pump.pid')), 8000));
    const kids = ['starting', 'tap.pid', 'keep.pid', 'mic.pump.pid'].map((x) => m.pid(x));
    same('…stops too', [(await m.stop()).code, (await again).code !== 0], [0, true]);
    await sleep(1500);
    check('…nothing is left of it', kids.every((p) => p > 0 && !alive(p)), kids.filter(alive).join());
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
    check('…with nothing left that names the dead helper', !Number.isFinite(m.pid('vpio.pid')));
    await m.stop();
    const e = mac('voicelist', [], '');
    exe(path.join(e.dir, 'vpio'), `#!/bin/bash\nexec "${NODE}" "${GEN}" 48000 440\n`);
    same('start: voice processing works though no device could be listed', (await e.start({ YCAL_MIC_VPIO: '1' })).code, 0);
    await e.stop();
  },
  // A listing that hangs must not take the watcher with it.
  async listingHangs() {
    const m = mac('hangs', ['AirPods', 'Built-in'], 'AirPods');
    await m.start(); await sleep(3000);
    const own = path.join(m.dir, 'own-ffmpeg');
    fs.writeFileSync(own, fs.readFileSync(own, 'utf8').replace(/\*" -list_devices "\*\).*/, '*" -list_devices "*) exec sleep 60 ;;'));
    m.set('mute', 0); await sleep(5000); m.set('mute', 0, false);
    check('a device listing that hangs: given up on, the watcher goes on', await m.until(() => /^gap /m.test(m.gaps()), 9000), m.gaps() + m.log());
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
  // node tests/recorder/switch.mjs [scenario…] runs only those.
  const only = process.argv.slice(2);
  const todo = Object.entries(SCENARIOS).filter(([n]) => only.length === 0 || only.includes(n));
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
