// Parts 2-4 of check.mjs: the rules, the real post-meet.sh, the real recorder.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

export default async function rest({ T, ROOT, SELF, RECORD, RECORD_BEFORE, POST, POST_BEFORE, check, same }) {
  const esbuild = await import('esbuild');
  const load = async (rel) => {
    const out = path.join(T, `${path.basename(rel, '.ts')}.mjs`);
    await esbuild.build({ entryPoints: [path.join(ROOT, rel)], bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'silent', alias: { '@shared': path.join(ROOT, 'src/shared') } });
    return import(out);
  };
  const G = await load('src/shared/systemAudioGap.ts');
  const C = await load('src/shared/continuousRecording.ts');
  const N = await load('src/shared/noteTranscript.ts');

  // ── the watcher's arithmetic, on a clock that runs with the log ────────
  const scan = (now, since, n, lines) => spawnSync('/bin/bash', ['-c', 'source "$S"; sys_audio_scan "$@"', 'x', String(now), String(since), String(n)],
    { input: lines.map((l) => `coreaudio-tap: ${l}\n`).join(''), encoding: 'utf8', env: { PATH: process.env.PATH, HOME: T, S: RECORD, YCAL_RECORD_MEET_LIB: '1' } }).stdout.trim().split('\n');
  const dead = (n) => `dead audio — no system samples for ${n}s`;
  const back = 'audio flowing — restart counter reset';
  same('scan: a new loss is dated from what the tap says', scan(1000, 0, 0, ['restart 2/10 (retry in 2s)', dead(3), dead(6)]), ['lost 994', 'state 994 6']);
  same('scan: still missing says nothing new', scan(1010, 994, 6, [dead(12), dead(15)]), ['state 994 15']);
  same('scan: back', scan(1080, 994, 82, [dead(85), 'capture started', back]), ['gap 994 1080', 'state 0 0']);
  same('scan: a loss just over 20 s is not measured short', scan(1003, 0, 0, [dead(19), back]), ['gap 984 1003', 'state 0 0']);
  same('scan: back and lost again between two looks', scan(1090, 994, 82, [dead(85), back, 'restart 1/10 (retry in 1s)', dead(3)]), ['gap 994 1082', 'lost 1087', 'state 1087 3']);
  same('scan: a restart that recovers at once is no loss', scan(1000, 0, 0, ['restart 1/10 (retry in 1s)', 'capture started', back]), ['state 0 0']);

  // The captured logs, looked at every 10 s of their own time.
  const replay = (d) => {
    const lines = fs.readFileSync(path.join(ROOT, `tests/system-audio/${d}.tap.txt`), 'utf8').trimEnd().split('\n').map((l) => l.replace('coreaudio-tap: ', ''));
    let now = 100_000, lostAt = 0, look = now + 10, since = 0, n = 0, batch = [];
    const said = [];
    const poll = () => {
      for (const l of scan(look, since, n, batch)) { const [ev, a, b] = l.split(' '); if (ev === 'state') { since = +a; n = +b; } else said.push(ev === 'gap' ? b - a : 'lost'); }
      batch = []; look += 10;
    };
    for (const l of lines) {
      const m = /for (\d+)s$/.exec(l);
      if (/^stream stopped/.test(l)) lostAt = now; else if (m && /^dead audio/.test(l)) now = lostAt + +m[1]; else if (/^stats: .*sinceRealAudio=0s/.test(l)) now += 15;
      while (now > look) poll();
      batch.push(l);
    }
    poll();
    return said.filter((x) => x !== 'lost' || said.at(-1) === 'lost').filter((x, i, a) => x !== 'lost' || i === a.length - 1);
  };
  for (const [d, longest] of [['1209', 48], ['1216', 605], ['1223', 85]]) {
    const got = replay(d);
    check(`captured ${d}: its longest stretch is ${longest} s to within a few, and the last one starts from nothing`, Math.abs(Math.max(...got.filter(Number.isFinite)) - longest) <= 5 && got.at(-1) === 'lost', JSON.stringify(got));
  }

  // ── 2. the rules ───────────────────────────────────────────────────────
  const at = (h, m, s = 0) => Date.UTC(2026, 11, 23, h, m, s);
  const LOG = `lost ${at(11, 15) / 1000}\ngap ${at(11, 15) / 1000} ${at(11, 16, 25) / 1000}\nlost ${at(11, 18) / 1000}\ngap ${at(11, 18) / 1000} ${at(11, 18, 9) / 1000}\nlost ${at(11, 19, 53) / 1000}\n`;
  const gaps = G.gapsOfRecording(LOG, at(11, 4), at(12, 30));
  same('gaps: 85 s counts, 9 s does not, one still open runs to the end', gaps,
    [{ from: at(11, 15), to: at(11, 16, 25) }, { from: at(11, 19, 53), to: at(12, 30) }]);
  same('gaps: nothing lost, nothing said', [G.gapsOfRecording('', 0, 9e9), G.parseSystemAudioLog('garbage\n').lostSince], [[], null]);
  same('level of the last minute: means nothing while audio is missing, or was within it',
    [G.systemAudioMissingWithin(LOG, at(12, 0), 60_000), G.systemAudioMissingWithin('gap 100 200\n', 230_000, 60_000), G.systemAudioMissingWithin('gap 100 200\n', 270_000, 60_000), G.systemAudioMissingWithin('', 0, 60_000)], [true, true, false, false]);
  const marks = G.systemAudioMarks(gaps, at(11, 4), 0);
  same('marks: the second each belongs at, and the words', marks,
    '660\t[gap 11:15–11:16] system audio missing, mic only\n953\t[gap 11:19–12:30] system audio missing, mic only\n');
  same('marks: silent stretches cut from what is transcribed are taken off', G.systemAudioMarks(gaps, at(11, 4), 0, [{ start: 60, end: 360 }]).split('\n').map((l) => l.split('\t')[0]), ['360', '653', '']);

  const marked = '[10:50] Me: one\n[gap 11:15–11:16] system audio missing, mic only\n[11:20] Me: two\n';
  same('Notes: a mark is no speech and no part of the line above', N.parseTranscript(marked).lines.map((l) => l.text), ['one', 'two']);
  const seg = (a, b) => ({ eventId: 'e', title: 't', meetCode: null, startedAt: a, endedAt: b });
  const merged = C.mergeTranscripts([{ segment: seg(at(11, 4), at(12, 0)), text: marked }, { segment: seg(at(12, 5), at(12, 9)), text: '[gap 12:06–12:07]\n[00:01] Me: three\n' }], 0);
  check('a merge keeps the marks, and still drops plain gap lines of the parts', merged.includes('[gap 11:15–11:16] system audio missing, mic only\n') && !merged.includes('12:06') && merged.includes('[gap 12:00–12:05]\n'), merged);

  const E = await load('src/shared/mergeEdits.ts');
  const ends = C.mergeTranscripts([{ segment: seg(at(11, 4), at(12, 30)), text: '[00:01] Me: one\n[gap 11:19–12:30] system audio missing, mic only\n' }, { segment: seg(at(12, 40), at(12, 50)), text: '[00:01] Me: two\n' }], 0);
  check('adding a recording to a merged note keeps a mark at the end of what was there',
    E.firstLines(ends, 1).endsWith('[gap 11:19–12:30] system audio missing, mic only'), E.firstLines(ends, 1));

  const J = (o) => G.judgeMicOnlyNotice({ lostSince: 0, now: 60_000, screenOff: false, sent: false, seenOnBefore: true, ...o });
  same('notice: missing for 20 s, the screen on at two looks', [J({}).notify, J({ seenOnBefore: false }), J({ now: 19_000 }).notify], [true, { notify: false, seenOn: true }, false]);
  same('notice: not while the screen is off, not twice, not when it is fine', [J({ screenOff: true }), J({ sent: true }).notify, J({ lostSince: null }).notify], [{ notify: false, seenOn: false }, false, false]);

  const rec = (o) => ({ eventId: 'e', title: 'Weekly', state: 'recording', startedAt: 1000, ...o });
  const bar = (rs, opened = 0, now = 10_000) => { const r = G.menuBarRecording(rs, opened, now); return r && `${r.mark} ${r.title}`; };
  same('menu bar: recording as before; microphone only', [bar([rec({})]), bar([rec({ systemAudioLostSince: 5 })]), bar([])], ['● Weekly', '⚠ mic only · Weekly', null]);
  const off = rec({ state: 'processing', stoppedItselfAt: 5000 });
  same('menu bar: stopped by itself stays, whatever becomes of the notes', [bar([off]), bar([{ ...off, state: 'done' }]), bar([{ ...off, state: 'failed' }])], Array(3).fill('✗ Rec stopped · Weekly'));
  same('menu bar: …until the menu was opened, half an hour passed, another recording started',
    [bar([off], 6000), bar([off], 0, 5000 + 30 * 60_000), bar([off, rec({ eventId: 'f', title: 'Next', startedAt: 6000 })]), bar([off, rec({ eventId: 'f', state: 'done', startedAt: 6000 })])], [null, null, '● Next', null]);
  same('menu bar: an ordinary stop says nothing', bar([rec({ state: 'processing' })]), null);

  // ── the same rules for the microphone ──────────────────────────────────
  const MICLOG = `lost ${at(11, 10) / 1000}\ngap ${at(11, 10) / 1000} ${at(11, 10, 5) / 1000}\nlost ${at(11, 16) / 1000}\ntold\ngap ${at(11, 16) / 1000} ${at(11, 18) / 1000}\n`;
  const micGaps = G.gapsOfRecording(MICLOG, at(11, 4), at(12, 30), G.MIC_GAP_MIN_MS);
  same('microphone: a switch of 5 s is not mentioned, 2 min without one is', micGaps, [{ from: at(11, 16), to: at(11, 18) }]);
  same('microphone: its marks sit among those of system audio, in order', G.systemAudioMarks(gaps, at(11, 4), 0, [], micGaps),
    '660\t[gap 11:15–11:16] system audio missing, mic only\n720\t[gap 11:16–11:18] microphone missing, system audio only\n953\t[gap 11:19–12:30] system audio missing, mic only\n');
  same('both marks are known as marks, a plain gap is not',
    ['[gap 11:16–11:18] microphone missing, system audio only', '[gap 11:16–11:18] system audio missing, mic only', '[gap 11:16–11:18]'].map(G.isSystemAudioMark), [true, true, false]);
  const tell = (log, now, locked = false) => G.micLostToTell(log, now * 1000, locked);
  same('notice, microphone: after 10 s, not behind a locked screen, once',
    [tell('lost 100\n', 109), tell('lost 100\n', 110), tell('lost 100\n', 200, true), tell('lost 100\ntold\n', 200), tell('', 200)], [null, 100_000, null, null, null]);
  same('notice, microphone: back is back, and a second loss is told again',
    [tell('lost 100\ntold\ngap 100 150\n', 200), tell('lost 100\ntold\ngap 100 150\nlost 300\n', 320)], [null, 300_000]);
  same('menu bar: no microphone; neither of them', [bar([rec({ micLostSince: 5 })]), bar([rec({ micLostSince: 5, systemAudioLostSince: 5 })])], ['⚠ no mic · Weekly', '⚠ no sound · Weekly']);

  const line = (n, i) => `[record-meet] mic: "${n}" [avfoundation :${i}] via system-default feeder pid=1`;
  const other = (...l) => G.startedOnAnotherMic(['[record-meet] recording with x 9.1', ...l].join('\n'));
  const silentOne = '[record-meet] mic: no audio from "AirPods" — trying another device';
  same('started on another microphone: which gave no sound and which is recorded; else nothing',
    [other(line('AirPods', 1), silentOne, line('Built-in', 0)), other(line('AirPods', 1)), other(line('AirPods', 1), silentOne, line('Built-in', 0), '[record-meet] mic: no audio yet — recording system audio, still trying the microphone'),
      other('[record-meet] mic: voiceproc-mic (system default input) feeder pid=1', '[record-meet] mic: no audio from "voiceproc-mic" — trying another device', line('AirPods', 1))],
    [{ silent: 'AirPods', used: 'Built-in' }, null, null, { silent: 'voice processing', used: 'AirPods without it' }]);

  // ── 3. the scripts: what a meeting that lost nothing gets, and a mark ──
  const has = (b) => spawnSync('/bin/bash', ['-c', `command -v ${b}`]).status === 0;
  if (!has('ffmpeg') || !has('python3')) { check('ffmpeg and python3 are on PATH', false); return; }
  const exe = (f, body) => { fs.writeFileSync(f, body, { mode: 0o755 }); return f; };
  const B = path.join(T, 'bin'); fs.mkdirSync(B);
  // Recording: the mux's own command line, before and after.
  const argv = (script) => {
    const home = path.join(T, 'home-rec');
    const seen = path.join(T, 'argv.txt');
    exe(path.join(B, 'ffmpeg'), `#!/bin/bash\ncase " $* " in *" -list_devices "*) echo '[AVFoundation indev @ 0x1] AVFoundation audio devices:' >&2; echo '[AVFoundation indev @ 0x1] [0] Mic' >&2; exit 1 ;; esac\nprintf '%s\\n' "$@" > '${seen}'\nfifo=""; prev=""; for a in "$@"; do [[ -z "$fifo" && "$prev" == "-i" ]] && fifo="$a"; prev="$a"; done\nexec '${process.execPath}' -e "process.on('SIGINT',()=>process.exit(0));require('fs').openSync(process.argv[1],'r');setInterval(()=>{},1000)" "$fifo"\n`);
    const env = { PATH: `${B}:${process.env.PATH}`, HOME: home, YCAL_RECORDING_DIR: path.join(home, 'out'), YCAL_RECORDER_LOG: path.join(home, 'l'), YCAL_SYSTEM_PROFILER: '/usr/bin/false',
      YCAL_COREAUDIO_TAP: exe(path.join(B, 'tap'), '#!/bin/bash\nexec sleep 30\n') };
    const a = spawnSync('/bin/bash', [script, 'start', 'ev', 'Weekly', '300'], { env, encoding: 'utf8', timeout: 15_000 });
    const files = fs.readdirSync(path.join(home, '.ycal/recordings')).sort();
    const z = spawnSync('/bin/bash', [script, 'stop', 'ev'], { env, encoding: 'utf8', timeout: 15_000 });
    return { codes: [a.status, z.status], files, argv: fs.readFileSync(seen, 'utf8').replace(/\d{4}-\d\d-\d\d_\d{4}/g, 'STAMP'), left: fs.readdirSync(path.join(home, '.ycal/recordings')).sort() };
  };
  const recBefore = argv(RECORD_BEFORE);
  check('control: the recording command was captured', recBefore.codes.join() === '0,0' && recBefore.argv.includes('-filter_complex'), JSON.stringify(recBefore));
  same('nothing lost: the recording command and its files are those of 0.8.79', argv(RECORD), recBefore);
  fs.unlinkSync(path.join(B, 'ffmpeg'));

  const whisper = exe(path.join(B, 'whisper'), `#!/bin/bash
base=""; prev=""; for a in "$@"; do [[ "$prev" == "-of" ]] && base="$a"; prev="$a"; done
case "$base" in *.mic) cat > "$base.json" <<'J'
{"transcription":[{"offsets":{"from":1000,"to":4000},"text":" morning everyone"},{"offsets":{"from":21000,"to":25000},"text":" can you hear me"}]}
J
;; *) cat > "$base.json" <<'J'
{"transcription":[{"offsets":{"from":6000,"to":9000},"text":" yes we can start"}]}
J
;; esac
`);
  const audio = path.join(T, 'src.m4a');
  spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', "aevalsrc='0.3*sin(2*PI*220*t)*gt(sin(9*t),0)|0.3*sin(2*PI*330*t)*gt(sin(7*t),0)':d=30:s=16000", '-c:a', 'aac', audio]);
  const model = path.join(T, 'model.bin'); fs.writeFileSync(model, 'x');
  let k = 0;
  const notes = (script, env = {}, keep = null) => {
    const dir = keep ?? path.join(T, `post${k++}`); fs.mkdirSync(dir, { recursive: true });
    const base = path.join(dir, '2026-12-23_1104__Weekly__ev');
    if (!keep) fs.copyFileSync(audio, `${base}.m4a`);
    const claude = exe(path.join(dir, 'claude'), `#!/bin/bash\ncat > '${dir}/prompt.txt'\nprintf '# Weekly\\n\\n## TL;DR\\n- started\\n\\n===YCAL-NOTE-JSON===\\n{"summary":["started"]}\\n'\n`);
    const r = spawnSync('/bin/bash', [script, `${base}.m4a`, 'Weekly'], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: dir, TMPDIR: os.tmpdir(), YCAL_WHISPER_BIN: whisper, YCAL_WHISPER_MODEL: model, YCAL_CLAUDE_BIN: claude, ...env } });
    const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };
    return { dir, code: r.status, err: r.stderr, transcript: read(`${base}.transcript.txt`), summary: read(`${base}.summary.md`), json: read(`${base}.note.json`), prompt: read(`${dir}/prompt.txt`), files: fs.readdirSync(dir).sort() };
  };
  const pick = ({ code, transcript, summary, json, prompt, files }) => ({ code, transcript, summary, json, prompt, files });
  const plain = notes(POST);
  check('control: the pipeline ran', plain.code === 0 && /Me: morning everyone/.test(plain.transcript) && /started/.test(plain.summary), plain.err);
  same('nothing lost: transcript, note, prompt and files are those of 0.8.79, byte for byte', pick(plain), pick(notes(POST_BEFORE)));

  const marksFile = path.join(T, 'marks.txt');
  fs.writeFileSync(marksFile, '5\t[gap 11:04–11:05] system audio missing, mic only\n28\t[gap 11:19–12:30] system audio missing, mic only\n');
  const m = notes(POST, { YCAL_SYSTEM_AUDIO_GAPS: marksFile });
  const lines = plain.transcript.trimEnd().split('\n');
  same('marks sit where the audio went missing, every spoken line as it was', m.transcript.trimEnd().split('\n'),
    [lines[0], '[gap 11:04–11:05] system audio missing, mic only', ...lines.slice(1), '[gap 11:19–12:30] system audio missing, mic only']);
  const NOTICE = '> ⚠ System audio missing 11:04–11:05, 11:19–12:30 — only the microphone was recorded then, so this note may be incomplete.\n\n';
  same('the note says so in its first line, the rest as it was', m.summary, NOTICE + plain.summary);
  const M = await load('src/shared/noteMarkdown.ts');
  same('Notes shows that line above the summary, unfolded', M.arrangeNote(M.splitSections(m.summary)).open.map((x) => x.body.split('\n')[0]).slice(0, 1), [NOTICE.trim()]);
  check('the model is told not to read it as silence', /Do not read it as silence/.test(m.prompt) && !/Do not read it as silence/.test(plain.prompt));
  const again = notes(POST, { YCAL_SUMMARY_ONLY: '1' }, m.dir);
  same('Re-summarize: said again, once; the transcript untouched', [again.summary, again.transcript], [m.summary, m.transcript]);

  fs.writeFileSync(marksFile, '5\t[gap 11:04–11:05] microphone missing, system audio only\n28\t[gap 11:19–12:30] system audio missing, mic only\n');
  const both = notes(POST, { YCAL_SYSTEM_AUDIO_GAPS: marksFile });
  const MIC_NOTICE = '> ⚠ Your microphone was missing 11:04–11:05 — what you said then was not recorded, so this note may be incomplete.\n\n';
  same('both kinds: each has its line above the note', both.summary, NOTICE.replace('11:04–11:05, ', '') + MIC_NOTICE + plain.summary);
  check('…and its words in the prompt', /The user may have spoken and is NOT in the transcript/.test(both.prompt) && /Do not read it as silence/.test(both.prompt) && !/The user may have spoken/.test(m.prompt));
  same('…which the parser takes for no point of the note', G.AUDIO_NOTICES.map((x) => both.summary.split('\n').some((l) => l.startsWith(x))), [true, true]);

  const rules = path.join(T, 'rules.jsonl');
  fs.writeFileSync(rules, '{"from":"mic","to":"MIC"}\n{"from":"microphone","to":"MICROPHONE"}\n{"from":"started","to":"begun"}\n{"from":"morning","to":"evening"}\n');
  const words = notes(POST, { YCAL_SUMMARY_ONLY: '1', YCAL_TRANSCRIPT_FILTER: rules }, m.dir);
  const micWords = notes(POST, { YCAL_SUMMARY_ONLY: '1', YCAL_TRANSCRIPT_FILTER: rules }, both.dir);
  check('a dictionary word leaves the microphone marks alone as well', micWords.transcript.includes('] microphone missing, system audio only') && micWords.summary.includes(MIC_NOTICE), micWords.transcript);
  same('a dictionary word leaves the marks alone, and the note keeps its line', [words.summary, words.transcript], [m.summary, m.transcript.replace('morning', 'evening')]);

  // ── 4. the real recorder ───────────────────────────────────────────────
  const { SCENARIOS } = await import('./recorder.mjs');
  await Promise.all(Object.entries(SCENARIOS).map(([sc, { expect }]) => new Promise((resolve) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), `ycal-sa-${sc}-`));
    const p = spawn(process.execPath, [SELF, sc], { cwd: home, stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, HOME: home, CFFIXED_USER_HOME: home, TZ: 'UTC', YCAL_RECORDING_DIR: path.join(home, 'Recordings') } });
    let err = ''; p.stderr.on('data', (d) => { err += d; });
    const t = setTimeout(() => p.kill('SIGKILL'), 60_000);
    p.on('exit', (code) => {
      clearTimeout(t);
      let r = null; try { r = JSON.parse(fs.readFileSync(path.join(home, 'result.json'), 'utf8')); } catch { /* below */ }
      try { process.kill(+fs.readFileSync(path.join(home, 'capture.pid'), 'utf8')); } catch { /* ended */ }
      if (!r) check(`recorder ${sc}: ran`, false, `exit ${code}: ${err.slice(-1500)}`);
      else for (const [name, got, want] of expect(r)) same(`recorder: ${name}`, got, want);
      fs.rmSync(home, { recursive: true, force: true });
      resolve();
    });
  })));
}
