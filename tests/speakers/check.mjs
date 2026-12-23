// Who said what — the speaker-separation decisions in tools/recording/
// post-meet.sh, framework-free like the other suites.
//
//   npm run test:speakers
//
// Its way of being wrong is quiet: a transcript always comes out, just with
// the wrong names on it — or with lines missing. A meeting-room recording
// where every line is [Me]; the loudspeakers re-captured by the mic and
// transcribed as the user; 200 invented lines over a silent channel;
// diarization that never ran and left no trace. And the other direction,
// which is worse: a heuristic meant to clean those up deleting something
// the user really said. Half the cases below are of that second kind —
// one quiet sentence, a reply repeated minutes apart, a reply at the end of
// a playback segment, a whisper timestamp that is seconds early.
//
// The REAL post-meet.sh (and the real diarize.py labelling) runs end to end
// on synthetic stereo recordings built here — PCM synthesised in this file,
// encoded to .m4a by ffmpeg — with whisper-cli, claude and the diarization
// model stubbed:
//   • whisper stub: copies a canned -oj JSON per channel and logs which
//     channels it was asked to transcribe;
//   • claude stub: saves the prompt, prints a fixed note;
//   • diarize "venv python" stub: runs diarize.py under the system python3
//     with --turns (canned speaker turns), so the splicing is real and only
//     the model is not.
// Needs ffmpeg + ffprobe + python3 on PATH; nothing else is installed.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const POST_SH = path.join(ROOT, 'tools/recording/post-meet.sh');
const DIARIZE_PY = path.join(ROOT, 'tools/recording/diarize.py');

for (const bin of ['ffmpeg', 'ffprobe', 'python3']) {
  if (spawnSync('/bin/sh', ['-c', `command -v ${bin}`]).status !== 0) {
    console.error(`ERROR: ${bin} not on PATH — this suite builds its fixtures with it (brew install ffmpeg)`);
    process.exit(1);
  }
}

let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`ok       ${name}`); }
  else { fail++; console.error(`FAIL     ${name}${detail ? `\n         ${detail}` : ''}`); }
};

// ── Synthetic audio ──────────────────────────────────────────────────────
const SR = 16000;

// Deterministic PRNG (mulberry32) — fixtures must not differ run to run.
const rng = (seed) => () => {
  seed = (seed + 0x6D2B79F5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

// A "voice": syllables of 120–300 ms with random loudness and short gaps,
// on a harmonic carrier. Not speech, but it has what the code under test
// measures — a level that rises and falls at syllable rate.
function voice(buf, fromS, toS, { f0, seed, amp = 0.25 }) {
  const r = rng(seed + Math.round(fromS * 1000));
  let t = fromS;
  while (t < toS - 0.12) {
    const dur = Math.min(0.12 + r() * 0.18, toS - t);
    const a = amp * (0.35 + 0.65 * r());
    const n = Math.floor(dur * SR);
    const start = Math.floor(t * SR);
    for (let i = 0; i < n && start + i < buf.length; i++) {
      const env = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
      const x = (start + i) / SR;
      const s = Math.sin(2 * Math.PI * f0 * x) + 0.5 * Math.sin(2 * Math.PI * 2 * f0 * x)
        + 0.25 * Math.sin(2 * Math.PI * 3 * f0 * x);
      buf[start + i] += (a * env * s) / 1.75;
    }
    t += dur + 0.02 + r() * 0.06;
  }
}

function noise(buf, amp, seed) {
  const r = rng(seed);
  for (let i = 0; i < buf.length; i++) buf[i] += amp * (2 * r() - 1);
}

// dst[t] += gain * src[t - delay]
function mixDelayed(dst, src, delayS, gain) {
  const d = Math.round(delayS * SR);
  for (let i = Math.max(0, d); i < dst.length; i++) {
    if (i - d < src.length) dst[i] += gain * src[i - d];
  }
}

const track = (seconds) => new Float32Array(Math.floor(seconds * SR));

function writeRecording(file, channels, padToS) {
  const n = channels[0].length;
  const pcm = Buffer.alloc(n * channels.length * 2);
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < channels.length; c++) {
      const v = Math.max(-1, Math.min(1, channels[c][i]));
      pcm.writeInt16LE(Math.round(v * 32767), (i * channels.length + c) * 2);
    }
  }
  const raw = `${file}.s16`;
  fs.writeFileSync(raw, pcm);
  const r = spawnSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 's16le', '-ar', String(SR), '-ac', String(channels.length), '-i', raw,
    // Long fixtures are a short synthesised head padded with digital silence.
    ...(padToS ? ['-af', `apad=whole_dur=${padToS}`] : []),
    '-c:a', 'aac', '-b:a', channels.length === 2 ? '192k' : '96k', file,
  ], { encoding: 'utf-8' });
  fs.rmSync(raw);
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${r.stderr}`);
}

// ── Stubs ────────────────────────────────────────────────────────────────
const WHISPER_STUB = `#!/bin/bash
# whisper-cli stand-in: -of <base> tells us the channel (<base> ends .mic / .sys).
base=""; prev=""
for a in "$@"; do [[ "$prev" == "-of" ]] && base="$a"; prev="$a"; done
ch="\${base##*.}"
echo "$ch" >> "$STUB_DIR/whisper-calls.log"
if [[ "$ch" == "transcript" ]]; then echo "mono speech" > "$base.txt"; exit 0; fi
if [[ -f "$STUB_DIR/$ch.json" ]]; then cp "$STUB_DIR/$ch.json" "$base.json"
else echo '{"transcription":[]}' > "$base.json"; fi
# Runs between the script's \`levels\` and \`merge\` steps, so it can hand
# the merge a sidecar its audio path will choke on.
if [[ -n "\${STUB_CORRUPT_LEVELS:-}" ]]; then
  echo '{"mode":"remote","gate":true,"channels":{"mic":"oops","system":"oops"}}' > "\${base%.*}.speakers.json"
fi
`;
const CLAUDE_STUB = `#!/bin/bash
cat > "$STUB_DIR/prompt.txt"
echo "stub note"
`;
// Stands in for the diarize venv's python: called as <stub> diarize.py --audio …
const DIARIZE_STUB = `#!/bin/bash
echo "$*" >> "$STUB_DIR/diarize-calls.log"
case "\${STUB_DIARIZE:-ok}" in
  ok) exec python3 "$@" --turns "$STUB_DIR/turns.json" ;;
  *) exit "\${STUB_DIARIZE#exit}" ;;
