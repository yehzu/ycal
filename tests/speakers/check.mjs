// Who said what — the speaker-separation decisions in tools/recording/
// post-meet.sh, framework-free like the other suites.
//
//   npm run test:speakers
//
// Its way of being wrong is quiet: a transcript always comes out, just with
// the wrong names on it. A meeting-room recording where every line is [Me];
// the loudspeakers re-captured by the mic and transcribed as the user; 200
// invented lines over a silent channel; diarization that never ran and left
// no trace. Each case below is one of those.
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

function writeRecording(file, channels) {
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
function run({ channels, mic, sys, env = {}, turns, context }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-speakers-'));
  const stub = path.join(dir, 'stub');
  fs.mkdirSync(stub);
  const exe = (name, body) => {
    const p = path.join(stub, name);
    fs.writeFileSync(p, body, { mode: 0o755 });
    return p;
  };
  const audio = path.join(dir, 'meeting.m4a');
  writeRecording(audio, channels);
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
  const r = spawnSync('/bin/bash', [POST_SH, audio, 'Synthetic meeting'], {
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
  const expected = { bleed: [], own: [] };
  let n = 0;
  for (let t = 2; t + 6 < seconds - LAG; t += 8, n++) {
    voice(far, t, t + 5, { f0: 180 + (n % 3) * 30, seed: 100 + n });
    sysSegs.push(seg(t + LAG, t + 5 + LAG, `remote sentence number ${n} about the quarterly roadmap`));
    if (n % 9 === 4) {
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

for (const [name, seconds, how] of [['5 min', 300, 'minute-vote'], ['70 s', 70, 'whole-file']]) {
  const f = bleedFixture(seconds);
  const r = run(f);
  const b = r.speakers?.merge?.bleed ?? {};
  check(`bleed (${name}): lag recovered from the audio (${how})`,
    r.code === 0 && b.lagHow === how && Math.abs(b.lagMs - LAG * 1000) <= 60,
    `${JSON.stringify(b)}\n${explain(r)}`);
  check(`bleed (${name}): every re-captured segment is dropped by audio, none by text`,
    b.audioDropped === f.expected.bleed.length && b.textDropped === 0
      && f.expected.bleed.every((t) => !r.transcript.includes(t)),
    `${JSON.stringify(b)} expected ${f.expected.bleed.length}\n${r.log}`);
  check(`bleed (${name}): the user's own speech survives — alone and over the far end`,
    f.expected.own.length >= 2 && f.expected.own.every((t) => r.transcript.includes(t)),
    `${r.log}\n${r.transcript}`);
  check(`bleed (${name}): every drop is explained in the debug log`,
    (r.log.match(/DROP \(audio\): system audio under \d+% of it, envelope correlation/g) ?? []).length
      === f.expected.bleed.length);
  check(`bleed (${name}): system lines are moved onto the mic clock by the audio lag`,
    r.speakers?.merge?.offsetSource === 'audio' && Math.abs(r.speakers.merge.offsetMs - LAG * 1000) <= 60
      && /^\[00:0[12]\] Other:/m.test(r.transcript), `${JSON.stringify(r.speakers?.merge)}\n${r.transcript}`);
}

{
  // The escape hatch restores the text-only merge: nothing is matched.
  const f = bleedFixture(70);
  const r = run({ ...f, env: { YCAL_SPEAKER_AUDIO: '0' } });
  check('bleed: YCAL_SPEAKER_AUDIO=0 falls back to the text-only merge',
    r.code === 0 && f.expected.bleed.every((t) => r.transcript.includes(t)), explain(r));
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
  check('headphones: no lag is trusted, so the audio drops nothing',
    r.code === 0 && b.lagMs === null && b.audioDropped === 0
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

  const off = run(base);
  check('not requested → "disabled", no SKIPPED line',
    off.speakers?.diarization === 'disabled' && !off.stderr.includes('DIARIZATION SKIPPED'), explain(off));

  const mono = run({ channels: [mic], env: { DIARIZE: true } });
  check('mono recording with diarization on → "skipped:mono-recording"',
    mono.code === 0 && mono.speakers?.mode === 'mono' && mono.speakers?.diarization === 'skipped:mono-recording',
    explain(mono));
}

// The case post-meet.sh cannot see — enabled in Settings, venv not ready, so
// yCal never asks it to diarize — is resolved in TypeScript.
{
  const built = await esbuild.build({
    entryPoints: [path.join(ROOT, 'src/shared/diarizationStatus.ts')],
    bundle: true, format: 'esm', platform: 'node', write: false,
    alias: { '@shared': path.join(ROOT, 'src/shared') },
  });
  const { resolveDiarizationStatus: resolve, parseSpeakerSidecar: parse, isDiarizationSkipped } = await import(
    'data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].text).toString('base64')
  );
  const side = (diarization) => parse(JSON.stringify({ mode: 'remote', diarization }));
  const cases = [
    ['enabled, venv not ready, script not asked → skipped:venv-not-ready',
      resolve({ sidecar: side('disabled'), enabled: true, venvReady: false }), 'skipped:venv-not-ready'],
    ['toggle off → disabled', resolve({ sidecar: side('disabled'), enabled: false, venvReady: false }), 'disabled'],
    ['toggle on, venv ready, script says disabled → disabled (not a guess)',
      resolve({ sidecar: side('disabled'), enabled: true, venvReady: true }), 'disabled'],
    ['script says ok → ok', resolve({ sidecar: side('ok'), enabled: true, venvReady: false }), 'ok'],
    ["script's own reason wins", resolve({ sidecar: side('skipped:model-load-failed'), enabled: true, venvReady: false }), 'skipped:model-load-failed'],
    ['no sidecar (older script) → unknown, never a guess',
      resolve({ sidecar: null, enabled: true, venvReady: false }), undefined],
    ['unreadable sidecar → unknown', resolve({ sidecar: parse('{not json'), enabled: true, venvReady: false }), undefined],
  ];
  for (const [name, got, want] of cases) check(`status: ${name}`, got === want, `got ${got}`);
  check('status: skipped is recognised, ok/disabled/unknown are not',
    isDiarizationSkipped('skipped:venv-not-ready') && !isDiarizationSkipped('ok')
      && !isDiarizationSkipped('disabled') && !isDiarizationSkipped(undefined));
  check('status: the sidecar keeps the recording mode', parse('{"mode":"room","diarization":"ok"}').mode === 'room');

  // Source tripwires: the status has to reach meta.json and recorder.log.
  const archive = fs.readFileSync(path.join(ROOT, 'src/main/meetingArchive.ts'), 'utf-8');
  const upload = archive.slice(archive.indexOf('export async function uploadMeetingArtifacts'));
  check('archive: uploadMeetingArtifacts writes `diarization` into meta.json',
    /diarization:\s*speakers\.diarization/.test(upload.slice(0, upload.indexOf('const plan'))));
  check('archive: a skip is written to recorder.log',
    /if \(isDiarizationSkipped\(diarization\)\) \{\s*rlog\(/.test(archive));
}

console.log('');
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
