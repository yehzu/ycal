// A recording that is quiet on average and was transcribed all the same: was
// its transcript said by somebody, or made of noise? — framework-free.
//
//   npm run test:invented-text      (runs unchanged.mjs first)
//
// The ways to be wrong: a note made of one line over and over, uploaded; a
// real meeting without a note because the OTHER channel was dead and got
// invented lines; a quit in between that skips the question, uploads twice or
// forgets the recording. The rule (@shared/inventedText) on made-up
// transcripts, then the REAL recorder with a fake post-meet.sh (world.mjs),
// then the real post-meet.sh: transcribed and summarized in two runs is the
// same as in one.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { EVENT, ROOT, STEM, audio, homeEnv, newHome, world } from './world.mjs';

const SELF = fileURLToPath(import.meta.url);
const stamp = (i) => `[${String(Math.floor(i / 6)).padStart(2, '0')}:${String((i % 6) * 10).padStart(2, '0')}]`;
const talk = (n, label = 'Me') => Array.from({ length: n }, (_, i) => `${stamp(i)} ${label}: point number ${i} about the plan`);
const loop = (n, label = 'Me', text = 'please confirm your number') => Array.from({ length: n }, (_, i) => `${stamp(i)} ${label}: ${text}`);
const file = (...l) => `${l.flat().join('\n')}\n`;
const NOISE = file(talk(12), loop(9));        // 9 of 21
const SPEECH = file(talk(20), loop(1));

const SCENARIOS = {
  speech: async (w) => { w.say(SPEECH); audio(w.m4a, 'quiet'); w.stopped(); await w.MR.resumeQuitTakes(w.now); },
  noise: async (w) => {
    w.say(NOISE); audio(w.m4a, 'quiet'); w.stopped(); await w.MR.resumeQuitTakes(w.now); await w.settled();
    const aside = { ...w.seen(), mark: JSON.parse(w.text(`${w.base}.no-sound.json`) || 'null'), kept: w.text(`${w.base}.invented-transcript.txt`), recent: w.MR.listRecentRecordings()[0], row: w.row() };
    // Transcribe anyway, first with a script that fails, then for real.
    w.ctl('fail-first'); await w.MR.reprocessRecording(EVENT, w.m4a, 'Weekly', 'acc-1').catch(() => {}); await w.settled();
    const failed = w.seen();
    w.ctl(''); await w.MR.reprocessRecording(EVENT, w.m4a, 'Weekly', 'acc-1'); await w.settled();
    return { aside, failed, transcript: w.text(`${w.base}.transcript.txt`), after: w.MR.listRecentRecordings()[0] };
  },
  'dead channel': async (w) => { w.say(file(talk(20).flatMap((l, i) => [l, loop(20, 'Other')[i]]))); audio(w.m4a, 'quiet'); w.stopped(); await w.MR.resumeQuitTakes(w.now); },
  'talk beside it': async (w) => { w.say(file(talk(8), loop(5, 'Me', 'ok'), talk(20, 'Other'))); audio(w.m4a, 'quiet'); w.stopped(); await w.MR.resumeQuitTakes(w.now); },
  'summary fails': async (w) => { w.say(SPEECH); w.ctl('fail-summary'); audio(w.m4a, 'quiet'); w.stopped(); await w.MR.resumeQuitTakes(w.now); },
  'noise, and the run fails': async (w) => { w.say(NOISE); w.ctl('fail-late'); audio(w.m4a, 'quiet'); w.stopped(); await w.MR.resumeQuitTakes(w.now); },
  'speech, and the run fails': async (w) => { w.say(SPEECH); w.ctl('fail-late'); audio(w.m4a, 'quiet'); w.stopped(); await w.MR.resumeQuitTakes(w.now); },
  // Killed with the transcript written and not read yet; then the next launch.
  'speech, killed': killed(SPEECH), 'noise, killed': killed(NOISE),
};
function killed(said) {
  return async (w, phase) => {
    if (phase === 1) {
      w.say(said); w.ctl('hang'); audio(w.m4a, 'quiet'); w.stopped(); void w.MR.resumeQuitTakes(w.now);
      await w.until(() => fs.existsSync(path.join(w.HOME, 'hanging')));
      process.kill(process.pid, 'SIGKILL');
    }
    w.ctl('');
    const before = { ...w.seen(), marker: JSON.parse(w.text(`${w.base}.post-pending.json`) || 'null') };
    w.MR.resumePendingPostProcess(); await w.settled();
    // And once more: nothing is left to do.
    w.MR.resumePendingPostProcess(); await w.MR.resumeQuitTakes(w.now); await w.settled();
    return { before };
  };
}