esac
`;

const seg = (fromS, toS, text) => ({
  offsets: { from: Math.round(fromS * 1000), to: Math.round(toS * 1000) }, text: ` ${text}`,
});

// Run post-meet.sh on a recording. `mic` / `sys` are the canned whisper
// segments; `env` adds or overrides environment; `turns` feeds diarize.py.
function run({ channels, mic, sys, env = {}, turns, context, padTo, script = POST_SH }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-speakers-'));
  const stub = path.join(dir, 'stub');
  fs.mkdirSync(stub);
  const exe = (name, body) => {
    const p = path.join(stub, name);
    fs.writeFileSync(p, body, { mode: 0o755 });
    return p;
  };
  const audio = path.join(dir, 'meeting.m4a');
  writeRecording(audio, channels, padTo);
  if (mic) fs.writeFileSync(path.join(stub, 'mic.json'), JSON.stringify({ transcription: mic }));
  if (sys) fs.writeFileSync(path.join(stub, 'sys.json'), JSON.stringify({ transcription: sys }));
  if (turns) fs.writeFileSync(path.join(stub, 'turns.json'), JSON.stringify(turns));
  if (context) fs.writeFileSync(path.join(dir, 'meeting.context.json'), JSON.stringify(context));
  const model = path.join(stub, 'model.bin');
  fs.writeFileSync(model, 'not a model');
  const diarizeEnv = env.DIARIZE ? {
    YCAL_DIARIZE_ENABLED: '1',
    YCAL_DIARIZE_PY: DIARIZE_PY,
    YCAL_DIARIZE_VENV_PY: exe('venv-python', DIARIZE_STUB),
  } : {};
  const { DIARIZE: _d, ...extra } = env;
  const r = spawnSync('/bin/bash', [script, audio, 'Synthetic meeting'], {
    encoding: 'utf-8',
    env: {
      // The caller's environment (python3 may be a shim that needs HOME),
      // minus any YCAL_* override that would steer the script.
      ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('YCAL_'))),
      STUB_DIR: stub,
      YCAL_WHISPER_BIN: exe('whisper-cli', WHISPER_STUB),
      YCAL_CLAUDE_BIN: exe('claude', CLAUDE_STUB),
      YCAL_WHISPER_MODEL: model,
      ...diarizeEnv,
      ...extra,
    },
  });
  const read = (p) => { try { return fs.readFileSync(p, 'utf-8'); } catch { return ''; } };
  const out = {
    code: r.status,
    stderr: r.stderr,
    transcript: read(path.join(dir, 'meeting.transcript.txt')),
    speakers: (() => { try { return JSON.parse(read(path.join(dir, 'meeting.speakers.json'))); } catch { return null; } })(),
    log: read(path.join(dir, 'meeting.speakers.log')),
    whisperCalls: read(path.join(stub, 'whisper-calls.log')).split('\n').filter(Boolean),
    diarizeCalls: read(path.join(stub, 'diarize-calls.log')).split('\n').filter(Boolean),
    prompt: read(path.join(stub, 'prompt.txt')),
  };
  fs.rmSync(dir, { recursive: true, force: true });
  return out;
}

const lines = (t) => t.split('\n').filter(Boolean);
const labels = (t) => lines(t).map((l) => (l.match(/^\[\d+:\d+\]\s+(\w+):/) ?? [])[1]);
const explain = (r) => `exit ${r.code}\n${r.stderr.split('\n').filter((l) => l.startsWith('[post-meet]')).join('\n')}\n--- transcript\n${r.transcript}`;

// ── S1 · room mode ───────────────────────────────────────────────────────
// System channel digitally silent, two voices taking turns on the mic.
{
  const mic = track(60);
  voice(mic, 1, 18, { f0: 120, seed: 1 });
  voice(mic, 20, 38, { f0: 210, seed: 2 });
  voice(mic, 40, 58, { f0: 120, seed: 3 });
  noise(mic, 0.0005, 9);
  const channels = [mic, track(60)];
  const micSegs = [
    seg(1, 9, 'first speaker opens'), seg(9.5, 18, 'first speaker continues'),
    seg(20, 29, 'second speaker answers'), seg(29.5, 38, 'second speaker goes on'),
    seg(40, 58, 'first speaker again'),
  ];
  // What whisper WOULD invent over the silent channel if it were asked.
  const sysSegs = Array.from({ length: 12 }, (_, i) => seg(i * 5, i * 5 + 4, 'Thank you.'));
  const turns = [
    { Start: 0.5, End: 18.5, Speaker: 0 }, { Start: 19.5, End: 38.5, Speaker: 3 },
    { Start: 39.5, End: 58.5, Speaker: 0 },
  ];

  const r = run({
    channels, mic: micSegs, sys: sysSegs, turns, env: { DIARIZE: true },
    context: { me: { name: 'Test User', email: 'user@example.com' } },
  });
  check('room: system channel silent → mode "room"', r.code === 0 && r.speakers?.mode === 'room', explain(r));
  check('room: the silent system channel is not transcribed',
    r.whisperCalls.join(',') === 'mic', `whisper calls: ${r.whisperCalls}`);
  check('room: diarization runs on the MIC channel, offset 0',
    r.diarizeCalls.length === 1 && /--audio \S*ycal-whisper-mic\S*\.wav/.test(r.diarizeCalls[0])
      && /--sys-offset-ms 0\b/.test(r.diarizeCalls[0]), r.diarizeCalls.join('\n'));
  check('room: mic lines are labelled SPK1/SPK2 by speaker, never Me',
    labels(r.transcript).join(',') === 'SPK1,SPK2,SPK1', r.transcript);
  check('room: status says diarization ran on the mic',
    r.speakers?.diarization === 'ok' && r.speakers?.diarizeChannel === 'mic', JSON.stringify(r.speakers));
  check('room: the summary prompt is told there is no [Me]',
    /recorded in a room on a single microphone/.test(r.prompt) && /INCLUDING the user/.test(r.prompt));

  const plain = run({ channels, mic: micSegs, sys: sysSegs });
  check('room without diarization: lines are [Other], not [Me]',
    plain.code === 0 && labels(plain.transcript).every((l) => l === 'Other'), explain(plain));
  check('room without diarization: not one 00:00 line for the whole meeting',
    lines(plain.transcript).length >= 2, plain.transcript);
  check('room without diarization: status "disabled"', plain.speakers?.diarization === 'disabled');
}

// A stray notification on the system channel must not turn a room meeting
// back into "mic = Me". (Mean level would: one loud second is above −60 dB.)
{
  const mic = track(60);
  voice(mic, 1, 58, { f0: 120, seed: 4 });
  const sys = track(60);
  voice(sys, 30, 31.5, { f0: 880, seed: 5, amp: 0.5 });
  const r = run({ channels: [mic, sys], mic: [seg(1, 20, 'someone in the room'), seg(21, 58, 'someone else')] });
  check('room: 1.5 s of notification sound on the system channel is still room mode',
    r.speakers?.mode === 'room' && !labels(r.transcript).includes('Me'), explain(r));
}

// A little remote audio is not a meeting room. The room rule is an absolute
// allowance for a chime, not a share of the recording.
{
  // 60-minute hybrid meeting: the room on the mic, 35 s from a remote
  // participant. (1 % of an hour is 36 s — a share rule calls this a room.)
  const mic = track(120);
  voice(mic, 1, 50, { f0: 120, seed: 31 });
  const sys = track(120);
  voice(sys, 60, 95, { f0: 190, seed: 32 });
  const r = run({
    channels: [mic, sys], padTo: 3600,
    mic: [seg(1, 50, 'people in the room')], sys: [seg(60, 95, 'the remote participant')],
  });
  check('mode: 60-min meeting with 35 s of remote speech stays REMOTE (Me/Other kept)',
    r.code === 0 && r.speakers?.mode === 'remote' && r.speakers?.systemChannel === 'active'
      && labels(r.transcript).join(',') === 'Me,Other', `${JSON.stringify(r.speakers?.channels)}\n${explain(r)}`);
}
{
  // 3-minute call, the other side spoke for 4 s.
  const mic = track(180);
  voice(mic, 5, 170, { f0: 110, seed: 33 });
  const sys = track(180);
  voice(sys, 90, 94, { f0: 190, seed: 34 });
  const base = { channels: [mic, sys], mic: [seg(5, 80, 'the user explains'), seg(95, 170, 'the user goes on')], sys: [seg(90, 94, 'a short answer')] };
  const r = run(base);
  check('mode: 3-min call where the other side spoke 4 s stays REMOTE',
    r.code === 0 && r.speakers?.mode === 'remote' && r.speakers?.modeSource === 'auto'
      && labels(r.transcript).join(',') === 'Me,Other,Me', `${JSON.stringify(r.speakers?.channels?.system)}\n${explain(r)}`);

  const forced = run({ ...base, env: { YCAL_SPEAKER_MODE: 'room' } });
  check('mode: YCAL_SPEAKER_MODE=room overrides the guess and is recorded',
    forced.speakers?.mode === 'room' && forced.speakers?.modeSource === 'override'
      && !labels(forced.transcript).includes('Me'), explain(forced));
  const bogus = run({ ...base, env: { YCAL_SPEAKER_MODE: 'banana' } });
  check('mode: an unknown YCAL_SPEAKER_MODE falls back to auto, with a warning',
    bogus.speakers?.mode === 'remote' && bogus.speakers?.modeSource === 'auto'
      && /is not room\|remote\|auto/.test(bogus.stderr), explain(bogus));
}
{
  // The reverse: a room recording the script would call a room, forced remote.
  const mic = track(40);
  voice(mic, 1, 38, { f0: 120, seed: 35 });
  const r = run({ channels: [mic, track(40)], mic: [seg(1, 38, 'only the user, capture failed')], env: { YCAL_SPEAKER_MODE: 'remote' } });
  check('mode: YCAL_SPEAKER_MODE=remote keeps [Me] when the system channel is digital silence',
    r.speakers?.mode === 'remote' && r.speakers?.modeSource === 'override'
      && r.speakers?.systemChannel === 'digital-silence' && labels(r.transcript).join(',') === 'Me', explain(r));
}

// The room guess comes from levels, and a remote participant who only ever
// says a word or two looks like chimes. What whisper found on the system
// channel corrects the guess — but never an explicit override.
{
  const mic = track(180);
  voice(mic, 2, 170, { f0: 110, seed: 36 });
  const sys = track(180);
  const sysSegs = [];
  for (let i = 0; i < 6; i++) {
    const t = 10 + i * 30;
    voice(sys, t, t + 0.8, { f0: 190, seed: 37 + i });
    sysSegs.push(seg(t, t + 0.8, `short remote answer ${i}`));
  }
  const base = {
    channels: [mic, sys], sys: sysSegs,
    mic: [seg(2, 9, 'the user asks'), seg(12, 170, 'the user carries on')],
    turns: [{ Start: 0, End: 180, Speaker: 1 }],
  };
  const r = run({ ...base, env: { DIARIZE: true } });
  check('mode: remote people speaking only in 0.8 s bursts — room guess corrected to REMOTE',
    r.code === 0 && r.speakers?.channels?.system?.burstS < 2
      && r.speakers?.mode === 'remote' && r.speakers?.modeSource === 'auto-corrected'
      && /whisper found 6 segments on the system channel \(6 distinct\)/.test(r.speakers?.modeCorrection ?? '')
      && /mode room → remote/.test(r.log) && labels(r.transcript).includes('Me')
      && !/recorded in a room on a single microphone/.test(r.prompt),
    `${JSON.stringify(r.speakers?.channels?.system)}\n${explain(r)}`);
  check('mode: after the correction diarization runs on the SYSTEM channel',
    /--audio \S*ycal-whisper-sys\S*\.wav/.test(r.diarizeCalls[0] ?? '') && r.speakers?.diarizeChannel === 'system',
    r.diarizeCalls.join('\n'));
  check('mode: the system channel is still transcribed under an auto room guess',
    [...r.whisperCalls].sort().join(',') === 'mic,sys');

  const forced = run({ ...base, env: { YCAL_SPEAKER_MODE: 'room' } });
  check('mode: an explicit YCAL_SPEAKER_MODE=room is never corrected',
    forced.speakers?.mode === 'room' && forced.speakers?.modeSource === 'override'
      && !labels(forced.transcript).includes('Me'), explain(forced));
}
{
  // A real room, and a phone rings once on the Mac (two 0.5 s rings inside
  // 3 s). Whisper writes one line for it; the room stays a room.
  const mic = track(60);
  voice(mic, 1, 58, { f0: 120, seed: 44 });
  const sys = track(60);
  voice(sys, 30, 30.5, { f0: 880, seed: 45, amp: 0.5 });
  voice(sys, 32, 32.5, { f0: 880, seed: 46, amp: 0.5 });
  const r = run({
    channels: [mic, sys],
    mic: [seg(1, 28, 'people in the room'), seg(34, 58, 'still the room')],
    sys: [seg(30, 33, '(phone ringing)')],
  });
  check('mode: a true room with one 3 s ringtone stays as decided (room, auto)',
    r.speakers?.mode === 'room' && r.speakers?.modeSource === 'auto' && !labels(r.transcript).includes('Me'),
    explain(r));

  // What whisper really does around chimes (seen on a real 81-minute room
  // recording): many segments, but the same stock phrase or two.
  const stock = run({
    channels: [mic, sys],
    mic: [seg(1, 28, 'people in the room'), seg(34, 58, 'still the room')],
    sys: [seg(26, 28, 'Thank you.'), seg(29, 30, 'Thanks for watching.'), seg(31, 32, 'Thank you.'),
      seg(33, 34, 'Thanks for watching.'), seg(35, 36, 'Thank you.'), seg(37, 37.5, 'Thank you.')],
  });
  check('mode: six lines of two stock phrases around a chime do not un-room a room',
    stock.speakers?.mode === 'room' && stock.speakers?.modeSource === 'auto'
      && /room check: whisper left 6 segments on the system channel, 2 distinct/.test(stock.log)
      && !labels(stock.transcript).includes('Me'), explain(stock));
}

// ── S2 · audio bleed ─────────────────────────────────────────────────────
// Loudspeakers + open mic. The far end plays at time t; the mic hears it at
// t (−20 dB), the system channel records it LAG seconds later. The user
// speaks in some gaps, and once over the far end. Whisper "heard" the bleed
// differently on the two channels, so the text check alone cannot match it.
const LAG = 1.5;
function bleedFixture(seconds, { bleedGain = 0.1 } = {}) {
  const far = track(seconds);          // the far end as played by the speakers
  const own = track(seconds);          // the user's own voice at the mic
  const micSegs = [];
  const sysSegs = [];
  const expected = { bleed: [], own: [], mixed: [] };
  let n = 0;
  for (let t = 2; t + 6 < seconds - LAG; t += 8, n++) {
    voice(far, t, t + 5, { f0: 180 + (n % 3) * 30, seed: 100 + n });
    sysSegs.push(seg(t + LAG, t + 5 + LAG, `remote sentence number ${n} about the quarterly roadmap`));
    if (n % 9 === 6) {
      // Playback, then the user's own one-second reply — and whisper put
      // both in ONE segment. Judged as a whole it is "mostly playback".
      voice(own, t + 5.05, t + 6.05, { f0: 110, seed: 300 + n });
      micSegs.push(seg(t, t + 6.1, `garbled echo ${n} zzz and then the user replies ${n}`));
      expected.mixed.push(`garbled echo ${n} zzz and then the user replies ${n}`);
    } else if (n % 9 === 4) {
      // The user talks over the far end — louder at the mic than playback.
      voice(own, t + 0.5, t + 4.5, { f0: 110, seed: 500 + n });
      micSegs.push(seg(t, t + 5, `user interrupts over remote ${n}`));
      expected.own.push(`user interrupts over remote ${n}`);
    } else {
      micSegs.push(seg(t, t + 5, `garbled echo ${n} zzz qqq`));
      expected.bleed.push(`garbled echo ${n} zzz qqq`);
    }
    if (n % 3 === 1) {
      // The user speaks in the gap, far end silent.
      voice(own, t + 5.4, t + 7.4, { f0: 110, seed: 900 + n });
      micSegs.push(seg(t + 5.4, t + 7.4, `user speaks alone ${n}`));
      expected.own.push(`user speaks alone ${n}`);
    }
  }
  const mic = track(seconds);
  mixDelayed(mic, far, 0, bleedGain);
  mixDelayed(mic, own, 0, 1);
  noise(mic, 0.0005, 7);
  const sys = track(seconds);
  mixDelayed(sys, far, LAG, 1);
  return { channels: [mic, sys], mic: micSegs, sys: sysSegs, expected };
}

const meMaybe = (t) => lines(t).filter((l) => /^\[\d+:\d+\] Me\?:/.test(l)).join('\n');
for (const [name, seconds, how] of [['5 min', 300, 'minute-vote'], ['70 s', 70, 'whole-file']]) {
  const f = bleedFixture(seconds);
  const r = run(f);
  const b = r.speakers?.merge?.bleed ?? {};
  check(`bleed (${name}): lag recovered from the audio (${how})`,
    r.code === 0 && b.lagHow === how && Math.abs(b.lagMs - LAG * 1000) <= 60,
    `${JSON.stringify(b)}\n${explain(r)}`);
  check(`bleed (${name}): re-captured segments are MARKED [Me?], not dropped`,
    b.action === 'mark' && b.audioDropped === 0 && b.textDropped === 0
      && b.audioMarked >= f.expected.bleed.length
      && f.expected.bleed.every((t) => meMaybe(r.transcript).includes(t)),
    `${JSON.stringify({ ...b, segments: undefined })} expected ${f.expected.bleed.length}\n${r.log}`);
  check(`bleed (${name}): no mic text is missing from the transcript`,
    f.mic.every((m) => r.transcript.includes(m.text.trim())), r.transcript);
  check(`bleed (${name}): the user's own speech stays [Me] — alone and over the far end`,
    f.expected.own.length >= 2 && f.expected.own.every((t) => r.transcript.includes(t) && !meMaybe(r.transcript).includes(t)),
    `${r.log}\n${r.transcript}`);
  check(`bleed (${name}): every mark is explained in the log and listed in the sidecar`,
    (r.log.match(/MARK \[Me\?\] \(audio\): system audio under \d+% of it, envelope correlation/g) ?? []).length === b.audioMarked
      && b.segments?.length === b.audioMarked
      && b.segments.every((x) => typeof x.cover === 'number' && typeof x.corr === 'number' && typeof x.unexplained === 'number'),
    JSON.stringify(b.segments?.[0]));
  check(`bleed (${name}): the summary prompt is told not to credit [Me?] to the user`,
    /Note on \[Me\?\] lines/.test(r.prompt) && /Do not attribute \[Me\?\] lines to the user/.test(r.prompt));
  check(`bleed (${name}): system lines are moved onto the mic clock by the audio lag`,
    r.speakers?.merge?.offsetSource === 'audio' && Math.abs(r.speakers.merge.offsetMs - LAG * 1000) <= 60,
    `${JSON.stringify(r.speakers?.merge?.offsetMs)}\n${r.transcript}`);
}

