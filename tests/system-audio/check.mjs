// System audio lost in the middle of a recording — framework-free.
//
//   npm run test:system-audio
//
// 2026-12-09, 12-16 and 12-23: the display slept, ScreenCaptureKit had nothing
// to capture, the display woke and the audio came back. The watcher did not
// see the recovery, so a second loss of a few seconds read as "permanently
// dead" and ended the whole recording, the healthy microphone with it. The
// ways to be wrong here: a recording ended because of system audio, a stretch
// without it that nothing in the note mentions, a user who never hears of it,
// and any difference at all in a meeting that lost nothing.
//
// 1. The real record-meet.sh `_watch` replays the three captured tap logs
//    (<mmdd>.tap.txt), beside the script of 0.8.79, which must fail them.
// 2. The rules (@shared/systemAudioGap).
// 3. The real post-meet.sh with whisper-cli and claude stubbed.
// 4. The real recorder, `electron` and the detector stubbed (child process).
//
// Needs ffmpeg + python3, and full git history for the 0.8.79 scripts.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const HERE = path.dirname(SELF);
const ROOT = path.resolve(HERE, '../..');
const BEFORE = '2d108e5';   // 0.8.79, the last build with the bug

if (process.argv[2]) await (await import('./recorder.mjs')).child(process.argv[2]);

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`ok       ${name}`); }
  else { fail++; console.error(`FAIL     ${name}${detail ? `\n  ${detail}` : ''}`); }
};
const same = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `got  ${JSON.stringify(got)}\n  want ${JSON.stringify(want)}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

const T = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-sysaudio-'));
const old = (rel) => {
  const f = path.join(T, `before-${path.basename(rel)}`);
  fs.writeFileSync(f, execFileSync('git', ['show', `${BEFORE}:${rel}`], { cwd: ROOT, maxBuffer: 1 << 26 }), { mode: 0o755 });
  return f;
};
const RECORD = path.join(ROOT, 'tools/recording/record-meet.sh');
const POST = path.join(ROOT, 'tools/recording/post-meet.sh');
const RECORD_BEFORE = old('tools/recording/record-meet.sh');
const POST_BEFORE = old('tools/recording/post-meet.sh');

// ── 1. the watcher ───────────────────────────────────────────────────────
// `steps` = lines handed over one poll at a time. The ffmpeg stand-in dies on
// SIGINT, which is how the watcher ends a recording.
let runs = 0;
async function watch(script, steps) {
  const home = path.join(T, `w${runs++}`);
  const state = path.join(home, '.ycal', 'recordings');
  fs.mkdirSync(state, { recursive: true });
  const env = { PATH: process.env.PATH, HOME: home, YCAL_WATCH_POLL_SECS: '0.1', YCAL_RECORDER_LOG: path.join(home, 'recorder.log') };
  const mux = spawn(process.execPath, ['-e', "process.on('SIGINT',()=>process.exit(0));console.log('up');setInterval(()=>{},1000)"], { stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise((r) => mux.stdout.once('data', r));
  const log = path.join(state, 'ev.tap.log');
  fs.writeFileSync(log, '');
  const w = spawn('/bin/bash', [script, '_watch', 'ev', String(mux.pid), path.join(home, 'none.m4a')], { env, stdio: 'ignore' });
  for (const s of steps) {
    fs.appendFileSync(log, s.join('\n') + '\n');
    await sleep(160);
    if (mux.exitCode !== null) break;
  }
  await sleep(500);
  const recording = mux.exitCode === null && alive(mux.pid);
  mux.kill('SIGKILL'); w.kill('SIGTERM');
  const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
  return { recording, gaps: read(path.join(state, 'ev.system-audio.log')), log: read(env.YCAL_RECORDER_LOG) };
}
const captured = (d) => fs.readFileSync(path.join(HERE, `${d}.tap.txt`), 'utf8').trimEnd().split('\n');
const chunks = (lines, n) => { const out = []; for (let i = 0; i < lines.length; i += n) out.push(lines.slice(i, i + n)); return out; };
const tap = (s) => `coreaudio-tap: ${s}`;
// A first loss, ~31 s in: the 20 s backstop has said 10/10 while the counter is
// at 8 (this Mac, 2026-12-18 13:07: ended 31 s after the start).
const FIRST_30S = [
  tap('stream stopped by the system: Failed to find any displays or windows to capture — restarting'),
  ...[1, 2, 3, 4, 5, 6].map((n) => tap(`restart ${n}/10 (retry in 4s)`)),
  ...[3, 6, 9, 12, 15, 18].map((n) => tap(`dead audio — no system samples for ${n}s`)),
  tap('restart 10/10 (no system audio for 20s — giving up)'),
  tap('dead audio — no system samples for 21s'), tap('restart 8/10 (retry in 4s)'),
  tap('dead audio — no system samples for 24s'), tap('restart 9/10 (retry in 4s)'),
  tap('dead audio — no system samples for 27s'), tap('dead audio — no system samples for 30s'),
];
const quiet = [tap('capture started'), ...Array.from({ length: 8 }, () => tap('stats: real=240000 silencePad=0 ring=0 sinceRealAudio=0s maxWriteMs=1 restartCount=0 emitted=1'))];

const cases = [
  ...['1209', '1216', '1223'].map((d) => [`captured ${d}`, chunks(captured(d), 6)]),
  ['a first loss of 30 s', [FIRST_30S]],
];
await Promise.all(cases.map(async ([name, steps]) => {
  const [before, now] = await Promise.all([watch(RECORD_BEFORE, steps), watch(RECORD, steps)]);
  check(`${name}: 0.8.79 ends the recording`, before.recording === false, before.log);
  check(`${name}: the recording goes on`, now.recording === true, now.log);
  check(`${name}: what was missing is on record`, /^lost \d+$/m.test(now.gaps), now.gaps || '(nothing)');
}));
{
  const r = await watch(RECORD, chunks(quiet, 3));
  same('nothing lost: no file, no line in the log', [r.recording, r.gaps, r.log], [true, '', '']);
}

await (await import('./rest.mjs')).default({ T, ROOT, SELF, RECORD, RECORD_BEFORE, POST, POST_BEFORE, check, same });

fs.rmSync(T, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
