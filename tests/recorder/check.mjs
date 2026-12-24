// Which microphone a recording opens, and whether it survives that
// microphone going away — framework-free, like tests/targets.
//
//   npm run test:recorder
//
// Both halves of tools/recording/record-meet.sh fail silently. The wrong
// device records a meeting where "you" are a faint voice across the room;
// a device that vanishes mid-call stalls the mux, and the recording ends
// minutes later with the rest of the meeting lost.
//
// Part 1 sources the script (YCAL_RECORD_MEET_LIB=1) and drives its pure
// helpers with canned `ffmpeg -list_devices` / `system_profiler` output.
// Part 2 runs real `start` / `stop` against a throwaway HOME with every
// device replaced by a stand-in: it checks that the DEFAULT layout is the
// one that has recorded real meetings (the mux opens the mic itself), then
// switches the opt-in feeder layout on (YCAL_MIC_FEEDER=1), kills and
// freezes the mic feeder, takes the device away for a minute, and MEASURES
// how far the two channels have slid apart each time. Nothing here opens a
// microphone, asks for a permission, or touches the real ~/.ycal or
// ~/Recordings. Part 2 needs ffmpeg on PATH and is skipped without it; it
// takes about three minutes, most of it waiting on wall-clock audio.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPT = path.join(ROOT, 'tools/recording/record-meet.sh');

let pass = 0;
let fail = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass++; else fail++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `\n       got  ${JSON.stringify(got)}\n       want ${JSON.stringify(want)}`}`);
};
const truthy = (name, cond, detail = '') => {
  if (cond) pass++; else fail++;
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond || !detail ? '' : `\n       ${detail}`}`);
};

// Short on purpose: nothing below depends on the length, but a HOME under
// /tmp keeps every path readable in a failure message.
const SCRATCH = fs.mkdtempSync('/tmp/ycal-rec-');
const HOME = path.join(SCRATCH, 'home');
fs.mkdirSync(HOME, { recursive: true });
const BASE_ENV = {
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  HOME,
  TMPDIR: SCRATCH,
  YCAL_RECORDING_DIR: path.join(SCRATCH, 'out'),
  YCAL_RECORDER_LOG: path.join(SCRATCH, 'recorder.log'),
};

// Call one function of the sourced script. `body` is bash; "$@" are args.
function lib(body, { stdin = '', args = [], env = {} } = {}) {
  const r = spawnSync('/bin/bash', ['-c', `source "$YCAL_SCRIPT"; ${body}`, 'lib', ...args], {
    input: stdin,
    encoding: 'utf8',
    env: { ...BASE_ENV, YCAL_RECORD_MEET_LIB: '1', YCAL_SCRIPT: SCRIPT, ...env },
    timeout: 30_000,
  });
  return { out: (r.stdout ?? '').replace(/\n$/, ''), code: r.status, err: r.stderr ?? '' };
}

// ── Part 1a: device name → avfoundation index ───────────────────────────
// What `list_devices` hands the pickers: ffmpeg's audio lines, log prefix
// and all. Indexes are deliberately not in "obvious" order of preference.
const P = '[AVFoundation indev @ 0x7f8a1c004a00] ';
const LISTING = [
  `${P}[0] MacBook Pro Microphone`,
  `${P}[1] External Microphone`,
  `${P}[2] Microphone`,
  `${P}[3] Sam’s AirPods Pro`,
  `${P}[4] USB Audio [2] Device`,
  `${P}[5] USB PnP Audio Device`,
  `${P}[6] USB PnP Audio Device`,
  `${P}[7] Odd\\name`,
  `${P}[8] airpods max`,
  `${P}[9] AirPods Max`,
  `${P}[12] ZoomAudioDevice  `,
].join('\n') + '\n';

const exact = (name, listing = LISTING) =>
  lib('pick_device_index_exact "$1"', { stdin: listing, args: [name] }).out;
const substr = (name, listing = LISTING) =>
  lib('pick_device_index_substring "$1"', { stdin: listing, args: [name] }).out;

check('exact: the default device, not the first one listed', exact('External Microphone'), '1');
check('exact: "Microphone" is not "MacBook Pro Microphone"', exact('Microphone'), '2');
check('exact: falls back to a case-insensitive match', exact('zoomaudiodevice'), '12');
check('exact: an exact-case match beats an earlier case-insensitive one', exact('AirPods Max'), '9');
check('exact: curly apostrophe in the name', exact('Sam’s AirPods Pro'), '3');
check('exact: a name that itself contains "[2] "', exact('USB Audio [2] Device'), '4');
check('exact: two devices with one name → the first', exact('USB PnP Audio Device'), '5');
check('exact: a backslash survives', exact('Odd\\name'), '7');
check('exact: two-digit index, trailing spaces ignored', exact('ZoomAudioDevice'), '12');
check('exact: NOT a substring match', exact('Micro'), '');
check('exact: unknown device → nothing', exact('Studio Display Microphone'), '');
check('exact: empty name → nothing', exact(''), '');
check('exact: empty listing → nothing', exact('Microphone', ''), '');

check('pinned (substring): case-insensitive contains', substr('airpods pro'), '3');
check('pinned (substring): first hit wins', substr('microphone'), '0');
check('pinned (substring): unknown → nothing', substr('yeti'), '');
check('pinned (substring): empty name → nothing', substr(''), '');

