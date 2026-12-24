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

// ── which one in place of another ────────────────────────────────────────
const REPORT = (types, def) => `{\n  "SPAudioDataType" : [\n    {\n      "_items" : [\n${Object.entries(types).map(([n, t]) =>
  `        {\n          "_name" : "${n}",\n${n === def ? '          "coreaudio_default_audio_input_device" : "spaudio_yes",\n' : ''}          "coreaudio_device_input" : 1,\n          "coreaudio_device_transport" : "coreaudio_device_type_${t}"\n        }`).join(',\n')}\n      ],\n      "_name" : "coreaudio_device"\n    }\n  ]\n}\n`;
const TYPES = { 'BlackHole 2ch': 'virtual', Phone: 'unknown', AirPods: 'bluetooth', 'Built-in': 'builtin', Webcam: 'usb' };
same('no microphones: virtual ones and what macOS calls unknown (aggregates, an iPhone); not one that only plays',
  lib('parse_not_mics', REPORT(TYPES, 'AirPods').replace(/("_name" : "Phone",\n)/, '"_name" : "Out",\n          "coreaudio_device_output" : 1,\n          "coreaudio_device_transport" : "coreaudio_device_type_virtual"\n        },\n        {\n          $1')), 'BlackHole 2ch\nPhone');
const choices = (set, how = '', names = Object.keys(TYPES)) => lib(`${set}; mic_choices "$1" "$2" "$3" | device_names`, '',
  names.map((n, i) => `${P}[${i}] ${n}\n`).join(''), REPORT(TYPES), how).split('\n').filter(Boolean);
same('choices: every real microphone', choices(':'), ['AirPods', 'Built-in', 'Webcam']);
same('…the one the recording began with and the pinned one whatever they are', [choices('MIC_BEGAN=Phone'), choices('YCAL_MIC_NAME=blackhole')], [['AirPods', 'Built-in', 'Phone', 'Webcam'], ['AirPods', 'BlackHole 2ch', 'Built-in', 'Webcam']]);
same('…an iPhone by its name when macOS did not answer', lib('mic_choices "$1" "" | device_names', '', `${P}[0] Kim’s iPhone Microphone\n${P}[1] Webcam\n`), 'Webcam');
same('…not those that dropped or were silent', choices('MIC_DROPPED=AirPods MIC_SILENT=Built-in'), ['Webcam']);
same('…else one that dropped, else a silent one, never one tried in this round',
  [choices('MIC_DROPPED=AirPods MIC_SILENT=$\'Built-in\\nWebcam\''), choices('MIC_SILENT=$\'Built-in\\nWebcam\\nAirPods\''), choices('MIC_SILENT=$\'Built-in\\nWebcam\\nAirPods\' MIC_SKIP=Webcam')], [['AirPods'], ['AirPods', 'Built-in', 'Webcam'], ['AirPods', 'Built-in']]);
same('…asked for a fresh one, or one with sound: that or none', [choices('MIC_DROPPED=AirPods', 'fresh', ['AirPods', 'BlackHole 2ch']), choices('MIC_DROPPED=AirPods', 'sound', ['AirPods']), choices('MIC_SILENT=AirPods', 'sound', ['AirPods'])], [[], ['AirPods'], []]);
same('…only a virtual one left: nothing, but at the start that one', [choices('MIC_SKIP=AirPods', '', ['AirPods', 'BlackHole 2ch']), choices('MIC_SKIP=AirPods MIC_LAST_RESORT=1', '', ['AirPods', 'BlackHole 2ch'])], [[], ['BlackHole 2ch']]);
const forget = (silent, list) => lib('MIC_SILENT="$1"; forget_unlisted "$2"; echo "$MIC_SILENT"', '', silent, list);
same('silent ones: forgotten once they leave the list, not when a listing fails', [forget('Webcam\nAirPods', `${P}[0] Webcam\n`), forget('Webcam', '')], ['Webcam', 'Webcam']);

if (!FFMPEG) { console.log('skip the rest: ffmpeg is not on PATH'); finish(); }

// ── a Mac whose microphones do as they are told ──────────────────────────
// dead/<n>: opening device n fails at once. mute/<n>: it opens and stays
// silent for as long as the file is there. zero/<n>: it delivers only zeros, as a
// virtual device or a muted microphone does. All read by the stand-in.
const GEN = path.join(SCRATCH, 'gen.cjs');
fs.writeFileSync(GEN, `
const fs = require('node:fs');
const [rate, freq, mute] = [+process.argv[2], +process.argv[3], process.argv[4]];
const t0 = Date.now(); let sent = 0;
if (rate === 16000) {   // what coreaudio-tap says, and when
  fs.writeSync(2, 'stand-in tap: starting\\n');
  setTimeout(() => fs.writeSync(2, 'stand-in tap: capture started\\n'), 900);
  // The real one goes on writing its log while nobody takes its sound.
  if (process.env.TALKS) require('node:child_process').spawn('/bin/bash', ['-c', 'sleep 0.3; echo stats >&2'], { stdio: ['ignore', 'ignore', 2] });
}
setInterval(() => {
  let need = Math.floor((Date.now() - t0) * rate / 1000) - sent; if (need <= 0) return;
  if (mute && fs.existsSync(mute)) { sent += need; return; }
  if (need > rate) { if (mute) sent += need - rate; need = rate; }
  const b = Buffer.alloc(need * 4);
  // BEEP: loud for 100 ms every 8 s of wall time, on both sources, so the two
  // channels of a recording can be laid side by side.
  const amp = (i) => (!process.env.BEEP || (t0 + (sent + i) * 1000 / rate) % 8000 < 100 ? 0.3 : 0.01);
  if (!mute || !fs.existsSync(mute.replace('/mute/', '/zero/'))) for (let i = 0; i < need; i++) b.writeFloatLE(amp(i) * Math.sin(2 * Math.PI * freq * (sent + i) / rate), i * 4);
  sent += need;
  try { let o = 0; while (o < b.length) o += fs.writeSync(1, b, o); } catch (e) { if (e.code !== 'EAGAIN') process.exit(0); }
}, 20);
`);
const exe = (f, body) => { fs.writeFileSync(f, body, { mode: 0o755 }); return f; };

