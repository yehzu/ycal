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
// Part 2 runs real `start` / `stop` against a throwaway HOME with the tap
// and the mic replaced by tone generators, kills and freezes the mic
// feeder, and checks the SAME output file keeps growing. Nothing here
// opens a microphone, asks for a permission, or touches the real ~/.ycal
// or ~/Recordings. Part 2 needs ffmpeg on PATH and is skipped without it.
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
    got, 'rc=0|0|MacBook Pro Microphone|first-device|could not read the macOS default input device');
  truthy('resolve: …within its 5 s bound, not the 30 s the stub sleeps', Date.now() - t0 < 12_000,
    `took ${Date.now() - t0} ms`);
}

// ── Part 1d: when the watcher replaces the mic feeder ───────────────────
const reason = (alive, frozen, since, threshold = 20) =>
  lib('mic_restart_reason "$@"', { args: [alive, frozen, since, threshold].map(String) }).out;
check('feeder: exited → restart, however healthy the output looked', reason(0, 0, 3), 'mic feeder exited');
check('feeder: alive and output growing → leave it', reason(1, 0, 600), '');
check('feeder: alive, output frozen past the threshold → restart', reason(1, 25, 300), 'output frozen 25s');
check('feeder: frozen exactly at the threshold → restart', reason(1, 20, 20), 'output frozen 20s');
check('feeder: frozen just under the threshold → wait', reason(1, 19, 300), '');
check('feeder: frozen, but it was only just restarted → give it time', reason(1, 25, 5), '');

// ── Part 2: a real start / stop with the mic feeder killed and frozen ───
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' }).status === 0;