{
  const f = bleedFixture(70);
  // Opt-in: only YCAL_BLEED_DROP=1 lets the audio verdict remove a line.
  const dropped = run({ ...f, env: { YCAL_BLEED_DROP: '1' } });
  const b = dropped.speakers?.merge?.bleed ?? {};
  check('bleed: YCAL_BLEED_DROP=1 drops what the audio judged, and logs each',
    dropped.code === 0 && b.action === 'drop' && b.audioMarked === 0 && b.audioDropped >= f.expected.bleed.length
      && f.expected.bleed.every((t) => !dropped.transcript.includes(t))
      && f.expected.own.every((t) => dropped.transcript.includes(t))
      && (dropped.log.match(/DROP \(audio, YCAL_BLEED_DROP=1\)/g) ?? []).length === b.audioDropped,
    `${JSON.stringify({ ...b, segments: undefined })}\n${explain(dropped)}`);
  check('bleed: with nothing labelled [Me?], the prompt carries no [Me?] note',
    !/Note on \[Me\?\] lines/.test(dropped.prompt));
}

// A mic so quiet that the levels only hint at the lag (seen on a real
// meeting: correlation 0.24). The text vote measured the lag on its own:
// both saying the same is enough to relabel by, and for nothing else.
{
  const quiet = (textLag, same = true) => {
    const f = bleedFixture(180, { bleedGain: 0.05 });
    noise(f.channels[0], 0.004, 9);
    const sys = f.sys.map((s, i) => seg(2 + i * 8 + textLag, 7 + i * 8 + textLag, s.text));
    const mic = f.sys.map((s, i) => seg(2 + i * 8, 7 + i * 8, same ? s.text : `garbled echo ${i} zzz qqq`));
    return run({ channels: f.channels, mic: [...mic, seg(170, 172, 'user speaks')], sys, turns: [{ Start: 3, End: 170, Speaker: 0 }],
      env: { DIARIZE: '1', YCAL_VOICEPRINT: '1', YCAL_VOICE_LIBRARY: POST_SH } }); // the library: any file, diarize.py is a stub
  };
  const sent = (r) => /--bleed-lag-ms (\d+)/.exec(r.diarizeCalls[0] ?? '')?.[1];
  const weak = (r) => r.code === 0 && r.speakers.merge.bleed.lagMs === null && r.speakers.merge.bleed.audioMarked === 0
    && /audio lag: best single lag 1[45]\d\d ms .*NOT trusted/.test(r.log);
  const agree = quiet(LAG);
  check('quiet mic: a weak audio lag the text vote confirms reaches diarize.py, and marks nothing',
    weak(agree) && Math.abs(agree.speakers.merge.bleed.confirmedLagMs - LAG * 1000) <= 60 && Math.abs(sent(agree) - LAG * 1000) <= 60,
    `${agree.diarizeCalls.join('\n')}\n${explain(agree)}`);
  const other = quiet(LAG + 1);
  check('quiet mic: the text vote says another lag — neither is used',
    weak(other) && other.speakers.merge.offsetSource === 'text' && other.speakers.merge.bleed.confirmedLagMs === undefined && sent(other) === undefined, explain(other));
  const alone = quiet(LAG, false);
  check('quiet mic: a weak audio lag with no text vote is not used',
    weak(alone) && alone.speakers.merge.offsetSource === null && alone.speakers.merge.bleed.confirmedLagMs === undefined && sent(alone) === undefined, explain(alone));
}

