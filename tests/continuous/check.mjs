// Continuous recording of an auto-detected Meet — framework-free, like
// tests/presence and tests/back-to-back.
//
//   npm run test:continuous
//
// The case that earns this file: one off-calendar Meet of ~2 h came out as
// three recordings — a brief loss of the Meet signal stopped it at once, and
// the synthetic event's "end" (start + 1 h) stopped it again because the
// overrun extension only ran for recordings with a room code. Each part of
// the fix has a section:
//   A  never stopped by a schedule while the Meet is there (4 h cap kept)
//   B  stopped by sustained silence on BOTH channels, silent tail trimmed —
//      measured on real ffmpeg output (needs ffmpeg + ffprobe on PATH)
//   C  a lost signal waits out a grace before it stops anything
//   D  segments of one Meet merged into one transcript; refused when a note
//      was edited by hand
// Rules are pure (@shared/continuousRecording) or Electron-free
// (src/main/recordingMerge.ts); esbuild only supplies the `@shared` alias.
// Source tripwires check that meetRecorder calls them where it decides.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

async function load(entry) {
  const built = await esbuild.build({
    entryPoints: [path.join(ROOT, entry)],
    bundle: true, format: 'esm', platform: 'node', write: false,
    alias: { '@shared': path.join(ROOT, 'src/shared') },
  });
  return import('data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].text).toString('base64'));
}

const C = await load('src/shared/continuousRecording.ts');
const M = await load('src/main/recordingMerge.ts');
const SRC = fs.readFileSync(path.join(ROOT, 'src/main/meetRecorder.ts'), 'utf8');

let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`ok       ${name}`); }
  else { fail++; console.error(`FAIL     ${name}${detail ? `\n  ${detail}` : ''}`); }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const MIN = 60_000;
const EXTEND = 15 * MIN;               // OVERRUN_EXTEND_MS
const MAX = 4 * 60 * MIN;              // ACTIVE_MEET_MAX_SECS * 1000

