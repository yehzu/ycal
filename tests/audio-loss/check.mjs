// Sound missing from a recording. Its way of being wrong: the file is as long
// as the meeting, plays, and 10-20% of what was said is not in it, with every
// time in the transcript early by as much (up to 0.8.80, 6-9 minutes an hour).
//
//   npm run test:audio-loss                    no microphone; seconds
//   npm run test:audio-loss -- --live [secs]   records this Mac's microphone
//       for `secs` (default 45) through the real record-meet.sh and the
//       bundled ycal-ffmpeg, in a scratch HOME, with a stand-in for the
//       system-audio tap that beeps every second. Run it before a release on a
//       Mac with a working microphone. The recording is deleted at the end.
//       It records twice at once: the default layout, and the one that may
//       switch microphones (YCAL_MIC_FEEDER=1). That one fills holes with
//       silence, so there the microphone's own samples are counted instead.
//       --ffmpeg <path> records with another ffmpeg, to compare.
import { spawnSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const SCRIPT = path.join(ROOT, 'tools/recording/record-meet.sh');
const MEASURE = path.join(ROOT, 'tools/recording/measure-audio-loss.sh');
const BUNDLED = path.join(ROOT, 'build/native/ycal-ffmpeg');
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-audio-loss-'));
process.on('exit', () => fs.rmSync(SCRATCH, { recursive: true, force: true }));

let failed = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !detail ? '' : `\n     ${detail}`}`);
  if (!ok) failed++;
};
const sh = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 30, ...opts });

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i < 0 ? undefined : (args[i + 1] ?? ''); };

if (sh('/bin/bash', ['-c', 'command -v ffmpeg && command -v ffprobe']).status !== 0) {
  console.error('ffmpeg and ffprobe must be on PATH');
  process.exit(2);
}
if (args.includes('--live')) await Promise.all([false, true].map((feeder) => live(Number(opt('--live')) || 45, opt('--ffmpeg') || BUNDLED, feeder)));
else await offline();
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);

async function offline() {
  // ── The measuring script ─────────────────────────────────────────────
  const make = (name, filter) => {
    const file = path.join(SCRATCH, name);
    const r = sh('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=20:samples_per_frame=512',
      ...(filter ? ['-af', filter] : []), '-ac', '2', '-c:a', 'aac', file]);
    if (r.status !== 0) throw new Error(r.stderr);
    return file;
  };
  const whole = make('whole.m4a');
  // Every tenth 512-sample buffer gone, timestamps kept: what the old ffmpeg did.
  const holed = make('holed.m4a', "aselect='mod(n,10)'");
  const good = sh('/bin/bash', [MEASURE, whole]);
  check('measure: a whole file loses nothing', good.status === 0 && /lost=0\.00%/.test(good.stdout), good.stdout + good.stderr);
  const bad = sh('/bin/bash', [MEASURE, holed]);
  const lost = Number(/lost=([\d.]+)%/.exec(bad.stdout)?.[1]);
  check('measure: a tenth missing is reported as a tenth, and fails', bad.status === 1 && Math.abs(lost - 10) < 0.5, bad.stdout + bad.stderr);
  check('measure: --max moves the limit', sh('/bin/bash', [MEASURE, '--max', '15', holed]).status === 0);
  check('measure: one bad file among good ones fails', sh('/bin/bash', [MEASURE, whole, holed, whole]).status === 1);
  fs.writeFileSync(path.join(SCRATCH, 'junk.m4a'), 'not audio');
  check('measure: a file that cannot be read is not a pass', sh('/bin/bash', [MEASURE, path.join(SCRATCH, 'junk.m4a')]).status === 2);

  // ── The ffmpeg that records ──────────────────────────────────────────
  if (!fs.existsSync(BUNDLED)) {
    check('bundled ycal-ffmpeg is there', false, 'it is not in git: npm run build:native:ffmpeg');
    return;
  }
  const version = sh(BUNDLED, ['-version']).stdout?.split('\n')[0] ?? '';
  check('bundled ycal-ffmpeg runs and is 9.1 with our patch', /^ffmpeg version 9\.1-ycal1 /.test(version), version || 'does not run');
  const archs = sh('lipo', ['-archs', BUNDLED]).stdout.trim().split(' ').sort().join(' ');
  check('…for both kinds of Mac', archs === 'arm64 x86_64', archs);
  const libs = sh('otool', ['-L', BUNDLED]).stdout.split('\n').filter((l) => /^\s+\//.test(l) && !/^\s+\/(usr\/lib|System\/Library)\//.test(l));
  check('…and needs nothing from Homebrew', libs.length === 0, libs.join('\n'));
  const parts = [['-demuxers', 'f32le'], ['-devices', 'avfoundation'], ['-encoders', 'aac'], ...['f32', 's16', 's24', 's32'].flatMap((d) => [['-decoders', `pcm_${d}le`], ['-decoders', `pcm_${d}be`]]), ['-encoders', 'pcm_f32le'], ['-muxers', 'ipod'], ['-muxers', 'f32le'],
    ['-filters', 'aresample'], ['-filters', 'aformat'], ['-filters', 'join']];
  const missing = parts.filter(([list, name]) => !new RegExp(`\\s${name}\\s`).test(sh(BUNDLED, ['-hide_banner', list]).stdout)).map((p) => p.join(' '));
  check('…with everything record-meet.sh asks of it', missing.length === 0, missing.join(', '));

  // The list of what goes into the app is a whitelist: a helper left out of it
  // is missing without a word, and the old ffmpeg records again.
  const packed = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).build.extraResources.find((r) => r.from === 'build/native').filter;
  check('…packed into the app, licence included', packed.includes('ycal-ffmpeg') && packed.includes('LICENSE.FFmpeg.txt'), packed.join(', '));
  const scripts = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).scripts;
  check('…and built before anything is packed', ['package', 'dist'].every((s) => scripts[s].startsWith('npm run build:native:ffmpeg -- --if-needed && ')));

  const home = path.join(SCRATCH, 'home');
  fs.mkdirSync(path.join(home, '.ycal/bin'), { recursive: true });
  const lib = (code, env = {}) => sh('/bin/bash', ['-c', `source "${SCRIPT}"; set +e; ${code}`],
    { env: { PATH: process.env.PATH, HOME: home, YCAL_RECORD_MEET_LIB: '1', YCAL_RECORDER_LOG: path.join(home, 'rec.log'), ...env } });
  const old = ['8.1', '8.1.1', '7.0.2', '9.0', '9.0.1', 'n8.1'], fine = ['9.1', '9.1.2', '9.1-ycal1', '9.10', '10.0', 'n9.2-dev', 'N-120000-gabcdef', ''];
  const drops = (v) => lib(`ffmpeg_drops_mic_audio "${v}" && echo old || echo fine`).stdout.trim();
  check('versions before 9.1 are known to lose sound', old.every((v) => drops(v) === 'old'), old.map((v) => `${v}=${drops(v)}`).join(' '));
  check('9.1 and later, and unknown ones, are not', fine.every((v) => drops(v) === 'fine'), fine.map((v) => `${v}=${drops(v)}`).join(' '));

  const fake = (file, v) => { fs.writeFileSync(file, `#!/bin/bash\necho "ffmpeg version ${v} Copyright"\n`); fs.chmodSync(file, 0o755); };
  const onPath = path.join(SCRATCH, 'path'); fs.mkdirSync(onPath);
  fake(path.join(onPath, 'ffmpeg'), '8.1.1');
  const PATH = `${onPath}:${process.env.PATH}`;
  const own = path.join(home, '.ycal/bin/ycal-ffmpeg');
  const which = (env) => lib('pick_recorder_ffmpeg; echo "$REC_FFMPEG"; recorder_ffmpeg_line', { PATH, ...env });
  let r = which();
  check('no bundled ffmpeg: the one on PATH records, with a warning when it is old', /^ffmpeg\nWARNING recording with ffmpeg 8\.1\.1, which drops 10-20% of the sound .*: .*ycal-ffmpeg is missing\n$/.test(r.stdout), r.stdout + r.stderr);
  fake(own, '9.1-ycal1');
  r = which();
  check('the bundled one is used, and said so', r.stdout === `${own}\nrecording with ${own} 9.1-ycal1\n`, r.stdout + r.stderr);
  fs.writeFileSync(own, '#!/bin/bash\nexit 1\n');
  check('a bundled one that does not run is not used', /^ffmpeg\nWARNING .*ycal-ffmpeg does not run \(exit 1\)\n$/.test(which().stdout));

  // ── One that hangs as it starts ──────────────────────────────────────
  // Nobody may wait for it; stop and status must not even ask.
  fs.writeFileSync(own, '#!/bin/bash\ntrap "" TERM INT\nexec sleep 40\n');
  const run = (a, env = {}) => { const t = Date.now(); const p = sh('/bin/bash', [SCRIPT, ...a], { env: { PATH, HOME: home, YCAL_RECORDER_LOG: path.join(home, 'rec.log'), YCAL_FFMPEG_PROBE_SECS: '2', ...env }, timeout: 30_000 }); return { ...p, ms: Date.now() - t }; };
  r = run(['which-ffmpeg']);
  check('a bundled one that hangs is given up on, in time', /^WARNING recording with ffmpeg 8\.1\.1.*did not answer in 2s\n$/.test(r.stdout) && r.ms < 5000, `${r.ms} ms ${r.stdout}${r.stderr}`);
  r = run(['status', 'nobody']);
  check('status does not touch it', r.stdout === 'stopped\n' && r.ms < 1500, `${r.ms} ms ${r.stdout}`);
  const state = path.join(home, '.ycal/recordings');
  // An ffmpeg that ignores INT and TERM, as one does whose microphone is gone.
  const deaf = spawn('/usr/bin/perl', ['-e', '$SIG{INT} = $SIG{TERM} = "IGNORE"; $| = 1; print "x"; sleep 60'], { stdio: ['ignore', 'pipe', 'ignore'] });
  sh('/bin/sleep', ['0.5']);
  fs.writeFileSync(path.join(state, 'deaf.pid'), `${deaf.pid}\n`);
  const t0 = Date.now(); let goneAt = 0;
  const stopping = spawn('/bin/bash', [SCRIPT, 'stop', 'deaf'], { env: { PATH, HOME: home, YCAL_RECORDER_LOG: path.join(home, 'rec.log') }, stdio: 'ignore' });
  await new Promise((done) => {
    let left = 2; const one = () => { if (--left === 0) done(); };
    deaf.on('exit', () => { goneAt = Date.now() - t0; one(); }); stopping.on('exit', one);
  });
  check('stop ends an ffmpeg that ignores it, within the 8 s yCal has when it quits', goneAt > 3000 && goneAt < 7800, `${goneAt} ms`);

  // ── What the user is told ────────────────────────────────────────────
  const built = path.join(SCRATCH, 'recorderFfmpeg.mjs');
  const esbuild = await import('esbuild'); // not at the top: --live runs without node_modules
  await esbuild.build({ entryPoints: [path.join(ROOT, 'src/shared/recorderFfmpeg.ts')], bundle: true, format: 'esm', outfile: built, logLevel: 'silent' });
  const { readRecorderFfmpegLine: read, recorderFfmpegNotice: notice } = await import(built);
  const ownLine = read('recording with /x/ycal-ffmpeg 9.1-ycal1\n');
  check('our own: ✓ in Settings, no notification', ownLine.installed && ownLine.detail === '/x/ycal-ffmpeg 9.1-ycal1' && notice(ownLine) === null);
  const lossy = read(which().stdout.split('\n')[1]);
  check('the installed 8.1: ✗, and a notification that says words will be missing', !lossy.installed && /miss some words/.test(notice(lossy)?.title) && /10-20%/.test(notice(lossy)?.body), JSON.stringify(lossy));
  const newer = read('WARNING recording with ffmpeg 9.1: /x/ycal-ffmpeg is missing');
  check('the installed 9.1: ✗ and a notification, without that claim', !newer.installed && notice(newer) !== null && !/miss|10-20%/.test(notice(newer).title + notice(newer).body));
  check('…once per launch, while the 8.1 is said every time', notice(newer).once === true && notice(lossy).once === false && notice(read('WARNING recording with ffmpeg (version unknown): x is missing')).once === false);
  const vpio = path.join(SCRATCH, 'voiceproc-mic'); fake(vpio, 'x');
  const voice = read(which({ YCAL_MIC_VPIO: '1', YCAL_VPIO_BIN: vpio }).stdout.split('\n')[1]);
  check('the installed 8.1 with voice processing: said every time, without that claim', /^ffmpeg 8\.1\.1, older than 9\.1 /.test(voice.detail) && notice(voice).once === false && !/miss|10-20%/.test(notice(voice).title + notice(voice).body), JSON.stringify(voice));
  check('…and with it on but its helper missing, the claim is back', /miss some words/.test(notice(read(which({ YCAL_MIC_VPIO: '1', YCAL_VPIO_BIN: `${vpio}-gone` }).stdout.split('\n')[1])).title));
  check('no usable answer: ✗', !read('which-ffmpeg failed: script timed out').installed && !read('').installed);
  const recorder = fs.readFileSync(path.join(ROOT, 'src/main/meetRecorder.ts'), 'utf8');
  const started = recorder.slice(recorder.indexOf("[RECORD_SH, 'start', ev.id"), recorder.indexOf("console.error('[yCal recorder] start failed'"));
  check('every start looks at it', started.includes('noteStartedFfmpeg(startStderr);') && started.includes('onStderr:'));
  const told = recorder.slice(recorder.indexOf('function noteStartedFfmpeg('), recorder.indexOf('export function startMeetRecorder('));
  const launch = () => new Function('readRecorderFfmpegLine', 'noteRecorderFfmpeg', 'recorderFfmpegNotice', 'notify',
    `${esbuild.transformSync(told, { loader: 'ts' }).code}; return noteStartedFfmpeg;`);
  const notes = (...lines) => { let n = 0; const f = launch()(read, () => {}, notice, () => { n++; }); for (const l of lines) f(`[record-meet] ${l}\n`); return n; };
  const l91 = 'WARNING recording with ffmpeg 9.1: x is missing', l81 = which().stdout.split('\n')[1];
  check('three recordings in one launch: 9.1 is told once, 8.1 three times, and 9.1 does not hide a later 8.1',
    notes(l91, l91, l91) === 1 && notes(l81, l81, l81) === 3 && notes(l91, l81, l91, l81) === 3, `${notes(l91, l91, l91)} ${notes(l81, l81, l81)} ${notes(l91, l81, l91, l81)}`);
  const pattern = /const line = (\/.+\/m)\.exec\(stderr\)/.exec(recorder)?.[1];
  const said = `[record-meet] mic: x\n${lib('rec_log ev "$(recorder_ffmpeg_line)"', { PATH }).stderr}[record-meet] started`;
  const heard = pattern && new RegExp(pattern.slice(1, -2), 'm').exec(said)?.[1];
  check('…and finds the line among what the script prints', /^WARNING recording with ffmpeg 8\.1\.1/.test(heard ?? ''), said);

  // ── Packing ──────────────────────────────────────────────────────────
  const afterPack = createRequire(import.meta.url)(path.join(ROOT, 'scripts/after-pack.cjs')).default;
  const packInto = async (put) => {
    const dir = fs.mkdtempSync(path.join(SCRATCH, 'pack-'));
    const native = path.join(dir, 'yCal.app/Contents/Resources/native');
    fs.mkdirSync(native, { recursive: true });
    put(path.join(native, 'ycal-ffmpeg'));
    try { await afterPack({ appOutDir: dir, packager: { appInfo: { productFilename: 'yCal' } } }); return 'packed'; } catch (e) { return e.message; }
  };
  check('an app without it is not packed', /is missing/.test(await packInto(() => {})));
  check('nor one with an empty file', /is missing/.test(await packInto((f) => fs.writeFileSync(f, ''))));
  check('one with it is', await packInto((f) => fs.copyFileSync(BUNDLED, f)) === 'packed');
  check('and electron-builder asks', JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).build.afterPack === 'scripts/after-pack.cjs');


  // ── Device names: 9.1 adds ids to its listing ────────────────────────
  const P = '[AVFoundation indev @ 0x1] ';
  fs.writeFileSync(own, `#!/bin/bash\n[[ "$1" == -version ]] && exit 0\ncat >&2 <<'L'\n${P}AVFoundation video devices:\n${P}[0] Cam  [uid:c]\n${P}AVFoundation audio devices:\n${P}[0] Brio 100  [uid:AppleUSBAudioEngine:Unknown Manufacturer:Brio 100:X:3] [serial:X]\n${P}[1] Yeti Nano  [uid:AppleUSBAudioEngine:Blue Microphones:Yeti Nano:Y:2]\n${P}[2] Mic [2] (Desk)\nL\nexit 1\n`);
  r = lib('list_devices; echo "$(list_devices | pick_device_index_exact "Yeti Nano")|$(list_devices | device_name_at 0)|$(list_devices | pick_device_index_substring Blue)"');
  check('device names come out without the ids', r.stdout === `${P}[0] Brio 100\n${P}[1] Yeti Nano\n${P}[2] Mic [2] (Desk)\n1|Brio 100|\n`, r.stdout + r.stderr);
}