// The far end sends the user's own voice back (headphones; the system
// channel carries it ~300 ms late and quieter). The mic leads and is LOUDER
// than the system channel — the opposite of playback. The lag looks
// trustworthy; the gain says the model does not apply.
{
  const seconds = 300;
  const own = track(seconds);
  const far = track(seconds);
  const micSegs = [];
  const sysSegs = [];
  let n = 0;
  for (let t = 2; t + 7 < seconds; t += 8, n++) {
    voice(own, t, t + 4, { f0: 110, seed: 1100 + n });
    micSegs.push(seg(t, t + 4, `user point ${n} about budgets`));
    if (n % 4 === 0) {
      voice(far, t + 5, t + 7, { f0: 190, seed: 1300 + n });
      sysSegs.push(seg(t + 5, t + 7, `remote remark ${n}`));
    }
  }
  const mic = track(seconds);
  mixDelayed(mic, own, 0, 1);
  noise(mic, 0.0005, 7);
  const sys = track(seconds);
  mixDelayed(sys, far, 0, 1);
  mixDelayed(sys, own, 0.3, 0.3);
  const r = run({ channels: [mic, sys], mic: micSegs, sys: sysSegs });
  const b = r.speakers?.merge?.bleed ?? {};
  check('echo of the user from the far end: positive gain → bleed model not trusted',
    r.code === 0 && typeof b.distrusted === 'string' && b.gainDb > -6 && b.audioMarked === 0 && b.audioDropped === 0
      && /Model NOT trusted/.test(r.log) && r.speakers.merge.offsetSource !== 'audio',
    `${JSON.stringify({ ...b, segments: undefined })}\n${explain(r)}`);
  check('echo of the user from the far end: every line the user spoke is still [Me]',
    micSegs.every((m) => r.transcript.includes(m.text.trim())) && meMaybe(r.transcript) === '', r.transcript);
}

