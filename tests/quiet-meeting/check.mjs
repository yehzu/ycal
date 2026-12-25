// Did anybody speak in a finished recording? — framework-free.
//
//   npm run test:quiet-meeting
//
// The ways to be wrong: a real meeting, quiet because the microphone was far
// away, set aside as silent (2026-12-09, twice), or an empty room turned into
// invented text. The rules (@shared/heardSound) on made-up levels, then the
// real measuring (src/main/soundCheck.ts) on sound made by ffmpeg. The same
// through the real recorder: test:quit-resume (silent / hiss / quiet).
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-quiet-'));
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`ok       ${name}`); } else { fail++; console.error(`FAIL     ${name}\n  ${JSON.stringify(detail)}`); }
};
const load = async (file) => {
  const out = path.join(TMP, `${path.basename(file, '.ts')}.mjs`);
  await build({ entryPoints: [path.join(ROOT, file)], bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'silent', alias: { '@shared': path.join(ROOT, 'src/shared') } });
  return import(pathToFileURL(out));
};
try {
  const H = await load('src/shared/heardSound.ts');
  const S = await load('src/main/soundCheck.ts');

  // ── the rules ──
  // `sec` seconds of noise at `floor`, with a voice at `voice` for `on` of every `every` seconds.
  const room = (sec, floor, voice = null, on = 0, every = 1) =>
    Array.from({ length: sec * 10 }, (_, i) => (voice !== null && (i / 10) % every < on ? voice : floor + (i % 3) - 1));
  const mean = (l) => 10 * Math.log10(l.reduce((s, x) => s + 10 ** (x / 10), 0) / l.length);
  const dead = (sec) => Array(sec * 10).fill(-120);
  const says = (...channels) => { const h = H.heardIn(channels); return { ...h, enough: H.enoughSound(h) }; };

  const far = room(3600, -54, -38, 0.6, 8);
  check('an hour with somebody far from the microphone, averaging under -45: enough', mean(far) < -45 && says(far, dead(3600)).enough, [mean(far), says(far, dead(3600))]);
  check('the same on the system-audio channel: enough', says(dead(3600), far).enough);
  const short = room(640, -54, -38, 0.5, 6);
  check('ten minutes of it: enough', mean(short) < -45 && says(short, dead(640)).enough, [mean(short), says(short, dead(640))]);
  for (const db of [-60, -48, -42]) check(`an hour of steady noise at ${db} dB: nothing heard`, says(room(3600, db), dead(3600)).heardSec === 0);
  check('digital silence: nothing heard', says(dead(600), dead(600)).heardSec === 0);
  check('no reading at all: not enough, and no crash', !says([], []).enough);
  check('clicks too faint to be a voice, in digital silence: nothing heard', says(room(600, -120, -55, 1, 5)).heardSec === 0);
  check('a clip of 28 s, loud from start to end: too short to be a meeting', !says(room(28, -40, -20, 1, 2)).enough);
  check('a cough or a door every two minutes for two hours: not enough', !says(room(7200, -54, -30, 1, 120)).enough, says(room(7200, -54, -30, 1, 120)));
  const fan = [...room(907, -56), ...room(1000, -44), ...room(907, -56)];
  check('a fan that starts and stops half-way is noise, not a voice', !says(fan).enough, says(fan));
  check('half a minute of speech in a quarter of an hour: enough', says(room(900, -54, -38, 2, 50)).enough, says(room(900, -54, -38, 2, 50)));

  // ── measured from a file ──
  const make = (name, expr, sec) => {
    const f = path.join(TMP, name);
    const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `aevalsrc='${expr}':s=48000:d=${sec}`, '-c:a', 'aac', '-b:a', '192k', f], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(r.stderr);
    return f;
  };
  const noise = '(2*random(0)-1)';
  const voice = make('voice.m4a', `${noise}*(0.0039+0.018*lt(mod(t,4),0.5))|0`, 300);
  const v = await S.measureSound(voice, process.env);
  check('ffmpeg: 300 s with half a second of voice every 4 s reads about 37 s', v && Math.abs(v.durationSec - 300) < 1 && Math.abs(v.heardSec - 37.5) < 6 && H.enoughSound(v), v);
  const right = await S.measureSound(make('right.m4a', `0|${noise}*(0.0039+0.018*lt(mod(t,4),0.5))`, 300), process.env);
  check('ffmpeg: the same on the other channel', right && Math.abs(right.heardSec - 37.5) < 6, right);
  const hiss = await S.measureSound(make('hiss.m4a', `${noise}*0.0078|0`, 300), process.env);
  check('ffmpeg: hiss alone reads nothing', hiss && hiss.heardSec < 1, hiss);
  const mono = await S.measureSound(make('mono.m4a', `${noise}*(0.0039+0.018*lt(mod(t,4),0.5))`, 300), process.env);
  check('ffmpeg: a mono file is read too', mono && Math.abs(mono.heardSec - 37.5) < 6, mono);
  fs.writeFileSync(path.join(TMP, 'broken.m4a'), Buffer.alloc(40_000));
  check('a broken file cannot be measured: null', await S.measureSound(path.join(TMP, 'broken.m4a'), process.env) === null);
  check('no ffmpeg: null', await S.measureSound(voice, { PATH: TMP }) === null);

  // ── the marker ──
  check('no marker: nothing to say', S.noSoundOf(voice) === undefined);
  S.markNoSound(voice, { at: 5, ranSec: 4260, heardSec: 3 });
  const noSound = S.noSoundOf(voice);
  check('the marker is read back', noSound?.ranSec === 4260 && noSound.heardSec === 3 && H.ranFor(noSound) === '71 min', noSound);
  check('shown while there is no transcript, from here or another Mac', H.showsNoSound({ noSound, hasTranscript: false }) && !H.showsNoSound({ noSound, hasTranscript: true }) && !H.showsNoSound({ hasTranscript: false }));
  fs.writeFileSync(S.noSoundPath(voice), '{');
  check('a broken marker is no marker', S.noSoundOf(voice) === undefined);
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