class Mac {
  constructor(name, mics, def) {
    this.id = `ev-${name}`;
    this.dir = path.join(SCRATCH, name);
    for (const d of ['bin', 'dead', 'mute', 'zero', 'home']) fs.mkdirSync(path.join(this.dir, d), { recursive: true });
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
    // The two perl programs of the feeder layout, by what they say: noted when
    // they run. clock-<how>: the one that notes when system audio began does not
    // come up, is there and never ready, or is gone once it is ready. slow-pump: that one is not there until 1 s
    // after the tap has written two lines.
    exe(path.join(D, 'bin/perl'), `#!/bin/bash
case "$2" in
  *"tap clock: "*) echo clock >> "${D}/helpers"
    [[ -e "${D}/clock-none" ]] && exit 1
    [[ -e "${D}/clock-stuck" ]] && exec sleep 60
    [[ -e "${D}/clock-gone" ]] && { : > "$4"; exit 1; } ;;
  *"pump: "*) echo pump >> "${D}/helpers"; [[ -e "${D}/slow-pump" ]] && { for _ in {1..150}; do (( $(cat "${D}"/home/.ycal/recordings/*.tap.log | wc -l) > 1 )) && break; sleep 0.1; done; sleep 1; } ;;
esac
exec /usr/bin/perl "$@"
`);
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
  types(types, def) { fs.writeFileSync(path.join(this.dir, 'default'), REPORT(types, def)); }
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
  touch(f) { fs.writeFileSync(path.join(this.dir, f), ''); }
  helpers() { return this.read(path.join(this.dir, 'helpers')).trim().split('\n').filter(Boolean).sort(); }
  sysGaps() { return this.read(path.join(this.state, `${this.id}.system-audio.log`)); }
  /** Per beep on system audio since the mic was first heard: how much later the nearest one on the mic is, in ms. */
  apart() {
    const { len } = this.silences(1), [mic, sys] = [0, 1].map((c) => this.beeps(c).filter((t) => t > 1 && t < len - 1.5));
    const quiet = this.silences(0).gaps[0] ?? 0, from = mic.length && quiet < mic[0] + 0.2 ? quiet : 0;
    return sys.filter((t) => t > from + 0.2).map((t) => Math.round(1000 * mic.reduce((d, x) => (Math.abs(x - t) < Math.abs(d) ? x - t : d), 1e3)));
  }
  takes() { try { return fs.readdirSync(path.join(this.dir, 'out')).sort(); } catch { return []; } }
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

const waits = (m) => [...m.log().matchAll(/new feeder in (\d+)s/g)].map((x) => +x[1]);
// Ends the feeder that is being heard, once it has been for that long.
const drop = async (m, after) => {
  const p = m.pid('mic.pid'), n = waits(m).length;
  await sleep(after); process.kill(p, 'SIGKILL');
  return await m.until(() => waits(m).length > n, 9000);
};
// A feeder other than the last, and heard: its loss is one of the budget's.
const next = async (m, old, ms = 9000) => {
  const up = await m.until(() => Number.isFinite(m.pid('mic.pid')) && m.pid('mic.pid') !== old, ms), t = Date.now() / 1000;
  return up && await m.until(() => +m.read(path.join(m.state, `${m.id}.mic.state`)).split(' ')[0] > t + 1, 9000);
};

// How often a device was opened. (The pid of a feeder is there before it notes what it opens.)
const count = (m, n) => m.opened().filter((x) => x.endsWith(` ${n}`)).length;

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
  // One that keeps dropping and stays the default input: not that one for ever.
  async dropsTwice() {
    const m = mac('twice', ['AirPods', 'Built-in'], 'AirPods'); await m.start();
    for (let i = 0; i < 2; i++) { const p = m.pid('mic.pid'); await drop(m, 3000); await next(m, p); }
    same('drops twice within a minute: the default input once more, then another one, both at once', [m.opened(), waits(m)], [['own 0', 'own 0', 'own 1'], [0, 0]]);
    const p = m.pid('mic.pid'); await sleep(12_000);
    check('…and it stays on that one', alive(p) && m.pid('mic.pid') === p && m.opened().length === 3, m.log());
    await m.stop();
  },
  async dropsThird() {
    const m = mac('third', ['AirPods', 'Webcam', 'Built-in'], 'AirPods'); await m.start();
    for (let i = 0; i < 3; i++) { const p = m.pid('mic.pid'); await drop(m, 3000); await next(m, p, 15_000); }
    same('…if that one drops too, the third', m.opened(), ['own 0', 'own 0', 'own 1', 'own 2']);
    await m.stop();
  },
  async dropsSlowly() {
    const m = mac('slowly', ['AirPods', 'Built-in'], 'AirPods'); await m.start({ YCAL_MIC_HEALTHY_SECS: '2' });
    for (let i = 0; i < 5; i++) { const p = m.pid('mic.pid'); await drop(m, 6000); await next(m, p); }
    same('drops five times, each a first loss: then another one', [m.opened(), waits(m)], [[...Array(5).fill('own 0'), 'own 1'], [0, 0, 0, 0, 0]]);
    await m.stop();
  },
  async dropBoth() {
    const m = mac('both', ['AirPods', 'Built-in'], 'AirPods'); await m.start();
    let p = m.pid('mic.pid'); await drop(m, 3000);
    for (const end = Date.now() + 60_000; Date.now() < end;) {
      if (await next(m, p, 1000)) { p = m.pid('mic.pid'); await drop(m, 0); }
    }
    const w = waits(m);
    same('both keep dropping: in turns, ever more slowly', [m.opened().slice(0, 5), w.slice(0, 5)], [['own 0', 'own 0', 'own 1', 'own 0', 'own 1'], [0, 0, 5, 10, 20]]);
    check('…so that a minute uses up only a few of the 20', w.length <= 7 && !/budget used up/.test(m.log()), w.join());
    await m.stop();
  },
  async dropsOnly() {
    const m = mac('only', ['AirPods'], 'AirPods'); await m.start();
    for (let i = 0; i < 3; i++) { const p = m.pid('mic.pid'); await drop(m, 3000); if (i < 2) await next(m, p, 12_000); }
    same('the only one keeps dropping: itself again, with the waits there were', [m.opened(), waits(m)], [['own 0', 'own 0', 'own 0'], [0, 5, 10]]);
    await m.stop();
  },
  async dropsVoice() {
    const m = mac('voiced', ['AirPods', 'Built-in'], 'AirPods');
    exe(path.join(m.dir, 'vpio'), `#!/bin/bash\necho voice >> "${m.dir}/opened"\nexec "${NODE}" "${GEN}" 48000 440\n`);
    await m.start({ YCAL_MIC_VPIO: '1' });
    for (let i = 0; i < 3; i++) { const p = m.pid('mic.pid'); await drop(m, 3000); await next(m, p, 15_000); }
    same('voice processing drops twice: the plain microphone, then another one', m.opened(), ['voice', 'voice', 'own 0', 'own 1']);
    await m.stop();
  },
  // A virtual device before the one that works: it opens, and nobody is on it.
  async virtualFirst() {
    const m = mac('virtual', ['BlackHole 2ch', 'Phone', 'AirPods', 'Built-in'], ''); m.types(TYPES, 'AirPods'); m.set('zero', 0); m.set('zero', 1);
    await m.start();
    for (let i = 0; i < 2; i++) { const p = m.pid('mic.pid'); await drop(m, 3000); await next(m, p); }
    same('another microphone: not a virtual device, nor an iPhone, listed before it', m.opened(), ['own 2', 'own 2', 'own 3']);
    await sleep(2500); await m.stop();
    check('…with sound on it', m.silences(0).gaps.every((g) => g < 6), JSON.stringify(m.silences(0)));
  },
  async virtualOnly() {
    const m = mac('virtonly', ['BlackHole 2ch', 'AirPods'], ''); m.types(TYPES, 'AirPods'); m.set('zero', 0);
    await m.start();
    for (let i = 0; i < 2; i++) { const p = m.pid('mic.pid'); await drop(m, 3000); await next(m, p, 12_000); }
    same('nothing but a virtual device besides it: itself again, with the waits there were', [m.opened(), waits(m)], [['own 1', 'own 1', 'own 1'], [0, 5]]);
    // It goes for good: none, and that is written down.
    m.list(['BlackHole 2ch']); m.types(TYPES, 'BlackHole 2ch'); process.kill(m.pid('mic.pid'), 'SIGKILL');
    check('…gone for good: written down as lost, the virtual one left alone', await m.until(() => /no input device to open/.test(m.log()), 25_000) && /\nlost \d+\n$/.test(m.gaps()) && m.opened().length === 3, m.opened() + m.gaps() + m.log());
    await m.stop();
  },
  // The user records from one on purpose.
  async virtualOwn() {
    const m = mac('virtown', ['Built-in', 'BlackHole 2ch'], ''); m.types(TYPES, 'BlackHole 2ch'); await m.start({ YCAL_MIC_ZERO_SECS: '4' });
    m.set('zero', 1); const p = m.pid('mic.pid'); await drop(m, 3000); await next(m, p); await sleep(8000);
    same('a virtual device the recording began with: that one again, its zeros are the user’s business', [m.opened(), m.log().match(/nothing but silence/)], [['own 1', 'own 1'], null]);
    await m.stop();
  },
  // Muted by the user: no reason to open another microphone behind their back.
  async ownMuted() {
    const m = mac('ownmuted', ['USB', 'Built-in'], 'USB'); await m.start({ YCAL_MIC_ZERO_SECS: '4' });
    await sleep(2000); m.set('zero', 0); await sleep(7000);
    same('the user mutes their microphone: left alone, nothing is said', [m.opened(), m.gaps(), m.log().match(/nothing but silence/)], [['own 0'], '', null]);
    const p = m.pid('mic.pid'); await drop(m, 0); await next(m, p); await sleep(8000);
    same('…it drops and is back, still muted: left alone, the loss is over', [m.opened(), m.log().match(/nothing but silence/), /^lost \d+\ngap \d+ \d+\n$/.test(m.gaps())], [['own 0', 'own 0'], null, true]);
    // The one after it was heard, and is muted then.
    const q = m.pid('mic.pid'); await drop(m, 0); await next(m, q); await sleep(2000);
    m.set('zero', 1); const was = m.gaps(); await sleep(7000);
    same('…another one, heard and then muted: left alone, nothing is said', [m.opened(), m.gaps() === was, m.log().match(/nothing but silence/)], [['own 0', 'own 0', 'own 1'], true, null]);
    await m.stop();
  },
  async heardThenMuted() {
    const m = mac('heardmuted', ['AirPods', 'Webcam', 'Built-in'], 'AirPods'); await m.start({ YCAL_MIC_ZERO_SECS: '4', YCAL_MIC_HEALTHY_SECS: '3' });
    m.list(['Webcam', 'Built-in']); m.default('Webcam'); let p = m.pid('mic.pid'); await drop(m, 2000); await next(m, p); await sleep(4000);
    m.set('zero', 0); p = m.pid('mic.pid'); await drop(m, 2000); await next(m, p); await sleep(8000);
    same('one it moved to was heard, is muted, drops and is back: no other one is opened behind the mute', [m.opened(), m.log().match(/nothing but silence/)], [['own 0', 'own 0', 'own 0'], null]);
    await m.stop();
  },
  async mutedFromStart() {
    const m = mac('mutedstart', ['USB', 'Built-in'], 'USB'); m.set('zero', 0); await m.start({ YCAL_MIC_ZERO_SECS: '4' }); await sleep(9000);
    same('muted before the recording began: left alone, nothing is said', [m.opened(), m.gaps(), m.log().match(/nothing but silence/)], [['own 0'], '', null]);
    await m.stop();
    // Pinned, and not there until the one it began with drops.
    const n = mac('mutedpin', ['Built-in'], 'Built-in'); n.set('zero', 1); await n.start({ YCAL_MIC_ZERO_SECS: '4', YCAL_MIC_NAME: 'USB' });
    n.list(['Built-in', 'USB', 'Webcam']); const p = n.pid('mic.pid'); await drop(n, 3000); await next(n, p); await sleep(8000);
    same('…a pinned one that is muted as it takes over: the same', [n.opened(), n.log().match(/nothing but silence/)], [['own 0', 'own 1'], null]);
    await n.stop();
  },
  async voiceMuted() {
    const m = mac('voicemuted', ['USB', 'Built-in'], 'USB'); m.set('zero', 0);
    exe(path.join(m.dir, 'vpio'), '#!/bin/bash\nexit 3\n');
    await m.start({ YCAL_MIC_VPIO: '1', YCAL_MIC_ZERO_SECS: '4' }); await sleep(8000);
    same('…also when voice processing did not run and it is recorded plainly', [m.opened(), m.gaps()], [['own 0'], '']);
    await m.stop();
  },
  // Data is not sound: one that delivers only zeros counts as none.
  async zeros() {
    const m = mac('zeros', ['AirPods', 'Webcam', 'Built-in'], 'AirPods'); m.set('zero', 1); await m.start({ YCAL_MIC_ZERO_SECS: '4' });
    for (let i = 0; i < 2; i++) { const p = m.pid('mic.pid'); await drop(m, 3000); if (!i) await next(m, p); }
    check('another one with only zeros: a third one', await m.until(() => m.opened().at(-1) === 'own 2' && (m.gaps().match(/^gap /gm)?.length ?? 0) >= m.gaps().match(/^lost /gm).length, 20_000), m.opened() + m.gaps() + m.log());
    same('…in that order, on the budget of the two losses', [m.opened(), /\(3\/20 of/.test(m.log())], [['own 0', 'own 0', 'own 1', 'own 2'], false]);
    await sleep(3000); await m.stop();
    const quiet = Math.max(...m.silences(0).gaps), [, a, b] = m.gaps().trim().split('\n').at(-1).split(' ');
    check('…its zeros are on record as time without a microphone, to 2 s', quiet > 3.5 && Math.abs(b - a - quiet) <= 2, m.gaps() + JSON.stringify(m.silences(0)));
  },
  async zerosBack() {
    const m = mac('zerosback', ['AirPods', 'Webcam'], 'AirPods'); m.set('zero', 1); await m.start({ YCAL_MIC_ZERO_SECS: '4' });
    for (let i = 0; i < 2; i++) { const p = m.pid('mic.pid'); await drop(m, 3000); if (!i) await next(m, p); }
    check('only zeros and no third one: back to the one that dropped', await m.until(() => m.opened().at(-1) === 'own 0' && m.opened().length === 4, 20_000), m.opened() + m.log());
    // It goes for good. The other one is all there is: left open, and heard as soon as there is something.
    await m.until(() => /audio again/.test(m.log().split('nothing but silence')[1] ?? ''), 9000);
    m.list(['Webcam']); m.default('Webcam'); m.set('zero', 1, false); m.set('zero', 0); process.kill(m.pid('mic.pid'), 'SIGKILL');
    check('…that one gone: the one with zeros again', await m.until(() => m.opened().length === 5, 25_000), m.log());
    const p = m.pid('mic.pid'), open = () => /^lost \d+$/.test(m.gaps().trim().split('\n').at(-1)); await sleep(9000);
    check('…left open, on record as missing', alive(p) && open() && m.opened().length === 5, m.gaps() + m.log());
    m.set('zero', 0, false);
    check('…until it has sound', await m.until(() => !open(), 5000) && alive(p), m.gaps() + m.log());
    await m.stop();
  },
  // A closed MacBook: its microphone is listed and never opens. Once is enough.
  async lidClosed() {
    const m = mac('lid', ['Built-in', 'AirPods'], 'AirPods'); m.set('mute', 0); await m.start();
    for (let i = 0; i < 4; i++) { const p = m.pid('mic.pid'), n = count(m, 1); await drop(m, 3000); await m.until(() => count(m, 1) > n, 40_000); await next(m, p); }
    // Tried again only in the waits there are anyway (3 s of 10 and of 20).
    same('one that does not open: the one that drops takes over at once, and later only what it had to wait goes on the other',
      [m.opened(), waits(m)], [['own 1', 'own 1', 'own 0', 'own 1', 'own 0', 'own 1', 'own 0', 'own 1'], [0, 0, 10, 20]]);
    await m.stop();
    const g = m.silences(0).gaps.filter((x) => x > 4).slice(-2);
    console.log(`     lid closed: silent for ${g.map((x) => x.toFixed(1)).join(', ')} s after waits of 10 and 20 s`);
    check('…so the silence is not longer for it', g.length === 2 && g[0] < 14 && g[1] < 24, JSON.stringify(m.silences(0)));
  },
  // It failed only for a moment. The one that keeps dropping must not use up the
  // restarts while a good microphone is there.
  async failedOnce() {
    const go = async (name, env, after) => {
      const m = mac(name, ['Built-in', 'AirPods'], 'AirPods'); await m.start(env); await sleep(2500);
      m.set('dead', 1); m.set('mute', 0); let p = m.pid('mic.pid'); await drop(m, 0);
      await m.until(() => m.opened().includes('own 0'), 15_000); await sleep(3500);
      m.set('dead', 1, false); m.set('mute', 0, false);
      await m.until(() => /^gap /m.test(m.gaps()), 20_000); const n = m.opened().length;
      if (m.opened().at(-1) === 'own 0') throw new Error('it was to go on with the other one: ' + m.log());
      for (let i = 0; i < 6 && m.opened().at(-1) === 'own 1'; i++) { p = m.pid('mic.pid'); await drop(m, after); await next(m, p, 40_000); }
      const last = m.pid('mic.pid'); await sleep(9000);
      check(`one that failed for a moment, while the other ${env ? 'drops now and then' : 'keeps dropping'}: it gets another chance, and stays`,
        m.opened().slice(n).at(-1) === 'own 0' && m.pid('mic.pid') === last && !/budget used up/.test(m.log()) && /^gap /.test(m.gaps().trim().split('\n').at(-1)), m.opened() + m.gaps() + m.log());
      await m.stop();
    };
    await Promise.all([go('onceslow', { YCAL_MIC_MAX_RESTARTS: '8', YCAL_MIC_HEALTHY_SECS: '4' }, 5500), go('oncefast', undefined, 2500)]);
  },
  // The other one gives only zeros, and that is known before the wait is over.
  async dropsAndZeros() {
    const m = mac('dropzero', ['AirPods', 'X'], 'AirPods'); m.set('zero', 1); await m.start({ YCAL_MIC_ZERO_SECS: '3' });
    const at = [];
    for (let i = 0; i < 4; i++) { const p = m.pid('mic.pid'), n = count(m, 0); await drop(m, 2500); at.push(Date.now()); await m.until(() => count(m, 0) > n, 60_000); at.push(Date.now()); if (i < 3) await next(m, p); }
    const took = [4, 6].map((i) => (at[i + 1] - at[i]) / 1000);
    check('the other one gives only zeros: the one that drops is still not opened before its wait is over', waits(m).join() === '0,0,10,20' && took[0] > 8 && took[1] > 18, `${waits(m)} took ${took}\n${m.log()}`);
    await m.stop();
  },
  // Two that failed: each gets its turn.
  async failedTurns() {
    const m = mac('turns', ['A', 'B', 'AirPods'], 'AirPods'); m.set('mute', 0); m.set('mute', 1); await m.start();
    for (let i = 0; i < 4; i++) { const p = m.pid('mic.pid'), n = count(m, 2); await drop(m, 2500); await m.until(() => count(m, 2) > n, 60_000); await next(m, p); }
    same('two that do not open: one after the other', m.opened().join(' ').replaceAll('own ', ''), '2 2 0 1 2 0 2 1 2');
    await m.stop();
  },
  // The start had to fall back on an iPhone, and it worked.
  async beganOnPhone() {
    const m = mac('phone', ['Built-in', 'Phone'], ''); m.types(TYPES, 'Built-in'); m.set('dead', 0);
    await m.start({ YCAL_MIC_ZERO_SECS: '4' }); const p = m.pid('mic.pid'); await drop(m, 4000); await next(m, p);
    same('the recording began on an iPhone for want of another: it is opened again when it drops', m.opened(), ['own 0', 'own 1', 'own 1']);
    check('…and heard', await m.until(() => /^gap /m.test(m.gaps()), 5000), m.gaps() + m.log());
    await m.stop();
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
  // The pump alone (with what notes the start of system audio for it), where the
  // reader and the tap can be told what to do. The reader is the mux: it takes as
  // much of one channel as of the other, and nothing while one has none. Every
  // sample on both says when it was made, so the two are compared where they meet.
  async pump() {
    const dir = path.join(SCRATCH, 'pump'); fs.mkdirSync(dir);
    const f = path.join(dir, 'run.cjs');
    fs.writeFileSync(f, `
const fs = require('node:fs'), { spawn, spawnSync } = require('node:child_process'), C = fs.constants;
const [, , program, clock, name, spec] = process.argv, R = 48000, TR = 16000;
const [src, out, state, log, note, tapf] = ['src', 'out', 'state', 'log', 'note', 'tap'].map((x) => ${JSON.stringify(dir)} + '/' + name + '.' + x);
const { tap, due: body, held, from = tap, late = 0, secs = 21, deaf, piles } = JSON.parse(spec), due = new Function('t', 'return ' + body);
spawnSync('mkfifo', [src, out, tapf]);
const open = (f, how) => fs.openSync(f, how | C.O_NONBLOCK);
const rd = open(out, C.O_RDONLY), wr = open(src, C.O_RDWR), trd = open(tapf, C.O_RDONLY), twr = open(tapf, C.O_WRONLY);
const noting = spawn('/usr/bin/perl', ['-e', clock, log, note, src], { stdio: 'inherit' });
while (!fs.existsSync(note)) spawnSync('sleep', ['0.02']);
if (deaf) noting.kill('SIGKILL');
fs.writeFileSync(log, '');       // the shell makes it, the tap writes to it
let said = '', pump = null;
const launch = () => { pump = spawn('/usr/bin/perl', ['-e', program, src, out, state, note, log, tapf], { env: { ...process.env, PUMP_TAP_WAIT_SECS: '3' } }); pump.stderr.on('data', (d) => { said += d; }); };
if (!late) launch();
const t0 = performance.now(), now = () => (performance.now() - t0) / 1000;
let sent = 0, tsent = 0, tq = Buffer.alloc(0), mq = Buffer.alloc(0), pos = 0, off = null, first = null, blank = 0, bad = 0, began = null, lines = 0, waited = false, stopped = false;
const got = [Buffer.alloc(0), Buffer.alloc(0)];   // read and not yet used: mic, system audio
const more = (i, fd, bytes) => {
  const b = Buffer.alloc(65536);
  while (got[i].length < bytes) { let k; try { k = fs.readSync(fd, b, 0, 65536); } catch { return; } if (!k) return; got[i] = Buffer.concat([got[i], b.subarray(0, k)]); }
};
setInterval(() => {
  const t = now(), n = Math.min(R, Math.floor(t * R) - sent), w = Buffer.alloc(n * 4);
  if (late && !pump && t >= late) launch();
  if (held && !stopped && t >= from) { stopped = true; pump.kill('SIGSTOP'); setTimeout(() => pump.kill('SIGCONT'), held * 1000); }
  // The helper's log: a first line as its clock starts, two more 0.9 s later.
  if (began === null && tap !== null && t >= tap) { fs.writeFileSync(log, 'starting\\n'); began = now(); }
  if (began !== null && !lines && t >= began + 0.9) { lines = 1; fs.appendFileSync(log, 'capture started\\nmore\\n'); }
  if (!waited) try { waited = fs.readFileSync(state, 'utf8').split(' ')[5] === '1'; } catch { /* not yet */ }
  for (let i = 0; i < n; i++) w.writeFloatLE((sent + i) / R, i * 4);
  // What finds no room is gone, as with a device. (Waiting for room would hang
  // this process, which has a pump to wake up.)
  // Unless it piles up in the feeder, to come in one go. Half a second: ffmpeg
  // keeps one buffer of a microphone's and what it is about to write.
  if (piles) { if (mq.length < R * 2) mq = Buffer.concat([mq, w]); sent += n; while (mq.length) { try { mq = mq.subarray(fs.writeSync(wr, mq.subarray(0, 4096))); } catch { break; } } }
  else if (n > 0) { try { fs.writeSync(wr, w); } catch { /* full */ } sent += n; }
  if (began !== null) {          // the tap makes up what it could not write
    const m = Math.floor((t - began) * TR) - tsent, b = Buffer.alloc(Math.max(0, m) * 4);
    for (let i = 0; i < m; i++) b.writeFloatLE(began + (tsent + i) / TR, i * 4);
    if (m > 0) { tsent += m; tq = Buffer.concat([tq, b]); }
    while (tq.length) { try { tq = tq.subarray(fs.writeSync(twr, tq.subarray(0, 4096))); } catch { break; } }
  }
  for (;;) {                     // due(t): seconds of audio the mux has taken by t, at most
    const want = Math.min(4800, Math.floor(due(t) * R) - pos); if (want < 3) break;
    more(0, rd, 4800 * 4); more(1, trd, 1600 * 4);
    const k = Math.min(Math.floor(want / 3), Math.floor(got[0].length / 12), Math.floor(got[1].length / 4)); if (k < 1) break;
    const a = got[0].readFloatLE(0), b = got[1].readFloatLE(0);
    for (let j = 0; first === null && j < k * 3; j++) if (got[0].readFloatLE(j * 4) > 0) first = got[0].readFloatLE(j * 4);
    if (a === 0) blank += k / TR;
    if (a > 0 && b > 0) { off = Math.round((a - b) * 1000); if (Math.abs(off) > 120) bad += k / TR; }
    got[0] = got[0].subarray(k * 12); got[1] = got[1].subarray(k * 4); pos += k * 3;
  }
  if (t > secs) { pump.kill(); noting.kill(); console.log(JSON.stringify({ off, len: pos / R, first, blank, bad, said, waited })); process.exit(0); }
}, 10);
`);
    const cases = {
      'as usual': [0, '1e6'],
      'written at 0.85x for 12 s': [0, 't < 4 || t > 16 ? 1e6 : 4 + (t - 4) * 0.85'],
      '1 s behind for 12 s': [0, 't > 6 && t < 18 ? t - 1 : 1e6'],
      '1 s behind from the start, for 14 s': [0, 't < 14 ? Math.max(0, t - 1) : 1e6'],
      ...Object.fromEntries(['1.00', '1.02', '1.03', '1.05'].map((x) => [`stuck for 3 s at the start, then ${x}x`, [0, `t < 3 ? 0 : (t - 3) * ${x}`]])),
      'system audio 1 s late': [1, '1e6'],
      'system audio 2 s late, the file stuck for 2 s more': [2, 't < 4 ? 0 : (t - 4) * 1.02'],
      'system audio 1 s late, the queue short for a moment': [1, 't < 1 ? 0 : t - 1 + (t > 2.5 ? 0.9 * Math.max(0, 1 - (t - 2.5) / 0.9) : 0)'],
      // Held up over the start of system audio, or not there yet when it begins.
      ...Object.fromEntries([1.5, 3, 10].flatMap((held) => [0.5, 1.5].map((tap) => [`the pump held up for ${held} s, system audio beginning ${tap} s into it`, [tap + 0.2, '1e6', { held, from: 0.2 }]]))),
      'the pump held up for 3 s as system audio begins': [2, '1e6', { held: 3 }],
      'the pump held up for 3 s, sound piling up for it': [1.7, '1e6', { held: 3, from: 0.2, piles: true }],
      'the pump 3 s late, sound piling up for it': [0.2, '1e6', { late: 3, piles: true }],
      'the pump 3 s late': [0.2, '1e6', { late: 3 }],
      'the pump 10 s late': [0.2, '1e6', { late: 10 }],
      // Later than it waits (3 s here): silence for the others until then.
      'system audio 6 s late': [6, '1e6'],
      'system audio 6 s late, the file stuck until 7 s': [6, 't < 7 ? 0 : 1e6'],
      'system audio 6 s late, and nothing noted it': [6, '1e6', { deaf: true }],
      'system audio 6 s late, the pump held up over its start': [6, '1e6', { held: 2, from: 5 }],
    };
    const run = (name, [tap, due, more]) => new Promise((done) => {
      let o = ''; const p = spawn(NODE, [f, lib('mic_pump_program'), lib('tap_clock_program'), name.replace(/\W/g, ''), JSON.stringify({ tap, due, ...more })]);
      p.stdout.on('data', (d) => { o += d; }); p.stderr.on('data', (d) => { o += d; });
      p.on('exit', () => { try { done(JSON.parse(o)); } catch { done({ off: null, said: o }); } });
    });
    const names = Object.keys(cases), got = await Promise.all([...Object.entries(cases), ['silent', [null, '1e6']]].map((c) => run(...c)));
    console.log(`     mic−system: ${names.map((n, i) => `${got[i].off}`).join(' ')} ms`);
    // 60 ms is where it keeps the mic, 150 what it lets pass on a busy Mac.
    names.forEach((name, i) => check(`pump: ${name}: what meets in the file was made together, to 200 ms`, got[i].off !== null && Math.abs(got[i].off) <= 200, JSON.stringify(got[i])));
    // The two ways to get this wrong leave the mic 20 ms early instead of 60 late,
    // every time. A busy Mac moves it too, but seldom: what is out of place is run
    // twice more by itself, and has to be right both times. Two out of three, so
    // twice wrong is a failure, and what was wrong is printed either way.
    const placed = (g) => g.off > 25 && g.off <= 150 && g.bad < 1;
    const settled = (which) => Promise.all(names.filter(which).map(async (name) => {
      const all = [got[names.indexOf(name)]];
      if (!placed(all[0])) for (let again = 0; again < 2; again++) all.push(await run(name, cases[name]));
      if (all.length > 1) console.log(`     pump: ${name}: run ${all.length} times, ${all.filter(placed).length} right (${all.map((g) => g.off).join(' ')} ms)${all.map((g, i) => (placed(g) ? '' : `\n       run ${i + 1} wrong: ${JSON.stringify(g)}`)).join('')}`);
      return { ...all[0], right: all.filter(placed).length >= (all.length > 1 ? 2 : 1) };
    }));
    const piled = await settled((n) => n.endsWith('piling up for it'));
    check('pump: …which does not go in: the mic is where it is kept, from its first second on', piled.length === 2 && piled.every((g) => g.right), JSON.stringify(piled));
    // After a wait too the mic is just as far behind as without one, and at once.
    const late = await settled((n) => n.startsWith('system audio 6 s late'));
    check('pump: system audio 6 s late: the mic is where it is kept, from its first second on', late.length === 4 && late.every((g) => g.right), JSON.stringify(late));
    // What its pipe held from before it was there is old. Behind a wait it would go
    // into the file, as the first thing said.
    const old = await run('queued', [null, '1e6', { late: 3, secs: 10 }]);
    check('pump: 3 s late, and system audio never begins: nothing in the file from before it was there', old.len > 5 && old.first > 2.5, JSON.stringify(old));
    const none = got.at(-1);
    check('pump: system audio that never begins: the file is as long as it took, the mic in it from the beginning', none.len > 20 && none.first < 0.5 && none.blank < 0.5, JSON.stringify(none));
    check('pump: system audio 6 s late: nothing of the mic is missing before it', got[names.indexOf('system audio 6 s late')].first < 0.5 && got[names.indexOf('system audio 6 s late')].len > 20, JSON.stringify(got[names.indexOf('system audio 6 s late')]));
    same('pump: a wait that long is on record, a shorter one is not', got.map((g, i) => (g.waited ? names[i] ?? 'never' : '')).filter(Boolean), [...names.filter((n) => n.startsWith('system audio 6 s late')), 'never']);
  },
  // System audio that never begins, though its helper is alive. The mux writes
  // nothing without it, so the file has to be looked at: a log that says the mic
  // is recorded proves nothing.
  async tapNever() {
    const m = mac('tapnever', ['AirPods'], 'AirPods');
    exe(m.tap, '#!/bin/bash\nexec sleep 1000\n');
    await m.start({ BEEP: '1' }); const t = Date.now();
    check('system audio never begins: on record as missing', await m.until(() => /^lost \d+\n$/.test(m.sysGaps()) && /system audio has not started — the microphone is recorded/.test(m.log()), 25_000), m.sysGaps() + m.log());
    await sleep(8000); const secs = (Date.now() - t) / 1000; await m.stop();
    const { len, gaps } = m.silences(0), beeps = m.beeps(0);
    check('…the file is as long as it took', len >= secs - 1 && len <= secs + 4, `${len} s of ${secs}`);
    check('…with the mic in it throughout, the wait included', len > 20 && gaps.every((g) => g < 1.5) && beeps.filter((x) => x < 20).length >= 2, JSON.stringify({ gaps, beeps }));
    same('…and the microphone was left alone', [m.opened(), m.gaps()], [['own 0'], '']);
  },
  // It begins after 40 s: the silence put in for it has to end just there.
  async tapLate() {
    const m = mac('taplate', ['AirPods'], 'AirPods');
    exe(m.tap, `#!/bin/bash\nsleep 40\nexec "${NODE}" "${GEN}" 16000 220\n`);
    await m.start({ BEEP: '1' }); const t = Date.now();
    check('system audio does not begin: on record as missing', await m.until(() => /^lost \d+\n$/.test(m.sysGaps()) && /system audio has not started — the microphone is recorded/.test(m.log()), 25_000), m.sysGaps() + m.log());
    check('…and over once it does', await m.until(() => /^gap /m.test(m.sysGaps()), 30_000), m.sysGaps() + m.log());
    // How late it was: from the file being made to the first line of its log.
    const late = Number.parseFloat(m.read(path.join(m.state, `${m.id}.tap.began`))) - fs.statSync(m.file).birthtimeMs / 1000;
    await sleep(18_000); const secs = (Date.now() - t) / 1000; await m.stop();
    same('…the microphone left alone meanwhile', [m.opened(), m.gaps()], [['own 0'], '']);
    const { len, gaps } = m.silences(0), sys = m.silences(1).gaps, apart = m.apart();
    console.log(`     40 s late: ${len} s of ${secs.toFixed(1)}, system audio silent for ${sys.map((g) => g.toFixed(2))} of ${late.toFixed(2)}, mic−system ${apart.join(' ')} ms`);
    check('…the file is as long as it took, the mic in it throughout', len >= secs - 1 && len <= secs + 4 && gaps.every((g) => g < 1.5), JSON.stringify({ len, secs, gaps }));
    check('…one silence for the others, as long as they were late, to 0.3 s', sys.length === 1 && Math.abs(sys[0] - late) <= 0.3, `${sys} of ${late}`);
    check('…and then both channels as far apart as ever, to 100 ms', apart.length >= 1 && apart.every((x) => Math.abs(x) <= 100), apart.join());
  },
  // The pump not there, or held up, while system audio begins.
  async startHeld() {
    const go = async (name, set) => {
      const m = mac(name, ['AirPods'], 'AirPods'); const tidy = set(m);
      await m.start({ BEEP: '1' }); await tidy; await sleep(20_000); await m.stop(); return m;
    };
    const tap = (m, s) => exe(m.tap, `#!/bin/bash\nsleep ${s}\nTALKS=1 exec "${NODE}" "${GEN}" 16000 220\n`);
    const [slow, held] = await Promise.all([
      go('slowpump', (m) => { m.touch('slow-pump'); tap(m, 0); }),
      // From before the tap runs until 1.5 s after its first line.
      go('heldpump', async (m) => {
        tap(m, 1.5);
        let p; if (!await m.until(() => Number.isFinite(p = m.pid('mic.pump.pid')), 40_000)) throw new Error('no pump: ' + m.log()); process.kill(p, 'SIGSTOP');
        await m.until(() => m.read(path.join(m.state, `${m.id}.tap.log`)) !== '', 20_000); await sleep(1500);
        process.kill(p, 'SIGCONT');
      }),
    ]);
    for (const [name, m] of [['comes up after system audio has begun', slow], ['is held up while system audio begins', held]]) {
      const apart = m.apart();
      check(`the pump ${name}: both channels together, to 150 ms`, apart.length >= 1 && apart.every((x) => Math.abs(x) <= 150), apart.join());
    }
    same('…with both helpers run once', [slow.helpers(), held.helpers()], [['clock', 'pump'], ['clock', 'pump']]);
  },
  // The pump held up in the middle: the mic moves by up to 80 ms, and that is said.
  async heldLater() {
    const m = mac('heldlater', ['AirPods'], 'AirPods');
    await m.start(); await sleep(4000);
    const p = m.pid('mic.pump.pid'); process.kill(p, 'SIGSTOP'); await sleep(1500); process.kill(p, 'SIGCONT');
    check('the pump held up in the middle: it is said that the mic has moved', await m.until(() => /mic: its sound came late — from here on up to 80 ms earlier/.test(m.log()), 8000), m.log());
    await sleep(3000); await m.stop();
    check('…once', m.log().match(/its sound came late/g)?.length === 1, m.log());
  },
  // What notes it held up as well: as good as it can be, and said.
  async clockHeld() {
    const m = mac('clockheld', ['AirPods'], 'AirPods');
    exe(m.tap, `#!/bin/bash\nsleep 1\nTALKS=1 exec "${NODE}" "${GEN}" 16000 220\n`);
    const going = m.start(), note = path.join(m.state, `${m.id}.tap.began`), log = path.join(m.state, `${m.id}.tap.log`);
    await m.until(() => fs.existsSync(log), 40_000);
    const p = Number.parseInt(spawnSync('pgrep', ['-f', `tap clock: .*${log}`], { encoding: 'utf8' }).stdout, 10); process.kill(p, 'SIGSTOP');
    await m.until(() => m.read(log) !== '', 9000); await sleep(1000); process.kill(p, 'SIGCONT');
    await going;
    check('what notes the start of system audio held up over it: said, with by how much', await m.until(() => /the start of system audio was noted late — the two channels may be up to [1-9]\.\d\ds apart/.test(m.log()), 8000), m.read(note) + m.log());
    await m.stop();
  },
  // Nothing notes when system audio begins: recorded as up to 0.8.81, and said.
  async noClock() {
    const took = {};
    await Promise.all(['none', 'stuck', 'gone'].map(async (how) => {
      const m = mac(`clock${how}`, ['AirPods'], 'AirPods'); m.touch(`clock-${how}`);
      const s = await m.start({ BEEP: '1' }); took[how] = s.ms;
      check(`the start of system audio not noted (${how}): it is said`, s.code === 0 && await m.until(() => /nothing noted when system audio began/.test(m.log()), 8000), m.log());
      await sleep(12_000); await m.stop();
      const { len, gaps } = m.silences(0);
      check('…and both are recorded', len > 12 && gaps.reduce((x, y) => x + y, 0) < 5 && m.silences(1).gaps.length === 0 && m.sysGaps() === '', JSON.stringify([len, gaps, m.silences(1), m.sysGaps()]));
    }));
    check('…and the start does not wait for it for long', took.stuck - took.none < 7000, JSON.stringify(took));
    // And system audio that never begins, on top.
    const m = mac('clocknever', ['AirPods'], 'AirPods'); m.touch('clock-none');
    exe(m.tap, '#!/bin/bash\nexec sleep 1000\n');
    await m.start({ PUMP_TAP_WAIT_SECS: '5' }); const t = Date.now(); await sleep(14_000); const secs = (Date.now() - t) / 1000; await m.stop();
    const { len, gaps } = m.silences(0);
    check('…nor does system audio begin: the microphone is recorded from the beginning, and that is said', len >= secs - 1 && len <= secs + 4 && gaps.every((g) => g < 1.5) && /system audio has not started — the microphone is recorded/.test(m.log()), JSON.stringify([len, secs, gaps]) + m.log());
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
    const p = m.pid('mic.pid'); await drop(m, 3000); await next(m, p);
    same('…and when that one drops, itself again: the silent one is not waited for twice', m.opened(), ['own 0', 'own 1', 'own 1']);
    await m.stop();
  },
  // Only a virtual device besides it: system audio must be recorded all the same.
  async startVirtual() {
    const m = mac('startvirtual', ['Built-in', 'BlackHole 2ch'], ''); m.types(TYPES, 'Built-in'); m.set('dead', 0); m.set('zero', 1);
    const s = await m.start({ YCAL_MIC_ZERO_SECS: '4' });
    same('start: the default input cannot be opened and the rest is virtual: it records', [s.code, m.opened()], [0, ['own 0', 'own 1']]);
    check('…with the microphone on record as missing', await m.until(() => /^lost /.test(m.gaps()), 9000), m.gaps() + m.log());
    await m.stop(); same('…and system audio whole', m.silences(1).gaps, []);
  },
  // Started again within the minute: the take there is stays as it is.
  async sameMinute() {
    const m = mac('sameminute', ['A', 'B'], 'A');
    while (new Date().getSeconds() > 20) await sleep(500);
    await m.start(); await sleep(3000); await m.stop();
    const first = m.file, was = fs.readFileSync(first), start = new Date().getMinutes();
    m.set('dead', 0); m.set('dead', 1); const r = await m.start();
    same('again in that minute, no microphone opens: it fails, the first take is untouched and alone', [r.code, fs.readFileSync(first).equals(was), m.takes()], [3, true, [path.basename(first)]]);
    m.set('dead', 0, false); const s = await m.start(); await sleep(2000);
    console.log(`     same minute: ${new Date().getMinutes() === start ? 'yes' : 'no, the Mac was too slow'}`);
    same('…it records: into a file of its own, the later one by name', [s.code, m.file !== first, m.takes(), fs.readFileSync(first).equals(was)], [0, true, [first, m.file].map((f) => path.basename(f)), true]);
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
    // null: killed. A start left alone would find its processes gone, and say 3.
    same('…and ends the start, which does not get to go on', s.code, null);
    await sleep(3000);
    check('…nothing goes on recording', pids.every((p) => p > 0 && !alive(p)) && m.opened().length === 1, `${pids} alive: ${pids.filter(alive)} opened: ${m.opened()}`);
    same('…leaving nothing but logs', fs.readdirSync(m.state).filter((f) => !f.endsWith('.log')), []);
    // Without a mux yet: the devices are still being looked at.
    fs.writeFileSync(m.profiler, '#!/bin/bash\nsleep 5\n', { mode: 0o755 });
    const again = m.start();
    check('stop before the file exists: under way', await m.until(() => Number.isFinite(m.pid('mic.pump.pid')), 8000));
    const kids = ['starting', 'tap.pid', 'keep.pid', 'mic.pump.pid'].map((x) => m.pid(x));
    same('…stops too', [(await m.stop()).code, (await again).code], [0, null]);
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
    // A file by that name counts as a recording of the event (hasLocalTake).
    same('…and no recording', m.takes(), []);
    // One that was there before is not this start's to delete.
    const was = mac('startnonewas', ['A'], 'A');
    exe(was.own, fs.readFileSync(was.own, 'utf8').replace(/(\*" -filter_complex "\*\)).*/, '$1 echo cannot open >&2; exit 1 ;;'));
    const z = (n) => String(n).padStart(2, '0');
    const named = (d) => `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}_${z(d.getHours())}${z(d.getMinutes())}__T__${was.id}.m4a`;
    fs.mkdirSync(path.join(was.dir, 'out'), { recursive: true });
    const before = [0, 60_000].map((later) => named(new Date(Date.now() + later)));   // the minute may turn
    for (const f of before) fs.writeFileSync(path.join(was.dir, 'out', f), 'an earlier take');
    same('start: ffmpeg does not come up — an earlier take of that minute stays', [(await was.start()).code, was.takes()], [3, before]);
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
    const left = fs.readdirSync(m.state).filter((f) => /\.(tap\.began|mic\.)/.test(f));
    const env = spawnSync('ps', ['eww', '-o', 'command=', '-p', String(m.pid('watch.pid'))], { encoding: 'utf8' }).stdout;
    await sleep(5000);
    same('switched off: devices listed once, nothing written down, nothing extra for the watcher',
      [m.read(path.join(m.dir, 'asked')), m.gaps(), /_watch/.test(env), /YCAL_WATCH_(FFMPEG|MIC)=/.test(env)], ['asked\n', '', true, false]);
    await m.stop();
    // System audio that never begins, too: neither helper runs, no silence is put in.
    const n = mac('offnever', ['Built-in'], 'Built-in');
    fs.copyFileSync(path.join(m.dir, 'own-ffmpeg'), n.own); exe(n.tap, '#!/bin/bash\nexec sleep 1000\n');
    await n.start({ YCAL_MIC_FEEDER: '', PUMP_TAP_WAIT_SECS: '2' }); await sleep(6000);
    same('switched off: neither the pump nor what notes the start of system audio runs, or leaves a file', [m.helpers(), n.helpers(), left, fs.readdirSync(n.state).filter((f) => /\.(tap\.began|mic\.)/.test(f)), n.sysGaps()], [[], [], [], [], '']);
    await n.stop();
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