// Headphones: the mic holds only the user. Nothing may be dropped by audio,
// whatever the far end is doing at the same moment — and the text check
// still catches a line the two channels share.
{
  const seconds = 300;
  const mic = track(seconds);
  const sys = track(seconds);
  const micSegs = [];
  const sysSegs = [];
  let n = 0;
  for (let t = 2; t + 6 < seconds; t += 8, n++) {
    voice(sys, t, t + 5, { f0: 190, seed: 100 + n });
    sysSegs.push(seg(t, t + 5, `remote sentence number ${n} about the quarterly roadmap`));
    // The user speaks at the same time as the far end, every time.
    voice(mic, t + 0.3, t + 4.7, { f0: 110, seed: 700 + n });
    micSegs.push(seg(t + 0.3, t + 4.7, `user talking point ${n} on hiring`));
  }
  noise(mic, 0.0005, 7);
  micSegs.push(seg(10.2, 14.8, 'remote sentence number 1 about the quarterly roadmap'));
  const r = run({ channels: [mic, sys], mic: micSegs, sys: sysSegs });
  const b = r.speakers?.merge?.bleed ?? {};
  check('headphones: no lag is trusted, so the audio marks and drops nothing',
    r.code === 0 && b.lagMs === null && b.audioDropped === 0 && b.audioMarked === 0
      && /audio lag: .*NOT trusted/.test(r.log), `${JSON.stringify(b)}\n${explain(r)}`);
  check('headphones: every line the user spoke over the far end is kept',
    Array.from({ length: n }, (_, i) => `user talking point ${i} on hiring`).every((t) => r.transcript.includes(t)),
    r.transcript);
  check('headphones: the text check still drops a line both channels share',
    b.textDropped === 1 && /DROP \(text\)/.test(r.log), JSON.stringify(b));
}