// ── A real microphone ───────────────────────────────────────────────────
async function live(seconds, ffmpeg, feeder) {
  const home = path.join(SCRATCH, feeder ? 'live-feeder' : 'live');
  const lines = [];
  const say = (text) => lines.push(text);
  const check = (name, ok, detail = '') => { say(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !detail ? '' : `\n     ${detail}`}`); if (!ok) failed++; };
  try { await liveRun(seconds, ffmpeg, feeder, home, say, check); }
  finally { console.log(`\n${feeder ? 'may switch microphones (YCAL_MIC_FEEDER=1)' : 'default layout'}\n${lines.join('\n')}`); }
}
async function liveRun(seconds, ffmpeg, feeder, home, say, check) {
  fs.mkdirSync(home, { recursive: true });
  const tap = path.join(home, 'tap');
  const stats = path.join(home, 'tap.stats');
  fs.writeFileSync(tap, `#!/bin/bash\nexec /usr/bin/env python3 "${path.join(HERE, 'fake-tap.py')}"\n`);
  fs.chmodSync(tap, 0o755);
  const env = { ...process.env, HOME: home, YCAL_COREAUDIO_TAP: tap, YCAL_FAKE_TAP_STATS: stats, YCAL_RECORDER_FFMPEG: ffmpeg,
    YCAL_RECORDING_DIR: path.join(home, 'out'), YCAL_RECORDER_LOG: path.join(home, 'recorder.log'), YCAL_MIC_FEEDER: feeder ? '1' : '', YCAL_MIC_VPIO: '' };
  // To a file, not a pipe: the recording's processes inherit it and live on.
  const rec = (...a) => new Promise((done) => {
    const log = path.join(home, `${a[0]}.log`);
    const fd = fs.openSync(log, 'w');
    spawn('/bin/bash', [SCRIPT, ...a], { env, stdio: ['ignore', fd, fd] }).on('exit', (code) => { fs.closeSync(fd); done({ code, log: fs.readFileSync(log, 'utf8') }); });
  });
  const started = await rec('start', 'live', 'live', String(seconds + 600));
  const line = (re) => started.log.split('\n').find((l) => re.test(l)) ?? '';
  say(line(/recording with/).replace(home, '~')); say(line(/mic:/));
  if (started.code !== 0) { check('the recording starts', false, started.log); return; }
  const stopIt = () => rec('stop', 'live');
  process.once('SIGINT', () => { void stopIt().then(() => process.exit(130)); });
  const counted = () => { const [last, real] = fs.readFileSync(path.join(home, '.ycal/recordings/live.mic.state'), 'utf8').split(' ').map(Number); return { last, real }; };
  const from = feeder ? counted() : null;
  await new Promise((r) => setTimeout(r, seconds * 1000));
  const to = feeder ? counted() : null;
  const [made, written, dropped] = fs.readFileSync(stats, 'utf8').split(' ').map(Number);
  const pid = Number(fs.readFileSync(path.join(home, '.ycal/recordings/live.pid'), 'utf8'));
  await stopIt();
  let gone = false; try { process.kill(pid, 0); } catch { gone = true; }
  check('nothing is left running after stop', gone);
  const file = path.join(home, 'out', fs.readdirSync(path.join(home, 'out')).find((f) => f.endsWith('.m4a')));

  if (feeder) {
    // The counter is written once a second: up to one second either way.
    const got = (to.real - from.real) / 4 / 48000;
    say(`microphone: ${got.toFixed(1)}s of its own sound in ${seconds}s`);
    check('microphone: nothing lost beyond what the counter can tell', got > seconds * 0.99 - 1.1, `${got.toFixed(2)}s`);
  }
  const m = sh('/bin/bash', [MEASURE, file]);
  say(`${feeder ? 'file' : 'microphone'}: ${m.stdout.trim().replace(/^[^:]*: /, '')}`);
  const audio = Number(/audio=([\d.]+)/.exec(m.stdout)?.[1]);
  say(`            ${Math.round(audio * 48000)} samples received, ${Math.round(Number(/wall=([\d.]+)/.exec(m.stdout)?.[1]) * 48000)} expected`);
  check(`${feeder ? 'file: no holes' : 'microphone: under 1% lost'}`, m.status === 0, m.stdout + m.stderr);
  say(`system audio: ${made}s made, ${written}s taken by ffmpeg, ${dropped}s thrown away`);
  check('system audio: under 1% lost', (made - written) / made < 0.01 && dropped / made < 0.01);

  // Decode the way post-meet.sh does (holes close up) and read the clock.
  const R = 8000;
  const pcm = sh('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', file, '-filter_complex', '[0:a]channelsplit=channel_layout=stereo:channels=FR[r]',
    '-map', '[r]', '-ar', String(R), '-ac', '1', '-f', 's16le', '-'], { encoding: 'buffer' }).stdout;
  const x = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length >> 1);
  const hop = R / 200, beeps = [];
  for (let i = 0, quiet = 0; i + R / 20 < x.length; i += hop) {
    let peak = 0; for (let j = i; j < i + hop; j++) peak = Math.max(peak, Math.abs(x[j]));
    if (peak < 3000) { quiet++; continue; }
    if (quiet >= 20) {
      const n = R / 25; let best = 0, bestF = -1;
      for (let f = 0; f < 32; f++) {
        const w = 2 * Math.PI * (500 + 50 * f) / R; let re = 0, im = 0;
        for (let j = 0; j < n; j++) { re += x[i + j] * Math.cos(w * j); im += x[i + j] * Math.sin(w * j); }
        const p = re * re + im * im; if (p > best) { best = p; bestF = f; }
      }
      beeps.push({ at: i / R, f: bestF });
    }
    quiet = 0;
  }
  // Late or early compared with the first beep, following it from beep to beep.
  let err = 0, k = beeps[0]?.f ?? 0, worst = 0;
  for (let i = 1; i < beeps.length; i++) {
    const step = ((beeps[i].f - beeps[i - 1].f) % 32 + 32) % 32;
    k += step;
    err = (beeps[i].at - beeps[0].at) - (k - beeps[0].f);
    if (Math.abs(err) > Math.abs(worst)) worst = err;
  }
  say(`time at the end: off by ${err.toFixed(2)}s after ${(k - (beeps[0]?.f ?? 0))}s (worst ${worst.toFixed(2)}s, ${beeps.length} beeps)`);
  check('time in the transcript: within 5 s an hour at the end', beeps.length > seconds * 0.7 && Math.abs(err) < Math.max(0.2, 5 * seconds / 3600));
}