check('first device', lib('pick_first_device_index', { stdin: LISTING }).out, '0');
check('first device: empty listing → nothing', lib('pick_first_device_index', { stdin: '' }).out, '');
check('name at index 4', lib('device_name_at 4', { stdin: LISTING }).out, 'USB Audio [2] Device');
check('name at index 1 is not index 12', lib('device_name_at 1', { stdin: LISTING }).out, 'External Microphone');
check('name at a missing index → nothing', lib('device_name_at 99', { stdin: LISTING }).out, '');

// ── Part 1b: the macOS default input device ─────────────────────────────
// Shape copied from `system_profiler SPAudioDataType -json` (macOS 26).
const dev = (name, extra = {}) => ({
  _name: name,
  coreaudio_device_manufacturer: 'Apple Inc.',
  coreaudio_device_srate: 48000,
  ...extra,
});
const report = (items) => JSON.stringify({ SPAudioDataType: [{ _items: items, _name: 'coreaudio_device' }] }, null, 2)
  .replace(/": /g, '" : ');   // system_profiler pads the colon
const IN = { coreaudio_default_audio_input_device: 'spaudio_yes', coreaudio_device_input: 1 };
const OUT = { coreaudio_default_audio_output_device: 'spaudio_yes', coreaudio_device_output: 2 };
const parse = (json) => lib('parse_default_input_name', { stdin: json }).out;

check('default input: the flagged device', parse(report([
  dev('MacBook Pro Microphone', { coreaudio_device_input: 1 }),
  dev('MacBook Pro Speakers', OUT),
  dev('Sam’s AirPods Pro', IN),
])), 'Sam’s AirPods Pro');
check('default input: first device flagged', parse(report([
  dev('MacBook Pro Microphone', IN), dev('MacBook Pro Speakers', OUT),
])), 'MacBook Pro Microphone');
check('default input: the default OUTPUT device is not it', parse(report([
  dev('MacBook Pro Speakers', OUT), dev('MacBook Pro Microphone', { coreaudio_device_input: 1 }),
])), '');
check('default input: quotes and slashes in the name are unescaped', parse(report([
  dev('Bob "The Mic" USB / 2', IN),
])), 'Bob "The Mic" USB / 2');
check('default input: flag listed before the name', parse([
  '{', '  "SPAudioDataType" : [', '    {', '      "_items" : [', '        {',
  '          "coreaudio_default_audio_input_device" : "spaudio_yes",',
  '          "_name" : "Flag First Mic"', '        }', '      ],',
  '      "_name" : "coreaudio_device"', '    }', '  ]', '}',
].join('\n')), 'Flag First Mic');
check('default input: the enclosing object\'s _name is never returned', parse(report([
  dev('MacBook Pro Speakers', OUT),
])), '');
check('default input: empty report → nothing', parse(''), '');
check('default input: not JSON → nothing', parse('system_profiler: unknown data type\n'), '');

// ── Part 1c: resolve_mic end to end, with ffmpeg + system_profiler stubbed
const BIN = path.join(SCRATCH, 'bin');
fs.mkdirSync(BIN, { recursive: true });
const writeExec = (file, body) => { fs.writeFileSync(file, body, { mode: 0o755 }); return file; };
// A stand-in for `ffmpeg -f avfoundation -list_devices true -i ""`: the
// listing goes to stderr and the exit code is non-zero, as with the real one.
const fakeFfmpeg = (listing) => {
  const dir = fs.mkdtempSync(path.join(BIN, 'ff-'));
  fs.writeFileSync(path.join(dir, 'listing.txt'),
    `${P}AVFoundation video devices:\n${P}[0] FaceTime HD Camera\n${P}AVFoundation audio devices:\n${listing}`);
  writeExec(path.join(dir, 'ffmpeg'), `#!/bin/bash\ncat "${dir}/listing.txt" >&2\nexit 1\n`);
  return dir;
};
const fakeProfiler = (name, body) => writeExec(path.join(BIN, name), `#!/bin/bash\n${body}\n`);
const jsonProfiler = (name, items) => {
  const file = path.join(BIN, `${name}.json`);
  fs.writeFileSync(file, report(items));
  return fakeProfiler(name, `cat "${file}"`);
};
const resolve = ({ listing = LISTING, profiler, pinned } = {}) => {
  const r = lib('rc=0; resolve_mic || rc=$?; echo "rc=$rc|$MIC_IDX|$MIC_LABEL|$MIC_HOW|$MIC_NOTE"', {
    env: {
      PATH: `${fakeFfmpeg(listing)}:/usr/bin:/bin`,
      YCAL_SYSTEM_PROFILER: profiler,
      ...(pinned ? { YCAL_MIC_NAME: pinned } : {}),
    },
  });
  return r.out;
};
const spExternal = jsonProfiler('sp-external', [dev('MacBook Pro Microphone'), dev('External Microphone', IN)]);
const spGone = jsonProfiler('sp-gone', [dev('Studio Display Microphone', IN)]);
const spFail = fakeProfiler('sp-fail', 'exit 1');
const spHang = fakeProfiler('sp-hang', 'sleep 30');

check('resolve: the macOS default input, not avfoundation index 0',
  resolve({ profiler: spExternal }), 'rc=0|1|External Microphone|system-default|');
check('resolve: a pinned mic wins over the default',
  resolve({ profiler: spExternal, pinned: 'airpods pro' }), 'rc=0|3|Sam’s AirPods Pro|pinned|');
check('resolve: a pinned mic that is unplugged falls through to the default, and says so',
  resolve({ profiler: spExternal, pinned: 'Yeti' }),
  'rc=0|1|External Microphone|system-default|pinned mic "Yeti" not found');
check('resolve: system_profiler fails → first device, and says so',
  resolve({ profiler: spFail }),
  'rc=0|0|MacBook Pro Microphone|first-device|could not read the macOS default input device');
check('resolve: system_profiler missing → first device, and says so',
  resolve({ profiler: path.join(BIN, 'no-such-binary') }),
  'rc=0|0|MacBook Pro Microphone|first-device|could not read the macOS default input device');
check('resolve: default device unknown to ffmpeg → first device, and says so',
  resolve({ profiler: spGone }),
  'rc=0|0|MacBook Pro Microphone|first-device|macOS default input "Studio Display Microphone" is not in ffmpeg\'s device list');
check('resolve: no input device at all → fails',
  resolve({ listing: '', profiler: spExternal }),
  'rc=1||||macOS default input "External Microphone" is not in ffmpeg\'s device list');
{
  const t0 = Date.now();
  const got = resolve({ profiler: spHang });
  check('resolve: a hung system_profiler is abandoned → first device',
    got, 'rc=0|0|MacBook Pro Microphone|first-device|the macOS default-input lookup did not answer within 2s');
  // Wall clock, for the whole resolve (device listing included): nothing
  // is recording while this runs.
  truthy('resolve: …within 2 s of wall clock, not the 30 s the stub sleeps', Date.now() - t0 < 3_500,
    `took ${Date.now() - t0} ms`);
}

// ── Part 1d: what the watcher makes of a feeder (opt-in layout) ─────────
const verdict = (alive, delivered, quietFor, threshold = 20) =>
  lib('feeder_verdict "$@"', { args: [alive, delivered, quietFor, threshold].map(String) }).out;
check('feeder: alive and delivering → leave it', verdict(1, 1, 0), '');
check('feeder: delivered, then the process ended → exited (uses budget)', verdict(0, 1, 3), 'exited');
check('feeder: delivered, then quiet past the threshold → stalled (uses budget)', verdict(1, 1, 25), 'stalled');
check('feeder: quiet exactly at the threshold → stalled', verdict(1, 1, 20), 'stalled');
check('feeder: quiet just under the threshold → wait', verdict(1, 1, 19), '');
check('feeder: died without ever delivering → failed-to-open (free)', verdict(0, 0, 1), 'failed-to-open');
check('feeder: alive but never delivered, past the threshold → failed-to-open (free)', verdict(1, 0, 25), 'failed-to-open');
check('feeder: alive, nothing yet, still inside the threshold → wait', verdict(1, 0, 5), '');
const backoff = (n) => lib('feeder_backoff_secs "$1"', { args: [String(n)] }).out;
check('backoff: the first death is replaced at once', backoff(1), '0');
check('backoff: then 5, 10, 20, 40 s', [2, 3, 4, 5].map(backoff), ['5', '10', '20', '40']);
check('backoff: and no slower than a minute', [6, 7, 50].map(backoff), ['60', '60', '60']);

// ── Part 2: real start / stop, every device replaced by a stand-in ──────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const which = spawnSync('/bin/bash', ['-c', 'command -v ffmpeg'], { encoding: 'utf8' });
const REAL_FFMPEG = which.status === 0 ? which.stdout.trim() : '';

if (!REAL_FFMPEG) {
  console.log('skip Part 2 (start/stop against stand-in devices): ffmpeg is not on PATH');
} else {
  const STATE = path.join(HOME, '.ycal', 'recordings');
  const T = path.join(SCRATCH, 't');
  fs.mkdirSync(T, { recursive: true });

  // One generator for both sources. Its audio is a pure function of WALL
  // time: a tone gated on and off in pseudo-random 50 ms slots, the slot
  // pattern keyed to the epoch. Two independent processes therefore emit
  // the same on/off pattern at the same instants, and the lag between the
  // two channels of a recording can be measured by correlating envelopes.
  //   tap mode  like coreaudio-tap's writerLoop: emits to a wall-clock
  //             target and, after being blocked, BACK-FILLS (≤ 1 s a tick).
  //   mic mode  like a device: what was not taken in time is gone.
  const GEN = path.join(T, 'gen.cjs');
  fs.writeFileSync(GEN, `
const fs = require('node:fs');
const [rate, freq, mode] = [Number(process.argv[2]), Number(process.argv[3]), process.argv[4]];
const life = Number(process.env.YT_MIC_LIFETIME || 0);
const now = () => (performance.timeOrigin + performance.now()) / 1000;
// A proper integer mix: a single multiply-and-pick-a-bit repeats every few
// seconds, and the correlation then peaks at several lags at once.
const gate = (k) => { let h = k | 0; h = Math.imul(h ^ (h >>> 16), 0x85ebca6b); h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35); return (h ^ (h >>> 16)) & 1; };
const t0 = now(); let emitted = 0;
if (mode === 'tap') {   // what coreaudio-tap says, and when
  fs.writeSync(2, 'stand-in tap: starting\\n');
  setTimeout(() => fs.writeSync(2, 'stand-in tap: capture started\\n'), 300);
}
function tick() {
  const t = now();
  if (life && mode === 'mic' && t - t0 > life) process.exit(0);
  let need = Math.floor((t - t0) * rate) - emitted;
  if (need > 0) {
    if (mode === 'mic' && need > rate * 0.2) { emitted += need - Math.floor(rate * 0.02); need = Math.floor(rate * 0.02); }
    if (need > rate) need = rate;
    const buf = Buffer.alloc(need * 4);
    for (let i = 0; i < need; i++) {
      const ts = t0 + (emitted + i) / rate;
      buf.writeFloatLE(gate(Math.floor(ts / 0.05)) ? 0.25 * Math.sin(2 * Math.PI * freq * ts) : 0, i * 4);
    }
    try { let off = 0; while (off < buf.length) off += fs.writeSync(1, buf, off); }
    catch (e) { if (e.code === 'EAGAIN') { /* reader slow: try again */ } else process.exit(0); }
    emitted += need;
  }
  setTimeout(tick, mode === 'tap' ? 50 : 10);
}
tick();
`);
  const NODE = process.execPath;
  const fakeTap = writeExec(path.join(T, 'fake-tap'), `#!/bin/bash\n[[ -n "$YT_TAP_LATE" ]] && sleep "$YT_TAP_LATE"\nexec "${NODE}" "${GEN}" 16000 220 tap\n`);
  const fakeVpio = writeExec(path.join(T, 'fake-vpio'), `#!/bin/bash\nexec "${NODE}" "${GEN}" 48000 440 mic\n`);
  const LISTING_FILE = path.join(T, 'listing.txt');
  const BROKEN = path.join(T, 'mic-broken');
  const MUXLOG = path.join(T, 'mux.log');
  const FAILIDX = path.join(T, 'fail-idx');
  const FEEDLOG = path.join(T, 'feed.log');
  const listingText = `${P}AVFoundation video devices:\n${P}[0] FaceTime HD Camera\n${P}AVFoundation audio devices:\n${P}[0] MacBook Pro Microphone\n${P}[1] External Microphone\n`;
  const devicePresent = (yes) => fs.writeFileSync(LISTING_FILE, yes ? listingText : `${P}AVFoundation audio devices:\n`);
  devicePresent(true);
  // \`ffmpeg\` on PATH for the script. It never opens a device:
  //   -list_devices          → the canned listing
  //   a mux that would open avfoundation itself (the DEFAULT layout)
  //                          → argv recorded, then it just stays alive
  //   an avfoundation feeder → the generator in mic mode (or a failure)
  //   anything else          → the real ffmpeg (the feeder-layout mux)
  const WRAP = path.join(T, 'wrap');
  fs.mkdirSync(WRAP, { recursive: true });
  writeExec(path.join(WRAP, 'ffmpeg'), `#!/bin/bash
case " $* " in
  *" -list_devices "*) cat "${LISTING_FILE}" >&2; exit 1 ;;
esac
if [[ " $* " == *" -filter_complex "* ]]; then
  echo "$*" >> "${MUXLOG}"
  # Stays alive and, like ffmpeg, exits on SIGINT (a background \`sleep\`
  # would inherit SIGINT ignored and make stop look 5 s slower than it is).
  if [[ " $* " == *" -f avfoundation "* ]]; then
    # A device ffmpeg cannot open: it prints the error and exits, as the
    # real one does. FAILIDX lists the avfoundation indexes that fail.
    for bad in $(cat "${FAILIDX}" 2>/dev/null); do
      if [[ " $* " == *" -i :$bad "* ]]; then echo "stand-in: [avfoundation] cannot open audio device $bad" >&2; exit 1; fi
    done
  fi
  [[ " $* " == *" -f avfoundation "* ]] && exec "${NODE}" -e "process.on('SIGINT',()=>process.exit(0));setInterval(()=>{},1000)"
  exec "${REAL_FFMPEG}" "$@"
fi
if [[ " $* " == *" -f avfoundation "* ]]; then
  echo "$*" >> "${FEEDLOG}"
  if [[ -e "${BROKEN}" ]]; then echo "stand-in: cannot open the device" >&2; exit 1; fi
  exec "${NODE}" "${GEN}" 48000 440 mic
fi
exec "${REAL_FFMPEG}" "$@"
`);
  const spDefault = jsonProfiler('sp-live', [dev('MacBook Pro Microphone'), dev('External Microphone', IN)]);
  const run = (argv, env = {}) => spawnSync('/bin/bash', [SCRIPT, ...argv], {
    encoding: 'utf8',
    env: {
      ...BASE_ENV,
      PATH: `${WRAP}:${path.dirname(REAL_FFMPEG)}:/usr/bin:/bin`,
      YCAL_COREAUDIO_TAP: fakeTap,
      YCAL_VPIO_BIN: fakeVpio,
      YCAL_SYSTEM_PROFILER: spDefault,
      ...env,
    },
    timeout: 60_000,
  });
  const FEEDER = {
    YCAL_MIC_FEEDER: '1',
    YCAL_WATCH_POLL_SECS: '1',
    YCAL_MIC_FREEZE_SECS: '6',
    YCAL_MIC_RETRY_SECS: '3',
    YCAL_OUTPUT_FREEZE_SECS: '120',
  };
  const pidOf = (id, suffix) => {
    try { return Number.parseInt(fs.readFileSync(path.join(STATE, `${id}.${suffix}`), 'utf8').trim(), 10); }
    catch { return NaN; }
  };
  const stateFiles = (id) => fs.readdirSync(STATE).filter((n) => n.startsWith(`${id}.`) && !n.endsWith('.log')).sort();
  const size = (f) => { try { return fs.statSync(f).size; } catch { return -1; } };
  const until = async (cond, ms) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (cond()) return true; await sleep(200); }
    return cond();
  };
  const log = () => { try { return fs.readFileSync(BASE_ENV.YCAL_RECORDER_LOG, 'utf8'); } catch { return ''; } };
  const logFor = (id) => log().split('\n').filter((l) => l.includes(`record-meet(${id})`));
  const lastLine = (f) => { try { return fs.readFileSync(f, 'utf8').trim().split('\n').pop() ?? ''; } catch { return ''; } };
  const reset = (f) => { try { fs.unlinkSync(f); } catch { /* none */ } };

  // Per-channel loudness envelopes of a (possibly still growing) recording,
  // in 10 ms bins. L = mic, R = system audio.
  const BIN = 80;                                      // samples at 8 kHz = 10 ms
  function envelopes(file) {
    const r = spawnSync(REAL_FFMPEG, ['-v', 'error', '-nostdin', '-i', file, '-ac', '2', '-ar', '8000', '-f', 's16le', 'pipe:1'],
      { maxBuffer: 1 << 30 });
    const pcm = r.stdout ?? Buffer.alloc(0);
    const bins = Math.floor(pcm.length / 4 / BIN);
    const L = new Float64Array(bins); const R = new Float64Array(bins);
    for (let b = 0; b < bins; b++) {
      let l = 0; let rr = 0;
      for (let i = 0; i < BIN; i++) {
        const o = (b * BIN + i) * 4;
        l += Math.abs(pcm.readInt16LE(o)); rr += Math.abs(pcm.readInt16LE(o + 2));
      }
      L[b] = l / BIN; R[b] = rr / BIN;
    }
    return { L, R, seconds: bins / 100 };
  }
  // sys − mic, in ms, over the last \`windowSecs\` of the recording: how much
  // later the same wall-clock instant sits on R than on L. Searches ±6 s.
  function sysMinusMic(file, windowSecs = 6) {
    const { L, R, seconds } = envelopes(file);
    const n = Math.floor(windowSecs * 100);
    const start = L.length - n - 50;                   // stay clear of the ragged end
    const MAXLAG = 600;
    if (start - MAXLAG < 0) return { ms: NaN, peak: 0, seconds };
    const mean = (a, from) => { let s = 0; for (let i = 0; i < n; i++) s += a[from + i]; return s / n; };
    const mL = mean(L, start);
    let best = { ms: NaN, peak: -Infinity, seconds };
    for (let lag = -MAXLAG; lag <= MAXLAG; lag++) {
      if (start + lag + n > R.length) continue;
      const mR = mean(R, start + lag);
      let num = 0; let dl = 0; let dr = 0;
      for (let i = 0; i < n; i++) {
        const a = L[start + i] - mL; const b = R[start + lag + i] - mR;
        num += a * b; dl += a * a; dr += b * b;
      }
      const c = dl > 0 && dr > 0 ? num / Math.sqrt(dl * dr) : 0;
      if (c > best.peak) best = { ms: lag * 10, peak: c, seconds };
    }
    return best;
  }
  const level = (arr, fromSec, toSec) => {
    let s = 0; let n = 0;
    for (let i = Math.floor(fromSec * 100); i < Math.min(arr.length, Math.floor(toSec * 100)); i++) { s += arr[i]; n++; }
    return n ? s / n : 0;
  };
  const feederAlive = (id, not) => { const p = pidOf(id, 'mic.pid'); return p !== not && alive(p); };
  const fmt = (o) => `${o.ms >= 0 ? '+' : ''}${o.ms} ms (corr ${o.peak.toFixed(2)})`;

  const started = [];
  try {
    // ── 2a: flag OFF — the layout that has recorded real meetings ───────
    // The mux must be the pre-feeder command plus -flush_packets 1 and
    // nothing else: no pump, no feeder, no mic supervision.
    const filter = '[0:a]aresample=48000,aformat=channel_layouts=mono[sys];[1:a]aresample=48000,aformat=channel_layouts=mono[mic];[mic][sys]join=inputs=2:channel_layout=stereo[a]';
    const muxArgs = (id, micInput, out) => `-hide_banner -y -f f32le -ar 16000 -ac 1 -i ${STATE}/${id}.fifo ${micInput} -filter_complex ${filter} -map [a] -ar 48000 -ac 2 -c:a aac -b:a 192k -movflags +frag_keyframe+empty_moov+default_base_moof -frag_duration 4000000 -flush_packets 1 -t 300 ${out}`;
    {
      const ID = 'ev-direct';
      reset(MUXLOG); reset(FEEDLOG);
      const s = run(['start', ID, 'Direct', '300']);
      started.push(ID);
      check('default layout: start exits 0', s.status, 0);
      check('default layout: the mux opens the mic itself — the macOS default input, by index',
        lastLine(MUXLOG), muxArgs(ID, '-f avfoundation -i :1', s.stdout.trim()));
      check('default layout: no feeder was started', lastLine(FEEDLOG), '');
      check('default layout: no pump, no feeder pid, no source FIFO',
        stateFiles(ID), ['fifo', 'file', 'keep.pid', 'pid', 'stdin', 'tap.pid', 'watch.pid'].map((x) => `${ID}.${x}`).sort());
      truthy('default layout: logs which mic it opened',
        logFor(ID).some((l) => /mic: "External Microphone" \[avfoundation :1\] via system-default$/.test(l)), logFor(ID).join('\n'));
      const t0 = Date.now();
      const st = run(['stop', ID]);
      check('default layout: stop exits 0', st.status, 0);
      truthy('default layout: stop fits yCal\'s 8 s quit budget', Date.now() - t0 < 8_000, `took ${Date.now() - t0} ms`);
      check('default layout: nothing but logs left behind', stateFiles(ID), []);
    }
    {
      const ID = 'ev-vpio';
      reset(MUXLOG); reset(FEEDLOG);
      const s = run(['start', ID, 'Vpio', '300'], { YCAL_MIC_VPIO: '1' });
      started.push(ID);
      check('default layout, VPIO: start exits 0', s.status, 0);
      check('default layout, VPIO: voiceproc-mic feeds the mux FIFO directly, as before',
        lastLine(MUXLOG), muxArgs(ID, `-f f32le -ar 48000 -ac 1 -i ${STATE}/${ID}.mic.fifo`, s.stdout.trim()));
      check('default layout, VPIO: no pump, no feeder pid, no source FIFO',
        stateFiles(ID), ['fifo', 'file', 'keep.pid', 'mic.fifo', 'pid', 'stdin', 'tap.pid', 'vpio.pid', 'watch.pid'].map((x) => `${ID}.${x}`).sort());
      truthy('default layout, VPIO: it records', await until(() => size(s.stdout.trim()) > 20_000, 20_000));
      run(['stop', ID]);
      check('default layout, VPIO: nothing but logs left behind', stateFiles(ID), []);
    }
    // The safety net: choosing the macOS default input must never fail a
    // start that the first device — what main has always opened — would
    // have carried.
    const muxTries = () => { try { return fs.readFileSync(MUXLOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => / -i (:\d+) /.exec(l)?.[1]); } catch { return []; } };
    {
      const ID = 'ev-fallback';
      reset(MUXLOG); fs.writeFileSync(FAILIDX, '1\n');      // the default input (index 1) will not open
      const s = run(['start', ID, 'Fallback', '300']);
      started.push(ID);
      check('default input cannot be opened: start still exits 0', s.status, 0);
      check('…after one try on the default input and one on the first device', muxTries(), [':1', ':0']);
      truthy('…and prints the audio path of the recording that is running',
        s.stdout.trim().endsWith(`__Fallback__${ID}.m4a`) && alive(pidOf(ID, 'pid')), s.stdout);
      truthy('…and the log says which device ended up in use, and why',
        logFor(ID).some((l) => /could not start on "External Microphone" \[avfoundation :1\].*trying once more on the first device \[avfoundation :0\]/.test(l))
        && logFor(ID).some((l) => /mic: "MacBook Pro Microphone" \[avfoundation :0\] via first-device — the macOS default input could not be opened$/.test(l)),
        logFor(ID).join('\n'));
      run(['stop', ID]);
      check('…and stop leaves nothing but logs', stateFiles(ID), []);
    }
    {
      const ID = 'ev-bothfail';
      reset(MUXLOG); fs.writeFileSync(FAILIDX, '0 1\n');
      const s = run(['start', ID, 'x', '300']);
      started.push(ID);
      check('first device cannot be opened either: start exits 3, as before', s.status, 3);
      check('…after exactly those two tries, no more', muxTries(), [':1', ':0']);
      truthy('…with the same message as before', /ffmpeg died on startup/.test(s.stderr), s.stderr);
      check('…printing no audio path', s.stdout.trim(), '');
      check('…and leaving nothing behind', stateFiles(ID), []);
    }
    {
      const ID = 'ev-pinnedfail';
      reset(MUXLOG); fs.writeFileSync(FAILIDX, '1\n');
      const s = run(['start', ID, 'x', '300'], { YCAL_MIC_NAME: 'external' });
      started.push(ID);
      check('a PINNED mic that cannot be opened: exits 3 — the user chose it, no silent swap', s.status, 3);
      check('…after a single try', muxTries(), [':1']);
      check('…and leaving nothing behind', stateFiles(ID), []);
    }
    {
      const ID = 'ev-firstfail';
      reset(MUXLOG); fs.writeFileSync(FAILIDX, '0\n');
      const spFirst = jsonProfiler('sp-first', [dev('MacBook Pro Microphone', IN), dev('External Microphone')]);
      const s = run(['start', ID, 'x', '300'], { YCAL_SYSTEM_PROFILER: spFirst });
      started.push(ID);
      check('the default input IS the first device and cannot be opened: exits 3', s.status, 3);
      check('…after a single try — there is nothing else to fall back to', muxTries(), [':0']);
      reset(FAILIDX);
    }
    {
      // No input device at all.
      devicePresent(false);
      const s = run(['start', 'ev-nodev', 'x', '300']);
      started.push('ev-nodev');
      check('default layout: no input device → start exits 2', s.status, 2);
      check('…and leaves nothing behind', stateFiles('ev-nodev'), []);
      devicePresent(true);
    }

    // ── 2b: flag ON — start must still fail fast ────────────────────────
    {
      fs.writeFileSync(BROKEN, '');
      const t0 = Date.now();
      const s = run(['start', 'ev-broken', 'x', '300'], FEEDER);
      started.push('ev-broken');
      check('feeder layout: a mic that cannot be opened → start exits 3', s.status, 3);
      truthy('…saying the microphone delivered nothing', /microphone delivered no audio on startup/.test(s.stderr), s.stderr);
      check('…printing no audio path', s.stdout.trim(), '');
      truthy('…quickly, not after a timeout', Date.now() - t0 < 6_000, `took ${Date.now() - t0} ms`);
      check('…and leaving no pid files or FIFOs behind', stateFiles('ev-broken'), []);
      reset(BROKEN);
      devicePresent(false);
      const s2 = run(['start', 'ev-nodev2', 'x', '300'], FEEDER);
      started.push('ev-nodev2');
      check('feeder layout: no input device at start → exits 2', s2.status, 2);
      check('…and leaves nothing behind', stateFiles('ev-nodev2'), []);
      devicePresent(true);
    }

    // ── 2c: flag ON — interruptions, with the L/R offset MEASURED ───────
    {
      const ID = 'ev-feeder';
      reset(MUXLOG); reset(FEEDLOG);
      const wallStart = Date.now();
      const s = run(['start', ID, 'Mic swap test', '600'], { ...FEEDER, YCAL_MIC_MAX_RESTARTS: '6' });
      started.push(ID);
      const file = s.stdout.trim();
      check('feeder layout: start exits 0', s.status, 0);
      const mux = pidOf(ID, 'pid');
      const pump = pidOf(ID, 'mic.pump.pid');
      truthy('feeder layout: mux, pump and feeder are running', alive(mux) && alive(pump) && feederAlive(ID));
      truthy('feeder layout: the feeder opened the macOS default input',
        /-f avfoundation -i :1 /.test(lastLine(FEEDLOG)), lastLine(FEEDLOG));
      truthy('feeder layout: the mux reads the pump\'s FIFO, not a device',
        lastLine(MUXLOG).includes(`-f f32le -ar 48000 -ac 1 -i ${STATE}/${ID}.mic.fifo`), lastLine(MUXLOG));

      const settle = async (ms = 14_000) => { await sleep(ms); return sysMinusMic(file); };
      const base = await settle(18_000);
      console.log(`     sys−mic before any interruption: ${fmt(base)}`);
      truthy('offset: measurable before any interruption', Number.isFinite(base.ms) && base.peak > 0.5, fmt(base));
      truthy('offset: the two channels start out together (≤ 150 ms)', Math.abs(base.ms) <= 150, fmt(base));

      const measured = [];
      const interrupt = async (label, how, waitMs) => {
        const old = pidOf(ID, 'mic.pid');
        how(old);
        truthy(`${label}: a new feeder takes over`, await until(() => feederAlive(ID, old), waitMs));
        const o = await settle();
        measured.push([label, o]);
        console.log(`     sys−mic after ${label}: ${fmt(o)}  (drift ${o.ms - base.ms >= 0 ? '+' : ''}${o.ms - base.ms} ms)`);
        truthy(`${label}: offset drift ≤ 100 ms`, Number.isFinite(o.ms) && o.peak > 0.5 && Math.abs(o.ms - base.ms) <= 100, fmt(o));
        truthy(`${label}: same mux process, same file`, alive(mux) && pidOf(ID, 'pid') === mux);
      };
      await interrupt('feeder kill #1', (p) => process.kill(p, 'SIGKILL'), 15_000);
      await interrupt('feeder kill #2', (p) => process.kill(p, 'SIGKILL'), 20_000);
      // Alive but delivering nothing: the case that used to end the recording.
      await interrupt('feeder freeze', (p) => process.kill(p, 'SIGSTOP'), 40_000);
      truthy('the three deaths are logged as exited, exited, stalled',
        logFor(ID).filter((l) => /feeder (exited|stalled)/.test(l)).map((l) => /feeder (\w+)/.exec(l)[1]).join(',') === 'exited,exited,stalled',
        logFor(ID).join('\n'));

      // The device disappears for a minute: it is not listed and cannot be
      // opened. Nothing to restart INTO — which must cost nothing.
      const budgetBefore = logFor(ID).filter((l) => /of the restart budget/.test(l)).length;
      devicePresent(false); fs.writeFileSync(BROKEN, '');
      const gapStartSec = envelopes(file).seconds;
      const gone = pidOf(ID, 'mic.pid');
      process.kill(gone, 'SIGKILL');
      const sizeAtLoss = size(file);
      await sleep(60_000);
      truthy('device gone 60 s: the recording is still running', alive(mux) && alive(pump));
      truthy('device gone 60 s: the file kept growing', size(file) > sizeAtLoss + 200_000, `${sizeAtLoss} → ${size(file)}`);
      truthy('device gone 60 s: no feeder is pretending to run', !Number.isFinite(pidOf(ID, 'mic.pid')));
      truthy('device gone 60 s: logged as no input device, free of charge',
        logFor(ID).some((l) => /no input device to open .*not counted against the restart budget/.test(l)), logFor(ID).join('\n'));
      const budgetAfter = logFor(ID).filter((l) => /of the restart budget/.test(l)).length;
      check('device gone 60 s: it cost one restart (the feeder that died), not one per poll', budgetAfter - budgetBefore, 1);
      truthy('device gone 60 s: the budget is not used up', !logFor(ID).some((l) => /restart budget used up/.test(l)));
      {
        const e = envelopes(file);
        const from = gapStartSec + 8; const to = Math.min(e.seconds - 6, gapStartSec + 50);
        const sys = level(e.R, from, to); const mic = level(e.L, from, to);
        const sysBefore = level(e.R, Math.max(0, gapStartSec - 10), gapStartSec - 1);
        console.log(`     during the gap: system-audio level ${sys.toFixed(0)} (before: ${sysBefore.toFixed(0)}), mic level ${mic.toFixed(0)}`);
        truthy('device gone 60 s: system audio is intact throughout', sys > 0.7 * sysBefore && sysBefore > 100, `sys=${sys} before=${sysBefore}`);
        truthy('device gone 60 s: the mic channel is silence, not noise', mic < 0.05 * sys, `mic=${mic} sys=${sys}`);
      }
      devicePresent(true); reset(BROKEN);
      truthy('device back: a feeder starts again on its own', await until(() => feederAlive(ID, gone), 15_000));
      const back = await settle();
      measured.push(['60 s without a device', back]);
      console.log(`     sys−mic after 60 s without a device: ${fmt(back)}  (drift ${back.ms - base.ms >= 0 ? '+' : ''}${back.ms - base.ms} ms)`);
      truthy('device back: offset drift ≤ 100 ms', Number.isFinite(back.ms) && back.peak > 0.5 && Math.abs(back.ms - base.ms) <= 100, fmt(back));

      const wallSecs = (Date.now() - wallStart) / 1000;
      const everyone = ['pid', 'tap.pid', 'keep.pid', 'mic.pid', 'mic.pump.pid', 'watch.pid'].map((x) => pidOf(ID, x));
      const st = run(['stop', ID]);
      check('feeder layout: stop exits 0', st.status, 0);
      check('feeder layout: stop prints the same audio path', st.stdout.trim(), file);
      truthy('feeder layout: mux, tap, feeder, pump, keep-alive and watcher are gone',
        await until(() => everyone.every((p) => !alive(p)), 5_000), `still alive: ${everyone.filter(alive).join(', ')}`);
      check('feeder layout: only logs are left in the state dir', stateFiles(ID), []);
      const dur = envelopes(file).seconds;
      console.log(`     recording ${dur.toFixed(1)} s for ${wallSecs.toFixed(1)} s of wall clock`);
      truthy('the timeline is whole: no interruption shortened the recording', Math.abs(dur - wallSecs) < 4, `dur=${dur} wall=${wallSecs}`);
    }

    // ── 2d: the mux ends WITHOUT stop → nothing keeps holding the mic ───
    {
      const ID = 'ev-orphan';
      const s = run(['start', ID, 'orphan', '300'], FEEDER);
      started.push(ID);
      check('start (orphan case): exits 0', s.status, 0);
      const feeder = pidOf(ID, 'mic.pid'); const pump = pidOf(ID, 'mic.pump.pid');
      process.kill(pidOf(ID, 'pid'), 'SIGKILL');
      truthy('mux died with no stop → feeder and pump are reaped', await until(() => !alive(feeder) && !alive(pump), 10_000));
      run(['stop', ID]);
    }

    // ── 2e: a device that keeps dropping uses the budget up, slowly, and
    //        the recording outlives it ─────────────────────────────────────
    {
      const ID = 'ev-cap';
      const s = run(['start', ID, 'cap', '300'], { ...FEEDER, YCAL_MIC_MAX_RESTARTS: '3', YT_MIC_LIFETIME: '3' });
      started.push(ID);
      const file = s.stdout.trim();
      check('start (budget case): exits 0', s.status, 0);
      truthy('budget: used up after three feeders that worked and died',
        await until(() => logFor(ID).some((l) => /restart budget used up \(3\)/.test(l)), 40_000), logFor(ID).join('\n'));
      const waits = logFor(ID).filter((l) => /of the restart budget/.test(l)).map((l) => /new feeder in (\d+)s/.exec(l)?.[1]);
      // The second goes to another microphone, at once (switch.mjs); that one died too.
      check('budget: the third death waited longer than the first two', waits, ['0', '0', '5']);
      const mark = size(file);
      truthy('budget used up: the recording carries on without the mic',
        await until(() => size(file) > mark + 5_000, 15_000) && alive(pidOf(ID, 'pid')));
      run(['stop', ID]);
    }

    // ── 2f: system audio that starts seconds after the mic ──────────────
    // The mux takes the mic only as fast as system audio comes. A start this
    // late once left the mic channel silent for the whole recording.
    await Promise.all(['1', '4'].map(async (late) => {
      const ID = `ev-late${late}`;
      const s = run(['start', ID, 'late', '300'], { ...FEEDER, YT_TAP_LATE: late });
      started.push(ID);
      await sleep(24_000);
      const o = sysMinusMic(s.stdout.trim());
      const { L, seconds } = envelopes(s.stdout.trim());
      let quiet = 0, longest = 0;
      for (let i = Math.floor((seconds - 8) * 100); i < L.length; i++) { quiet = L[i] < 50 ? quiet + 1 : 0; longest = Math.max(longest, quiet); }
      console.log(`     system audio ${late} s late: sys−mic ${fmt(o)}, longest silence on the mic ${longest * 10} ms`);
      truthy(`system audio ${late} s late: the mic is heard`, longest < 90, `${longest * 10} ms`);   // the pattern itself pauses
      truthy(`system audio ${late} s late: the channels are together (≤ 150 ms)`, o.peak > 0.5 && Math.abs(o.ms) <= 150, fmt(o));
      run(['stop', ID]);
    }));
  } finally {
    // Whatever failed above, leave no generator running.
    for (const id of started) run(['stop', id]);
  }
}

try { fs.rmSync(SCRATCH, { recursive: true, force: true }); } catch { /* best-effort */ }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