// ── S3 · hallucination guard ─────────────────────────────────────────────
{
  // Mic digitally silent: whisper is not run on it at all.
  const sys = track(60);
  voice(sys, 1, 55, { f0: 190, seed: 11 });
  const invented = Array.from({ length: 30 }, (_, i) => seg(i * 2, i * 2 + 2, 'Please subscribe to my channel.'));
  const r = run({ channels: [track(60), sys], mic: invented, sys: [seg(1, 55, 'the far end speaks')] });
  check('silent mic: whisper is not run on it',
    r.code === 0 && r.whisperCalls.join(',') === 'sys' && !labels(r.transcript).includes('Me'),
    `whisper calls: ${r.whisperCalls}\n${explain(r)}`);
  check('silent mic: reported in the status file',
    (r.speakers?.whisperSkipped ?? []).join(',') === 'mic' && r.speakers?.mode === 'remote');
}
{
  // Mic speaks for 10 s, then nothing. Whisper's lines over the quiet part
  // are dropped segment by segment; a decoder loop over real audio is
  // collapsed to one line.
  const mic = track(120);
  voice(mic, 1, 10, { f0: 110, seed: 12 });
  noise(mic, 0.0003, 13);
  const sys = track(120);
  voice(sys, 20, 115, { f0: 190, seed: 14 });
  const micSegs = [
    seg(1, 5, 'the user really says this'), seg(5.2, 10, 'and then this'),
    ...Array.from({ length: 20 }, (_, i) => seg(30 + i * 4, 33 + i * 4, 'Thanks for watching.')),
  ];
  const sysSegs = [
    seg(20, 40, 'the far end starts'),
    ...Array.from({ length: 6 }, (_, i) => seg(40 + i * 5, 45 + i * 5, 'I think so. I think so.')),
    seg(70, 90, 'yes'), seg(90, 115, 'yes'),
  ];
  const r = run({ channels: [mic, sys], mic: micSegs, sys: sysSegs });
  const m = r.speakers?.merge ?? {};
  check('silence gate: lines whisper invented over a silent stretch are dropped',
    r.code === 0 && m.silenceDropped === 20 && !r.transcript.includes('Thanks for watching'),
    `${JSON.stringify(m)}\n${explain(r)}`);
  check('silence gate: the speech before the silence is kept',
    r.transcript.includes('the user really says this') && r.transcript.includes('and then this'));
  check('repeat collapse: six identical consecutive lines become one',
    m.repeatsCollapsed === 5 && (r.transcript.match(/I think so\. I think so\./g) ?? []).length === 1,
    `${JSON.stringify(m)}\n${r.transcript}`);
  check('repeat collapse: two identical lines in a row are left alone',
    (r.transcript.match(/\byes\b/g) ?? []).length === 2, r.transcript);
  check('silence gate + collapse: each decision is in the debug log',
    (r.log.match(/^silence-gate mic .* DROP:/gm) ?? []).length === 20 && /repeat-collapse system .*6 identical/.test(r.log));
}
{
  // The same short reply, given six times across the meeting, is six lines.
  const mic = track(120);
  const sys = track(120);
  const replies = ['OK', 'OK.', 'ok', '好', '好。', '好'];
  const micSegs = [];
  const sysSegs = [];
  replies.forEach((text, i) => {
    const t = 8 + i * 18;
    voice(sys, t - 7, t - 1, { f0: 190, seed: 40 + i });
    sysSegs.push(seg(t - 7, t - 1, `remote question ${i} about the plan`));
    voice(mic, t, t + 0.8, { f0: 110, seed: 60 + i });
    micSegs.push(seg(t, t + 0.8, text));
  });
  const r = run({ channels: [mic, sys], mic: micSegs, sys: sysSegs });
  check('repeat collapse: identical replies given at different moments are all kept',
    r.code === 0 && r.speakers?.merge?.repeatsCollapsed === 0
      && labels(r.transcript).filter((l) => l === 'Me').length === 6, explain(r));
}
{
  // A round of "Yes." from different remote people is not a decoder loop:
  // three or four identical lines within 2 s of each other are all kept.
  const mic = track(60);
  voice(mic, 1, 8, { f0: 110, seed: 75 });
  voice(mic, 20, 20.6, { f0: 110, seed: 76 });
  voice(mic, 21, 21.6, { f0: 110, seed: 77 });
  voice(mic, 22, 22.6, { f0: 110, seed: 78 });
  const sys = track(60);
  const sysSegs = [seg(10, 18, 'does everyone agree')];
  voice(sys, 10, 18, { f0: 190, seed: 79 });
  [40.0, 41.2, 42.5, 43.6].forEach((t, i) => {
    voice(sys, t, t + 0.7, { f0: 150 + i * 40, seed: 84 + i });
    sysSegs.push(seg(t, t + 0.7, 'Yes.'));
  });
  const r = run({
    channels: [mic, sys], sys: sysSegs,
    mic: [seg(1, 8, 'the user asks'), seg(20, 20.6, 'right'), seg(21, 21.6, 'right'), seg(22, 22.6, 'right')],
  });
  check('repeat collapse: four identical "Yes." from the system channel within 2 s gaps are all kept',
    r.code === 0 && r.speakers?.merge?.repeatsCollapsed === 0 && (r.transcript.match(/Yes\./g) ?? []).length === 4, explain(r));
  check('repeat collapse: three identical lines back to back on the mic are all kept',
    (r.transcript.match(/\bright\b/g) ?? []).length === 3, r.transcript);

  const five = run({
    channels: [mic, sys],
    mic: [seg(1, 8, 'the user asks')],
    sys: [seg(10, 18, 'does everyone agree'), ...[40.0, 40.8, 41.6, 42.4, 43.2].map((t) => seg(t, t + 0.7, 'Yes.'))],
  });
  check('repeat collapse: five identical lines back to back do collapse to one',
    five.speakers?.merge?.repeatsCollapsed === 4 && (five.transcript.match(/Yes\./g) ?? []).length === 1, explain(five));
}
{
  // Steady hiss at −40 dBFS with speech only ~3 dB above it. Whisper can
  // transcribe that; measured against the noise floor it looked like silence.
  const mic = track(60);
  noise(mic, 0.0173, 95);
  voice(mic, 10, 14, { f0: 110, seed: 96, amp: 0.035 });
  voice(mic, 30, 34, { f0: 110, seed: 97, amp: 0.035 });
  const sys = track(60);
  voice(sys, 40, 58, { f0: 190, seed: 98 });
  const r = run({
    channels: [mic, sys],
    mic: [seg(10, 14, 'speech buried in hiss'), seg(30, 34, 'more of it')],
    sys: [seg(40, 58, 'the far end')],
  });
  const m = r.speakers?.channels?.mic ?? {};
  check('silence gate: speech a few dB above steady hiss is kept (gate is absolute, −70 dBFS)',
    r.code === 0 && m.floorDb > -45 && m.gateDb === -70 && (r.speakers.merge.silenceDropped ?? 0) === 0
      && r.transcript.includes('speech buried in hiss') && r.transcript.includes('more of it'),
    `mic: ${JSON.stringify(m)}\n${r.log}\n${explain(r)}`);
}
{
  // Pinned, not endorsed: when the gate removes every segment the script
  // fails with "transcript empty" (exit 3) rather than write an empty note.
  const mic = track(60);
  voice(mic, 1, 2, { f0: 110, seed: 99 });
  const sys = track(60);
  voice(sys, 1, 2, { f0: 190, seed: 100 });
  const r = run({
    channels: [mic, sys],
    mic: [seg(30, 32, 'Thanks for watching.')], sys: [seg(40, 42, 'Subscribe.')],
  });
  check('all segments gated: exit 3 "transcript empty", each drop logged',
    r.code === 3 && /transcript empty — bailing/.test(r.stderr) && r.speakers?.merge?.silenceDropped === 2
      && (r.log.match(/^silence-gate (mic|system) .* DROP:/gm) ?? []).length === 2, explain(r));
}
{
  // In a room three people can answer "好" back to back; speakers are not
  // known when the collapse would run, so the room's mic is left alone.
  const mic = track(30);
  voice(mic, 1, 9, { f0: 120, seed: 71 });
  voice(mic, 10, 10.8, { f0: 120, seed: 72 });
  voice(mic, 11, 11.8, { f0: 210, seed: 73 });
  voice(mic, 12, 12.8, { f0: 160, seed: 74 });
  const r = run({
    channels: [mic, track(30)],
    mic: [seg(1, 9, 'shall we ship it'), seg(10, 10.8, '好'), seg(11, 11.8, '好'), seg(12, 12.8, '好')],
  });
  check('repeat collapse: never across (possibly different) speakers in room mode',
    r.speakers?.mode === 'room' && r.speakers?.merge?.repeatsCollapsed === 0
      && (r.transcript.match(/好/g) ?? []).length === 3, explain(r));
}
{
  // One 1.0 s sentence from the user in a ten-minute call.
  const mic = track(60);
  voice(mic, 30, 31, { f0: 110, seed: 81 });
  const sys = track(60);
  voice(sys, 1, 28, { f0: 190, seed: 82 });
  voice(sys, 33, 58, { f0: 190, seed: 83 });
  const r = run({
    channels: [mic, sys], padTo: 600,
    mic: [seg(30, 31, 'yes I agree')], sys: [seg(1, 28, 'a long remote monologue'), seg(33, 58, 'which carries on')],
  });
  check('channel skip: one 1 s sentence in a 10-min call is transcribed and kept',
    r.code === 0 && [...r.whisperCalls].sort().join(',') === 'mic,sys' && /\] Me: yes I agree/.test(r.transcript),
    `mic: ${JSON.stringify(r.speakers?.channels?.mic)}\n${explain(r)}`);
}
{
  // A very quiet mic: all of its speech sits under −55 dBFS.
  const mic = track(120);
  const sys = track(120);
  const micSegs = [];
  const sysSegs = [];
  for (let i = 0; i < 15; i++) {
    const t = 2 + i * 7.5;
    voice(mic, t, t + 3, { f0: 110, seed: 200 + i, amp: 0.0015 });
    micSegs.push(seg(t, t + 3, `quiet sentence ${i} from the user`));
    voice(sys, t + 3.5, t + 6.5, { f0: 190, seed: 230 + i });
    sysSegs.push(seg(t + 3.5, t + 6.5, `remote response ${i}`));
  }
  const r = run({ channels: [mic, sys], mic: micSegs, sys: sysSegs });
  const m = r.speakers?.channels?.mic ?? {};
  check('channel skip: a very quiet mic (speech under −55 dBFS) loses nothing',
    r.code === 0 && m.peakDb < -55 && m.activeS < 1 && r.whisperCalls.includes('mic')
      && micSegs.every((s) => r.transcript.includes(s.text.trim())) && (r.speakers.merge.silenceDropped ?? 0) === 0,
    `mic: ${JSON.stringify(m)} merge: ${JSON.stringify(r.speakers?.merge)}\n${explain(r)}`);
}
{
  // A 0.8 s utterance whisper stamped 2.5 s early, on an otherwise silent
  // mic — next to a line invented a minute from any sound.
  const mic = track(120);
  voice(mic, 20, 20.8, { f0: 110, seed: 91 });
  const sys = track(120);
  voice(sys, 40, 110, { f0: 190, seed: 92 });
  const r = run({
    channels: [mic, sys],
    mic: [seg(17.5, 18.3, 'quick reply'), seg(80, 82, 'Thanks for watching.')],
    sys: [seg(40, 110, 'the far end')],
  });
  check('silence gate: a short utterance with an early timestamp is kept',
    r.code === 0 && r.transcript.includes('quick reply'), `${r.log}\n${explain(r)}`);
  check('silence gate: a line with nothing audible within ±5 s is still dropped, and logged',
    !r.transcript.includes('Thanks for watching') && r.speakers?.merge?.silenceDropped === 1
      && /silence-gate mic .* DROP: 0\.00 s above .* within ±5 s/.test(r.log), r.log);
}
{
  // Nothing audible anywhere: the gate does not trust itself, and the
  // recording is transcribed as before rather than failed.
  const r = run({
    channels: [track(20), track(20)],
    mic: [seg(1, 3, 'barely audible opening')], sys: [seg(5, 8, 'faint answer from afar')],
  });
  check('both channels silent: gate stands down, both are still transcribed',
    r.code === 0 && [...r.whisperCalls].sort().join(',') === 'mic,sys'
      && r.transcript.includes('barely audible opening') && r.transcript.includes('faint answer from afar'), explain(r));
}