const [, , name, phase] = process.argv;
if (name) {
  const w = await world();
  const more = await SCENARIOS[name](w, Number(phase));
  await w.settled();
  fs.writeFileSync(path.join(w.HOME, 'result.json'), JSON.stringify({ ...w.seen(), log: w.log().split('\n').filter((l) => l.includes('inventedText')), ...more }));
  process.exit(0);
}

let pass = 0, fail = 0;
const check = (what, ok, detail = '') => {
  if (ok) { pass++; console.log(`ok       ${what}`); } else { fail++; console.error(`FAIL     ${what}\n  ${JSON.stringify(detail)?.slice(0, 1800)}`); }
};
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-invented-'));
const load = async (src) => {
  const out = path.join(TMP, `${path.basename(src, '.ts')}.mjs`);
  await build({ entryPoints: [path.join(ROOT, src)], bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'silent', alias: { '@shared': path.join(ROOT, 'src/shared') } });
  return import(pathToFileURL(out));
};
const I = await load('src/shared/inventedText.ts'), H = await load('src/shared/heardSound.ts'), S = await load('src/main/soundCheck.ts');

// ── 1. the rule ─────────────────────────────────────────────────────────
{
  const judge = (t, o = {}) => { const r = I.mostRepeated(t, { on: 'mic', room: false, ...o }); return { ...r, no: I.isInvented(r) }; };
  const is = (what, got, times, lines, no) => check(what, got.times === times && got.lines === lines && got.no === no, got);
  is('ordinary talk', judge(SPEECH), 1, 21, false);
  is('the same line nine times in 21', judge(NOISE), 9, 21, true);
  is('punctuation, spaces and case make no other line', judge(file(talk(5), loop(3), loop(3, 'Me', 'Please confirm… your number!'))), 6, 11, true);
  is('four times is not yet a pattern, however few lines there are', judge(file(loop(4))), 4, 4, false);
  is('"ok" said now and then in a real meeting', judge(file(talk(30), loop(9, 'Me', 'ok'))), 9, 39, false);
  is('exactly three in ten', judge(file(talk(14), loop(6))), 6, 20, true);
  const both = file(talk(20), loop(20, 'Other'));
  is('the other channel is dead and repeats itself: not asked', judge(both), 1, 20, false);
  is('…unless that is the one the sound was on', judge(file(talk(4), loop(20, 'Other')), { on: 'system' }), 20, 20, true);
  is('Me?, Room·1 and Unsure are the microphone too', judge(file(loop(2), loop(2, 'Me?'), loop(2, 'Room·1'), loop(2, 'Unsure'), talk(9, 'SPK1'))), 8, 8, true);
  is('room mode: every line is the microphone\'s', judge(file(talk(4, 'SPK1'), loop(8, 'Other')), { room: true }), 8, 12, true);
  is('nothing on the channel the sound was on: all lines count', judge(file(loop(7, 'Other'))), 7, 7, true);
  is('no lines at all', judge(''), 0, 0, false);
  // At the edge of the rule itself.
  is('5 of 17 is 29 %: not yet', judge(file(talk(12), loop(5))), 5, 17, false);
  is('5 of 16 is 31 %', judge(file(talk(11), loop(5))), 5, 16, true);
  is('4 of 5 is too few times', judge(file(talk(1), loop(4))), 4, 5, false);
  // Somebody talking beside it.
  const oks = [...talk(8), ...loop(5, 'Me', 'ok')], said = (n) => talk(n, 'Other'), again = (n) => loop(n, 'Other');
  is('the others talk, the user says "ok" 5 times in 13', judge(file(oks, said(100))), 5, 13, false);
  is('…but the other channel is one line too', judge(file(oks, again(100))), 5, 13, true);
  is('half of the other channel is talk', judge(file(oks, said(10), again(10))), 5, 13, false);
  is('…just under half', judge(file(oks, said(10), again(11))), 5, 13, true);
  is('…a handful of lines, all different', judge(file(oks, said(9))), 5, 13, true);
  is('…different every time, but no words', judge(file(oks, Array.from({ length: 30 }, (_, i) => `${stamp(i)} Other: [sound ${i}] (music ${i})`))), 5, 13, true);
  is('…lines the script folded are counted there too', judge(file(oks, said(12), again(1)), { speakersLog: 'repeat-collapse system 00:10-02:00 30 identical lines kept 1 “please confirm your number”' }), 5, 13, true);
  is('the sound was on the system channel: the microphone is the other one', judge(file(talk(30), again(9)), { on: 'system' }), 9, 9, false);
  is('room mode, a roll call: "here" 8 times in 20, the rest is talk', judge(file(talk(12, 'SPK1'), loop(8, 'SPK2', '到')), { room: true }), 8, 20, false);
  is('…the rest repeats itself as well', judge(file(loop(6, 'SPK1', 'one'), loop(6, 'SPK1', 'two'), loop(8, 'SPK2', '到')), { room: true }), 8, 20, true);
  const why = H.whyNoSound({ at: 1, ranSec: 600, heardSec: 40, repeated: { times: 9, lines: 21 } }), silent = H.whyNoSound({ at: 1, ranSec: 600, heardSec: 3 });
  check('the app says which of the two it was', /9 of 21/.test(why.text) && !/silent/.test(why.title) && /silent/.test(silent.title), { why, silent });
  is('gap marks are not lines', judge(file(Array(9).fill('[gap 10:00–10:05] system audio missing, mic only'), talk(3))), 1, 3, false);
}