// ── A. scheduled end ────────────────────────────────────────────────────
{
  const p = (o) => C.overrunPath({ trigger: 'activeMeet', room: undefined, meetCode: undefined, micInCall: null, ...o });
  check('A: off-calendar Meet, no code, no mic probe → follows the signal', p({}) === 'signal');
  check('A: off-calendar Meet, no code, mic probe answering → follows the mic (was: stop)', p({ micInCall: true }) === 'mic');
  check('A: calendar Meet with code, no mic probe → tab probe', p({ meetCode: 'abc-defg-hij' }) === 'tab-probe');
  check('A: room session → room rules (unchanged)', p({ room: 'tab', meetCode: 'abc-defg-hij' }) === 'room');
  check('A: prompt-started session → stops at the event end (unchanged)', p({ room: 'prompt' }) === 'stop');
  check('A: a title that is a bare room code gives the synthetic event that code', C.bareMeetCode('tcb-hwaf-dzn') === 'tcb-hwaf-dzn' && C.bareMeetCode('Weekly sync') === null);
  check('A tripwire: synthesizeMeetEvent uses it', SRC.includes('const roomCode = code ?? bareMeetCode(title);'));
  check('A: calendar trigger → stops at the event end (unchanged)', p({ trigger: 'calendar', micInCall: true }) === 'stop');

  // Simulate tick() every 30 s for 5 h on an off-calendar Meet whose signal
  // stays present: endsAt starts at start + 1 h (synthesizeMeetEvent).
  const start = Date.parse('2026-12-18T01:58:00Z');
  let endsAt = start + 60 * MIN;
  let stoppedAt = null;
  for (let now = start; now <= start + 5 * 60 * MIN; now += 30_000) {
    if (now < endsAt) continue;
    const v = C.judgePresenceOverrun({ present: true, startedAt: start, endsAt, extendMs: EXTEND, maxMs: MAX });
    if (v === 'extend') endsAt += EXTEND; else { stoppedAt = now; break; }
  }
  check('A: signal present → not stopped at start + 1 h', stoppedAt === null || stoppedAt - start > 60 * MIN);
  check('A: signal present → still recording at 3 h 30', stoppedAt !== null && stoppedAt - start >= 3.5 * 60 * MIN,
    `stopped after ${stoppedAt && (stoppedAt - start) / MIN} min`);
  check('A: the 4 h total cap still ends it', stoppedAt !== null && stoppedAt - start <= MAX, `stopped after ${(stoppedAt - start) / MIN} min`);
  check('A: signal gone at the scheduled end → stop',
    C.judgePresenceOverrun({ present: false, startedAt: start, endsAt: start + 60 * MIN, extendMs: EXTEND, maxMs: MAX }) === 'stop');
  check('A: inconclusive tab probe at the scheduled end → stop (as before)',
    C.judgePresenceOverrun({ present: null, startedAt: start, endsAt: start + 60 * MIN, extendMs: EXTEND, maxMs: MAX }) === 'stop');

  // Tripwires: tick() asks overrunPath, the old "needs a room code" gate is
  // gone, the mic branch no longer needs s.meetCode, and a lost signal is
  // left to the signal handler (grace) instead of the schedule.
  const tick = SRC.slice(SRC.indexOf('async function tick()'), SRC.indexOf("void stopRecording(id, 'tick-endsAt-reached');"));
  check('A tripwire: tick() decides through overrunPath', /overrunPath\(\{/.test(tick));
  check('A tripwire: no `s.meetCode && s.room !== \'prompt\'` gate left', !tick.includes("s.meetCode && s.room !== 'prompt'"));
  check('A tripwire: presence overrun capped by ACTIVE_MEET_MAX_SECS', /judgePresenceOverrun\(\{[\s\S]*?ACTIVE_MEET_MAX_SECS/.test(tick));
  check('A tripwire: lost signal deferred to the grace handler', /signalLostSince\.has\(id\) \|\| !getMeetSignal\(\)\.inMeet\)\) \{\s*continue;/.test(tick));
  check('A tripwire: 4 h ffmpeg cap unchanged', /const ACTIVE_MEET_MAX_SECS = 4 \* 60 \* 60;/.test(SRC));
}

// ── B. silence ──────────────────────────────────────────────────────────
{
  const run = (seq, limit = 10, thr = -45) => {
    let silentMin = 0;
    for (let i = 0; i < seq.length; i++) {
      const v = C.judgeSilenceMinute({ micDb: seq[i][0], sysDb: seq[i][1], thresholdDb: thr, silentMin, limitMin: limit });
      silentMin = v.silentMin;
      if (v.stop) return i + 1;
    }
    return null;
  };
  const quiet = [-60, -70];
  check('B: 10 quiet minutes on both channels → stop at minute 10', run(Array(12).fill(quiet)) === 10);
  check('B: mic quiet but system audio loud → never stops', run(Array(30).fill([-60, -30])) === null);
  check('B: system quiet but mic loud → never stops', run(Array(30).fill([-30, -80])) === null);
  check('B: a loud minute resets the run', run([...Array(9).fill(quiet), [-20, -70], ...Array(9).fill(quiet)]) === null);
  check('B: unmeasurable minutes neither count nor reset', run([...Array(5).fill(quiet), [null, null], ...Array(5).fill(quiet)]) === 10 + 1);
  check('B: one channel unmeasurable → judged on the other', run(Array(10).fill([null, -70])) === 10);
  check('B: N is a setting', run(Array(12).fill(quiet), 3) === 3);
  check('B: threshold is a setting (-55 dB: -50 is not silent)', run(Array(12).fill([-50, -50]), 10, -55) === null);
  check('B: defaults are N=10, -45 dB, grace 2, merge gap 20',
    eq(C.CONTINUOUS_DEFAULTS, { silenceMinutes: 10, silenceDb: -45, graceMinutes: 2, mergeGapMinutes: 20 }));
  check('B: out-of-range synced values fall back to defaults',
    eq(C.resolveContinuous({ silenceMinutes: 0, silenceDb: 5, graceMinutes: 3, mergeGapMinutes: 'x' }),
      { silenceMinutes: 10, silenceDb: -45, graceMinutes: 3, mergeGapMinutes: 20 }));
  check('B: parse — lower volumedetect instance is the mic',
    eq(C.parseChannelLevels('[Parsed_volumedetect_4 @ 0x1] mean_volume: -65.7 dB\n[Parsed_volumedetect_2 @ 0x2] mean_volume: -31.5 dB'), { micDb: -31.5, sysDb: -65.7 }));
  check('B: parse — nothing → nulls', eq(C.parseChannelLevels('garbage'), { micDb: null, sysDb: null }));
  check('B: tail cut keeps 30 s of the silent run', C.silentTailCut(13 * 60, 10) === 3 * 60 + 30);
  check('B: tail cut — all silence keeps 30 s; less than the run → whole file', C.silentTailCut(10 * 60, 10) === 30 && C.silentTailCut(5 * 60, 10) === null && C.silentTailCut(600, 0) === null);

  // Tripwires: same measurement as silenceGateDb (volumedetect per pan'd
  // channel), from the end of the growing file, once a minute, auto only.
  check('B tripwire: per-channel volumedetect from the last 60 s',
    SRC.includes("'-sseof', '-60'") && SRC.includes('[0:a:0]asplit[x][y];[x]pan=mono|c0=c0,volumedetect[l];[y]pan=mono|c0=c1,volumedetect[r]'));
  check('B tripwire: levels logged every minute with both channels', /rlog\(`levels\(\$\{eventId\}\) micDb=\$\{fmt\(micDb\)\} sysDb=\$\{fmt\(sysDb\)\} silentMin=/.test(SRC));
  check('B tripwire: silence stop only under the activeMeet trigger', /if \(verdict\.stop && getUiSettings\(\)\.recordingTrigger === 'activeMeet'\)/.test(SRC));
  check('B tripwire: manual recordings are not silence-stopped', /if \(!status\.manual\) void checkSilence\(/.test(SRC));
  check('B tripwire: silence-timeout trims before the silence gates',
    SRC.indexOf("reason === 'silence-timeout' && silentMin") > 0 && SRC.indexOf("reason === 'silence-timeout' && silentMin") < SRC.indexOf('silenceGate(${eventId})'));
  check('B2 tripwire: silence-timeout latches', /LATCHING_STOP_REASONS = new Set\(\[[^\]]*'silence-timeout'/.test(SRC));

  // Real audio: stereo fragmented m4a exactly as record-meet.sh writes it —
  // 3 min of speech-level tone on both channels, then 11 min near-silence
  // (-75 dB noise on the mic, digital silence on the system channel). The
  // recorder measures the growing file once a minute; here each minute's
  // file is the first k minutes, cut by stream copy (a growing fMP4 is a
  // prefix of fragments, which is what -sseof reads).
  const have = (b) => spawnSync(b, ['-version'], { stdio: 'ignore' }).status === 0;
  if (!have('ffmpeg') || !have('ffprobe')) {
    check('B audio: ffmpeg + ffprobe on PATH', false, 'install ffmpeg to run the audio half');
  } else {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-continuous-'));
    const full = path.join(dir, 'full.m4a');
    const FRAG = ['-movflags', '+frag_keyframe+empty_moov+default_base_moof', '-frag_duration', '4000000'];
    const gen = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'sine=f=300:d=180,volume=0.25',
      '-f', 'lavfi', '-i', 'sine=f=500:d=180,volume=0.25',
      '-f', 'lavfi', '-i', 'anoisesrc=d=660:a=0.0002',
      '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono:d=660',
      '-filter_complex', '[0][2]concat=n=2:v=0:a=1[l];[1][3]concat=n=2:v=0:a=1[r];[l][r]join=inputs=2:channel_layout=stereo[a]',
      '-map', '[a]', '-ar', '48000', '-ac', '2', '-c:a', 'aac', '-b:a', '192k', ...FRAG, full], { encoding: 'utf8' });
    check('B audio: fake stereo recording generated', gen.status === 0, gen.stderr);
    const levels = (file) => {
      const r = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-sseof', '-60', '-i', file,
        '-filter_complex', '[0:a:0]asplit[x][y];[x]pan=mono|c0=c0,volumedetect[l];[y]pan=mono|c0=c1,volumedetect[r]',
        '-map', '[l]', '-f', 'null', '-', '-map', '[r]', '-f', 'null', '-'], { encoding: 'utf8' });
      return C.parseChannelLevels(r.stderr);
    };
    let silentMin = 0;
    let stopAt = null;
    const log = [];
    for (let k = 1; k <= 14 && stopAt === null; k++) {
      const part = path.join(dir, `part${k}.m4a`);
      spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', full, '-t', String(k * 60), '-c', 'copy', ...FRAG, part]);
      const { micDb, sysDb } = levels(part);
      const v = C.judgeSilenceMinute({ micDb, sysDb, thresholdDb: -45, silentMin, limitMin: 10 });
      silentMin = v.silentMin;
      log.push(`m${k}:${micDb}/${sysDb}/${silentMin}`);
      if (v.stop) stopAt = k;
    }
    console.log(`         levels per minute (mic/sys/silentMin): ${log.join(' ')}`);
    check('B audio: tone minutes measured as not silent on both channels', /^m1:-\d+\.\d\/-\d+\.\d\/0 m2:.*\/0 m3:.*\/0/.test(log.join(' ')) && !log[0].includes('null'));
    check('B audio: stop after 10 silent minutes (minute 13)', stopAt === 13, `stopAt=${stopAt}`);
    // Trim exactly as trimSilentTail does: ffprobe duration → silentTailCut → stream copy.
    const rec = path.join(dir, `part${stopAt}.m4a`);
    const dur = (f) => parseFloat(spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', f], { encoding: 'utf8' }).stdout);
    const before = dur(rec);
    const cut = C.silentTailCut(before, silentMin);
    const trimmed = path.join(dir, 'trimmed.m4a');
    const t = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', rec, '-t', String(cut), '-map', '0:a:0', '-c', 'copy', trimmed], { encoding: 'utf8' });
    const after = dur(trimmed);
    check('B audio: tail trimmed to the speech + 30 s', t.status === 0 && Math.abs(after - 210) < 2, `before=${before} cut=${cut} after=${after}`);
    const head = levels(trimmed);
    const whole = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', trimmed, '-af', 'pan=mono|c0=c0,volumedetect', '-f', 'null', '-'], { encoding: 'utf8' });
    const mean = parseFloat((whole.stderr.match(/mean_volume:\s*(-?[\d.]+)/) || [])[1]);
    check('B audio: trimmed file passes the -45 dB silence gate (louder channel)', mean > -45, `mic mean=${mean} lastMin=${JSON.stringify(head)}`);
    check('B tripwire: trimSilentTail uses the same cut + stream copy', /silentTailCut\(duration, silentMin\)/.test(SRC) && SRC.includes("'-t', String(cut), '-map', '0:a:0', '-c', 'copy'"));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ── C. grace ────────────────────────────────────────────────────────────
{
  const GRACE = 2 * MIN;
  // Signals as the recorder's inMeet=false handler sees them: the detector
  // re-signals every ~20 s while the Meet is gone (after its own 90 s
  // off-debounce), and inMeet=true when it is back.
  const simulate = (signals) => {
    let lostSince = null;
    const events = [];
    for (const [t, inMeet] of signals) {
      if (inMeet) { if (lostSince !== null) events.push(`recovered@${t}`); lostSince = null; continue; }
      const v = C.judgeSignalLoss({ lostSince, now: t * 1000, graceMs: GRACE });
      if (v === 'enter') { lostSince = t * 1000; events.push(`enter@${t}`); }
      if (v === 'stop') { events.push(`stop@${t}`); break; }
    }
    return events;
  };
  const ticks = (from, to, inMeet) => { const a = []; for (let t = from; t <= to; t += 20) a.push([t, inMeet]); return a; };
  const shortDrop = [...ticks(0, 600, true), ...ticks(620, 700, false), ...ticks(720, 1200, true)];
  check('C: drop shorter than the grace → no stop, same file continues', eq(simulate(shortDrop), ['enter@620', 'recovered@720']));
  const longDrop = [...ticks(0, 600, true), ...ticks(620, 900, false)];
  check('C: drop longer than the grace → stop just after it expires', eq(simulate(longDrop), ['enter@620', 'stop@760']));
  check('C: grace 0 → stop at once (old behaviour)', C.judgeSignalLoss({ lostSince: null, now: 0, graceMs: 0 }) === 'stop');
  check('C: exactly at the grace → still waiting', C.judgeSignalLoss({ lostSince: 0, now: GRACE, graceMs: GRACE }) === 'wait');

  // Tripwires: both signal-lost stops of a mic-following recording go
  // through the grace first; the mic-release stop does not (authoritative);
  // recovery is logged and clears it; enter/expire log the signal fields.
  const handler = SRC.slice(SRC.indexOf('    lastPresenceSkipReason = null;\n    // A Meet tab is open but no browser holds the mic'), SRC.indexOf('if (stoppedAny) lastActiveMeetStopAt = Date.now();'));
  const before = (call, stop) => {
    const i = handler.indexOf(stop);
    return i > 0 && handler.slice(Math.max(0, i - 400), i).includes(call);
  };
  check('C tripwire: no-calendar-window stop waits out the grace',
    before("holdForGrace(id, signal, 'inMeet-false-no-calendar-window'", "void stopRecording(id, 'inMeet-false-no-calendar-window')"));
  check('C tripwire: targeted-probe-gone stop waits out the grace',
    before("holdForGrace(id, signal, 'inMeet-false-targetedProbe-confirmed-gone'", "void stopRecording(id, 'inMeet-false-targetedProbe-confirmed-gone')"));
  check('C tripwire: grace only for mic-following sessions (room sessions keep their own debounce)',
    (handler.match(/s\.room === undefined && holdForGrace\(/g) || []).length === 2);
  check('C tripwire: recovery logged with the signal fields and cleared', /grace\(\$\{id\}\) recovered after[\s\S]{0,120}signalFields\(signal\)[\s\S]{0,40}signalLostSince\.clear\(\)/.test(SRC));
  check('C tripwire: enter / expire log inMeet, micInCall, source, title, code, tab probe',
    /inMeet=\$\{signal\.inMeet\} micInCall=[^`]*source=[^`]*title=[^`]*code=[^`]*tabProbe=/.test(SRC) && /grace\(\$\{id\}\) enter/.test(SRC) && /grace\(\$\{id\}\) expired/.test(SRC));
  check('C tripwire: existing stop reasons kept',
    ['inMeet-false-no-calendar-window', 'inMeet-false-targetedProbe-confirmed-gone', 'inMeet-false-mic-released', 'tick-endsAt-reached'].every((r) => SRC.includes(`'${r}'`)));
}

// ── D. merge ────────────────────────────────────────────────────────────
{
  const TZ = 480;   // UTC+8, explicit so the test does not depend on the machine
  const at = (hm) => Date.parse(`2026-12-18T${hm}:00+08:00`);
  const seg = (id, from, to, o = {}) => ({ eventId: id, title: 'tcb-hwaf-dzn', meetCode: null, startedAt: at(from), endedAt: at(to), ...o });
  const all = [
    seg('meet-a', '09:58', '10:47'),
    seg('meet-b', '10:50', '11:58'),
    seg('meet-c', '12:01', '12:20'),
    seg('meet-late', '13:30', '13:40'),                 // 70 min gap
    seg('other', '10:00', '10:30', { title: 'Standup' }),
    seg('yesterday', '09:00', '09:50', { startedAt: at('09:00') - 86_400_000, endedAt: at('09:50') - 86_400_000 }),
    seg('by-hand', '12:21', '12:30', { manual: true }),
  ];
  const ids = (g) => g.map((s) => s.eventId);
  check('D plan: chain by gaps ≤ 20 min, same title, same day', eq(ids(C.planMergeGroup('meet-b', all, 20 * MIN, TZ)), ['meet-a', 'meet-b', 'meet-c']));
  check('D plan: a 70-min gap is not joined', eq(ids(C.planMergeGroup('meet-late', all, 20 * MIN, TZ)), ['meet-late']));
  check('D plan: gap limit is a setting (2 min → nothing joins)', eq(ids(C.planMergeGroup('meet-b', all, 2 * MIN, TZ)), ['meet-b']));
  check('D plan: same room code beats a different title', eq(ids(C.planMergeGroup('x', [
    { eventId: 'x', title: 'Weekly', meetCode: 'abc-defg-hij', startedAt: at('09:00'), endedAt: at('09:30') },
    { eventId: 'y', title: 'abc-defg-hij', meetCode: 'abc-defg-hij', startedAt: at('09:35'), endedAt: at('10:00') },
    { eventId: 'z', title: 'Weekly', meetCode: 'zzz-zzzz-zzz', startedAt: at('09:31'), endedAt: at('09:34') },
  ], 20 * MIN, TZ)), ['x', 'y']));

  const merged = C.mergeTranscripts([
    { segment: all[1], text: '[00:05] Me: second part\n[01:02:03] Other: long in\n' },
    { segment: all[0], text: '[00:00] Me: hello\n[48:10] Other: bye for now\nwrapped line\n' },
    { segment: all[2], text: '[00:10] SPK1: third\n' },
  ], TZ);
  const want = [
    '[0:00:00] Me: hello',
    '[0:48:10] Other: bye for now',
    'wrapped line',
    '[gap 10:47–10:50]',
    '[0:52:05] Me: second part',
    '[1:54:03] Other: long in',
    '[gap 11:58–12:01]',
    '[2:03:10] SPK1: third',
  ].join('\n') + '\n';
  check('D transcript: offsets by segment start, gap markers between', merged === want, `\n${merged}`);
  check('D transcript: re-merging a merged transcript does not nest gap lines',
    !C.mergeTranscripts([{ segment: all[0], text: merged }], TZ).includes('[gap'));

  check('D edits: status / ticks / context are not edits', eq(C.overlayHasEdits({ status: 'reviewed', actionDone: { a: true }, reprocessContext: 'x', noteAt: 1, clocks: {} }), []));
  check('D edits: a renamed speaker or edited segment is', eq(C.overlayHasEdits({ speakerNames: { SPK1: 'Ann' }, segHtml: { s1: '<b>x</b>' } }), ['speakerNames', 'segHtml']));

  // Files on disk, through the real recordingMerge.ts.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-merge-'));
  const files = {};
  for (const [s, text] of [[all[0], '[00:00] Me: hello\n[48:10] Other: bye for now\n'], [all[1], '[00:05] Me: second part\n'], [all[2], '[00:10] SPK1: third\n']]) {
    const base = path.join(dir, `2026-12-18_${new Date(s.startedAt + TZ * MIN).toISOString().slice(11, 16).replace(':', '')}__tcb-hwaf-dzn__${s.eventId}`);
    fs.writeFileSync(`${base}.m4a`, 'not really audio');
    fs.writeFileSync(`${base}.transcript.txt`, text);
    M.writeSegmentInfo(`${base}.m4a`, { ...s, reason: 'x' });
    files[s.eventId] = base;
  }
  const snapshot = () => fs.readdirSync(dir).sort().map((n) => `${n}:${fs.readFileSync(path.join(dir, n), 'utf8').length}`).join('|');
  const before = snapshot();
  const dry = M.mergeSegmentsFor({ dir, targetId: 'meet-c', gapMinutes: 20, overlayNotes: {}, tzOffsetMin: TZ, dryRun: true });
  check('D dry-run: plans the three segments, writes nothing', dry.ok && eq(dry.segments.map((s) => s.eventId), ['meet-a', 'meet-b', 'meet-c']) && snapshot() === before);
  const text = M.formatMergePlan(dry, { tzOffsetMin: TZ });
  check('D dry-run: preview shows gaps + merged transcript', text.includes('gap      10:47–10:50 (3 min)') && text.includes('[gap 11:58–12:01]'), text);

  const edited = { 'meet-b': { speakerNames: { Other: 'Ann' } } };
  const refused = M.mergeSegmentsFor({ dir, targetId: 'meet-c', gapMinutes: 20, overlayNotes: edited, tzOffsetMin: TZ });
  check('D refusal: a hand-edited note anywhere in the run → nothing written',
    !refused.ok && /note edited by hand: meet-b \(speakerNames\)/.test(refused.refused) && snapshot() === before, refused.refused);
  const dryEdited = M.mergeSegmentsFor({ dir, eventIds: ['meet-a', 'meet-b', 'meet-c'], gapMinutes: 1e9, overlayNotes: edited, tzOffsetMin: TZ, dryRun: true });
  check('D dry-run on an edited segment: works, says it would be refused / needs --force',
    M.formatMergePlan(dryEdited, { tzOffsetMin: TZ }).includes('REFUSED: note edited by hand') && dryEdited.refused.includes('--force') && dryEdited.merged.includes('[gap'));

  const done = M.mergeSegmentsFor({ dir, targetId: 'meet-c', gapMinutes: 20, overlayNotes: {}, tzOffsetMin: TZ });
  const primaryT = fs.readFileSync(`${files['meet-a']}.transcript.txt`, 'utf8');
  check('D write: primary holds the merged transcript', done.written && primaryT.includes('[gap 10:47–10:50]') && primaryT.includes('[2:03:10] SPK1: third'));
  check('D write: primary keeps its own transcript', fs.readFileSync(`${files['meet-a']}.segment-transcript.txt`, 'utf8').startsWith('[00:00] Me: hello'));
  check('D write: merge.json + merged-into markers, audio untouched',
    fs.existsSync(`${files['meet-a']}.merge.json`) && fs.existsSync(`${files['meet-b']}.merged-into.json`) && fs.existsSync(`${files['meet-c']}.merged-into.json`)
    && ['meet-a', 'meet-b', 'meet-c'].every((id) => fs.readFileSync(`${files[id]}.m4a`, 'utf8') === 'not really audio'));
  const again = M.mergeSegmentsFor({ dir, targetId: 'meet-b', gapMinutes: 20, overlayNotes: {}, tzOffsetMin: TZ });
  check('D idempotent: the same run again is up to date (no extra summary)', again.upToDate && !again.written);
  const remerge = M.mergeSegmentsFor({ dir, eventIds: ['meet-a', 'meet-b', 'meet-c'], gapMinutes: 1e9, overlayNotes: {}, tzOffsetMin: TZ, force: true });
  check('D re-merge reads the originals, never the merged text',
    remerge.written && (fs.readFileSync(`${files['meet-a']}.transcript.txt`, 'utf8').match(/\[gap/g) || []).length === 2);
  fs.rmSync(dir, { recursive: true, force: true });

  check('D tripwire: auto-merge only after a fresh transcription', /if \(!summaryOnly && !explicit && !background\) autoMergeAfter\(eventId\);/.test(SRC));
  check('D tripwire: refusal logged as one line', /rlog\(`merge\(\$\{eventId\}\) not merged — \$\{plan\.refused\}/.test(SRC));
  check('D tripwire: notesStore skips gap markers',
    /if \(GAP_LINE_RE\.test\(line\)\) continue;/.test(fs.readFileSync(path.join(ROOT, 'src/main/notesStore.ts'), 'utf8')));
  check('D tripwire: every stop writes segment.json', /writeSegmentInfo\(audioFile, \{/.test(SRC));
}

// ── E. --into a calendar event, unmerge, title normalisation ────────────
{
  const TZ = 480;
  const at = (hm) => Date.parse(`2026-12-18T${hm}:00+08:00`);
  check('E: titles match across hyphen / space / case', C.sameMeet(
    { eventId: 'a', title: 'tcb-hwaf-dzn', meetCode: null, startedAt: 0, endedAt: 0 },
    { eventId: 'b', title: 'TCB hwaf  dzn', meetCode: null, startedAt: 0, endedAt: 0 }));
  check('E: different rooms still differ', !C.sameMeet(
    { eventId: 'a', title: 'tcb-hwaf-dzn', meetCode: null, startedAt: 0, endedAt: 0 },
    { eventId: 'b', title: 'tcb-hwaf-dzx', meetCode: null, startedAt: 0, endedAt: 0 }));
  check('E root cause: a room-code filename title keeps its hyphens', C.titleFromSafeName('tcb-hwaf-dzn') === 'tcb-hwaf-dzn');
  check('E: other filename titles still de-slug', C.titleFromSafeName('Weekly-sync') === 'Weekly sync');
  for (const f of ['src/main/meetRecorder.ts', 'src/main/summaryRetrySweep.ts']) {
    const body = fs.readFileSync(path.join(ROOT, f), 'utf8');
    check(`E tripwire: ${f} titleFromAudioFile prefers context.json, then titleFromSafeName`,
      /function titleFromAudioFile[\s\S]{0,700}\.context\.json[\s\S]{0,300}titleFromSafeName\(parts\.slice\(1, -1\)\.join\('__'\)\)/.test(body)
      && !body.includes("join('__').replace(/-/g, ' ')"));
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-into-'));
  const segs = [['meet-1', '09:58', '10:47', 'tcb-hwaf-dzn'], ['meet-2', '10:50', '11:58', 'tcb-hwaf-dzn'], ['meet-3', '12:01', '12:20', 'tcb hwaf dzn']];
  const base = {};
  for (const [id, from, to, title] of segs) {
    const b = path.join(dir, `2026-12-18_${from.replace(':', '')}__${title.replace(/ /g, '-')}__${id}`);
    fs.writeFileSync(`${b}.m4a`, `audio of ${id}`);
    fs.writeFileSync(`${b}.transcript.txt`, `[00:01] Me: in ${id}\n`);
    fs.writeFileSync(`${b}.context.json`, JSON.stringify({ title, startedAt: new Date(at(from)).toISOString() }));
    M.writeSegmentInfo(`${b}.m4a`, { eventId: id, title, meetCode: null, startedAt: at(from), endedAt: at(to), reason: 'x' });
    base[id] = b;
  }
  check('E plan: the space-titled third segment joins the run', eq(M.mergeSegmentsFor({ dir, targetId: 'meet-3', gapMinutes: 20, overlayNotes: {}, tzOffsetMin: TZ, dryRun: true }).segments.map((x) => x.eventId), ['meet-1', 'meet-2', 'meet-3']));
  const snap = () => fs.readdirSync(dir).sort().join('|');
  const s0 = snap();
  const ids = ['meet-1', 'meet-2', 'meet-3'];
  const dry = M.mergeSegmentsFor({ dir, eventIds: ids, gapMinutes: 1e9, overlayNotes: {}, tzOffsetMin: TZ, dryRun: true, into: { eventId: 'cal123', title: 'Design review' } });
  check('E --into dry-run: primary is the calendar event, nothing written', dry.ok && dry.primary.eventId === 'cal123' && snap() === s0);
  const editedInto = M.mergeSegmentsFor({ dir, eventIds: ids, gapMinutes: 1e9, overlayNotes: { cal123: { decisions: ['x'] } }, tzOffsetMin: TZ, into: { eventId: 'cal123' } });
  check('E --into: a hand-edited note on the calendar event refuses too', !editedInto.ok && snap() === s0);
  const done = M.mergeSegmentsFor({ dir, eventIds: ids, gapMinutes: 1e9, overlayNotes: {}, tzOffsetMin: TZ, into: { eventId: 'cal123', title: 'Design review' } });
  const rec = path.join(dir, '2026-12-18_0958__Design-review__cal123');
  check('E --into: record for the calendar event with the merged transcript',
    done.written && fs.readFileSync(`${rec}.transcript.txt`, 'utf8').includes('[gap 11:58–12:01]') && JSON.parse(fs.readFileSync(`${rec}.merge.json`, 'utf8')).into === true);
  check('E --into: audio is a link to the first segment, not a copy', fs.statSync(`${rec}.m4a`).ino === fs.statSync(`${base['meet-1']}.m4a`).ino);
  check('E --into: every segment hidden, files kept', eq([...M.hiddenMergedSegments(dir)].sort(), ids)
    && ids.every((id) => fs.existsSync(`${base[id]}.transcript.txt`) && fs.readFileSync(`${base[id]}.transcript.txt`, 'utf8') === `[00:01] Me: in ${id}\n`));
  check('E --into: hidden segments stay out of automatic plans', M.mergeSegmentsFor({ dir, targetId: 'meet-2', gapMinutes: 20, overlayNotes: {}, tzOffsetMin: TZ, dryRun: true }).segments.length === 0);
  check('E --into: refused when the calendar event already has its own recording', (() => {
    fs.writeFileSync(path.join(dir, '2026-12-18_0900__x__calOwn.m4a'), 'a');
    const r = M.mergeSegmentsFor({ dir, eventIds: ids, gapMinutes: 1e9, overlayNotes: {}, tzOffsetMin: TZ, into: { eventId: 'calOwn' } });
    fs.rmSync(path.join(dir, '2026-12-18_0900__x__calOwn.m4a'));
    return !r.ok && /already has its own local recording/.test(r.refused);
  })());
  const dryUn = M.unmergeSegments(dir, 'cal123', { dryRun: true });
  check('E unmerge dry-run: plan only', dryUn.ok && M.hiddenMergedSegments(dir).size === 3);
  const un = M.unmergeSegments(dir, 'cal123');
  check('E unmerge: segments shown again, --into record gone, segment audio intact',
    un.ok && M.hiddenMergedSegments(dir).size === 0 && !fs.existsSync(`${rec}.m4a`) && !fs.existsSync(`${rec}.transcript.txt`)
    && fs.readFileSync(`${base['meet-1']}.m4a`, 'utf8') === 'audio of meet-1' && snap() === s0, snap());
  const plain = M.mergeSegmentsFor({ dir, eventIds: ids, gapMinutes: 1e9, overlayNotes: {}, tzOffsetMin: TZ });
  const un2 = M.unmergeSegments(dir, 'meet-1');
  check('E unmerge of a plain merge: own transcript back, re-summarize requested',
    plain.written && un2.ok && un2.resummarize?.eventId === 'meet-1' && fs.readFileSync(`${base['meet-1']}.transcript.txt`, 'utf8') === '[00:01] Me: in meet-1\n' && snap() === s0, snap());
  fs.rmSync(dir, { recursive: true, force: true });
  check('E tripwire: Notes list hides merged-into segments (local + Drive rows)',
    (fs.readFileSync(path.join(ROOT, 'src/main/notesStore.ts'), 'utf8').match(/hidden(Merged)?\.has\((r|a)\.eventId\)\) continue;/g) || []).length === 2);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