// ── S4 · the diarization fallback is visible ─────────────────────────────
{
  const mic = track(40);
  voice(mic, 1, 12, { f0: 110, seed: 21 });
  const sys = track(40);
  voice(sys, 14, 38, { f0: 190, seed: 22 });
  const base = {
    channels: [mic, sys],
    mic: [seg(1, 12, 'the user speaks')],
    sys: [seg(14, 25, 'remote one'), seg(26, 38, 'remote two')],
    turns: [{ Start: 13.5, End: 25.5, Speaker: 2 }, { Start: 25.6, End: 38.5, Speaker: 5 }],
  };

  const ok = run({ ...base, env: { DIARIZE: true } });
  check('diarization ok: system channel, Me kept, others SPK1/SPK2',
    ok.code === 0 && labels(ok.transcript).join(',') === 'Me,SPK1,SPK2'
      && /--audio \S*ycal-whisper-sys\S*\.wav/.test(ok.diarizeCalls[0] ?? '')
      && ok.speakers?.diarization === 'ok' && ok.speakers?.diarizeChannel === 'system', explain(ok));

  for (const [exit, reason] of [['3', 'missing-dependency'], ['4', 'model-load-failed'], ['5', 'inference-failed'], ['9', 'diarize-exit-9']]) {
    const r = run({ ...base, env: { DIARIZE: true, STUB_DIARIZE: `exit${exit}` } });
    check(`diarize.py exits ${exit} → "skipped:${reason}", loud in the log, transcript still written`,
      r.code === 0 && r.speakers?.diarization === `skipped:${reason}`
        && r.stderr.includes(`[post-meet] DIARIZATION SKIPPED (${reason})`)
        && r.log.includes(`diarization skipped:${reason}`)
        && labels(r.transcript).join(',') === 'Me,Other',
      `${JSON.stringify(r.speakers?.diarization)}\n${explain(r)}`);
  }

  const noVenv = run({ ...base, env: { DIARIZE: true, YCAL_DIARIZE_VENV_PY: '/nonexistent/diarize-venv/bin/python' } });
  check('venv interpreter gone → "skipped:venv-python-missing"',
    noVenv.code === 0 && noVenv.speakers?.diarization === 'skipped:venv-python-missing'
      && noVenv.stderr.includes('DIARIZATION SKIPPED (venv-python-missing)'), explain(noVenv));

  const noScript = run({ ...base, env: { DIARIZE: true, YCAL_DIARIZE_PY: '/nonexistent/diarize.py' } });
  check('diarize.py gone → "skipped:diarize-script-missing"',
    noScript.speakers?.diarization === 'skipped:diarize-script-missing', explain(noScript));

  // yCal passes YCAL_DIARIZE_REQUESTED=1 whenever the toggle is on; with the
  // venv unusable it does not pass YCAL_DIARIZE_ENABLED.
  const notReady = run({ ...base, env: { YCAL_DIARIZE_REQUESTED: '1' } });
  check('requested, venv not ready → "skipped:venv-not-ready", written at processing time',
    notReady.code === 0 && notReady.speakers?.diarization === 'skipped:venv-not-ready'
      && notReady.stderr.includes('DIARIZATION SKIPPED (venv-not-ready)')
      && notReady.log.includes('diarization skipped:venv-not-ready'), explain(notReady));
  const both = run({ ...base, env: { DIARIZE: true, YCAL_DIARIZE_REQUESTED: '1' } });
  check('requested and ready → "ok"', both.speakers?.diarization === 'ok', explain(both));

  const off = run(base);
  check('not requested → "disabled", no SKIPPED line',
    off.speakers?.diarization === 'disabled' && !off.stderr.includes('DIARIZATION SKIPPED'), explain(off));

  const mono = run({ channels: [mic], env: { DIARIZE: true } });
  check('mono recording with diarization on → "skipped:mono-recording"',
    mono.code === 0 && mono.speakers?.mode === 'mono' && mono.speakers?.diarization === 'skipped:mono-recording',
    explain(mono));
}