// ── 2. the recorder ─────────────────────────────────────────────────────
const child = (c, home, ph) => new Promise((r) => {
  let err = '';
  const p = spawn(process.execPath, [SELF, c, String(ph)], { env: homeEnv(home), cwd: home, timeout: 90_000 });
  p.stderr.on('data', (d) => { err += d; });
  p.on('close', (code, signal) => r({ code, signal, err }));
});
const R = Object.fromEntries(await Promise.all(Object.keys(SCENARIOS).map(async (c) => {
  const home = newHome();
  try {
    if (c.endsWith('killed')) { const k = await child(c, home, 1); if (k.signal !== 'SIGKILL') return [c, { error: `not killed: ${k.code} ${k.err.slice(-800)}` }]; }
    const e = await child(c, home, 2);
    try { return [c, JSON.parse(fs.readFileSync(path.join(home, 'result.json'), 'utf8'))]; } catch { return [c, { error: `exit ${e.code}: ${e.err.slice(-1500)}` }]; }
  } finally { fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }); }
})));
for (const [c, r] of Object.entries(R)) if (r.error) check(`${c}: ran`, false, r.error);
// What each run was: T = transcript only, S = summary only, A = all of it.
const kinds = (r) => (r?.runs ?? []).map((l) => (l.includes('YCAL_TRANSCRIPT_ONLY=1') ? 'T' : l.includes('YCAL_SUMMARY_ONLY=1') ? 'S' : 'A')).join('');
const has = (r, ext) => !!r?.files?.includes(ext);
{
  const r = R.speech;
  check('speech: transcribed, read, then summarized; uploaded once with both; nothing left behind',
    kinds(r) === 'TS' && r.uploads.length === 1 && r.uploads[0].transcript && r.uploads[0].summary && !r.uploads[0].force && r.state === 'done'
    && !r.files.some((f) => /pending|invented|no-sound/.test(f)), r);
  check('speech: the word list goes into the transcript once, everything else to both runs',
    r.runs?.[0].includes('YCAL_TRANSCRIPT_FILTER=') && !r.runs[1].includes('YCAL_TRANSCRIPT_FILTER=')
    && ['YCAL_SUMMARY_PROMPT=', 'YCAL_WHISPER_PROMPT='].every((v) => r.runs.every((l) => l.includes(v))), r.runs);
  check('speech: the log says what was found', r.log?.length === 1 && /1 of 21 lines \(5%\) on the mic channel are the same → summarizing/.test(r.log[0]), r.log);
  check('speech: the same two notifications as ever', JSON.stringify(r.notes) === JSON.stringify(['yCal · transcribing', 'yCal · meeting notes ready']), r.notes);
}
{
  const { aside: a, failed, ...r } = R.noise;
  check('noise: no summary, no upload, not counted as transcribed, nothing still to do',
    kinds(a) === 'T' && a.uploads.length === 0 && a.state === 'failed' && !has(a, '.transcript.txt') && !has(a, '.summary.md') && !a.files.some((f) => /pending/.test(f)), a);
  check('noise: marked, with why; the row and the list know it',
    a?.mark?.repeated?.times === 9 && a.mark.repeated.lines === 21 && a.mark.ranSec === 600 && a.row.noSound === true && a.recent.noSound.repeated.times === 9 && a.recent.hasTranscript === false, a);
  check('noise: the log says how often and how much', r.log?.length === 1 && /9 of 21 lines \(43%\) on the mic channel are the same → no summary, no upload/.test(r.log[0]), r.log);
  check('noise: its transcript is kept beside it, as it was', a?.kept === NOISE && a.notes.includes('yCal · nothing usable in the recording'), a?.notes);
  check('Transcribe anyway that fails before a transcript: the kept one stays', has(failed, '.invented-transcript.txt') && !has(failed, '.transcript.txt'), failed);
  check('Transcribe anyway: one ordinary run, not asked again, uploaded; the kept transcript is gone, the new one is the only one',
    kinds(r) === 'TAA' && r.uploads.filter((u) => u.transcript).length === 1 && r.uploads.at(-1).force === true && r.state === 'done'
    && r.transcript === NOISE && !has(r, '.invented-transcript.txt') && r.after.hasTranscript === true, r);
}
check('dead channel: a good microphone transcript beside it gets its note', kinds(R['dead channel']) === 'TS' && R['dead channel'].uploads.length === 1 && R['dead channel'].state === 'done', R['dead channel']);
{
  const r = R['talk beside it'];
  check('"ok" over and over while the others talk: gets its note, and the log says why',
    kinds(r) === 'TS' && r.uploads.length === 1 && r.state === 'done' && !has(r, '.no-sound.json') && /5 of 13 lines \(38%\).* → summarizing \(beside them 20 of 20 lines are words said once\)/.test(r.log[0]), r);
}
{
  const r = R['summary fails'];
  check('speech, and the summary fails: the transcript is uploaded and the summary tried again later, as ever',
    kinds(r) === 'TS' && r.uploads.length === 1 && r.uploads[0].transcript && !r.uploads[0].summary && has(r, '.summary-pending.json'), r);
  const n = R['noise, and the run fails'];
  check('noise, and the run fails after writing it: not uploaded either', kinds(n) === 'T' && n.uploads.length === 0 && has(n, '.no-sound.json') && !has(n, '.transcript.txt'), n);
  const s = R['speech, and the run fails'];
  check('speech, and the run fails after writing it: uploaded as ever', kinds(s) === 'T' && s.uploads.length === 1 && s.uploads[0].transcript && s.state === 'failed' && !has(s, '.no-sound.json'), s);
}
for (const c of ['speech, killed', 'noise, killed']) {
  const r = R[c], b = r.before;
  check(`${c}: at the next launch there is a transcript nobody read, and a marker that says so`, has(b, '.transcript.txt') && b.uploads.length === 0 && b.marker?.letThrough?.on === 'mic' && b.marker.quit === undefined, b);
  if (c.startsWith('speech')) check(`${c}: read before it is summarized; uploaded exactly once`, kinds(r) === 'TTS' && r.uploads.length === 1 && r.uploads[0].summary && r.log.length === 1 && !r.files.some((f) => /pending/.test(f)), r);
  else check(`${c}: read all the same: set aside, never uploaded`, kinds(r) === 'TT' && r.uploads.length === 0 && has(r, '.no-sound.json') && !has(r, '.transcript.txt') && !r.files.some((f) => /pending/.test(f)), r);
}