if (!hasFfmpeg) {
  console.log('skip Part 2 (start/stop with a replaced mic feeder): ffmpeg is not on PATH');
} else {
  const STATE = path.join(HOME, '.ycal', 'recordings');
  // Tone generators in place of the tap (16 kHz mono) and the mic (48 kHz
  // mono). -re paces them like a live device.
  const tone = (rate, hz) =>
    `exec ffmpeg -hide_banner -loglevel error -nostdin -re -f lavfi -i sine=frequency=${hz}:sample_rate=${rate} -ac 1 -f f32le -flush_packets 1 pipe:1`;
  const fakeTap = writeExec(path.join(BIN, 'fake-tap'), `#!/bin/bash\n${tone(16000, 220)}\n`);
  const run = (argv, env = {}) => spawnSync('/bin/bash', [SCRIPT, ...argv], {
    encoding: 'utf8',
    env: {
      ...BASE_ENV,
      YCAL_COREAUDIO_TAP: fakeTap,
      YCAL_MIC_FEED_CMD: tone(48000, 440),
      YCAL_WATCH_POLL_SECS: '1',
      YCAL_MIC_FREEZE_SECS: '8',     // > the 4 s fragment cadence, or a healthy mux reads as frozen
      YCAL_OUTPUT_FREEZE_SECS: '90',
      ...env,
    },
    timeout: 60_000,
  });
  const pidOf = (id, suffix) => {
    try { return Number.parseInt(fs.readFileSync(path.join(STATE, `${id}.${suffix}`), 'utf8').trim(), 10); }
    catch { return NaN; }
  };
  const size = (f) => { try { return fs.statSync(f).size; } catch { return -1; } };
  const until = async (cond, ms) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (cond()) return true; await sleep(200); }
    return cond();
  };
  const log = () => { try { return fs.readFileSync(BASE_ENV.YCAL_RECORDER_LOG, 'utf8'); } catch { return ''; } };
  const started = [];
  try {
    // ── 2a: feeder dies, then freezes; the recording carries on ─────────
    const ID = 'ev-feeder';
    const s = run(['start', ID, 'Mic swap test', '300']);
    started.push(ID);
    const file = s.stdout.trim();
    check('start: exits 0', s.status, 0);
    truthy('start: prints the audio path', file.endsWith(`__Mic-swap-test__${ID}.m4a`), file);
    const mux = pidOf(ID, 'pid');
    const feeder1 = pidOf(ID, 'mic.pid');
    truthy('start: mux, feeder and feeder keep-alive are running',
      alive(mux) && alive(feeder1) && alive(pidOf(ID, 'mic.keep.pid')));
    truthy('start: logs which mic it opened', /record-meet\(ev-feeder\) mic: /.test(log()), log());
    truthy('output grows', await until(() => size(file) > 20_000, 20_000), `size=${size(file)}`);

    // The device went away and the feeder exited.
    process.kill(feeder1, 'SIGKILL');
    truthy('feeder exited → a new feeder takes over',
      await until(() => { const p = pidOf(ID, 'mic.pid'); return p !== feeder1 && alive(p); }, 10_000));
    truthy('…and the reason is logged', /mic feeder exited — restarting the feeder/.test(log()), log());
    let mark = size(file);
    truthy('…and the SAME file keeps growing', await until(() => size(file) > mark + 20_000, 20_000),
      `size stuck at ${size(file)} (was ${mark})`);
    truthy('…with the same mux process', alive(mux) && pidOf(ID, 'pid') === mux);

    // The device is still "there" but delivers nothing: a live feeder, a
    // stalled mux. This is the case that used to end the recording.
    const feeder2 = pidOf(ID, 'mic.pid');
    process.kill(feeder2, 'SIGSTOP');
    truthy('feeder frozen → replaced once the output stops growing',
      await until(() => { const p = pidOf(ID, 'mic.pid'); return p !== feeder2 && alive(p); }, 30_000));
    truthy('…the frozen one is gone', !alive(feeder2));
    truthy('…and the reason is logged', /output frozen \d+s — restarting the feeder/.test(log()), log());
    mark = size(file);
    truthy('…and the SAME file keeps growing', await until(() => size(file) > mark + 20_000, 20_000),
      `size stuck at ${size(file)} (was ${mark})`);
    truthy('…with the same mux process', alive(mux) && pidOf(ID, 'pid') === mux);

    const everyone = ['pid', 'tap.pid', 'keep.pid', 'mic.pid', 'mic.keep.pid', 'watch.pid'].map((x) => pidOf(ID, x));
    const st = run(['stop', ID]);
    check('stop: exits 0', st.status, 0);
    check('stop: prints the same audio path', st.stdout.trim(), file);
    truthy('stop: mux, tap, feeder, both keep-alives and the watcher are gone',
      await until(() => everyone.every((p) => !alive(p)), 5_000),
      `still alive: ${everyone.filter(alive).join(', ')}`);
    const left = fs.readdirSync(STATE).filter((n) => n.startsWith(`${ID}.`) && !n.endsWith('.log'));
    check('stop: only logs are left in the state dir', left, []);
    const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=channels:format=duration',
      '-of', 'default=nw=1', file], { encoding: 'utf8' });
    if (probe.status === 0) {
      const dur = Number(/duration=([\d.]+)/.exec(probe.stdout)?.[1] ?? 0);
      truthy('the file is a playable stereo recording spanning both swaps',
        /channels=2/.test(probe.stdout) && dur > 8, probe.stdout.trim());
    } else {
      console.log('skip the ffprobe check: ffprobe is not on PATH');
    }
    // Raw PCM has no framing: a feeder swap that left a partial 4-byte
    // sample in the FIFO would shift every later sample and turn the mic
    // channel into full-scale noise. The tone generator peaks near -18 dB.
    const vol = spawnSync('ffmpeg', ['-hide_banner', '-nostdin', '-i', file,
      '-af', 'pan=mono|c0=c0,volumedetect', '-f', 'null', '-'], { encoding: 'utf8' });
    const peak = Number(/max_volume: (-?[\d.]+) dB/.exec(vol.stderr ?? '')?.[1] ?? NaN);
    truthy('the mic channel is still the tone after both swaps, not misaligned noise',
      Number.isFinite(peak) && peak < -10 && peak > -30, `max_volume=${peak} dB`);

    // ── 2b: the mux ends WITHOUT stop → nothing keeps holding the mic ───
    const ID2 = 'ev-orphan';
    const s2 = run(['start', ID2, 'orphan', '300']);
    started.push(ID2);
    check('start (2): exits 0', s2.status, 0);
    const feeder = pidOf(ID2, 'mic.pid');
    const keep = pidOf(ID2, 'mic.keep.pid');
    process.kill(pidOf(ID2, 'pid'), 'SIGKILL');
    truthy('mux died with no stop → the watcher reaps the feeder and its keep-alive',
      await until(() => !alive(feeder) && !alive(keep), 10_000));
    run(['stop', ID2]);

    // ── 2c: the feeder cannot start → start fails loudly, leaves nothing ─
    const ID3 = 'ev-nomic';
    const s3 = run(['start', ID3, 'nomic', '300'], { YCAL_MIC_FEED_CMD: 'echo "no such device" >&2; exit 1' });
    started.push(ID3);
    check('start with a dead feeder: exits 3', s3.status, 3);
    truthy('…naming the mic feeder', /mic feeder died on startup/.test(s3.stderr), s3.stderr);
    check('…and prints no audio path', s3.stdout.trim(), '');
    check('…leaving no pid files or FIFOs behind',
      fs.readdirSync(STATE).filter((n) => n.startsWith(`${ID3}.`) && !n.endsWith('.log')), []);

    // ── 2d: a feeder that keeps dying is not restarted forever ──────────
    const ID4 = 'ev-cap';
    const dying = tone(48000, 440).replace('-re ', '-re -t 2 ');
    const s4 = run(['start', ID4, 'cap', '300'], { YCAL_MIC_FEED_CMD: dying, YCAL_MIC_MAX_RESTARTS: '2' });
    started.push(ID4);
    check('start (4): exits 0', s4.status, 0);
    truthy('restart ceiling: the watcher gives up and says so',
      await until(() => /record-meet\(ev-cap\) mic: .* not trying again/.test(log()), 30_000), log());
    check('restart ceiling: exactly 2 restarts were made',
      (log().match(/record-meet\(ev-cap\) mic: .* restarting the feeder/g) ?? []).length, 2);
    run(['stop', ID4]);
  } finally {
    // Whatever failed above, leave no tone generator running.
    for (const id of started) run(['stop', id]);
  }
}

try { fs.rmSync(SCRATCH, { recursive: true, force: true }); } catch { /* best-effort */ }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