// The archive copies the sidecar and nothing else. Uploading the same
// recording again — after the toggle or the venv changed — must not rewrite
// what happened when it was processed.
{
  const built = await esbuild.build({
    entryPoints: [path.join(ROOT, 'src/shared/diarizationStatus.ts')],
    bundle: true, format: 'esm', platform: 'node', write: false,
    alias: { '@shared': path.join(ROOT, 'src/shared') },
  });
  const mod = await import(
    'data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].text).toString('base64')
  );
  const { parseSpeakerSidecar: parse, isDiarizationSkipped } = mod;
  for (const value of ['ok', 'disabled', 'skipped:venv-not-ready', 'skipped:model-load-failed']) {
    check(`status: sidecar "${value}" is passed through unchanged`,
      parse(JSON.stringify({ mode: 'remote', diarization: value })).diarization === value);
  }
  check('status: no sidecar / unreadable sidecar → nothing to write',
    parse(null) === null && parse('{not json') === null && parse('{"mode":"room"}').diarization === undefined);
  check('status: skipped is recognised, ok/disabled/unknown are not',
    isDiarizationSkipped('skipped:venv-not-ready') && !isDiarizationSkipped('ok')
      && !isDiarizationSkipped('disabled') && !isDiarizationSkipped(undefined));
  check('status: the sidecar keeps the recording mode', parse('{"mode":"room","diarization":"ok"}').mode === 'room');
  check('status: nothing in the shared module can infer a status from settings',
    !('resolveDiarizationStatus' in mod));

  // Source tripwires.
  const archive = fs.readFileSync(path.join(ROOT, 'src/main/meetingArchive.ts'), 'utf-8');
  const upload = archive.slice(archive.indexOf('export async function uploadMeetingArtifacts'));
  const metaBlock = upload.slice(0, upload.indexOf('const plan'));
  check('archive: uploadMeetingArtifacts writes the sidecar value into meta.json — no fallback, no inference',
    /diarization:\s*speakers\.diarization,/.test(metaBlock) && /speakerMode:\s*speakers\.speakerMode,/.test(metaBlock));
  const statusFn = archive.slice(archive.indexOf('function speakerStatusFor'), archive.indexOf('export interface ArchivedRecording'));
  check('archive: a re-upload cannot rewrite the status (no settings or venv probe at upload time)',
    statusFn.length > 0 && !/getUiSettings|isDiarizeVenvReady|recorderDiarize/.test(archive.replace(/\/\/.*$/gm, '')));
  check('archive: a skip is written to recorder.log',
    /if \(isDiarizationSkipped\(diarization\)\) \{\s*rlog\(/.test(statusFn));
  const recorder = fs.readFileSync(path.join(ROOT, 'src/main/meetRecorder.ts'), 'utf-8');
  check('recorder: YCAL_DIARIZE_REQUESTED is set whenever the toggle is on, before the venv check',
    /if \(diarizeCfg\?\.enabled\) \{\s*(\/\/.*\s*)*envExtras\.YCAL_DIARIZE_REQUESTED = '1';\s*if \(isDiarizeVenvReady\(\)\)/.test(recorder));
}

// ── Escape hatch and fallback ────────────────────────────────────────────
// YCAL_SPEAKER_AUDIO=0 must give exactly what the script gave before any of
// this existed. Compared against that script itself, from git.
{
  const PRE_PR = '6beaabd03395728e085d79594032787f0f15125c';
  const old = spawnSync('git', ['-C', ROOT, 'show', `${PRE_PR}:tools/recording/post-meet.sh`], { encoding: 'utf-8', maxBuffer: 1 << 26 });
  if (old.status !== 0) {
    check('escape hatch: pre-PR script available from git', false, `git show ${PRE_PR} failed (shallow clone?): ${old.stderr}`);
  } else {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-speakers-old-'));
    const oldScript = path.join(dir, 'post-meet.sh');
    fs.writeFileSync(oldScript, old.stdout, { mode: 0o755 });

    // Everything the new steps would touch: playback the text check cannot
    // match and some it can, a decoder loop, lines over silence, spaced
    // repeats, and a silent stretch.
    const f = bleedFixture(70);
    f.mic.push(seg(10.2, 14.8, 'remote sentence number 1 about the quarterly roadmap'));
    f.mic.push(...Array.from({ length: 5 }, (_, i) => seg(40 + i, 41 + i, 'Thanks for watching.')));
    f.sys.push(...Array.from({ length: 4 }, (_, i) => seg(50 + i, 51 + i, 'I think so.')));
    const silentMic = {
      channels: [track(40), f.channels[1].slice(0, 40 * SR)],
      mic: Array.from({ length: 6 }, (_, i) => seg(i * 3, i * 3 + 2, 'Please subscribe.')),
      sys: [seg(3.5, 8.5, 'remote speaks'), seg(11.5, 16.5, 'remote again')],
    };
    for (const [name, fx] of [['bleed + loops', f], ['silent mic', silentMic]]) {
      const before = run({ ...fx, script: oldScript });
      const after = run({ ...fx, env: { YCAL_SPEAKER_AUDIO: '0' } });
      check(`escape hatch (${name}): YCAL_SPEAKER_AUDIO=0 transcript is byte-identical to the pre-PR script's`,
        before.code === 0 && after.code === 0 && before.transcript.length > 0 && before.transcript === after.transcript,
        `--- pre-PR\n${before.transcript}\n--- YCAL_SPEAKER_AUDIO=0\n${after.transcript}\n${explain(after)}`);
      const on = run(fx);
      check(`escape hatch (${name}): …and the fixture is one the audio steps do change`,
        on.code === 0 && on.transcript !== before.transcript);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
{
  // The audio path throws mid-merge (the levels sidecar is garbage by the
  // time the merge reads it): a transcript must still come out.
  const f = bleedFixture(70);
  const r = run({ ...f, env: { STUB_CORRUPT_LEVELS: '1' } });
  check('fallback: an exception in the audio path re-runs the merge on text alone',
    r.code === 0 && r.speakers?.mergeFallback === 'text-only'
      && /audio path failed — re-running the merge on text alone/.test(r.stderr)
      && /Traceback/.test(r.log)
      && f.mic.every((m) => r.transcript.includes(m.text.trim())), explain(r));
}

console.log('');
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