// ── 3. the real post-meet.sh ────────────────────────────────────────────
{
  const exe = (n, body) => { const p = path.join(TMP, n); fs.writeFileSync(p, body, { mode: 0o755 }); return p; };
  const seg = (i, text) => ({ offsets: { from: i * 10_000, to: i * 10_000 + 4000 }, text: ` ${text}` });
  const whisper = exe('whisper-cli', `#!/bin/bash
base=""; prev=""
for a in "$@"; do [[ "$prev" == "-of" ]] && base="$a"; prev="$a"; done
cp "$SAID/\${base##*.}.json" "$base.json"
`);
  const claude = exe('claude', '#!/bin/bash\ncat > "$SAID/prompt.txt"\necho "stub note"\n');
  const m4a = path.join(TMP, 'source.m4a');
  spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', "aevalsrc='(2*random(0)-1)*(0.002+0.2*lt(mod(t,10),4))|(2*random(1)-1)*(0.002+0.2*between(mod(t,10),5,9))':s=48000:d=200", '-c:a', 'aac', m4a]);
  // A rule that would change its own result: applied twice it shows.
  const filter = path.join(TMP, 'filter.jsonl'), gaps = path.join(TMP, 'gaps.txt'), model = path.join(TMP, 'model');
  fs.writeFileSync(filter, `${JSON.stringify({ from: '船期', to: '船期表' })}\n`); fs.writeFileSync(gaps, ''); fs.writeFileSync(model, 'x');
  const go = (id, mic, sys, envs) => {
    const dir = path.join(TMP, id); fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'mic.json'), JSON.stringify({ transcription: mic })); fs.writeFileSync(path.join(dir, 'sys.json'), JSON.stringify({ transcription: sys }));
    const f = path.join(dir, 'meeting.m4a'); fs.copyFileSync(m4a, f);
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('YCAL_')));
    const codes = envs.map((e) => spawnSync('/bin/bash', [path.join(ROOT, 'tools/recording/post-meet.sh'), f, 'Meeting'], { encoding: 'utf8', env: { ...clean, SAID: dir, YCAL_WHISPER_BIN: whisper, YCAL_CLAUDE_BIN: claude, YCAL_WHISPER_MODEL: model, ...e } }).status);
    const t = (n) => { try { return fs.readFileSync(path.join(dir, n), 'utf8').replaceAll(dir, '~'); } catch { return null; } };
    return { f, codes, transcript: t('meeting.transcript.txt'), summary: t('meeting.summary.md'), prompt: t('prompt.txt'), speakers: t('meeting.speakers.json'), log: t('meeting.speakers.log') };
  };
  const words = { YCAL_TRANSCRIPT_FILTER: filter };
  const mic = Array.from({ length: 12 }, (_, i) => seg(i, `船期 point ${i}`)), sys = Array.from({ length: 12 }, (_, i) => ({ ...seg(i, `answer ${i}`), offsets: { from: i * 10_000 + 5000, to: i * 10_000 + 9000 } }));
  const one = go('one', mic, sys, [words]), two = go('two', mic, sys, [{ ...words, YCAL_TRANSCRIPT_ONLY: '1' }, { YCAL_SUMMARY_ONLY: '1' }]);
  check('post-meet.sh: in two runs it writes the same transcript, asks claude the same and writes the same note as in one',
    one.codes[0] === 0 && two.codes.every((c) => c === 0) && /船期表 point 11/.test(one.transcript) && !/表表/.test(two.transcript)
    && ['transcript', 'summary', 'prompt', 'speakers'].every((k) => one[k] && one[k] === two[k]), { one: { ...one, prompt: one.prompt?.length }, two: { ...two, prompt: two.prompt?.length } });
  const first = go('first', mic, sys, [{ ...words, YCAL_TRANSCRIPT_ONLY: '1' }]);
  check('post-meet.sh: the first run asks claude nothing and leaves no note', first.codes[0] === 0 && first.prompt === null && first.summary === null && first.transcript === one.transcript, { ...first });
  // Back to back, the script keeps one of them: its log is where the rest are counted.
  const row = Array.from({ length: 30 }, (_, i) => ({ offsets: { from: i * 4000, to: i * 4000 + 3900 }, text: ' please confirm your number' }));
  const loops = go('loops', row, [], [{ YCAL_TRANSCRIPT_ONLY: '1' }]);
  const got = S.repeatedIn(loops.f, 'mic');
  check('post-meet.sh: thirty in a row come out as one line, and still count as thirty', (loops.transcript?.match(/please confirm/g) ?? []).length === 1 && got.times === 30 && I.isInvented(got), { got, t: loops.transcript, log: loops.log });
}
fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
