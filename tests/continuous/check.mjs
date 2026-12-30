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
const GC = await load('src/main/gapCutFiles.ts');
const B2B = await load('src/shared/backToBack.ts');
const P = await load('src/shared/activeMeetPresence.ts');
const SFB = await load('src/main/startFailureBook.ts');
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
  check('A: a title that is a bare room code gives the synthetic event that code', C.bareMeetCode('tcb-hwaf-dzn') === 'tcb-hwaf-dzn' && C.bareMeetCode('Weekly sync') === null);

  const start = Date.parse('2026-12-18T01:58:00Z');
  const J = (o) => C.judgeScheduledEnd({
    trigger: 'activeMeet', room: undefined, meetCode: undefined, micInCall: null, detectorInMeet: true, graceActive: false,
    startedAt: start, endsAt: start + 60 * MIN, extendMs: EXTEND, maxMs: MAX, ...o,
  });
  check('A: ad-hoc Meet at start + 1 h, signal present → extend', J({}) === 'extend');
  check('A: room session → room rules (unchanged)', J({ room: 'tab', meetCode: 'abc-defg-hij' }) === 'room');
  check('A: prompt-started session → stop at the event end (unchanged)', J({ room: 'prompt' }) === 'stop');
  check('A: calendar trigger → stop at the event end (unchanged)', J({ trigger: 'calendar', micInCall: true }) === 'stop');
  check('A: signal lost → defer to the signal handler (grace), never a schedule stop', J({ detectorInMeet: false }) === 'defer' && J({ graceActive: true }) === 'defer');
  check('A: mic probe answering → the mic branch', J({ micInCall: true }) === 'mic');
  check('A: code known, no mic probe → probe the tab', J({ meetCode: 'abc-defg-hij' }) === 'probe');

  // Simulate tick() every 30 s for 5 h, signal present, tab probe timing out
  // (null) every time — the 2026-12-20 kind of loss.
  for (const [label, probe] of [['no code (signal)', undefined], ['tab probe always null', null]]) {
    let endsAt = start + 60 * MIN;
    let stoppedAt = null;
    for (let now = start; now <= start + 5 * 60 * MIN; now += 30_000) {
      if (now < endsAt) continue;
      const d = J({ endsAt, meetCode: probe === null ? 'abc-defg-hij' : undefined });
      const v = d === 'probe'
        ? C.judgePresenceOverrun({ present: probe, detectorInMeet: true, startedAt: start, endsAt, extendMs: EXTEND, maxMs: MAX })
        : d;
      if (v === 'extend') endsAt += EXTEND; else { stoppedAt = now; break; }
    }
    check(`A: ${label} → still recording at 3 h 30, ended by the 4 h cap`,
      stoppedAt !== null && stoppedAt - start >= 3.5 * 60 * MIN && stoppedAt - start <= MAX, `stopped after ${stoppedAt && (stoppedAt - start) / MIN} min`);
  }
  const P = (present, detectorInMeet) => C.judgePresenceOverrun({ present, detectorInMeet, startedAt: start, endsAt: start + 60 * MIN, extendMs: EXTEND, maxMs: MAX });
  check('A: tab probe null while the detector sees the Meet → extend (unknown is not gone)', P(null, true) === 'extend');
  check('A: tab probe null and the detector lost it → stop', P(null, false) === 'stop');
  check('A: tab confirmed gone → stop', P(false, true) === 'stop');

  const tick = SRC.slice(SRC.indexOf('async function tick()'), SRC.indexOf("void stopRecording(id, 'tick-endsAt-reached');"));
  check('A tripwire: tick() decides through judgeScheduledEnd with the grace and detector state', /judgeScheduledEnd\(\{[\s\S]*?detectorInMeet: getMeetSignal\(\)\.inMeet, graceActive: signalLostSince\.has\(id\)/.test(tick) && /if \(decision === 'defer'\) continue;/.test(tick));
  check('A tripwire: tab-probe branch passes the detector state to judgePresenceOverrun', /judgePresenceOverrun\(\{\s*present, detectorInMeet: getMeetSignal\(\)\.inMeet/.test(tick));
  check('A tripwire: synthesizeMeetEvent takes a bare-code title as its code', SRC.includes('const roomCode = confirmed ?? bareMeetCode(title);'));
  check('A tripwire: 4 h ffmpeg cap unchanged', /const ACTIVE_MEET_MAX_SECS = 4 \* 60 \* 60;/.test(SRC));
}

// ── B. silence ──────────────────────────────────────────────────────────
{
  const D = C.CONTINUOUS_DEFAULTS;
  check('B: defaults — silence stop 60 min, gap cut 10 min, -45 dB, grace 2, merge gap 20',
    eq(D, { silenceMinutes: 60, gapCutMinutes: 10, silenceDb: -45, graceMinutes: 2, mergeGapMinutes: 20 }));
  check('B: out-of-range synced values fall back to defaults',
    eq(C.resolveContinuous({ silenceMinutes: 0, silenceDb: 5, graceMinutes: 3, mergeGapMinutes: 'x' }), { ...D, graceMinutes: 3 }));

  const NOW = Date.parse('2026-12-18T04:00:00Z');
  const facts = (o) => ({ manual: false, room: undefined, adHoc: false, scheduledEnd: NOW - 30 * MIN, ...o });
  // Drive nextSilence minute by minute, as checkSilence does.
  const run = (f, seq, settings = D) => {
    let silentMin = 0;
    for (let i = 0; i < seq.length; i++) {
      const v = C.nextSilence({ facts: f, micDb: seq[i][0], sysDb: seq[i][1], silentMin, settings, now: NOW });
      silentMin = v.silentMin;
      if (v.stop) return i + 1;
    }
    return null;
  };
  const quiet = [-60, -70];
  const Q = (n) => Array(n).fill(quiet);
  check('B: ad-hoc Meet, 60 quiet minutes → stop at minute 60', run(facts({ adHoc: true, scheduledEnd: null }), Q(70)) === 60);
  check('B: 59 quiet minutes → no stop', run(facts({ adHoc: true }), Q(59)) === null);
  check('B: calendar meeting AFTER its scheduled end → stops', run(facts({}), Q(70)) === 60);
  check('B: calendar meeting INSIDE its scheduled window → never stopped', run(facts({ scheduledEnd: NOW + 30 * MIN }), Q(120)) === null);
  check('B: calendar meeting with unknown end → never stopped', run(facts({ scheduledEnd: null }), Q(120)) === null);
  check('B: manual recording → never measured, never stopped', run(facts({ manual: true, adHoc: true }), Q(120)) === null
    && C.nextSilence({ facts: facts({ manual: true }), micDb: -90, sysDb: -90, silentMin: 500, settings: D, now: NOW }).measure === false
    && C.measuresLevels(facts({ manual: true })) === false);
  check('B: silenceStopEligible itself refuses a manual recording (also an ad-hoc one past its end)',
    C.silenceStopEligible(facts({ manual: true, adHoc: true }), NOW) === false && C.silenceStopEligible(facts({ manual: true }), NOW) === false);
  check('B: room session → never stopped', run(facts({ room: 'tab', adHoc: true }), Q(120)) === null);
  check('B: prompt-started session → never stopped', run(facts({ room: 'prompt' }), Q(120)) === null);
  check('B: mic quiet but system audio loud → never stops', run(facts({ adHoc: true }), Array(90).fill([-60, -30])) === null);
  check('B: system quiet but mic loud → never stops', run(facts({ adHoc: true }), Array(90).fill([-30, -80])) === null);
  check('B: a loud minute resets the run', run(facts({ adHoc: true }), [...Q(59), [-20, -70], ...Q(59)]) === null);
  check('B: unmeasurable minutes neither count nor reset', run(facts({ adHoc: true }), [...Q(30), [null, null], ...Q(30)]) === 61);
  check('B: N is a setting', run(facts({ adHoc: true }), Q(12), { ...D, silenceMinutes: 3 }) === 3);
  check('B: sessionFacts — synthetic id without account is ad hoc; calendar event is not',
    C.sessionFacts({ eventId: 'meet-2026', accountId: undefined }, null).adHoc === true
    && C.sessionFacts({ eventId: 'abc123', accountId: 'acct' }, 5).adHoc === false
    && C.sessionFacts({ eventId: 'abc123', manual: true }, 5).manual === true);
  check('B: silence gates skipped only after ≥2 minutes heard', C.skipSilenceGates(2) && !C.skipSilenceGates(1));
  check('B: parse — lower volumedetect instance is the mic',
    eq(C.parseChannelLevels('[Parsed_volumedetect_4 @ 0x1] mean_volume: -65.7 dB\n[Parsed_volumedetect_2 @ 0x2] mean_volume: -31.5 dB'), { micDb: -31.5, sysDb: -65.7 }));

  // Gap cut (B'): pure parts.
  const sil = C.parseSilences('[silencedetect @ 0x1] silence_start: 180.2\n[silencedetect @ 0x1] silence_end: 900.5 | silence_duration: 720.3\n[silencedetect @ 0x1] silence_start: 1500', 2400);
  check("B': silencedetect parsed, open silence closed at the end", eq(sil, [{ start: 180.2, end: 900.5 }, { start: 1500, end: 2400 }]));
  check("B': only stretches ≥ the setting are cut, padded 2 s", eq(C.planCuts([{ start: 0, end: 500 }, { start: 1000, end: 1700 }], 600), [{ start: 1002, end: 1698 }]));
  check("B': 0 turns the cut off", eq(C.planCuts([{ start: 0, end: 5000 }], 0), []));
  const t0 = Date.parse('2026-12-18T10:00:00+08:00');
  const remapped = C.remapCutTranscript('[00:10] Me: before\n[03:05] Other: after\n', [{ start: 120, end: 1320 }], t0, 480);
  check("B': transcript put back on the original timeline with a gap line",
    remapped === '[0:00:10] Me: before\n[gap 10:02–10:22]\n[0:23:05] Other: after\n', remapped);

  check('B tripwire: checkSilence decides through nextSilence with the session facts',
    /const facts = sessionFacts\(status, roomSessions\.get\(eventId\)\?\.eventEndsAt\);\s*const verdict = nextSilence\(\{ facts,/.test(SRC) && /if \(verdict\.stop\) \{[\s\S]{0,200}stopRecording\(eventId, 'silence-timeout'\)/.test(SRC));
  check('B tripwire: the monitor measures only what measuresLevels allows', /if \(measuresLevels\(sessionFacts\(status, null\)\)\) void checkSilence\(/.test(SRC));
  check('B tripwire: levels logged every minute with both channels', /rlog\(`levels\(\$\{eventId\}\) micDb=\$\{fmt\(micDb\)\} sysDb=\$\{fmt\(sysDb\)\} silentMin=/.test(SRC));
  check('B tripwire: the recording file is never rewritten (no trim, no rename onto it)', !/renameSync\([^)]*audioFile\)/.test(SRC) && !SRC.includes('trimSilentTail'));
  check('B tripwire: no spawnSync in the new code paths', !/function (prepareTranscribeCopy|checkSilence|measureTailLevels|runFfmpeg)[\s\S]{0,3000}?spawnSync/.test(SRC.replace(/function channelMeanDb[\s\S]*?\n}\n/, '')));
  check("B' tripwire: post-meet.sh decodes YCAL_TRANSCRIBE_AUDIO, outputs still named after the recording", (() => {
    const sh = fs.readFileSync(path.join(ROOT, 'tools/recording/post-meet.sh'), 'utf8');
    return sh.includes('transcribe_audio="${YCAL_TRANSCRIBE_AUDIO:-$audio}"') && (sh.match(/-i "\$transcribe_audio"/g) || []).length === 2 && sh.includes('base="${audio%.*}"');
  })());
  check('B2 tripwire: silence-timeout latches', /LATCHING_STOP_REASONS = new Set\(\[[^\]]*'silence-timeout'/.test(SRC));

  // Real audio, as record-meet.sh writes it: 3 min tone on both channels,
  // 12 min near-silence, 2 min tone. Levels per minute through nextSilence
  // (with a 10-min limit so the test stays short), then the gap cut built
  // with the same ffmpeg filters prepareTranscribeCopy uses.
  const have = (b) => spawnSync(b, ['-version'], { stdio: 'ignore' }).status === 0;
  if (!have('ffmpeg') || !have('ffprobe')) {
    check('B audio: ffmpeg + ffprobe on PATH', false, 'install ffmpeg to run the audio half');
  } else {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-continuous-'));
    const full = path.join(dir, 'full.m4a');
    const FRAG = ['-movflags', '+frag_keyframe+empty_moov+default_base_moof', '-frag_duration', '4000000'];
    const gen = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'sine=f=300:d=180,volume=0.25', '-f', 'lavfi', '-i', 'anoisesrc=d=720:a=0.0002', '-f', 'lavfi', '-i', 'sine=f=300:d=120,volume=0.25',
      '-f', 'lavfi', '-i', 'sine=f=500:d=180,volume=0.25', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono:d=720', '-f', 'lavfi', '-i', 'sine=f=500:d=120,volume=0.25',
      '-filter_complex', '[0][1][2]concat=n=3:v=0:a=1[l];[3][4][5]concat=n=3:v=0:a=1[r];[l][r]join=inputs=2:channel_layout=stereo[a]',
      '-map', '[a]', '-ar', '48000', '-ac', '2', '-c:a', 'aac', '-b:a', '192k', ...FRAG, full], { encoding: 'utf8' });
    check('B audio: fake stereo recording generated', gen.status === 0, gen.stderr);
    const levels = (file) => C.parseChannelLevels(spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-sseof', '-60', '-i', file,
      '-filter_complex', '[0:a:0]asplit[x][y];[x]pan=mono|c0=c0,volumedetect[l];[y]pan=mono|c0=c1,volumedetect[r]',
      '-map', '[l]', '-f', 'null', '-', '-map', '[r]', '-f', 'null', '-'], { encoding: 'utf8' }).stderr);
    check('B tripwire: the monitor uses exactly this measurement',
      SRC.includes("'-sseof', '-60'") && SRC.includes('[0:a:0]asplit[x][y];[x]pan=mono|c0=c0,volumedetect[l];[y]pan=mono|c0=c1,volumedetect[r]'));
    let silentMin = 0; let stopAt = null; const log = [];
    for (let k = 1; k <= 15 && stopAt === null; k++) {
      const part = path.join(dir, `part${k}.m4a`);
      spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', full, '-t', String(k * 60), '-c', 'copy', ...FRAG, part]);
      const { micDb, sysDb } = levels(part);
      const v = C.nextSilence({ facts: facts({ adHoc: true }), micDb, sysDb, silentMin, settings: { ...D, silenceMinutes: 10 }, now: NOW });
      silentMin = v.silentMin; log.push(`m${k}:${micDb}/${sysDb}/${silentMin}`);
      if (v.stop) stopAt = k;
    }
    console.log(`         levels per minute (mic/sys/silentMin): ${log.join(' ')}`);
    check('B audio: tone minutes not silent; stop after 10 silent minutes (minute 13)', stopAt === 13 && /^m1:-\d+\.\d\/-\d+\.\d\/0/.test(log[0]), `stopAt=${stopAt}`);
    // Gap cut on the whole file (prepareTranscribeCopy's filters).
    const dur = (f) => parseFloat(spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', f], { encoding: 'utf8' }).stdout);
    const before = dur(full);
    const det = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', full, '-map', '0:a:0', '-af', `silencedetect=n=${D.silenceDb}dB:d=${D.gapCutMinutes * 60}`, '-f', 'null', '-'], { encoding: 'utf8' });
    const cuts = C.planCuts(C.parseSilences(det.stderr, before), D.gapCutMinutes * 60);
    check("B' audio: one ≥10-min silent stretch found (~180–900 s)", cuts.length === 1 && Math.abs(cuts[0].start - 182) < 3 && Math.abs(cuts[0].end - 898) < 3, JSON.stringify(cuts));
    const copy = path.join(dir, 'copy.m4a');
    const origBytes = fs.readFileSync(full);
    const c = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', full, '-map', '0:a:0',
      '-af', `aselect='${C.cutSelectExpr(cuts)}',asetpts=N/SR/TB`, '-c:a', 'aac', '-b:a', '192k', copy], { encoding: 'utf8' });
    check("B' audio: transcription copy is ~5 min, the recording untouched",
      c.status === 0 && Math.abs(dur(copy) - (before - (cuts[0].end - cuts[0].start))) < 2 && fs.readFileSync(full).equals(origBytes), `copy=${dur(copy)} before=${before} ${c.stderr}`);
    check("B' tripwire: prepareTranscribeCopy uses the same filters, into STATE_DIR",
      SRC.includes('`silencedetect=n=${cfg.silenceDb}dB:d=${cfg.gapCutMinutes * 60}`') && SRC.includes("`aselect='${cutSelectExpr(cuts)}',asetpts=N/SR/TB`") && SRC.includes("path.join(STATE_DIR, `${eventId.replace("));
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
    return i > 0 && handler.slice(Math.max(0, i - 600), i).includes(call);
  };
  check('C tripwire: no-calendar-window stop waits out the grace',
    before("holdForGrace(s, signal, 'inMeet-false-no-calendar-window'", "void stopRecording(id, 'inMeet-false-no-calendar-window')"));
  check('C tripwire: targeted-probe-gone stop waits out the grace',
    before("holdForGrace(s, signal, 'inMeet-false-targetedProbe-confirmed-gone'", "void stopRecording(id, 'inMeet-false-targetedProbe-confirmed-gone')"));
  const L = (o) => C.lostSignalAction({ facts: { manual: false, room: undefined }, lostSince: null, now: 0, graceMs: GRACE, ...o });
  check('C: first loss of a mic-following auto session → enter the grace', L({}) === 'enter');
  check('C: within the grace → hold (no stop)', L({ lostSince: 0, now: GRACE - 1000 }) === 'hold');
  check('C: past the grace → stop', L({ lostSince: 0, now: GRACE + 1000 }) === 'stop');
  check('C: manual recording → never stopped on a lost signal', L({ facts: { manual: true, room: undefined }, lostSince: 0, now: 10 * GRACE }) === 'ignore');
  check('C: room session → stops as before (own debounce)', L({ facts: { manual: false, room: 'tab' } }) === 'stop');
  check('C tripwire: holdForGrace decides through lostSignalAction with the recording\'s facts', /lostSignalAction\(\{ facts: sessionFacts\(s, null\)/.test(SRC)
    && /if \(action === 'hold'\) return true;/.test(SRC) && /if \(action === 'ignore'\) return true;/.test(SRC));
  // The grace ran out: is the call itself still on?
  const onMissing = (o) => C.callStillOn({ micHeld: null, sysDb: -91, sysMissing: true, thresholdDb: -45, lostSince: 0, startedAt: 0, now: 3 * 60_000, maxMs: 4 * 3600_000, ...o });
  check('call still on: missing system audio is unknown, not silent — bounded, and never over a released mic',
    JSON.stringify([onMissing({}), onMissing({ sysMissing: false }), onMissing({ now: 30 * 60_000 }), onMissing({ micHeld: false }), onMissing({ sysDb: -20 })]) === JSON.stringify(['unknown', null, null, null, 'sound']));
  const on = (o) => C.callStillOn({ micHeld: null, sysDb: null, thresholdDb: -45, lostSince: 0, startedAt: 0, now: 3 * 60_000, maxMs: 4 * 3600_000, ...o });
  check('C: the browser holds the mic → the call is on, however quiet or long', on({ micHeld: true }) === 'mic' && on({ micHeld: true, now: 3.9 * 3600_000 }) === 'mic');
  check('C: …but not past the total cap', on({ micHeld: true, now: 4 * 3600_000 }) === null);
  check('C: the mic released → over, whatever is playing', on({ micHeld: false, sysDb: -10 }) === null);
  check('C: the mic unknown → sound counts, for half an hour', on({ sysDb: -45 }) === 'sound' && on({ sysDb: -10, now: C.SOUND_ONLY_MAX_MS - 1 }) === 'sound' && on({ sysDb: -10, now: C.SOUND_ONLY_MAX_MS }) === null);
  check('C: the mic unknown, silent or not measured → over', on({ sysDb: -46 }) === null && on({}) === null);
  check('C tripwire: both lost-signal stops ask whether the call is on first',
    ['inMeet-false-targetedProbe-confirmed-gone', 'inMeet-false-no-calendar-window'].every((r) => new RegExp(`if \\(await callIsOn\\(s, now\\)\\) continue;\\s+if \\(holdForGrace\\(s, signal, '${r}'`).test(handler)));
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
  check('D plan: same room code beats a different title', eq(ids(C.planMergeGroup('meet-x', [
    { eventId: 'meet-x', title: 'Weekly', meetCode: 'abc-defg-hij', startedAt: at('09:00'), endedAt: at('09:30') },
    { eventId: 'meet-y', title: 'abc-defg-hij', meetCode: 'abc-defg-hij', startedAt: at('09:35'), endedAt: at('10:00') },
    { eventId: 'meet-z', title: 'Weekly', meetCode: 'zzz-zzzz-zzz', startedAt: at('09:31'), endedAt: at('09:34') },
  ], 20 * MIN, TZ)), ['meet-x', 'meet-y']));
  const S = (a, b) => C.sameMeet({ startedAt: 0, endedAt: 0, meetCode: null, title: '', ...a }, { startedAt: 0, endedAt: 0, meetCode: null, title: '', ...b });
  check('D match: two different calendar events never merge, even with the same room code',
    !S({ eventId: 'calA', meetCode: 'abc-defg-hij' }, { eventId: 'calB', meetCode: 'abc-defg-hij' }));
  check('D match: a calendar event and an ad-hoc take of its room do', S({ eventId: 'calA', meetCode: 'abc-defg-hij' }, { eventId: 'meet-1', title: 'abc defg hij' }));
  check('D match: generic title "Google Meet" never merges', !S({ eventId: 'meet-1', title: 'Google Meet' }, { eventId: 'meet-2', title: 'Google Meet' }));
  check('D match: non-code titles never merge on their own', !S({ eventId: 'meet-1', title: 'Weekly sync' }, { eventId: 'meet-2', title: 'Weekly sync' }));
  check('D match: code-like titles (hyphen / space / case) do', S({ eventId: 'meet-1', title: 'tcb-hwaf-dzn' }, { eventId: 'meet-2', title: 'TCB hwaf dzn' }));

  const merged = C.mergeTranscripts([
    { segment: all[1], text: '[00:05] Me: second part\n[01:02:03] Other: long in\n' },
    { segment: all[0], text: '[00:00] Me: hello\n[48:10] Other: bye for now\nwrapped line\n' },
    { segment: all[2], text: '[00:10] SPK1: third\n' },
  ], TZ);
  const want = [
    C.MERGED_SPEAKER_NOTE(3),
    '[0:00:00] Me: hello',
    '[0:48:10] Other: bye for now',
    'wrapped line',
    '[gap 10:47–10:50]',
    '[0:52:05] Me: second part',
    '[1:54:03] Other: long in',
    '[gap 11:58–12:01]',
    '[2:03:10] S3·SPK1: third',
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
  check('D write: primary holds the merged transcript', done.written && primaryT.includes('[gap 10:47–10:50]') && primaryT.includes('[2:03:10] S3·SPK1: third'));
  check('D write: primary keeps its own transcript', fs.readFileSync(`${files['meet-a']}.segment-transcript.txt`, 'utf8').startsWith('[00:00] Me: hello'));
  check('D write: merge.json + merged-into markers, audio untouched',
    fs.existsSync(`${files['meet-a']}.merge.json`) && fs.existsSync(`${files['meet-b']}.merged-into.json`) && fs.existsSync(`${files['meet-c']}.merged-into.json`)
    && ['meet-a', 'meet-b', 'meet-c'].every((id) => fs.readFileSync(`${files[id]}.m4a`, 'utf8') === 'not really audio'));
  const notYet = M.mergeSegmentsFor({ dir, targetId: 'meet-b', gapMinutes: 20, overlayNotes: {}, tzOffsetMin: TZ, dryRun: true });
  check('D summary not finished → not counted as merged (the next merge retries)', !notYet.upToDate
    && JSON.parse(fs.readFileSync(`${files['meet-a']}.merge.json`, 'utf8')).summarized === false);
  M.markMergeSummarized(files['meet-a']);
  const again = M.mergeSegmentsFor({ dir, targetId: 'meet-b', gapMinutes: 20, overlayNotes: {}, tzOffsetMin: TZ });
  check('D idempotent: once summarized, the same run again is up to date (no extra summary)', again.upToDate && !again.written);
  check('D tripwire: only a finished merged summary marks it done', /await resummarizeRecording\(primary\.eventId[\s\S]{0,200}if \(st\?\.state === 'failed'\) throw[\s\S]{0,60}markMergeSummarized\(primary\.base\)/.test(SRC)
    && /while \(isEventProcessing\(primary\.eventId\)\)/.test(SRC));
  const remerge = M.mergeSegmentsFor({ dir, eventIds: ['meet-a', 'meet-b', 'meet-c'], gapMinutes: 1e9, overlayNotes: {}, tzOffsetMin: TZ, force: true });
  check('D re-merge reads the originals, never the merged text',
    remerge.written && (fs.readFileSync(`${files['meet-a']}.transcript.txt`, 'utf8').match(/\[gap/g) || []).length === 2);
  // A segment with no transcript is skipped (inside a gap); the rest merge.
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-skip-'));
  for (const [id, from, to, has] of [['meet-p', '09:00', '09:30', true], ['meet-q', '09:32', '09:50', false], ['meet-r', '09:52', '10:10', true]]) {
    const b = path.join(dir2, `2026-12-18_${from.replace(':', '')}__tcb-hwaf-dzn__${id}`);
    fs.writeFileSync(`${b}.m4a`, 'x');
    if (has) fs.writeFileSync(`${b}.transcript.txt`, `[00:01] Me: in ${id}\n`);
    M.writeSegmentInfo(`${b}.m4a`, { eventId: id, title: 'tcb-hwaf-dzn', meetCode: null, startedAt: at(from), endedAt: at(to), reason: 'x' });
  }
  const sk = M.mergeSegmentsFor({ dir: dir2, targetId: 'meet-r', gapMinutes: 20, overlayNotes: {}, tzOffsetMin: TZ });
  check('D skip: segment without a transcript skipped, the rest merged across one gap',
    sk.written && eq(sk.segments.map((x) => x.eventId), ['meet-p', 'meet-r']) && eq(sk.skipped.map((x) => x.eventId), ['meet-q'])
    && sk.merged.includes('[gap 09:30–09:52]') && M.formatMergePlan(sk, { tzOffsetMin: TZ }).includes('skipped  meet-q'), sk.refused ?? sk.merged);
  fs.rmSync(dir2, { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });

  check('D tripwire: auto-merge only after a fresh transcription', /if \(!summaryOnly && !explicit && !background\) gateAutoMerge\(/.test(SRC));
  check('D tripwire: refusal logged as one line', /rlog\(`merge\(\$\{eventId\}\) not merged — \$\{plan\.refused\}/.test(SRC));
  check('D tripwire: notesStore skips gap markers',
    /isMergedTranscript = \(text: string\): boolean => text\.startsWith\('\[merged transcript of '\);[\s\S]*if \(GAP_LINE_RE\.test\(line\) \|\| isMergedTranscript\(line\) \|\| line\.startsWith\(REMOVED_LINES_MARK\)\) continue;/.test(fs.readFileSync(path.join(ROOT, 'src/shared/noteTranscript.ts'), 'utf8'))
    && /import \{[^}]*parseTranscript[^}]*\} from '@shared\/noteTranscript';/.test(fs.readFileSync(path.join(ROOT, 'src/main/notesStore.ts'), 'utf8')));
  check('D tripwire: every stop writes segment.json', /writeSegmentInfo\(audioFile, \{/.test(SRC));
}

// ── E. --into a calendar event, unmerge, title normalisation ────────────
{
  const TZ = 480;
  const at = (hm) => Date.parse(`2026-12-18T${hm}:00+08:00`);
  check('E: titles match across hyphen / space / case', C.sameMeet(
    { eventId: 'meet-a', title: 'tcb-hwaf-dzn', meetCode: null, startedAt: 0, endedAt: 0 },
    { eventId: 'meet-b', title: 'TCB hwaf  dzn', meetCode: null, startedAt: 0, endedAt: 0 }));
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
  check('E --into: every segment hidden, files kept', eq([...M.hiddenMergedSegments(dir)].sort(), ids.map((id) => path.basename(base[id])).sort())
    && ids.every((id) => fs.existsSync(`${base[id]}.transcript.txt`) && fs.readFileSync(`${base[id]}.transcript.txt`, 'utf8') === `[00:01] Me: in ${id}\n`));
  check('E --into: hidden segments stay out of automatic plans', M.mergeSegmentsFor({ dir, targetId: 'meet-2', gapMinutes: 20, overlayNotes: {}, tzOffsetMin: TZ, dryRun: true }).segments.length === 0);
  check('E --into: refused when the calendar event already has its own recording', (() => {
    fs.writeFileSync(path.join(dir, '2026-12-18_0900__x__calOwn.m4a'), 'a');
    const r = M.mergeSegmentsFor({ dir, eventIds: ids, gapMinutes: 1e9, overlayNotes: {}, tzOffsetMin: TZ, into: { eventId: 'calOwn' } });
    fs.rmSync(path.join(dir, '2026-12-18_0900__x__calOwn.m4a'));
    return !r.ok && /already has its own local recording/.test(r.refused);
  })());
  const R = (remote, o = {}) => C.judgeIntoRemote({ remote, localHostname: 'mac-a', ownLocalInto: false, force: false, ...o });
  check('E --into: no note on Drive → ok', R({ state: 'none' }).ok);
  const other = R({ state: 'exists', hostname: 'mac-b', uploadedAt: '2026-12-18T05:00:00Z' });
  check('E --into: another Mac\'s note on Drive → refused, saying so', !other.ok && /recorded on mac-b/.test(other.detail) && /--force/.test(other.detail));
  check('E --into: --force replaces it', R({ state: 'exists', hostname: 'mac-b', uploadedAt: null }, { force: true }).ok);
  check('E --into: Drive unreachable → refused unless --force', !R({ state: 'error', error: 'offline' }).ok && R({ state: 'error', error: 'offline' }, { force: true }).ok);
  check('E --into: this Mac\'s own earlier --into → rebuild allowed', R({ state: 'exists', hostname: 'mac-a', uploadedAt: null }, { ownLocalInto: true }).ok
    && !R({ state: 'exists', hostname: 'mac-a', uploadedAt: null }).ok);
  check('E tripwire: mergeRecordingsCli goes through mergeForCli with the real Drive (behaviour in F1)',
    /res = await mergeForCli\(\{[\s\S]{0,400}\}, \{ drive: intoDrive,/.test(SRC) && /archive: async \(eventId, accountId\) => \{\s*const arch = await listMeetingArchive\(eventId, accountId\);/.test(SRC));
  const dryUn = M.unmergeSegments(dir, 'cal123', { dryRun: true });
  check('E unmerge dry-run: plan only', dryUn.ok && M.hiddenMergedSegments(dir).size === 3);
  const un = M.unmergeSegments(dir, 'cal123');
  check('E unmerge: segments shown again, --into record gone, segment audio intact',
    un.ok && M.hiddenMergedSegments(dir).size === 0 && !fs.existsSync(`${rec}.m4a`) && !fs.existsSync(`${rec}.transcript.txt`)
    && fs.readFileSync(`${base['meet-1']}.m4a`, 'utf8') === 'audio of meet-1' && snap() === s0, snap());
  const plain = M.mergeSegmentsFor({ dir, eventIds: ids, gapMinutes: 1e9, overlayNotes: {}, tzOffsetMin: TZ });
  const un2 = M.unmergeSegments(dir, 'meet-1');
  // Noted on disk as well: a quit before that summary still gets it made.
  const noted = JSON.parse(fs.readFileSync(`${base['meet-1']}.summary-pending.json`, 'utf8'));
  fs.rmSync(`${base['meet-1']}.summary-pending.json`);
  const owed = JSON.parse(fs.readFileSync(`${base['meet-1']}.upload-pending.json`, 'utf8'));
  fs.rmSync(`${base['meet-1']}.upload-pending.json`);
  check('E unmerge of a plain merge: own transcript back, re-summarize requested',
    plain.written && un2.ok && un2.resummarize?.eventId === 'meet-1' && noted.unmerged === true && noted.attempts === 0 && owed.force === true && fs.readFileSync(`${base['meet-1']}.transcript.txt`, 'utf8') === '[00:01] Me: in meet-1\n' && snap() === s0, snap());
  fs.rmSync(dir, { recursive: true, force: true });
  check('E tripwire: Notes list hides merged-into segments (local + Drive rows)',
    /if \(hidden\.has\(r\.baseName\)\) continue;/.test(fs.readFileSync(path.join(ROOT, 'src/main/notesStore.ts'), 'utf8')) && /if \(hiddenMerged\.has\(a\.eventId\) \|\| seen\.hidden\.has\(a\.eventId\)\) continue;/.test(fs.readFileSync(path.join(ROOT, 'src/main/notesStore.ts'), 'utf8')));
}

// ── F. round-2 review: --into wiring, calendar boundaries, re-merge ─────
{
  const TZ = 480;
  const at = (hm) => Date.parse(`2026-12-18T${hm}:00+08:00`);
  const mk = (dir, id, from, to, title, opts = {}) => {
    const b = path.join(dir, `2026-12-18_${from.replace(':', '')}__${title.replace(/ /g, '-')}__${id}`);
    fs.writeFileSync(`${b}.m4a`, `audio ${id}`);
    if (opts.transcript !== false) fs.writeFileSync(`${b}.transcript.txt`, `[00:01] Me: in ${id}\n`);
    M.writeSegmentInfo(`${b}.m4a`, { eventId: id, title, meetCode: opts.code ?? null, startedAt: at(from), endedAt: at(to), reason: 'x' });
    return b;
  };

  // 1. --into through the wiring layer (mergeForCli + checkIntoRemote), Drive faked.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-f1-'));
  for (const [id, f, t] of [['meet-1', '09:58', '10:47'], ['meet-2', '10:50', '11:58'], ['meet-3', '12:01', '12:20']]) mk(dir, id, f, t, 'tcb-hwaf-dzn');
  const snap = () => fs.readdirSync(dir).sort().map((n) => `${n}:${fs.statSync(path.join(dir, n)).size}`).join('|');
  const s0 = snap();
  const offline = { accountIds: () => ['acct-a'], archive: async () => { throw new Error('getaddrinfo ENOTFOUND www.googleapis.com'); } };
  const half = { accountIds: () => ['acct-a', 'acct-b'], archive: async (_e, id) => { if (id === 'acct-b') throw new Error('invalid_grant'); return null; } };
  const empty = { accountIds: () => ['acct-a'], archive: async () => null };
  const base = { dir, eventIds: ['meet-1', 'meet-2', 'meet-3'], overlayNotes: {}, tzOffsetMin: TZ, into: { eventId: 'cal-10am', title: 'Design review' } };
  const deps = (drive) => ({ drive, localHostname: 'mac-a' });
  check('F1: Drive lookup throws → checkIntoRemote says "error", not "none"', (await M.checkIntoRemote('cal-10am', offline)).state === 'error');
  check('F1: one account unreachable, the other empty → still "error"', (await M.checkIntoRemote('cal-10am', half)).state === 'error');
  check('F1: no account signed in → "error"', (await M.checkIntoRemote('cal-10am', { accountIds: () => [], archive: async () => null })).state === 'error');
  const dry = await M.mergeForCli({ ...base, dryRun: true }, deps(offline));
  check('F1: offline --into --dry-run reports "could not be checked" and REFUSED', !dry.ok && /Drive could not be checked/.test(dry.text) && /REFUSED/.test(dry.text) && !/no note on Drive/.test(dry.text), dry.text);
  const real = await M.mergeForCli({ ...base }, deps(offline));
  check('F1: offline --into writes nothing', !real.ok && real.plan === null && snap() === s0);
  const halfRes = await M.mergeForCli({ ...base }, deps(half));
  check('F1: partly reachable Drive also refuses, nothing written', !halfRes.ok && snap() === s0);
  const forced = await M.mergeForCli({ ...base, dryRun: true, force: true }, deps(offline));
  check('F1: --force overrides "could not be checked" (dry-run shows it)', forced.ok && /--force given/.test(forced.text));
  const ok = await M.mergeForCli({ ...base }, deps(empty));
  check('F1: every account answered, nothing there → merge goes ahead', ok.ok && ok.plan?.written === true && /no note on Drive/.test(ok.text));
  fs.rmSync(dir, { recursive: true, force: true });

  // 2. A chain never holds two different calendar events.
  const S = (id, f, t) => ({ eventId: id, title: 'x', meetCode: 'abc-defg-hij', startedAt: at(f), endedAt: at(t) });
  const ids = (g) => g.map((x) => x.eventId);
  const near = [S('calX', '09:00', '09:30'), S('meet-a', '09:32', '09:50'), S('calY', '09:55', '10:30')];
  check('F2: ad-hoc between calX and calY goes to the closer side (calX, 2 min vs 5 min)', eq(ids(C.planMergeGroup('meet-a', near, 20 * MIN, TZ)), ['calX', 'meet-a']));
  check('F2: …and calY is not pulled in from its side either', eq(ids(C.planMergeGroup('calY', near, 20 * MIN, TZ)), ['calY']));
  const tie = [S('calX', '09:00', '09:30'), S('meet-a', '09:33', '09:50'), S('calY', '09:53', '10:30')];
  check('F2: equal gaps → the ad-hoc segment joins neither', eq(ids(C.planMergeGroup('meet-a', tie, 20 * MIN, TZ)), ['meet-a'])
    && eq(ids(C.planMergeGroup('calX', tie, 20 * MIN, TZ)), ['calX']));
  const many = [S('calX', '09:00', '09:30'), S('meet-a', '09:31', '09:40'), S('meet-b', '09:50', '10:00'), S('calY', '10:01', '10:30')];
  check('F2: several ad-hoc segments split at the largest gap', eq(ids(C.planMergeGroup('meet-a', many, 20 * MIN, TZ)), ['calX', 'meet-a'])
    && eq(ids(C.planMergeGroup('meet-b', many, 20 * MIN, TZ)), ['meet-b', 'calY']));
  check('F2: the same calendar event on both sides is not split', eq(ids(C.planMergeGroup('meet-a', [S('calX', '09:00', '09:30'), S('meet-a', '09:32', '09:50'), S('calX', '09:52', '10:00')], 20 * MIN, TZ)), ['calX', 'meet-a', 'calX']));
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-f2-'));
  mk(dir2, 'calX', '09:00', '09:30', 'Weekly', { code: 'abc-defg-hij' }); mk(dir2, 'meet-a', '09:32', '09:50', 'abc-defg-hij', { code: 'abc-defg-hij' }); mk(dir2, 'calY', '09:55', '10:30', 'Weekly', { code: 'abc-defg-hij' });
  const explicit = M.mergeSegmentsFor({ dir: dir2, eventIds: ['calX', 'meet-a', 'calY'], gapMinutes: 1e9, overlayNotes: {}, tzOffsetMin: TZ, dryRun: true });
  check('F2: an explicit CLI merge of two calendar events is refused', !explicit.ok && /two different calendar events/.test(explicit.refused ?? ''));
  fs.rmSync(dir2, { recursive: true, force: true });

  // 3. A re-merge replaces the earlier merge instead of adding a second note.
  const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-f3-'));
  const bA = mk(dir3, 'meet-a', '09:00', '09:30', 'tcb-hwaf-dzn', { transcript: false });
  const bB = mk(dir3, 'meet-b', '09:32', '10:00', 'tcb-hwaf-dzn');
  const bC = mk(dir3, 'meet-c', '10:02', '10:30', 'tcb-hwaf-dzn');
  const first = M.mergeSegmentsFor({ dir: dir3, targetId: 'meet-c', gapMinutes: 20, overlayNotes: {}, tzOffsetMin: TZ });
  check('F3: first merge (A has no transcript yet) → primary B', first.written && first.primary.eventId === 'meet-b' && fs.existsSync(`${bB}.merge.json`));
  fs.writeFileSync(`${bA}.transcript.txt`, '[00:01] Me: in meet-a\n');
  const second = M.mergeSegmentsFor({ dir: dir3, targetId: 'meet-a', gapMinutes: 20, overlayNotes: {}, tzOffsetMin: TZ });
  const mergeFiles = fs.readdirSync(dir3).filter((n) => n.endsWith('.merge.json'));
  check('F3: re-merge → one merge result (primary A), B\'s earlier merge retired', second.written && second.primary.eventId === 'meet-a'
    && eq(mergeFiles, [path.basename(`${bA}.merge.json`)]), mergeFiles.join(','));
  check('F3: B gets its own transcript back and is hidden (its summary is the old merged one)',
    fs.readFileSync(`${bB}.transcript.txt`, 'utf8') === '[00:01] Me: in meet-b\n' && !fs.existsSync(`${bB}.segment-transcript.txt`)
    && M.hiddenMergedSegments(dir3).has(path.basename(bB)) && JSON.parse(fs.readFileSync(`${bC}.merged-into.json`, 'utf8')).primary === 'meet-a');
  check('F3: the new merged transcript holds all three, B\'s text once', (() => {
    const t = fs.readFileSync(`${bA}.transcript.txt`, 'utf8');
    return (t.match(/in meet-b/g) || []).length === 1 && t.includes('in meet-a') && t.includes('in meet-c');
  })());
  fs.rmSync(dir3, { recursive: true, force: true });
}

// ── G. --into carries the ad-hoc segments' intent (e|<eventId>) ─────────
{
  const TZ = 480;
  const at = (hm) => Date.parse(`2026-12-18T${hm}:00+08:00`);
  const emptyDrive = { accountIds: () => ['acct-a'], archive: async () => null };
  // In-memory stand-in for the intents store: entries keyed `e|<id>`, a log of writes.
  const store = (init, series = {}) => {
    const m = new Map(Object.entries(init).map(([id, v]) => [`e|${id}`, v]));
    const writes = [];
    return {
      m, writes,
      entry: (id) => m.get(`e|${id}`) ?? null,
      series: (id) => series[id] ?? { known: true, seriesId: null, ids: null },
      assign: (id, ids) => { writes.push(['assign', id, ids]); m.set(`e|${id}`, { ids }); return { ok: true }; },
      clear: (id) => { writes.push(['clear', id]); m.delete(`e|${id}`); return { ok: true }; },
    };
  };
  const setup = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-g-'));
    for (const [id, f, t] of [['meet-1', '09:58', '10:47'], ['meet-2', '10:50', '11:58'], ['meet-3', '12:01', '12:20']]) {
      const b = path.join(dir, `2026-12-18_${f.replace(':', '')}__tcb-hwaf-dzn__${id}`);
      fs.writeFileSync(`${b}.m4a`, 'a'); fs.writeFileSync(`${b}.transcript.txt`, `[00:01] Me: ${id}\n`);
      M.writeSegmentInfo(`${b}.m4a`, { eventId: id, title: 'tcb-hwaf-dzn', meetCode: null, startedAt: at(f), endedAt: at(t), reason: 'x' });
    }
    return dir;
  };
  const run = async (dir, st, o = {}) => M.mergeForCli({ dir, eventIds: ['meet-1', 'meet-2', 'meet-3'], overlayNotes: {}, tzOffsetMin: TZ, into: { eventId: 'cal-10am' }, ...o }, { drive: emptyDrive, localHostname: 'mac-a', intents: st });

  // carry
  let dir = setup();
  let st = store({ 'meet-1': { ids: ['i-design'] }, 'meet-3': { ids: ['i-design'] } });
  const dry = await run(dir, st, { dryRun: true });
  check('G dry-run: says exactly what would be carried, writes nothing', /intent   carry intent \[i-design\] from meet-1, meet-3 to cal-10am/.test(dry.text) && st.writes.length === 0 && st.entry('cal-10am') === null, dry.text);
  const res = await run(dir, st);
  const rec = JSON.parse(fs.readFileSync(path.join(dir, '2026-12-18_0958__tcb-hwaf-dzn__cal-10am.merge.json'), 'utf8'));
  check('G carry: target without intent gets the segments\' one intent, through the store', res.ok && eq(st.entry('cal-10am'), { ids: ['i-design'] }) && eq(st.writes, [['assign', 'cal-10am', ['i-design']]]));
  check('G carry: segments\' own entries untouched', eq(st.entry('meet-1'), { ids: ['i-design'] }) && eq(st.entry('meet-3'), { ids: ['i-design'] }));
  check('G carry: recorded in the merge record for unmerge', eq(rec.intentCarry, { action: 'carry', ids: ['i-design'], from: ['meet-1', 'meet-3'], added: true }));
  const unDry = M.unmergeSegments(dir, 'cal-10am', { dryRun: true, intents: st });
  check('G unmerge dry-run: shows the removal, does nothing', unDry.lines.some((l) => l.includes('remove carried [i-design] from cal-10am')) && eq(st.entry('cal-10am'), { ids: ['i-design'] }));
  const un = M.unmergeSegments(dir, 'cal-10am', { intents: st });
  check('G unmerge: removes the intent it added, segments untouched', un.ok && st.entry('cal-10am') === null && eq(st.entry('meet-1'), { ids: ['i-design'] }) && eq(st.writes.at(-1), ['clear', 'cal-10am']));
  fs.rmSync(dir, { recursive: true, force: true });

  // unmerge after the user changed the target's intent: left alone
  dir = setup();
  st = store({ 'meet-2': { ids: ['i-design'] } });
  await run(dir, st);
  st.m.set('e|cal-10am', { ids: ['i-hiring'] });
  const un2 = M.unmergeSegments(dir, 'cal-10am', { intents: st });
  check('G unmerge: a target intent changed since the merge is left as it is', eq(st.entry('cal-10am'), { ids: ['i-hiring'] }) && un2.lines.some((l) => /changed after the merge/.test(l)));
  fs.rmSync(dir, { recursive: true, force: true });

  // target wins
  dir = setup();
  st = store({ 'cal-10am': { ids: ['i-hiring'] }, 'meet-1': { ids: ['i-design'] } });
  const tw = await run(dir, st);
  check('G target wins: target keeps its intent, segment intent untouched, output says so',
    tw.ok && eq(st.entry('cal-10am'), { ids: ['i-hiring'] }) && eq(st.entry('meet-1'), { ids: ['i-design'] }) && st.writes.length === 0
    && /cal-10am already has intent \[i-hiring\] — it wins; segment intents left as they are: meet-1=\[i-design\]/.test(tw.text), tw.text);
  const none = await (async () => { const d = setup(); const s2 = store({ 'cal-10am': { none: true }, 'meet-1': { ids: ['i-design'] } }); const r = await run(d, s2); fs.rmSync(d, { recursive: true, force: true }); return { r, s2 }; })();
  check('G target wins: an explicit "no intent" on the target also wins', none.s2.writes.length === 0 && /explicit "no intent" — it wins/.test(none.r.text));
  M.unmergeSegments(dir, 'cal-10am', { intents: st });
  check('G unmerge after target-wins: nothing touched', eq(st.entry('cal-10am'), { ids: ['i-hiring'] }) && st.writes.length === 0);
  fs.rmSync(dir, { recursive: true, force: true });

  // series rule on the target
  dir = setup();
  st = store({ 'meet-1': { ids: ['i-design'] } }, { 'cal-10am': { known: true, seriesId: 'weekly123', ids: ['i-ops'] } });
  const sdry = await run(dir, st, { dryRun: true });
  const sr = await run(dir, st);
  const srec = JSON.parse(fs.readFileSync(path.join(dir, '2026-12-18_0958__tcb-hwaf-dzn__cal-10am.merge.json'), 'utf8'));
  check('G series rule: target with only a series rule wins — nothing carried, output names the series rule',
    sr.ok && st.writes.length === 0 && st.entry('cal-10am') === null && eq(st.entry('meet-1'), { ids: ['i-design'] })
    && /cal-10am already has intent \[i-ops\] through its series rule \(series weekly123\) — it wins; segment intents left as they are: meet-1=\[i-design\]/.test(sr.text)
    && sdry.text.includes('through its series rule (series weekly123)'), sr.text);
  M.unmergeSegments(dir, 'cal-10am', { intents: st });
  check('G series rule: recorded as not carried; unmerge touches nothing', srec.intentCarry.action === 'target-wins-series' && st.writes.length === 0);
  fs.rmSync(dir, { recursive: true, force: true });
  dir = setup();
  st = store({ 'meet-1': { ids: ['i-design'] } }, { 'cal-10am': { known: true, seriesId: 'weekly123', ids: null } });
  await run(dir, st);
  check('G series without a rule: carried as before', eq(st.entry('cal-10am'), { ids: ['i-design'] }));
  fs.rmSync(dir, { recursive: true, force: true });
  dir = setup();
  st = store({ 'meet-1': { ids: ['i-design'] } }, { 'cal-10am': { known: true, seriesId: 'weekly123', ids: null, none: true } });
  const snone = await run(dir, st);
  check('G series rule "no intent": target wins — nothing carried, output says so',
    snone.ok && st.writes.length === 0 && st.entry('cal-10am') === null
    && /cal-10am already has an explicit "no intent" through its series rule \(series weekly123\)/.test(snone.text), snone.text);
  fs.rmSync(dir, { recursive: true, force: true });

  // series unknown
  dir = setup();
  st = store({ 'meet-1': { ids: ['i-design'] } }, { 'cal-10am': { known: false, why: 'event not in this Mac\'s calendar cache' } });
  const su = await run(dir, st);
  const surec = JSON.parse(fs.readFileSync(path.join(dir, '2026-12-18_0958__tcb-hwaf-dzn__cal-10am.merge.json'), 'utf8'));
  check('G series unknown: refuses to carry and says why', su.ok && st.writes.length === 0 && st.entry('cal-10am') === null
    && /not carried: cal-10am's series can't be determined \(event not in this Mac's calendar cache\)/.test(su.text), su.text);
  const un3 = M.unmergeSegments(dir, 'cal-10am', { intents: st });
  check('G series unknown: recorded, unmerge has nothing to undo', surec.intentCarry.action === 'series-unknown' && st.writes.length === 0 && !un3.lines.some((l) => l.startsWith('intent')));
  fs.rmSync(dir, { recursive: true, force: true });

  // conflict
  dir = setup();
  st = store({ 'meet-1': { ids: ['i-design'] }, 'meet-2': { ids: ['i-hiring'] } });
  const cf = await run(dir, st);
  check('G conflict: nothing carried, both listed', cf.ok && st.entry('cal-10am') === null && st.writes.length === 0
    && /segments disagree — nothing carried, decide by hand: meet-1=\[i-design\] meet-2=\[i-hiring\]/.test(cf.text), cf.text);
  fs.rmSync(dir, { recursive: true, force: true });

  check('G tripwire: the real port resolves the series with the store\'s own helpers',
    /const seriesId = seriesIdFromEventId\(eventId\) \?\? cachedEventSeries\(eventId\);/.test(SRC) && /ids: seriesRule\(state\.assign, seriesId, state\.alias\)/.test(SRC));
  check('G tripwire: the real port writes through runIntentCommand assign / clear',
    /assign: \(eventId, ids\) => \{ const r = runIntentCommand\(\{ type: 'assign', eventId, ids \}\)/.test(SRC) && /clear: \(eventId\) => \{ const r = runIntentCommand\(\{ type: 'clear', eventId \}\)/.test(SRC)
    && /intents: intentsPort \}\);/.test(SRC) && /unmergeSegments\(recordingsDir\(\), primaryId, \{ dryRun, force: opts\.force, intents: intentsPort, notes: notesPort \}\)/.test(SRC));
}

// ── H. merges vs the Notes duration of #24 (recordingDuration.ts) ───────
{
  const RD = await load('src/shared/recordingDuration.ts');
  const TZ = 480;
  const at = (hm) => Date.parse(`2026-12-18T${hm}:00+08:00`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-h-'));
  const segs = [['meet-1', '09:58', '10:47', '[00:00] Me: a\n[48:10] Other: end of one\n'], ['meet-2', '10:50', '11:58', '[00:05] Me: b\n[1:07:30] Other: end of two\n'], ['meet-3', '12:01', '12:20', '[18:40] SPK1: end of three\n']];
  const base = {};
  for (const [id, f, t, text] of segs) {
    const b = path.join(dir, `2026-12-18_${f.replace(':', '')}__tcb-hwaf-dzn__${id}`);
    fs.writeFileSync(`${b}.m4a`, `audio ${id}`); fs.writeFileSync(`${b}.transcript.txt`, text);
    M.writeSegmentInfo(`${b}.m4a`, { eventId: id, title: 'tcb-hwaf-dzn', meetCode: null, startedAt: at(f), endedAt: at(t), reason: 'x' });
    base[id] = b;
  }
  const old = new Date('2026-12-18T04:20:00Z');
  for (const id of Object.keys(base)) fs.utimesSync(`${base[id]}.m4a`, old, old);
  const mtimes = () => Object.keys(base).map((id) => fs.statSync(`${base[id]}.m4a`).mtimeMs).join(',');
  const m0 = mtimes();
  // What notesStore computes (same inputs it passes).
  const dur = (b, startedAt) => {
    const merged = M.mergeAwareDuration(`${b}.m4a`);
    const tEnd = merged && 'seconds' in merged ? merged.seconds : RD.transcriptEndSec(merged ? merged.transcriptText : fs.readFileSync(`${b}.transcript.txt`, 'utf8'));
    return RD.recordingDurationSec({ startedAt, transcriptEndSec: tEnd, audioMtimeMs: fs.statSync(`${b}.m4a`).mtimeMs, adhoc: true });
  };
  check('H before: primary duration = its own audio (48:10)', dur(base['meet-1'], at('09:58')) === 2890);
  M.mergeSegmentsFor({ dir, targetId: 'meet-2', gapMinutes: 20, overlayNotes: {}, tzOffsetMin: TZ });
  const naive = RD.recordingDurationSec({ startedAt: at('09:58'), transcriptEndSec: RD.transcriptEndSec(fs.readFileSync(`${base['meet-1']}.transcript.txt`, 'utf8')), adhoc: true });
  check('H plain merge: #24 reading transcript.txt alone would say the 2 h span', naive > 2 * 3600, String(naive));
  // The other segments (ad-hoc, own event ids) are still listed with their
  // own rows: the primary reads only its own recorded time (R b — each
  // minute counted once; before, 49 + 68 + 19 here and 68 + 19 again).
  check('H plain merge: the merged note reads its own recorded time (49 min), the listed segments keep theirs', dur(base['meet-1'], at('09:58')) === 49 * 60, String(dur(base['meet-1'], at('09:58'))));
  check('H plain merge: the other segments unchanged', dur(base['meet-2'], at('10:50')) === 4050 && dur(base['meet-3'], at('12:01')) === 1120);
  check('H plain merge: no audio mtime touched', mtimes() === m0);
  // --into record: stands for all three, recorded time added up (gaps excluded).
  M.unmergeSegments(dir, 'meet-1');
  check('H unmerge: no audio mtime touched; primary back to its own transcript', mtimes() === m0 && dur(base['meet-1'], at('09:58')) === 2890);
  await M.mergeForCli({ dir, eventIds: ['meet-1', 'meet-2', 'meet-3'], overlayNotes: {}, tzOffsetMin: TZ, into: { eventId: 'cal-10am' } }, { drive: { accountIds: () => ['a'], archive: async () => null }, localHostname: 'h' });
  const rec = path.join(dir, '2026-12-18_0958__tcb-hwaf-dzn__cal-10am');
  check('H --into: record duration = 49 + 68 + 19 min recorded (gaps excluded)', dur(rec, at('09:58')) === (49 + 68 + 19) * 60, String(dur(rec, at('09:58'))));
  check('H --into: the hard link shares the first segment\'s inode and mtime; nothing touched', fs.statSync(`${rec}.m4a`).ino === fs.statSync(`${base['meet-1']}.m4a`).ino && mtimes() === m0);
  M.unmergeSegments(dir, 'cal-10am');
  check('H unmerge --into: segment audio mtimes unchanged', mtimes() === m0 && !fs.existsSync(`${rec}.m4a`));
  // retire path (re-merge)
  M.mergeSegmentsFor({ dir, eventIds: ['meet-2', 'meet-3'], gapMinutes: 1e9, overlayNotes: {}, tzOffsetMin: TZ });
  M.mergeSegmentsFor({ dir, eventIds: ['meet-1', 'meet-2', 'meet-3'], gapMinutes: 1e9, overlayNotes: {}, tzOffsetMin: TZ });
  check('H retire: re-merge leaves audio mtimes alone; retired B back to its own duration', mtimes() === m0 && dur(base['meet-2'], at('10:50')) === 4050);
  fs.rmSync(dir, { recursive: true, force: true });
  check('H tripwire: notesStore reads the duration through mergeAwareDuration',
    /const merged = mergeAwareDuration\(r\.audioFile, hidden\);[\s\S]{0,300}transcriptEndSec: tEnd/.test(fs.readFileSync(path.join(ROOT, 'src/main/notesStore.ts'), 'utf8')));
}

// ── I. Codex review: take identity, speakers, --into rebuild ─────────────
{
  const TZ = 480;
  const at = (hm) => Date.parse(`2026-12-18T${hm}:00+08:00`);
  const mk = (dir, stemTitle, id, f, t, text, code = 'abc-defg-hij') => {
    const b = path.join(dir, `2026-12-18_${f.replace(':', '')}__${stemTitle}__${id}`);
    fs.writeFileSync(`${b}.m4a`, `audio ${b}`); fs.writeFileSync(`${b}.transcript.txt`, text);
    M.writeSegmentInfo(`${b}.m4a`, { eventId: id, title: 'Weekly', meetCode: code, startedAt: at(f), endedAt: at(t), reason: 'x' });
    return b;
  };
  const read = (f) => fs.readFileSync(f, 'utf8');

  // 1. Two takes of ONE calendar event (same eventId, different files).
  let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-i1-'));
  const t1 = mk(dir, 'Weekly', 'cal-1', '10:00', '10:40', '[00:05] Me: first take\n');
  const t2 = mk(dir, 'Weekly', 'cal-1', '10:45', '11:20', '[00:07] Me: second take\n');
  const orig = { [t1]: read(`${t1}.transcript.txt`), [t2]: read(`${t2}.transcript.txt`) };
  const auto = M.mergeSegmentsFor({ dir, targetId: path.basename(t2), gapMinutes: 20, overlayNotes: {}, tzOffsetMin: TZ });
  const mt = read(`${t1}.transcript.txt`);
  check('I1 auto: both takes of one event merged, each exactly once', auto.written && (mt.match(/first take/g) || []).length === 1 && (mt.match(/second take/g) || []).length === 1, mt);
  check('I1: every original transcript survives the merge (primary\'s backed up byte-exact, the other untouched)',
    read(`${t1}.segment-transcript.txt`) === orig[t1] && read(`${t2}.transcript.txt`) === orig[t2]);
  check('I1: Notes shows the primary\'s row, not the other take of the same event', M.supersededTakes(dir).has(path.basename(t2)) && !M.supersededTakes(dir).has(path.basename(t1)));
  const amb = M.mergeSegmentsFor({ dir, eventIds: ['cal-1'], gapMinutes: 1e9, overlayNotes: {}, tzOffsetMin: TZ, dryRun: true });
  check('I1 CLI: an event id two takes share is refused with the candidates', !amb.ok && /cal-1 is ambiguous — 2 takes carry it; name one by its file stem: /.test(amb.refused) && amb.refused.includes(path.basename(t1)) && amb.refused.includes(path.basename(t2)), amb.refused);
  const bystem = M.mergeSegmentsFor({ dir, eventIds: [path.basename(t1), path.basename(t2)], gapMinutes: 1e9, overlayNotes: {}, tzOffsetMin: TZ, dryRun: true });
  check('I1 CLI: the same takes by file stem plan fine', bystem.ok && bystem.segments.length === 2);
  const un = M.unmergeSegments(dir, 'cal-1');
  check('I1 unmerge: every transcript restored exactly, no backup left', un.ok && read(`${t1}.transcript.txt`) === orig[t1] && read(`${t2}.transcript.txt`) === orig[t2]
    && !fs.existsSync(`${t1}.segment-transcript.txt`) && !fs.existsSync(`${t1}.merge.json`) && !fs.existsSync(`${t2}.merged-into.json`));
  fs.rmSync(dir, { recursive: true, force: true });

  // 2. Speakers never mixed across segments.
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-i2-'));
  const a = mk(dir, 'abc-defg-hij', 'meet-a', '09:00', '09:30', '[00:01] Me: hi\n[00:05] SPK1: I am Alice\n[00:09] SPK2: I am Bob\n');
  mk(dir, 'abc-defg-hij', 'meet-b', '09:32', '10:00', '[00:01] SPK1: I am Carol\n[00:04] Other: remote\n');
  M.mergeSegmentsFor({ dir, targetId: 'meet-b', gapMinutes: 20, overlayNotes: {}, tzOffsetMin: TZ });
  const st = read(`${a}.transcript.txt`);
  check('I2: SPK labels namespaced per segment (S1·SPK1 ≠ S2·SPK1); Me / Other unchanged',
    st.includes('S1·SPK1: I am Alice') && st.includes('S1·SPK2: I am Bob') && st.includes('S2·SPK1: I am Carol') && st.includes('] Me: hi') && st.includes('] Other: remote')
    && !/\] SPK\d/.test(st), st);
  check('I2: the merged transcript says labels are per segment (read by the summary)', st.startsWith('[merged transcript of 2 segments — speaker labels are per segment'));
  check('I2: a merged record is recognised (its summary run gets no voiceprint names)', M.isMergedRecord(`${a}.m4a`) && !M.isMergedRecord(path.join(dir, 'nope.m4a')));
  check('I2 tripwire: summary-only of a merged record leaves voiceprint names out',
    /const mergedRecord = summaryOnly && isMergedRecord\(audioFile\);[\s\S]{0,900}isVoiceprintEnabled\(\)\) \{\s*if \(mergedRecord\) \{\s*\/\/ nothing[^\n]*\n\s*\} else if \(summaryOnly\) \{/.test(SRC));
  check('I2: a single segment is not relabelled', C.mergeTranscripts([{ segment: { eventId: 'x', title: '', meetCode: null, startedAt: 0, endedAt: 1 }, text: '[00:01] SPK1: solo\n' }], TZ) === '[00:01] SPK1: solo\n');
  fs.rmSync(dir, { recursive: true, force: true });

  // 3. --into rebuilt with fewer segments, and its intent record.
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-i3-'));
  const s1 = mk(dir, 'abc-defg-hij', 'meet-1', '09:00', '09:30', '[00:01] Me: one\n');
  const s2 = mk(dir, 'abc-defg-hij', 'meet-2', '09:32', '10:00', '[00:01] Me: two\n');
  const s3 = mk(dir, 'abc-defg-hij', 'meet-3', '10:02', '10:30', '[00:01] Me: three\n');
  const drive = { accountIds: () => ['a'], archive: async () => null };
  const m = new Map([['e|meet-1', { ids: ['i-x'] }], ['e|meet-2', { ids: ['i-x'] }]]);
  const intents = {
    entry: (id) => m.get(`e|${id}`) ?? null, series: () => ({ known: true, seriesId: null, ids: null }),
    assign: (id, ids) => { m.set(`e|${id}`, { ids }); return { ok: true }; }, clear: (id) => { m.delete(`e|${id}`); return { ok: true }; },
  };
  const into = (ids, o = {}) => M.mergeForCli({ dir, eventIds: ids, overlayNotes: {}, tzOffsetMin: TZ, into: { eventId: 'cal-9', title: 'Plan' }, ...o }, { drive, localHostname: 'h', intents });
  await into(['meet-1', 'meet-2', 'meet-3']);
  check('I3 setup: intent carried, three segments hidden', eq(m.get('e|cal-9'), { ids: ['i-x'] }) && M.hiddenMergedSegments(dir).size === 3);
  const re = await into(['meet-1', 'meet-2'], { force: true });
  const rec = path.join(dir, '2026-12-18_0900__Plan__cal-9');
  const info = JSON.parse(read(`${rec}.merge.json`));
  check('I3 rebuild: the dropped segment is shown again (marker cleared)', !fs.existsSync(`${s3}.merged-into.json`) && !M.hiddenMergedSegments(dir).has(path.basename(s3))
    && M.hiddenMergedSegments(dir).has(path.basename(s1)) && eq(re.plan.released, [path.basename(s3)]));
  check('I3 rebuild: the carried intent stays recorded (and says so)', eq(info.intentCarry, { action: 'carry', ids: ['i-x'], from: ['meet-1', 'meet-2'], added: true }) && /was carried to cal-9 by the earlier merge — kept/.test(re.text), re.text);
  const un3 = M.unmergeSegments(dir, 'cal-9', { intents });
  check('I3 unmerge after rebuild: carried intent removed, every segment shown', un3.ok && !m.has('e|cal-9') && M.hiddenMergedSegments(dir).size === 0 && eq(m.get('e|meet-1'), { ids: ['i-x'] }));
  fs.rmSync(dir, { recursive: true, force: true });
}

// ── J. opt-in toggles: autoMerge / gapCut (default off) ─────────────────
{
  check('J: all three toggles default off (a missing key is off)', eq(C.TOGGLE_DEFAULTS, { autoMerge: false, gapCut: false, graceSplit: false }) && eq(C.resolveToggles(undefined), { autoMerge: false, gapCut: false, graceSplit: false })
    && eq(C.resolveToggles({}), { autoMerge: false, gapCut: false, graceSplit: false })
    && eq(C.resolveToggles({ autoMerge: 'yes', gapCut: 1, graceSplit: 'true' }), { autoMerge: false, gapCut: false, graceSplit: false }));
  const spy = () => { const f = () => { f.calls += 1; return 'ran'; }; f.calls = 0; return f; };
  let f = spy();
  check('J autoMerge off (unset): the merge is never called', C.gateAutoMerge(undefined, f) === undefined && C.gateAutoMerge({ mergeGapMinutes: 20 }, f) === undefined && f.calls === 0);
  check('J autoMerge on: called once', C.gateAutoMerge({ autoMerge: true }, f) === 'ran' && f.calls === 1);
  f = spy();
  check('J autoMerge on but mergeGapMinutes 0: not called', C.gateAutoMerge({ autoMerge: true, mergeGapMinutes: 0 }, f) === undefined && f.calls === 0);
  f = spy();
  check('J gapCut off (unset): the cut copy is never built', C.gateGapCut(undefined, false, f) === undefined && C.gateGapCut({ gapCutMinutes: 10 }, false, f) === undefined && f.calls === 0);
  check('J gapCut on, summary-only run: not built', C.gateGapCut({ gapCut: true }, true, f) === undefined && f.calls === 0);
  check('J gapCut on, transcribing: built once', C.gateGapCut({ gapCut: true }, false, f) === 'ran' && f.calls === 1);
  check('J tripwire: postProcess builds the cut copy only through gateGapCut', /transcribeCopy = \(await gateGapCut\(getUiSettings\(\)\.recorderContinuous, summaryOnly,\s*\(\) => prepareTranscribeCopy\(eventId, audioFile\)\)\) \?\? null;/.test(SRC)
    && (SRC.match(/prepareTranscribeCopy\(/g) || []).length === 2 && !/YCAL_TRANSCRIBE_AUDIO = [^;]*\n(?![\s\S]{0,0})/.test('') );
  {
    // graceSplit (default off): a Meet signal back inside the grace as
    // another meeting — another room code, or another code-like title.
    // Codes, keys and facts built as the recorder builds them (graceFactsFor).
    const back = ({ session, codes, sessionKeys, urlCode, title, source = 'title' }) => {
      const backCode = C.signalMeetCode(urlCode, title);
      const facts = C.graceFactsFor({ urlCode, title, backCode, session, micInCall: true, backLeftRecently: false });
      return C.judgeGraceReturnKeys(codes, backCode, sessionKeys, P.resumeKeys(urlCode, title, source), facts);
    };
    const linkSession = { roomUnconfirmed: false, meetCodeFromTitle: false };   // its room came from a link
    const titleSession = { roomUnconfirmed: false, meetCodeFromTitle: true };   // its room came from its title
    const urlBack = back({ session: linkSession, codes: ['tcb-hwaf-dzn'], sessionKeys: ['room:tcb-hwaf-dzn'], urlCode: 'xyz-abcd-efg', title: 'Meet - xyz-abcd-efg', source: 'chrome' });
    // A spaced NAME that reads like a code proves no other room for a link-confirmed segment.
    const nameBack = back({ session: linkSession, codes: ['tcb-hwaf-dzn'], sessionKeys: ['room:tcb-hwaf-dzn'], urlCode: undefined, title: 'Meet - xyz abcd efg' });
    // A title-started segment, and a real other code comes back.
    const titleBack = back({ session: titleSession, codes: ['tcb-hwaf-dzn'], sessionKeys: ['title:Meet - tcb-hwaf-dzn'], urlCode: undefined, title: 'Meet - xyz-abcd-efg' });
    let asked = 0;
    const judge = (v) => () => { asked++; return v; };
    const offs = [undefined, {}, { autoMerge: true, gapCut: true }, { graceSplit: false }, { graceSplit: 'true' }];
    const offVerdicts = offs.flatMap((raw) => [C.gateGraceSplit(raw, judge(urlBack)), C.gateGraceSplit(raw, judge(titleBack))]);
    check('J graceSplit off (default, missing key): another room or another title back inside the grace continues the same segment; the split judgment is never asked',
      urlBack === 'split' && titleBack === 'split' && offVerdicts.every((v) => v === 'resume') && asked === 0, JSON.stringify({ urlBack, titleBack, offVerdicts, asked }));
    check('J graceSplit on: the judgment decides — another room by link splits; a title-started segment + another real code splits; a link-confirmed segment + a spaced name-like title resumes',
      C.gateGraceSplit({ graceSplit: true }, judge(urlBack)) === 'split' && C.gateGraceSplit({ graceSplit: true }, judge(titleBack)) === 'split'
      && nameBack === 'resume' && C.gateGraceSplit({ graceSplit: true }, judge(nameBack)) === 'resume' && asked === 3, JSON.stringify({ urlBack, titleBack, nameBack, asked }));
  }
  check('J tripwire: the grace split is reached only through gateGraceSplit; it is the only grace-meet-changed stop',
    /if \(s && s\.state === 'recording' && gateGraceSplit\(ui\.recorderContinuous, \(\) => judgeGraceReturnKeys\(/.test(SRC)
    && (SRC.match(/judgeGraceReturnKeys\(/g) || []).length === 1
    && (SRC.match(/'grace-meet-changed'/g) || []).length === 1
    && (SRC.match(/graceSplitCode = /g) || []).length === 1
    && /const ui = getUiSettings\(\);[\s\S]{0,800}if \(signal\.inMeet\) \{\n    const backCode/.test(SRC));
  check('J tripwire: auto-merge only through gateAutoMerge', /gateAutoMerge\(getUiSettings\(\)\.recorderContinuous, \(\) => autoMergeAfter\(eventId, audioFile\)\)/.test(SRC)
    && (SRC.match(/autoMergeAfter\(/g) || []).length === 2);
  check('J: stop rules do not read the toggles', !/judgeScheduledEnd[\s\S]{0,40}autoMerge|nextSilence[\s\S]{0,40}gapCut/.test(SRC)
    && !fs.readFileSync(path.join(ROOT, 'src/shared/continuousRecording.ts'), 'utf8').slice(0, fs.readFileSync(path.join(ROOT, 'src/shared/continuousRecording.ts'), 'utf8').indexOf('// ── D.')).match(/silenceStopEligible[\s\S]*?resolveToggles/));
}

// ── K. toggles off, no merge records: the Notes list as main computes it ─
{
  const RD = await load('src/shared/recordingDuration.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-k-'));
  // Several takes: two of one calendar event, an ad-hoc one, one without transcript.
  const takes = [
    ['2026-12-18_1000__Weekly__cal-1', '[00:05] Me: a\n[40:10] SPK1: end\n', 'audio-small'],
    ['2026-12-18_1045__Weekly__cal-1', '[00:07] Me: b\n[1:02:03] SPK2: end\n', 'audio-much-larger-take'],
    ['2026-12-18_1300__tcb-hwaf-dzn__meet-2026-12-18T05-00-00-000Z', '[00:01] Other: x\n[12:00] Me: y\n', 'audio'],
    ['2026-12-18_1500__Retro__cal-9', null, 'audio'],
  ];
  const t0 = new Date('2026-12-18T09:00:00Z');
  for (const [stem, text, audio] of takes) {
    fs.writeFileSync(path.join(dir, `${stem}.m4a`), audio);
    fs.utimesSync(path.join(dir, `${stem}.m4a`), t0, t0);
    if (text) fs.writeFileSync(path.join(dir, `${stem}.transcript.txt`), text);
    M.writeSegmentInfo(path.join(dir, `${stem}.m4a`), { eventId: stem.split('__').pop(), title: 'x', meetCode: null, startedAt: 0, endedAt: 0, reason: 'x' });
  }
  const recents = takes.map(([stem]) => ({ baseName: stem, eventId: stem.split('__').pop(), audioFile: path.join(dir, `${stem}.m4a`), sizeBytes: fs.statSync(path.join(dir, `${stem}.m4a`)).size,
    transcriptFile: fs.existsSync(path.join(dir, `${stem}.transcript.txt`)) ? path.join(dir, `${stem}.transcript.txt`) : null, modifiedAt: t0.getTime() }));
  const readT = (f) => (f ? fs.readFileSync(f, 'utf8') : null);
  const startOf = (stem) => Date.parse(`${stem.slice(0, 10)}T${stem.slice(11, 13)}:${stem.slice(13, 15)}:00Z`);
  // main (#24) without #23: largest take per event id; duration from transcript.txt / mtime.
  const mainRows = () => {
    const best = new Map();
    for (const r of recents) { const p = best.get(r.eventId); if (!p || r.sizeBytes > p.sizeBytes) best.set(r.eventId, r); }
    return [...best.values()].map((r) => ({ id: r.eventId, stem: r.baseName, dur: RD.recordingDurationSec({ startedAt: startOf(r.baseName), transcriptEndSec: RD.transcriptEndSec(readT(r.transcriptFile)), audioMtimeMs: r.modifiedAt, adhoc: r.eventId.startsWith('meet-') }) }));
  };
  // this branch: the same, through supersededTakes / hiddenEventIds / mergeAwareDuration.
  const branchRows = () => {
    const hidden = M.supersededTakes(dir);
    const best = new Map();
    for (const r of recents) { if (hidden.has(r.baseName)) continue; const p = best.get(r.eventId); if (!p || M.betterNoteTake(r, p, M.hasMergeRecords(dir))) best.set(r.eventId, r); }
    return [...best.values()].filter((r) => !M.hiddenEventIds(dir).has(r.eventId)).map((r) => {
      const merged = M.mergeAwareDuration(r.audioFile);
      const tEnd = merged && 'seconds' in merged ? merged.seconds : RD.transcriptEndSec(merged ? merged.transcriptText : readT(r.transcriptFile));
      return { id: r.eventId, stem: r.baseName, dur: RD.recordingDurationSec({ startedAt: startOf(r.baseName), transcriptEndSec: tEnd, audioMtimeMs: r.modifiedAt, adhoc: r.eventId.startsWith('meet-') }) };
    });
  };
  check('K: no merge records → hasMergeRecords false, nothing superseded or hidden', !M.hasMergeRecords(dir) && M.supersededTakes(dir).size === 0 && M.hiddenEventIds(dir).size === 0
    && takes.every(([stem]) => M.mergeAwareDuration(path.join(dir, `${stem}.m4a`)) === null));
  check('K: Notes rows and durations identical to main\'s logic', eq(branchRows(), mainRows()), JSON.stringify({ branch: branchRows(), main: mainRows() }));
  fs.rmSync(dir, { recursive: true, force: true });
  {
    const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-k2-'));
    for (const [id, f, t] of [['meet-1', '0900', '0930'], ['meet-2', '0932', '1000']]) {
      const b = path.join(d2, `2026-12-18_${f}__abc-defg-hij__${id}`);
      fs.writeFileSync(`${b}.m4a`, 'a'); fs.writeFileSync(`${b}.transcript.txt`, '[00:01] Me: x\n');
      M.writeSegmentInfo(`${b}.m4a`, { eventId: id, title: 'abc-defg-hij', meetCode: null, startedAt: Date.parse(`2026-12-18T${f.slice(0, 2)}:${f.slice(2)}:00Z`), endedAt: Date.parse(`2026-12-18T${t.slice(0, 2)}:${t.slice(2)}:00Z`), reason: 'x' });
    }
    const deps = { drive: { accountIds: () => [], archive: async () => null }, localHostname: 'h' };
    const runs = [
      await M.mergeForCli({ dir: d2, eventIds: ['meet-1', 'meet-2'], overlayNotes: {}, dryRun: true }, deps),
      await M.mergeForCli({ dir: d2, eventIds: ['meet-1', 'nope'], overlayNotes: {} }, deps),
      await M.mergeForCli({ dir: d2, eventIds: ['meet-1', 'meet-2'], overlayNotes: {}, into: { eventId: 'cal-x' } }, deps),
      await M.mergeForCli({ dir: d2, eventIds: ['meet-1', 'meet-2'], overlayNotes: {} }, deps),
    ];
    check('K: every merge run — dry-run, refused, --into refused, real — starts with the experimental line',
      runs.every((r) => r.text.startsWith('Experimental feature — run with --dry-run first.\n')), runs.map((r) => r.text.split('\n')[0]).join(' | '));
    fs.rmSync(d2, { recursive: true, force: true });
    check('K tripwire: the busy refusal carries it too', /text: `\$\{EXPERIMENTAL_LINE\}\\nstill recording \/ processing/.test(SRC));
  }
}

// ── L. stop-rule follow-ups after 0.8.63 ────────────────────────────────
{
  const H = 60 * MIN;
  const end = Date.parse('2026-12-20T03:00:00Z');
  const T = (o) => C.judgeTabOnlyOverrun({ now: end, originalEnd: end, micInCall: null, ...o });
  // 1. tab-only evidence capped at original end + 60 min (0.8.62's ceiling)
  check('L1: tab only, 59 min past the end → keep', T({ now: end + 59 * MIN }) === 'keep');
  check('L1: tab only, 60 min past the end → stop', T({ now: end + H }) === 'stop' && T({ now: end + 3 * H }) === 'stop');
  check('L1: browser holds the mic (strong presence) → keep toward the 4 h cap', T({ now: end + 3 * H, micInCall: true }) === 'keep');
  check('L1: before the scheduled end → keep', T({ now: end - MIN }) === 'keep');
  check('L1: the cap is 0.8.62\'s OVERRUN_MAX_MS (60 min)', C.TAB_ONLY_OVERRUN_MAX_MS === H);
  // simulate: detector lost the Meet, tab stays open forever, signals every 20 s
  let stoppedAfter = null;
  for (let t = end - 30 * MIN; t < end + 5 * H; t += 20_000) {
    if (C.judgeTabOnlyOverrun({ now: t, originalEnd: end, micInCall: false }) === 'stop') { stoppedAfter = (t - end) / MIN; break; }
  }
  check('L1: a forgotten open tab stops at +60 min, not the 4 h cap', stoppedAfter !== null && stoppedAfter >= 60 && stoppedAfter < 61, String(stoppedAfter));
  const handler = SRC.slice(SRC.indexOf('    lastPresenceSkipReason = null;\n    // A Meet tab is open but no browser holds the mic'), SRC.indexOf('if (stoppedAny) lastActiveMeetStopAt = Date.now();'));
  const open = handler.slice(handler.indexOf('if (stillOpen === true) {'), handler.indexOf('if (stillOpen === false) {'));
  {
    // Recording started 45 min AFTER the calendar event ended: initialEnds rolls
    // endsAt/originalEndsAt to start + 15 min; the cap must still be real end + 60.
    const realEnd = Date.UTC(2026, 11, 20, 10, 0), start = realEnd + 45 * MIN;
    const rolled = start + 15 * MIN;
    const base = C.tabOnlyCapBase(realEnd, rolled, rolled);
    let stopAt = null;
    for (let t = start; t <= start + 3 * 60 * MIN; t += MIN) {
      if (C.judgeTabOnlyOverrun({ now: t, originalEnd: base, micInCall: null }) === 'stop') { stopAt = t; break; }
    }
    check('L1c: a start 45 min after the real end caps at real end + 60 (15 min in), not rolled end + 60',
      base === realEnd && stopAt === realEnd + 60 * MIN, `stopAt=${stopAt === null ? 'never' : (stopAt - realEnd) / MIN}min after the real end`);
    check('L1c: with no calendar end, the rolled original end is the base',
      C.tabOnlyCapBase(undefined, rolled, rolled + MIN) === rolled && C.tabOnlyCapBase(null, null, rolled) === rolled);
  }
  check('L1 tripwire: the "still open" path applies judgeTabOnlyOverrun with the original end and the mic state',
    /\n\s*if \(judgeTabOnlyOverrun\(\{ now, originalEnd: tabOnlyCapBase\(roomSessions\.get\(id\)\?\.eventEndsAt, s\.originalEndsAt, s\.endsAt\), micInCall: signal\.micInCall \}\) === 'stop'\) \{/.test(open) && /stopRecording\(id, 'tick-endsAt-reached'\)/.test(open));
  // 2. a confirmed-open tab clears the grace
  check('L2 tripwire: "still open" before the cap clears signalLostSince', /if \(signalLostSince\.delete\(id\)\) rlog\(`grace\(\$\{id\}\) cleared — tab for \$\{s\.meetCode\} confirmed open`\);\s*console\.log/.test(open));
  const L = (lostSince, now) => C.lostSignalAction({ facts: { manual: false, room: undefined }, lostSince, now, graceMs: 2 * MIN });
  check('L2: after the clear, a later loss gets a fresh grace (enter, not stop)', L(null, end + H) === 'enter' && L(end - H, end + H) === 'stop');
  // 3. title-derived codes
  check('L3b: title-derived code, probe "not found" → unknown', C.targetedProbeFor(false, true) === null);
  check('L3b: code from the event link, probe "not found" → gone (unchanged)', C.targetedProbeFor(false, false) === false);
  check('L3b: open / unknown pass through', C.targetedProbeFor(true, true) === true && C.targetedProbeFor(null, false) === null);
  {
    // Title-only signal + the tab probe handing over signal.roomCode: an ad-hoc
    // event whose code is NOT title-derived (B4). It must still retry.
    const blocked = C.blocksFailedRoom(false, true);
    let rec, t = 0; const seq = [];
    for (let attempt = 0; attempt < 5; attempt++) {
      const g = C.startFailureGate(rec, t, 3 * MIN);
      seq.push(g);
      if (g === 'allow') rec = C.noteStartFailure(rec, t).rec;
      t += 3 * MIN + 1000;
    }
    check('L3d: an ad-hoc Meet with a probe-confirmed code is not room-blocked; retries after the cooldown and stops after the third failure',
      blocked === false && C.startFailureAction(false, true) === 'cooldown'
      && eq(seq, ['allow', 'allow', 'allow', 'blocked', 'blocked'])
      && C.startFailureGate(C.noteStartFailure(undefined, 0).rec, MIN, 3 * MIN) === 'cooldown', JSON.stringify(seq));
    check('L3d: a calendar event\'s own code still blocks the room', C.blocksFailedRoom(false, false) === true);
  }
  {
    // Recording A; the detector moves to ad-hoc Meet B, whose start failed.
    // B's failure lives in startFailures (L3d), not failedMeetCodes. A
    // hand-over now would stop A and then not start B (cooling down or given
    // up), so nothing would be recorded: B's own gate must hold it back.
    const NOW = 10 * H;
    const base = { signalCode: 'bbb-cccc-ddd', micInCall: true, latched: false, sessionCodes: ['aaa-bbbb-ccc'], manual: false, leftCodes: new Map(), now: NOW };
    const once = C.noteStartFailure(undefined, NOW - MIN).rec;
    const thrice = { count: C.START_FAILURE_MAX, lastAt: NOW - 30 * MIN };
    const held = (rec) => B2B.switchWorthProbing({ ...base, startFailed: C.startHeldByFailures(false, C.startFailureGate(rec, NOW, 3 * MIN)) });
    check('L3e: a hand-over waits while the ad-hoc Meet it would hand to is cooling down or given up on; goes ahead once it may start',
      held(undefined) === true && held(once) === false && held(thrice) === false
      && held(C.noteStartFailure(undefined, NOW - 3 * MIN - 1000).rec) === true,
      JSON.stringify([held(undefined), held(once), held(thrice)]));
    check('L3e: a room blocked by a calendar event\'s failed start still holds a hand-over', C.startHeldByFailures(true, 'allow') === true && C.startHeldByFailures(false, 'allow') === false);
  }
  check('L3a: a failed start blocks a link code, not a title code', C.blocksFailedRoom(false) === true && C.blocksFailedRoom(true) === false);
  check('L5b: an unconfirmed (title-only) start does not split on its guessed event code',
    eq(C.graceSessionCodes('aaa-bbbb-ccc', [], true), []) && C.judgeGraceReturn(C.graceSessionCodes('aaa-bbbb-ccc', [], true), 'xyz-wxyz-xyz') === 'resume');
  check('L5b: a confirmed room still splits on a different code; seen room keys still count when unconfirmed',
    C.judgeGraceReturn(C.graceSessionCodes('aaa-bbbb-ccc', [], false), 'xyz-wxyz-xyz') === 'split'
    && C.judgeGraceReturn(C.graceSessionCodes('aaa-bbbb-ccc', ['room:def-ghij-klm'], true), 'xyz-wxyz-xyz') === 'split');
  check('L5c: an unconfirmed session whose code came from its own title keeps it — another room during grace splits',
    eq(C.graceSessionCodes('aaa-bbbb-ccc', [], true, true), ['aaa-bbbb-ccc'])
    && C.judgeGraceReturn(C.graceSessionCodes('aaa-bbbb-ccc', [], true, true), 'xyz-wxyz-xyz') === 'split'
    && C.judgeGraceReturn(C.graceSessionCodes('aaa-bbbb-ccc', [], true, true), 'aaa-bbbb-ccc') === 'resume');
  check('L5b tripwire: the grace split asks graceSessionCodes with roomUnconfirmed',
    /graceSessionCodes\(s\.meetCode, activeMeetKeysByEventId\.get\(id\) \?\? \[\], roomUnconfirmed\.has\(id\), s\.meetCodeFromTitle === true\)/.test(SRC));
  check('L3c: a failed title-code start arms the cooldown; a link-code failure blocks the room',
    C.startFailureAction(true) === 'cooldown' && C.startFailureAction(false) === 'block-room');
  check('L3c tripwire: a failed start is recorded per meeting, never in the global cooldown',
    /const failed = failureBook\.noteFailure\(\{ eventId: ev\.id, key: fKey, now: Date\.now\(\), manual: untracked \}\);/.test(SRC)
    && !/startFailureAction\(status\.meetCodeFromTitle === true\) === 'cooldown'\) \{\s*lastActiveMeetStopAt/.test(SRC));
  // other-browser meeting (no mic probe): detector present → extends past 1 h; probe for the title code says "not found"
  const J = (o) => C.judgeScheduledEnd({ trigger: 'activeMeet', room: undefined, meetCode: 'tcb-hwaf-dzn', micInCall: null, detectorInMeet: true, graceActive: false,
    startedAt: end - H, endsAt: end, extendMs: 15 * MIN, maxMs: 4 * H, ...o });
  check('L3b: other browser, detector sees it, probe misses the title code → still extends at 1 h',
    J({}) === 'probe' && C.judgePresenceOverrun({ present: C.targetedProbeFor(false, true), detectorInMeet: true, startedAt: end - H, endsAt: end, extendMs: 15 * MIN, maxMs: 4 * H }) === 'extend');
  check('L3 tripwire: probes go through targetedProbeFor with the title flag (handler and tick)',
    (SRC.match(/targetedProbeFor\(await probeMeetCodeOpen\(s\.meetCode(, \{ firefox: s\.room === 'tab', wasThere: info\.nameless \})?\), s\.meetCodeFromTitle === true\)/g) || []).length === 2);
  check('L3 tripwire: the failed-room block asks blocksFailedRoom', /if \(meetCode && blocksFailedRoom\(status\.meetCodeFromTitle === true, adHocEvent\)\) failedMeetCodes\.add\(meetCode\);/.test(SRC)
    && (SRC.match(/failedMeetCodes\.add\(/g) || []).length === 1);
  check('L3d tripwire: a synthetic event (meet-… id, no account) is ad hoc, and both failure readers are told so',
    /const adHocEvent = ev\.id\.startsWith\('meet-'\) && !ev\.accountId;/.test(SRC)
    && /startFailureAction\(status\.meetCodeFromTitle === true, adHocEvent\) === 'cooldown'/.test(SRC)
    && /const id = `meet-\$\{now\.toISOString\(\)/.test(SRC) && /accountId: '',\n    calendarId: '',/.test(SRC));
  check('L3e tripwire: the auto-start gate and the hand-over read one failure gate; the hand-over asks startHeldByFailures',
    (SRC.match(/meetFailureGate\(signal, signalCode\)/g) || []).length === 2
    && /const fGate = meetFailureGate\(signal, signalCode\);/.test(SRC)
    && /startFailed: startHeldByFailures\(target !== undefined && failedMeetCodes\.has\(target\), meetFailureGate\(signal, signalCode\)\),/.test(SRC)
    && /return failureBook\.gate\(meetFailureKey\(signal, signalCode\), Date\.now\(\)\);/.test(SRC) && !/startFailureGate\(/.test(SRC));
  check('L3e tripwire: a manual start clears the meeting\'s start-failure record as well as the room block',
    /if \(manualCode\) failedMeetCodes\.delete\(manualCode\);\n  failureBook\.manualDoOver\(event\.id, failureKey\(manualCode, event\.title\)\);/.test(SRC));
  check('L3 tripwire: the flag is set at start, kept across a relaunch', /meetCodeFromTitle: \(meetCode && titleCodeEvents\.has\(ev\.id\)\) \|\| undefined,/.test(SRC)
    && /meetCodeFromTitle: s\.meetCodeFromTitle === true,/.test(SRC) && /if \(meta\.meetCodeFromTitle === true\) meetCodeFromTitle = true;/.test(SRC));
  // 4. no orphan segment.json for a discarded empty recording
  check('L4 tripwire: discarding an empty recording removes its segment.json too',
    /discarding empty recording[\s\S]{0,120}fs\.unlinkSync\(audioFile\);[\s\S]{0,200}fs\.unlinkSync\(audioFile\.replace\(\/\\\.m4a\$\/, '\.segment\.json'\)\)/.test(SRC));
  // 5. a different meeting coming back during the grace
  check('L5: signal code — URL room, else a code-like title (Meet - … stripped)', C.signalMeetCode('ABC-defg-hij', 'x') === 'abc-defg-hij'
    && C.signalMeetCode(null, 'Meet - tcb-hwaf-dzn') === 'tcb-hwaf-dzn' && C.signalMeetCode(null, 'tcb hwaf dzn') === 'tcb-hwaf-dzn'
    && C.signalMeetCode(null, 'Meet - Weekly sync') === null && C.signalMeetCode(null, 'Presenting: slides.pdf') === null);
  check('L5: a real switch (both codes known, different) → split', C.judgeGraceReturn(['tcb-hwaf-dzn'], C.signalMeetCode(null, 'Meet - xyz-abcd-efg')) === 'split');
  check('L5: same meeting, "Meet - code" vs bare code → resume', C.judgeGraceReturn(['tcb-hwaf-dzn'], C.signalMeetCode(null, 'tcb hwaf dzn')) === 'resume');
  check('L5: same meeting, title changed to a subject / presenting tab → resume', C.judgeGraceReturn(['tcb-hwaf-dzn'], C.signalMeetCode(null, 'Meet - Design review')) === 'resume'
    && C.judgeGraceReturn(['tcb-hwaf-dzn'], C.signalMeetCode(null, 'Presenting to everyone')) === 'resume');
  check('L5: code-less session → never split on a title', C.judgeGraceReturn([], 'xyz-abcd-efg') === 'resume');
  check('L5 tripwire: the inMeet branch asks judgeGraceReturnKeys and ends the segment on split',
    /const backCode = signalMeetCode\(signalRoomCode\(signal\), signal\.title\);[\s\S]{0,2000}gateGraceSplit\(ui\.recorderContinuous, \(\) => judgeGraceReturnKeys\(codes, backCode, activeMeetKeysByEventId\.get\(id\) \?\? \[\], sameKeys, graceFacts\)\) === 'split'[\s\S]{0,600}await stopRecording\(id, 'grace-meet-changed', \{ handOver: true \}\);\s*lastActiveMeetStopAt = 0;/.test(SRC));
  {
    // codex P2 (:1472): after a grace split A → B, selecting A's still-open
    // tab within 60s must not hand back to A while B keeps recording.
    const NOW = 10 * H;
    const b2b = { signalCode: 'aaa-bbbb-ccc', micInCall: true, latched: false, startFailed: false, sessionCodes: ['xyz-wxyz-xyz'], manual: false, now: NOW };
    check('L5c: a room left by a grace split is not handed back to within 60s; B keeps recording',
      B2B.switchWorthProbing({ ...b2b, leftCodes: new Map([['aaa-bbbb-ccc', NOW - 59_000]]) }) === false
      && B2B.switchWorthProbing({ ...b2b, leftCodes: new Map() }) === true);
  }
  check('L5c tripwire: the grace split records (and saves) the rooms it leaves before it stops (as handOverRecording does)',
    /for \(const c of codes\) meetSwitchLeftCodes\.set\(c, Date\.now\(\)\);\n        rememberOnDisk\(\);\n        await stopRecording\(id, 'grace-meet-changed'/.test(SRC)
    && /for \(const c of fromCodes\) meetSwitchLeftCodes\.set\(c, Date\.now\(\)\);\n    rememberOnDisk\(\);/.test(SRC));
}

// ── M. a grace split hands the new meeting's code to the start ───────────
{
  const R = (o) => C.resolveHandOffCode({ graceSplitCode: null, optsCode: undefined, signalCode: undefined, ...o });
  // URL code: the split's code is the URL room
  const urlBack = C.signalMeetCode('xyz-abcd-efg', 'Meet - Design');
  check('M: grace split on a URL code → handoff = that code', C.judgeGraceReturn(['tcb-hwaf-dzn'], urlBack) === 'split' && R({ graceSplitCode: urlBack, signalCode: 'xyz-abcd-efg' }) === 'xyz-abcd-efg');
  // title-only: URL gave nothing (signalRoomCode undefined), title is a code
  const titleBack = C.signalMeetCode(undefined, 'Meet - xyz abcd efg');
  check('M: grace split on a title-only code → handoff = the split\'s code, not dropped for signalCode === undefined',
    C.judgeGraceReturn(['tcb-hwaf-dzn'], titleBack) === 'split' && R({ graceSplitCode: titleBack, signalCode: undefined }) === 'xyz-abcd-efg');
  check('M: tick hand-over still needs the signal to be that room', R({ optsCode: 'abc-defg-hij', signalCode: 'abc-defg-hij' }) === 'abc-defg-hij' && R({ optsCode: 'abc-defg-hij', signalCode: 'zzz-zzzz-zzz' }) === undefined);
  check('M: no split, no hand-over → none (nearest-event lookup as before)', R({ signalCode: 'abc-defg-hij' }) === undefined);
  check('M tripwire: the split records its code and the start uses resolveHandOffCode',
    /await stopRecording\(id, 'grace-meet-changed', \{ handOver: true \}\);\s*lastActiveMeetStopAt = 0;\s*graceSplitCode = backCode;/.test(SRC)
    && /let handOffCode = resolveHandOffCode\(\{ graceSplitCode, optsCode: opts\.handOffCode, signalCode \}\);/.test(SRC)
    && /event = await pickEventForActiveMeet\(ui, signal, handOffCode\);/.test(SRC));
  const B2B = await load('src/shared/backToBack.ts');
  check('M: the stopped segment (processing / uploading) is not a live capture — the switch loop skips it',
    !B2B.blocksNewRecording('processing') && !B2B.blocksNewRecording('uploading') && B2B.blocksNewRecording('recording'));
}

// ── N. PR #25 final round: B1 tab-only grace, B2 keys, B3 failures, B4 ─
{
  const G = 2 * MIN;
  const end = Date.parse('2026-12-20T03:00:00Z');
  const capAt = end + 60 * MIN;
  // B1: drive the past-cap branch as the handler does, signals every 20 s.
  const run = (signals) => {   // signals: [tOffsetSec, kind] kind: 'tab' (inMeet=false, tab open), 'back' (inMeet=true)
    let lost = null; const out = [];
    for (const [sec, kind, mic = null] of signals) {
      const now = capAt + sec * 1000;
      if (kind === 'back') { if (lost !== null) out.push(`recovered@${sec}`); lost = null; continue; }
      if (C.judgeTabOnlyOverrun({ now, originalEnd: end, micInCall: null }) !== 'stop') { lost = null; continue; }
      const a = C.tabOnlyPastCap({ micHeld: mic, lostSince: lost, now, graceMs: G });
      if (a === 'keep') { lost = null; continue; }
      if (a === 'enter') { lost = now; out.push(`enter@${sec}`); continue; }
      if (a === 'stop') { out.push(`stop@${sec}`); break; }
    }
    return out;
  };
  const seq = (from, to, kind, mic) => { const a = []; for (let t = from; t <= to; t += 20) a.push([t, kind, mic]); return a; };
  check('B1: a brief detector miss past the cap that recovers → no stop', eq(run([...seq(0, 60, 'tab'), ...seq(80, 400, 'back')]), ['enter@0', 'recovered@80']));
  check('B1: browser holds the mic past the cap → no stop, ever', eq(run(seq(0, 3600, 'tab', true)), []));
  check('B1: truly tab-only past the cap → stop only after the grace', eq(run(seq(0, 600, 'tab', false)), ['enter@0', 'stop@140']));
  check('B1: mic unknown is treated like not held (grace, then stop)', eq(run(seq(0, 600, 'tab', null)), ['enter@0', 'stop@140']));
  check('B1: ad-hoc URL Meet — cap is start + 2 h (original end = start + 1 h)', C.judgeTabOnlyOverrun({ now: end - 60 * MIN + 2 * 60 * MIN, originalEnd: end - 60 * MIN + 60 * MIN, micInCall: null }) === 'stop'
    && C.judgeTabOnlyOverrun({ now: end - 60 * MIN + 2 * 60 * MIN - 1000, originalEnd: end, micInCall: null }) === 'keep');
  const open = SRC.slice(SRC.indexOf('if (stillOpen === true) {'), SRC.indexOf('if (stillOpen === false) {'));
  check('B1 tripwire: past the cap the handler probes the mic, then tabOnlyPastCap, then holdForGrace before stopping',
    /const micHeld = await probeBrowserMic\(\);[\s\S]{0,300}tabOnlyPastCap\(\{ micHeld, lostSince: signalLostSince\.get\(id\)\?\.since \?\? null, now, graceMs \}\)[\s\S]{0,500}if \(holdForGrace\(s, signal, 'tick-endsAt-reached'[\s\S]{0,300}stopRecording\(id, 'tick-endsAt-reached'\)/.test(open));
  // B2
  const codes = ['eng-team-hub'];
  // Session attributed to a calendar event with code abc-defg-hij; the same meeting's tab
  // "Meet - Eng Team Hub" returns, and its NAME reads as code eng-team-hub.
  const nameCode = C.signalMeetCode(null, 'Meet - Eng Team Hub');
  check('B2: codes alone would split (the name reads as a code)', nameCode === 'eng-team-hub' && C.judgeGraceReturn(['abc-defg-hij'], nameCode) === 'split');
  check('B2: same title key as at its start → resume',
    C.judgeGraceReturnKeys(['abc-defg-hij'], nameCode, ['room:abc-defg-hij', 'title:Meet - Eng Team Hub'], ['title:Meet - Eng Team Hub']) === 'resume');
  check('B2: same session, a different 3-4-3 name comes back, no shared key → split (as before)',
    C.judgeGraceReturnKeys(codes, C.signalMeetCode(null, 'Meet - Ops Plan Day'), ['title:Meet - Eng Team Hub'], ['title:Meet - Ops Plan Day'], { micInCall: true }) === 'split');
  check('B2: a shared room key → resume', C.judgeGraceReturnKeys(['abc-defg-hij'], 'zzz-zzzz-zzz', ['room:abc-defg-hij'], ['room:abc-defg-hij']) === 'resume');
  check('B2 tripwire: the grace split asks judgeGraceReturnKeys with the session\'s start keys',
    /const sameKeys = resumeKeys\(signalRoomCode\(signal\), signal\.title, signal\.source\);\s*[\s\S]{0,600}if \(s && s\.state === 'recording' && gateGraceSplit\(ui\.recorderContinuous, \(\) => judgeGraceReturnKeys\(codes, backCode, activeMeetKeysByEventId\.get\(id\) \?\? \[\], sameKeys, graceFacts\)\) === 'split'\)/.test(SRC));
  check('B2 tripwire: roomUnconfirmed persisted and recovered', /roomUnconfirmed: roomUnconfirmed\.has\(s\.eventId\),/.test(SRC) && /if \(meta\.roomUnconfirmed === true\) roomUnconfirmed\.add\(eventId\);/.test(SRC));
  // B3
  const t0 = 1_000_000;
  const CD = 3 * MIN;
  let r1 = C.noteStartFailure(undefined, t0);
  check('B3: first failure notifies, later ones do not', r1.notify && !C.noteStartFailure(r1.rec, t0 + CD).notify);
  check('B3: inside the cooldown → cooldown; after it → allow', C.startFailureGate(r1.rec, t0 + CD - 1, CD) === 'cooldown' && C.startFailureGate(r1.rec, t0 + CD, CD) === 'allow');
  let rec = undefined;
  for (let k = 0; k < 3; k++) rec = C.noteStartFailure(rec, t0 + k * CD).rec;
  check('B3: three failures → blocked, even long after (until the Meet is left)', C.startFailureGate(rec, t0 + 10 * 60 * MIN, CD) === 'blocked');
  check('B3: keys are per meeting — another Meet is not held back', C.failureKey('abc-defg-hij', 'x') !== C.failureKey('zzz-zzzz-zzz', 'x')
    && C.failureKey(null, 'Weekly sync') === C.failureKey(null, 'Meet - Weekly sync') && C.failureKey(null, 'Weekly sync') !== C.failureKey(null, 'Standup')
    && C.startFailureGate(undefined, t0, CD) === 'allow');
  check('B3 tripwire: the signal path gates on this meeting\'s record; leaving clears it; notify only on first',
    /return failureBook\.gate\(meetFailureKey\(signal, signalCode\), Date\.now\(\)\);/.test(SRC)
    && /const fGate = meetFailureGate\(signal, signalCode\);/.test(SRC)
    && /failureBook\.clearOnLeave\(\);/.test(SRC) && /if \(untracked \|\| failed\.notify\) notify\('yCal · recording failed to start'/.test(SRC));
  // B4
  check('B4 tripwire: a code the tab probe confirmed is not title-derived; stale entries pruned',
    /const confirmed = code \?\? signal\.roomCode \?\? null;[\s\S]{0,120}const fromTitle = !confirmed && !!roomCode;/.test(SRC)
    && /for \(const \[k, at\] of titleCodeEvents\) if \(now\.getTime\(\) - at > 10 \* 60_000\) titleCodeEvents\.delete\(k\);/.test(SRC));
}

// ── O. PR D: stop-rule leftovers ①–⑦ ─────────────────────────────────
{
  const CD = 3 * MIN;
  const t0 = Date.parse('2026-12-21T02:00:00Z');
  const failN = (n, key, recs = new Map(), at = t0) => { for (let i = 0; i < n; i++) recs.set(key, C.noteStartFailure(recs.get(key), at + i * (CD + 1000)).rec); return recs; };
  const gate = (recs, key, now) => C.startFailureGate(recs.get(key), now, CD, C.failureKeyCapped(key));
  // ① A Meet app window names the app, the same for every meeting.
  const pwa = (micSession) => C.signalFailureKey({ urlCode: undefined, title: 'com.google.meet', source: 'bundle', micSession });
  {
    const recs = failN(3, pwa(t0));
    check('O①: two Meet-app meetings (each its own mic session) keep separate failure records; a Meet-app key never gives up',
      pwa(t0) !== pwa(t0 + 40 * MIN) && gate(recs, pwa(t0), t0 + 20 * MIN) === 'allow' && gate(recs, pwa(t0 + 40 * MIN), t0 + 40 * MIN) === 'allow');
    const na = pwa(null);
    const recsNa = failN(3, na);
    check('O①: a Meet-app key with no mic session never gives up (it would hold back every later meeting); it still cools down',
      na === 'app:bundle:na' && C.failureKeyCapped(na) === false
      && gate(recsNa, na, t0 + 2 * (CD + 1000) + 1000) === 'cooldown' && gate(recsNa, na, t0 + 2 * (CD + 1000) + CD + 1000) === 'allow');
    check('O①: room, browser-title and probe keys are unchanged (and capped)',
      C.signalFailureKey({ urlCode: 'abc-defg-hij', title: 'x', source: 'chrome' }) === 'room:abc-defg-hij'
      && C.signalFailureKey({ urlCode: undefined, title: 'Meet - Weekly sync', source: 'title' }) === C.failureKey(null, 'Meet - Weekly sync')
      && C.signalFailureKey({ urlCode: 'abc-defg-hij', title: 'com.google.meet', source: 'bundle', micSession: null }) === 'room:abc-defg-hij'
      && C.failureKeyCapped('room:abc-defg-hij') && C.failureKeyCapped(C.failureKey(null, 'Weekly sync')) && !C.failureKeyCapped(pwa(t0)));
  }
  // ② A title-only signal that picked a calendar event with its own code:
  // the event's key and the signal's key differ, so the start must record
  // under the signal's key or the gate never sees the failures.
  {
    const sig = C.signalFailureKey({ urlCode: undefined, title: 'Meet - Weekly sync', source: 'title' });
    const eventKey = C.failureKey('abc-defg-hij', 'Weekly sync');
    const old = failN(3, eventKey);
    const fixed = failN(3, sig);
    check('O②: recorded under the event key the gate never closes (the old mismatch); under the signal key it gives up after three',
      sig !== eventKey && gate(old, sig, t0 + 20 * MIN) === 'allow' && gate(fixed, sig, t0 + 20 * MIN) === 'blocked');
  }
  check('O② tripwire: the auto start hands the signal key to startRecording, which records under it; the gate reads the same key',
    /void startRecording\(event, \{ activeMeet: true, failureKey: meetFailureKey\(signal, signalCode\) \}\);/.test(SRC)
    && /const fKey = opts\.failureKey \?\? failureKey\(meetCode, ev\.title\);/.test(SRC)
    && /return failureBook\.gate\(meetFailureKey\(signal, signalCode\), Date\.now\(\)\);/.test(SRC)
    && /return failureBook\.keyFor\(\{ urlCode: signalCode, title: signal\.title, source: signal\.source \}\);/.test(SRC)
    && (SRC.match(/const fKey = /g) || []).length === 1);
  // ③ A start that works wipes the count.
  {
    const key = 'room:abc-defg-hij';
    const recs = failN(2, key);
    recs.delete(key);   // the successful start
    failN(2, key, recs, t0 + 30 * MIN);
    check('O③: after a start that worked, two later failures do not give up (count starts over)', gate(recs, key, t0 + 60 * MIN) === 'allow' && recs.get(key).count === 2);
  }
  check('O③ tripwire: a started recording clears its failure record; a manual do-over clears the auto key it was recorded under',
    /status\.audioFile = stdout\.trim\(\) \|\| undefined;\s*pushStatus\(\);[\s\S]{0,200}if \(failureBook\.noteStarted\(ev\.id, fKey\)\)/.test(SRC)
    && /failureBook\.manualDoOver\(event\.id, failureKey\(manualCode, event\.title\)\);/.test(SRC)
    && /failureBook\.noteFailure\(\{ eventId: ev\.id, key: fKey, now: Date\.now\(\), manual: untracked \}\);/.test(SRC)
    && /failureBook\.clearOnLeave\(\);/.test(SRC));
  // ④
  check('O④ tripwire: adopting the room code rewrites the meta, so roomUnconfirmed=false survives a relaunch',
    /roomUnconfirmed\.delete\(s\.eventId\);\s*\/\/[^\n]*\n\s*persistRecordingMeta\(s\);\s*rlog\(`\$\{s\.eventId\} started from a window title/.test(SRC));
  // ⑤ Past the tab-only cap, nothing may reset the grace on the way to
  // holdForGrace except the mic-held 'keep' branch: a reset every tick
  // would keep a forgotten tab recording to the 4 h cap.
  {
    const open = SRC.slice(SRC.indexOf('if (stillOpen === true) {'), SRC.indexOf("if (holdForGrace(s, signal, 'tick-endsAt-reached'"));
    const keep = open.slice(open.indexOf("if (action === 'keep') {"));
    const hold = SRC.slice(SRC.indexOf('function holdForGrace('), SRC.indexOf('function holdForGrace(') + 1400);
    check('O⑤ tripwire: past the cap, the only grace reset before holdForGrace is the mic-held keep; holdForGrace resets only when it gives up',
      open.length > 0 && (open.match(/signalLostSince\.(delete|clear|set)\(/g) || []).length === 1
      && /^if \(action === 'keep'\) \{\s*if \(signalLostSince\.delete\(id\)\)/.test(keep)
      && (hold.slice(0, hold.indexOf('\n}\n')).match(/signalLostSince\.delete\(/g) || []).length === 1
      && /signalLostSince\.delete\(id\);\s*return false;\s*\}/.test(hold));
  }
  // ⑥ codex P2 (90bf11a): a link-confirmed segment, back title-only.
  {
    const guessed = C.signalMeetCode(undefined, 'Meet - Eng Team Hub');
    const sess = ['aaa-bbbb-ccc'], keys = ['room:aaa-bbbb-ccc'], back = ['title:Meet - Eng Team Hub'];
    check('O⑥: a name that reads like a code does not split a link-confirmed segment; a real other room still does; a title-started segment keeps its rule',
      guessed === 'eng-team-hub'
      && C.judgeGraceReturnKeys(sess, guessed, keys, back, { signalCodeGuessed: true, sessionCodeConfirmed: true, micInCall: true }) === 'resume'
      && C.judgeGraceReturnKeys(sess, 'xyz-wxyz-xyz', keys, ['room:xyz-wxyz-xyz'], { signalCodeGuessed: false, sessionCodeConfirmed: true, micInCall: true }) === 'split'
      && C.judgeGraceReturnKeys(sess, guessed, keys, back, { signalCodeGuessed: true, sessionCodeConfirmed: false, micInCall: true }) === 'split');
  }
  // ⑦ codex P2 (31adcf7): the same two checks as a hand-over.
  {
    const NOW = t0 + 120 * MIN;
    const left = new Map([['aaa-bbbb-ccc', NOW - 10 * MIN]]);
    const leftOld = new Map([['aaa-bbbb-ccc', NOW - 61 * MIN]]);
    const J = (f) => C.judgeGraceReturnKeys(['xyz-wxyz-xyz'], 'aaa-bbbb-ccc', ['room:xyz-wxyz-xyz'], ['room:aaa-bbbb-ccc'], f);
    check('O⑦: A→B, then B in grace sees A\'s still-open tab: no split while A was left within the hour; mic not held / unknown: no split',
      J({ micInCall: true, backLeftRecently: B2B.leftRecently(left, 'aaa-bbbb-ccc', NOW) }) === 'resume'
      && J({ micInCall: true, backLeftRecently: B2B.leftRecently(leftOld, 'aaa-bbbb-ccc', NOW) }) === 'split'
      && J({ micInCall: null }) === 'resume' && J({ micInCall: false }) === 'resume' && J({ micInCall: true }) === 'split');
    const b2b = { signalCode: 'aaa-bbbb-ccc', micInCall: true, latched: false, startFailed: false, sessionCodes: ['xyz-wxyz-xyz'], manual: false, now: NOW };
    check('O⑦: grace split and hand-over use one left-room rule (leftRecently)',
      B2B.switchWorthProbing({ ...b2b, leftCodes: left }) === false && B2B.switchWorthProbing({ ...b2b, leftCodes: leftOld }) === true
      && B2B.leftRecently(left, null, NOW) === false && B2B.leftRecently(new Map([['a', NOW - B2B.MEET_SWITCH_BACK_TTL_MS]]), 'a', NOW) === false);
  }
  check('O⑥⑦ tripwire: the grace split hands judgeGraceReturnKeys the guessed / confirmed / mic / left-room facts',
    /const graceFacts = graceFactsFor\(\{\s*urlCode: signalRoomCode\(signal\), title: signal\.title, backCode,\s*session: s \? \{ roomUnconfirmed: roomUnconfirmed\.has\(id\), meetCodeFromTitle: s\.meetCodeFromTitle === true \} : null,/.test(SRC)
    && /micInCall: signal\.micInCall,\s*backLeftRecently: leftRecently\(meetSwitchLeftCodes, backCode, Date\.now\(\)\),\s*\}\);/.test(SRC)
    && /if \(leftRecently\(leftCodes, signalCode, now\)\) return false;/.test(fs.readFileSync(path.join(ROOT, 'src/shared/backToBack.ts'), 'utf8')));
}

// ── P. merge follow-ups: retired primaries, conflicting manifests, ───────
//      reprocess, summary backups, write order
{
  const TZ = 480;
  const at = (hm) => Date.parse(`2026-12-18T${hm}:00+08:00`);
  const mk = (dir, id, from, to, opts = {}) => {
    const b = path.join(dir, `2026-12-18_${from.replace(':', '')}__tcb-hwaf-dzn__${id}`);
    fs.writeFileSync(`${b}.m4a`, `audio ${id}`);
    if (opts.transcript !== false) fs.writeFileSync(`${b}.transcript.txt`, `[00:01] Me: in ${id}\n`);
    if (opts.summary) {
      fs.writeFileSync(`${b}.summary.md`, `## TL;DR\nown summary of ${id}\n`);
      fs.writeFileSync(`${b}.note.json`, JSON.stringify({ summary: [`own note of ${id}`] }));
    }
    M.writeSegmentInfo(`${b}.m4a`, { eventId: id, title: 'tcb-hwaf-dzn', meetCode: null, startedAt: at(from), endedAt: at(to), reason: 'x' });
    return b;
  };
  const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
  const auto = (dir, target) => M.mergeSegmentsFor({ dir, targetId: target, gapMinutes: 20, overlayNotes: {}, tzOffsetMin: TZ });

  // 1. A retired primary stays part of the run: B+C, then A+B+C, then D.
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-o1-'));
    const bA = mk(dir, 'meet-a', '09:00', '09:30', { transcript: false });
    const bB = mk(dir, 'meet-b', '09:32', '10:00');
    mk(dir, 'meet-c', '10:02', '10:30');
    const bD = mk(dir, 'meet-d', '10:32', '11:00', { transcript: false });
    const first = auto(dir, 'meet-c');
    fs.writeFileSync(`${bA}.transcript.txt`, '[00:01] Me: in meet-a\n');
    const second = auto(dir, 'meet-a');
    check('P1 setup: B+C, then A+B+C (B retired, hidden)', first.primary?.eventId === 'meet-b' && second.primary?.eventId === 'meet-a'
      && M.hiddenMergedSegments(dir).has(path.basename(bB)));
    fs.writeFileSync(`${bD}.transcript.txt`, '[00:01] Me: in meet-d\n');
    const third = auto(dir, 'meet-d');
    const t = read(`${bA}.transcript.txt`);
    check('P1: D joins A+B+C — B\'s speech is still in the merged transcript, once', third.written
      && eq(third.segments.map((x) => x.eventId), ['meet-a', 'meet-b', 'meet-c', 'meet-d']) && (t.match(/in meet-b/g) || []).length === 1 && t.includes('in meet-d'),
      `${third.refused ?? ''} ${third.segments.map((x) => x.eventId)}\n${t}`);
    check('P1: the retired primary stays hidden (its row was replaced) and nothing is released',
      M.hiddenMergedSegments(dir).has(path.basename(bB)) && eq(third.released, []));
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 5. A take belongs to one merge at a time; undo only removes its own markers.
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-o5-'));
    const bA = mk(dir, 'meet-a', '09:00', '09:30');
    const bB = mk(dir, 'meet-b', '09:32', '10:00');
    const bC = mk(dir, 'meet-c', '10:02', '10:30');
    const snap = () => fs.readdirSync(dir).sort().map((n) => `${n}:${read(path.join(dir, n))}`).join('|');
    const marker = (b) => (fs.existsSync(`${b}.merged-into.json`) ? JSON.parse(read(`${b}.merged-into.json`)) : null);
    const into = (ids, ev, o = {}) => M.mergeSegmentsFor({ dir, eventIds: ids, gapMinutes: 1e9, overlayNotes: {}, tzOffsetMin: TZ, into: { eventId: ev }, ...o });
    const e = into(['meet-a', 'meet-b'], 'cal-e');
    const s0 = snap();
    const f = into(['meet-b', 'meet-c'], 'cal-f');
    check('P5: B is in E\'s merge → B+C into F is refused, nothing written', e.written && !f.ok && !f.written
      && /meet-b \(.*\) already belongs to the merge of cal-e/.test(f.refused ?? '') && snap() === s0 && marker(bB)?.primary === 'cal-e', f.refused);
    const plain = M.mergeSegmentsFor({ dir, eventIds: ['meet-b', 'meet-c'], gapMinutes: 1e9, overlayNotes: {}, tzOffsetMin: TZ });
    check('P5: …and so is a plain merge of B+C', !plain.ok && /already belongs to the merge of cal-e/.test(plain.refused ?? '') && snap() === s0);
    const re = into(['meet-a', 'meet-b'], 'cal-e', { force: true });
    check('P5: rebuilding E itself is not a conflict', re.ok && re.written && marker(bB)?.primary === 'cal-e');
    // A state left by an earlier build: B's marker points at another merge
    // although E still lists B. Undoing E must leave that marker alone.
    fs.writeFileSync(`${bB}.merged-into.json`, JSON.stringify({ version: 1, primary: 'cal-f', primaryKey: '2026-12-18_0932__tcb-hwaf-dzn__cal-f', hidden: true }));
    const dryUn = M.unmergeSegments(dir, 'cal-e', { dryRun: true });
    const un = M.unmergeSegments(dir, 'cal-e');
    check('P5 undo: only E\'s own markers removed (B\'s, owned by F, kept)', un.ok && marker(bA) === null && marker(bB)?.primary === 'cal-f'
      && dryUn.lines.some((l) => /meet-b.*belongs to cal-f — left as it is/.test(l)), dryUn.lines.join('\n'));
    // Plain merge A+B; a rebuild of it as A alone + C releases B only if B is still A's.
    M.mergeSegmentsFor({ dir, eventIds: ['meet-a', 'meet-c'], gapMinutes: 1e9, overlayNotes: {}, tzOffsetMin: TZ });
    fs.writeFileSync(`${bA}.merge.json`, JSON.stringify({ ...JSON.parse(read(`${bA}.merge.json`)), segments: [
      ...JSON.parse(read(`${bA}.merge.json`)).segments, { key: path.basename(bB), eventId: 'meet-b' }] }));
    const rebuilt = M.mergeSegmentsFor({ dir, eventIds: ['meet-a', 'meet-c'], gapMinutes: 1e9, overlayNotes: {}, tzOffsetMin: TZ, force: true });
    check('P5 rebuild: a dropped member whose marker another merge owns keeps it', rebuilt.written && marker(bB)?.primary === 'cal-f' && marker(bC)?.primary === 'meet-a');
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 2. Gap cut: the transcript goes back on the recording's timeline even
  //    when the summary step fails afterwards.
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-o2-'));
    const b = path.join(dir, '2026-12-18_1000__Weekly__meet-g');
    fs.writeFileSync(`${b}.m4a`, 'x');
    const t0 = Date.parse('2026-12-18T10:00:00+08:00');
    const cuts = [{ start: 120, end: 1320 }];
    const since = Date.now() - 1000;
    fs.writeFileSync(`${b}.transcript.txt`, '[00:10] Me: before\n[03:05] Other: after\n');   // what whisper wrote, in cut-copy time
    fs.writeFileSync(`${b}.removed.txt`, '1 lines\n\n[03:07] Me: played back\n        2.0 s; the voice of SPK1\n');
    const done = GC.remapCutTranscriptFile(`${b}.m4a`, cuts, { since, startedAtMs: t0, tzOffsetMin: 480 });
    check("O2: a transcript this run wrote is remapped and the cuts kept", done && read(`${b}.transcript.txt`) === '[0:00:10] Me: before\n[gap 10:02–10:22]\n[0:23:05] Other: after\n'
      && eq(JSON.parse(read(`${b}.gaps.json`) || 'null')?.cuts, cuts));
    check('O2: the lines taken out of it carry the same clock', /\[0:23:07\] Me: played back\n        2\.0 s; the voice of SPK1/.test(read(`${b}.removed.txt`)), read(`${b}.removed.txt`));
    const remapped = read(`${b}.transcript.txt`);
    check("O2: an older transcript (not this run's) is left alone — never remapped twice",
      !GC.remapCutTranscriptFile(`${b}.m4a`, cuts, { since: Date.now() + 60_000, startedAtMs: t0, tzOffsetMin: 480 }) && read(`${b}.transcript.txt`) === remapped);
    check("O2: no transcript (transcription failed) → nothing written", !GC.remapCutTranscriptFile(path.join(dir, 'none.m4a'), cuts, { since, startedAtMs: t0, tzOffsetMin: 480 }));
    // Wiring: the remap runs in the queued section's finally (before the cut
    // copy is deleted, before the failure path uploads), not only after a
    // successful script — and before a merge rebuild reads the transcript.
    const fin = SRC.slice(SRC.indexOf('scriptStartedAt = Date.now();'));
    check("O2 tripwire: remap in finally, success or not, then the merge rebuild, then the copy deleted",
      /\} finally \{[\s\S]{0,400}if \(transcribeCopy && scriptStartedAt > 0\) \{\s*try \{\s*remapCutTranscriptFile\(audioFile, transcribeCopy\.cuts, \{ since: scriptStartedAt,[\s\S]{0,1000}rebuildMergeAfterReprocess\([\s\S]{0,2400}if \(transcribeCopy\) \{ try \{ fs\.unlinkSync\(transcribeCopy\.file\)/.test(fin)
      && !/scriptOk = true;[\s\S]{0,300}remapCutTranscript/.test(fin));
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 3. The CLI's busy guard resolves file stems before asking the statuses
  //    (keyed by event id) — a take still in post-processing is not merged.
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-o3-'));
    const mkTake = (stem, id) => { const b = path.join(dir, stem); fs.writeFileSync(`${b}.m4a`, 'x'); M.writeSegmentInfo(`${b}.m4a`, { eventId: id, title: 'Weekly', meetCode: null, startedAt: at('10:00'), endedAt: at('10:30'), reason: 'x' }); return b; };
    const t1 = mkTake('2026-12-18_1000__Weekly__cal-1', 'cal-1');
    const t2 = mkTake('2026-12-18_1045__Weekly__cal-1', 'cal-1');
    mkTake('2026-12-18_1100__x__meet-z', 'meet-z');
    const st = [{ eventId: 'cal-1', audioFile: `${t2}.m4a`, state: 'processing' }, { eventId: 'meet-z', state: 'done' }];
    check('P3: a file stem naming the take in post-processing is busy; the other take of that event is not',
      eq(M.busySelectors([path.basename(t1), path.basename(t2)], dir, st), [path.basename(t2)]));
    check('P3: an event id whose take is busy is busy; finished ones are not', eq(M.busySelectors(['cal-1', 'meet-z'], dir, st), ['cal-1']));
    check('P3: a status with no audio file matches by event id (stem resolved first)',
      eq(M.busySelectors(['2026-12-18_1100__x__meet-z', 'meet-q'], dir, [{ eventId: 'meet-z', state: 'recording' }, { eventId: 'meet-q', state: 'uploading' }]), ['2026-12-18_1100__x__meet-z', 'meet-q']));
    check('P3 tripwire: mergeRecordingsCli asks busySelectors with every status',
      /const busy = busySelectors\(eventIds, recordingsDir\(\), \[\.\.\.recordings\.values\(\)\]\);\s*if \(busy\.length > 0 && !opts\.dryRun\)/.test(SRC));
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 4. Re-process of a merge's primary: its new transcription becomes its
  //    original, the merge is rebuilt and needs its summary again.
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-o4-'));
    const bA = mk(dir, 'meet-a', '09:00', '09:30', { summary: true });
    mk(dir, 'meet-b', '09:32', '10:00');
    M.mergeSegmentsFor({ dir, eventIds: ['meet-a', 'meet-b'], gapMinutes: 1e9, overlayNotes: {}, tzOffsetMin: TZ });
    M.markMergeSummarized(bA);
    const merged0 = read(`${bA}.transcript.txt`);
    const info = () => JSON.parse(read(`${bA}.merge.json`));
    // Nothing new on disk (the run failed before transcribing): nothing happens.
    const since0 = Date.now() + 60_000;
    check('P4: no fresh transcript → nothing adopted', M.rebuildMergeAfterReprocess(`${bA}.m4a`, { since: since0, summaryOk: false, overlayNotes: {}, tzOffsetMin: TZ }) === null
      && read(`${bA}.transcript.txt`) === merged0 && read(`${bA}.segment-transcript.txt`) === '[00:01] Me: in meet-a\n');
    // What post-meet.sh leaves after re-processing A alone (transcript + its summary).
    const since = Date.now() - 1000;
    fs.writeFileSync(`${bA}.transcript.txt`, '[00:02] Me: A transcribed again\n');
    fs.writeFileSync(`${bA}.summary.md`, 'summary of A alone, v2\n'); fs.writeFileSync(`${bA}.note.json`, '{"summary":["A v2"]}');
    const plan = M.rebuildMergeAfterReprocess(`${bA}.m4a`, { since, summaryOk: true, overlayNotes: {}, tzOffsetMin: TZ });
    const t = read(`${bA}.transcript.txt`);
    check('P4: the new transcription replaces the kept original', read(`${bA}.segment-transcript.txt`) === '[00:02] Me: A transcribed again\n');
    check('P4: the merge is rebuilt from it (new A + B, not the old A)', plan?.written === true && t.includes('A transcribed again') && t.includes('in meet-b') && !t.includes('in meet-a'), t);
    check('P4: the rebuilt merge is not summarized yet; up-to-date check agrees', info().summarized === false
      && !M.mergeSegmentsFor({ dir, eventIds: ['meet-a', 'meet-b'], gapMinutes: 1e9, overlayNotes: {}, tzOffsetMin: TZ, dryRun: true }).upToDate);
    check('P4: the new own summary + note are the kept copies (unmerge restores those)', read(`${bA}.segment-summary.md`) === 'summary of A alone, v2\n' && read(`${bA}.segment-note.json`) === '{"summary":["A v2"]}');
    // Summary step failed: transcript adopted, the (merged) summary on disk is not.
    fs.writeFileSync(`${bA}.summary.md`, 'merged summary\n');
    fs.writeFileSync(`${bA}.transcript.txt`, '[00:03] Me: A third time\n');
    M.rebuildMergeAfterReprocess(`${bA}.m4a`, { since, summaryOk: false, overlayNotes: {}, tzOffsetMin: TZ });
    check('P4: summary failed → transcript adopted, kept summary untouched', read(`${bA}.segment-transcript.txt`) === '[00:03] Me: A third time\n'
      && read(`${bA}.segment-summary.md`) === 'summary of A alone, v2\n' && read(`${bA}.transcript.txt`).includes('in meet-b'));
    // A merged transcript is never taken for the primary's own.
    const before = read(`${bA}.segment-transcript.txt`);
    fs.utimesSync(`${bA}.transcript.txt`, new Date(), new Date());
    check('P4: a merged transcript.txt is never adopted as the original', M.rebuildMergeAfterReprocess(`${bA}.m4a`, { since, summaryOk: true, overlayNotes: {}, tzOffsetMin: TZ }) === null
      && read(`${bA}.segment-transcript.txt`) === before);
    // A member re-processed: its own transcript changed → the merge holding it is rebuilt.
    M.markMergeSummarized(bA);
    const bB = path.join(dir, '2026-12-18_0932__tcb-hwaf-dzn__meet-b');
    check('P4 member: B\'s transcript not written by this run (older than its start) → nothing rebuilt',
      M.rebuildMergeAfterReprocess(`${bB}.m4a`, { since: Date.now() + 60_000, summaryOk: true, overlayNotes: {}, tzOffsetMin: TZ }) === null && info().summarized === true);
    fs.writeFileSync(`${bB}.transcript.txt`, '[00:04] Me: B transcribed again\n');
    const pm = M.rebuildMergeAfterReprocess(`${bB}.m4a`, { since, summaryOk: true, overlayNotes: {}, tzOffsetMin: TZ });
    check('P4 member: re-processing B rebuilds A\'s merge with B\'s new transcript', pm?.written === true && pm.primary?.eventId === 'meet-a'
      && read(`${bA}.transcript.txt`).includes('B transcribed again') && read(`${bA}.transcript.txt`).includes('A third time') && info().summarized === false
      && read(`${bB}.transcript.txt`) === '[00:04] Me: B transcribed again\n');
    check('P4: not a merge record → null', M.rebuildMergeAfterReprocess(path.join(dir, 'nope.m4a'), { since, summaryOk: true, overlayNotes: {} }) === null);
    // --into record: re-processing transcribes the first segment's audio into it — rebuilt from the members.
    M.unmergeSegments(dir, 'meet-a');
    M.mergeSegmentsFor({ dir, eventIds: ['meet-a', 'meet-b'], gapMinutes: 1e9, overlayNotes: {}, tzOffsetMin: TZ, into: { eventId: 'cal-r', title: 'Plan' } });
    const rec = path.join(dir, '2026-12-18_0900__Plan__cal-r');
    fs.writeFileSync(`${rec}.transcript.txt`, '[00:02] Me: only the first audio\n');
    const p2 = M.rebuildMergeAfterReprocess(`${rec}.m4a`, { since, summaryOk: true, overlayNotes: {}, tzOffsetMin: TZ });
    check('P4 --into: rebuilt from the members, no own copies made', p2?.written === true && read(`${rec}.transcript.txt`).includes('B transcribed again') && !read(`${rec}.transcript.txt`).includes('only the first audio')
      && !fs.existsSync(`${rec}.segment-transcript.txt`) && JSON.parse(read(`${rec}.merge.json`)).into === true);
    check('P4 tripwire: postProcess adopts a fresh transcription of a merge record (summary or not), then runs the merged summary',
      /\} finally \{[\s\S]{0,1000}if \(!summaryOnly && scriptStartedAt > 0\) \{\s*try \{\s*const overlayNotes = getNotesOverlayFile\(\)\.notes as unknown as Record<string, Record<string, unknown>>;\s*reprocessedMerge = rebuildMergeAfterReprocess\(audioFile, \{ since: scriptStartedAt, summaryOk: scriptOk, overlayNotes \}\);/.test(SRC)
      && /scriptStartedAt = Date\.now\(\);\s*const run = \(extras: NodeJS\.ProcessEnv\): Promise<string> => execScript\(/.test(SRC) && /const stdout = await run\([^;]*\);\s*scriptOk = true;/.test(SRC)
      && /const follow = reprocessFollowUp\(reprocessedMerge as MergePlan \| null, audioFile, accountId\);\s*if \(follow\.mergedSummary\) \{[\s\S]{0,120}void summarizeMerge\(primary, follow\.mergedAccountId[,)]/.test(SRC));
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 6. The primary's own summary + note.json are kept and restored, like its transcript.
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-o6-'));
    const bA = mk(dir, 'meet-a', '09:00', '09:30', { summary: true });
    mk(dir, 'meet-b', '09:32', '10:00', { summary: true });
    const own = { s: read(`${bA}.summary.md`), n: read(`${bA}.note.json`) };
    M.mergeSegmentsFor({ dir, eventIds: ['meet-a', 'meet-b'], gapMinutes: 1e9, overlayNotes: {}, tzOffsetMin: TZ });
    // what the merged summary run writes over the primary's own
    fs.writeFileSync(`${bA}.summary.md`, '## TL;DR\nmerged summary\n'); fs.writeFileSync(`${bA}.note.json`, '{"summary":["merged"]}');
    check('P6: merge backs up the primary\'s own summary and note.json', read(`${bA}.segment-summary.md`) === own.s && read(`${bA}.segment-note.json`) === own.n);
    M.mergeSegmentsFor({ dir, eventIds: ['meet-a', 'meet-b'], gapMinutes: 1e9, overlayNotes: {}, tzOffsetMin: TZ, force: true });
    check('P6: a rebuild keeps the first backup (never backs up the merged summary)', read(`${bA}.segment-summary.md`) === own.s && read(`${bA}.segment-note.json`) === own.n);
    const dryUn = M.unmergeSegments(dir, 'meet-a', { dryRun: true });
    check('P6 dry-run unmerge: says it restores, writes nothing', dryUn.lines.some((l) => /restore meet-a's own summary/.test(l)) && read(`${bA}.summary.md`).includes('merged summary'));
    const un = M.unmergeSegments(dir, 'meet-a');
    check('P6 unmerge: own summary + note.json restored, no re-summarize needed, restored files re-uploaded', un.ok && read(`${bA}.summary.md`) === own.s && read(`${bA}.note.json`) === own.n
      && un.resummarize === null && un.reupload?.eventId === 'meet-a' && !fs.existsSync(`${bA}.segment-summary.md`) && !fs.existsSync(`${bA}.segment-note.json`));
    // A merge made before backups existed: unmerge re-summarizes, as it did.
    M.mergeSegmentsFor({ dir, eventIds: ['meet-a', 'meet-b'], gapMinutes: 1e9, overlayNotes: {}, tzOffsetMin: TZ });
    fs.rmSync(`${bA}.segment-summary.md`); fs.rmSync(`${bA}.segment-note.json`);
    const un2 = M.unmergeSegments(dir, 'meet-a');
    check('P6 unmerge without a backup: re-summarize as before', un2.ok && un2.resummarize?.eventId === 'meet-a' && un2.reupload === null);
    fs.rmSync(dir, { recursive: true, force: true });
    // Retired primary: B+C (B's merged summary), then A+B+C → B gets its own back.
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-o6b-'));
    const rA = mk(dir2, 'meet-a', '09:00', '09:30', { transcript: false });
    const rB = mk(dir2, 'meet-b', '09:32', '10:00', { summary: true });
    mk(dir2, 'meet-c', '10:02', '10:30');
    const ownB = read(`${rB}.summary.md`);
    auto(dir2, 'meet-c');
    fs.writeFileSync(`${rB}.summary.md`, 'merged B+C\n');
    fs.writeFileSync(`${rA}.transcript.txt`, '[00:01] Me: in meet-a\n');
    auto(dir2, 'meet-a');
    check('P6 tripwire: the unmerge CLI uploads a restored note (no re-summarize)',
      /if \(plan\.reupload\) \{[\s\S]{0,300}await uploadPending\(plan\.reupload\.audioFile\)/.test(SRC));
    check('P6 retire: the earlier primary gets its own summary back', read(`${rB}.summary.md`) === ownB && !fs.existsSync(`${rB}.segment-summary.md`));
    fs.rmSync(dir2, { recursive: true, force: true });
  }

  // 7 + 9. Notes: the merged note is the event's row (not a larger take the
  //    merge left out), and it reads as long as its segments together.
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-o7-'));
    const take = (stem, f, t, audio, text) => {
      const b = path.join(dir, stem);
      fs.writeFileSync(`${b}.m4a`, audio); if (text) fs.writeFileSync(`${b}.transcript.txt`, text);
      M.writeSegmentInfo(`${b}.m4a`, { eventId: 'cal-1', title: 'Weekly', meetCode: null, startedAt: at(f), endedAt: at(t), reason: 'x' });
      return b;
    };
    const t1 = take('2026-12-18_1000__Weekly__cal-1', '10:00', '10:30', 'a'.repeat(30), '[00:05] Me: first\n[29:50] SPK1: end\n');
    const t2 = take('2026-12-18_1032__Weekly__cal-1', '10:32', '10:57', 'b'.repeat(25), '[00:07] Me: second\n[24:40] SPK1: end\n');
    const t3 = take('2026-12-18_1100__Weekly__cal-1', '11:00', '11:40', 'c'.repeat(400), null);   // largest, transcription failed
    const recents = [t1, t2, t3].map((b) => ({ baseName: path.basename(b), audioFile: `${b}.m4a`, sizeBytes: fs.statSync(`${b}.m4a`).size }));
    const pick = (merges) => {
      const sup = M.supersededTakes(dir);
      return recents.filter((r) => !sup.has(r.baseName)).reduce((best, r) => (!best || M.betterNoteTake(r, best, merges) ? r : best), null)?.baseName;
    };
    check('P7 before any merge: the largest take wins, as on main (a failed long capture is not hidden)', pick(M.hasMergeRecords(dir)) === path.basename(t3));
    const m = M.mergeSegmentsFor({ dir, eventIds: [path.basename(t1), path.basename(t2)], gapMinutes: 1e9, overlayNotes: {}, tzOffsetMin: TZ });
    check('P7: after the merge the primary carries the row and the opened note, not the larger take without a transcript',
      m.written && pick(M.hasMergeRecords(dir)) === path.basename(t1), pick(true));
    check('P7 tripwire: the Notes list and the opened note both pick through betterNoteTake', (() => {
      const ns = fs.readFileSync(path.join(ROOT, 'src/main/notesStore.ts'), 'utf8');
      return /\.reduce<[^>]+>\(\(best, r\) => \(!best \|\| betterNoteTake\(r, best, merges\) \? r : best\), null\)/.test(ns)
        && /if \(prev && !betterNoteTake\(r, prev, merges\)\) continue;/.test(ns) && !/winnerSize/.test(ns);
    })());
    const d = M.mergeAwareDuration(`${t1}.m4a`);
    check('P9: a merged note reads as long as its segments together (30 + 25 min)', d && d.seconds === 55 * 60, JSON.stringify(d));
    M.unmergeSegments(dir, path.basename(t1));
    check('P9: unmerged → its own transcript again (null: read transcript.txt)', M.mergeAwareDuration(`${t1}.m4a`) === null);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 8. The merged summary's prompt agrees with the merged transcript's note
  //    on speaker labels; every other prompt is unchanged.
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-o8-'));
    const stub = (name, body) => { const f = path.join(dir, name); fs.writeFileSync(f, body, { mode: 0o755 }); return f; };
    const claude = stub('claude', `#!/bin/bash\ncat > "$PROMPT_OUT"\necho "## TL;DR"\necho "ok"\n`);
    const whisper = stub('whisper', '#!/bin/bash\nexit 1\n');
    const model = path.join(dir, 'model.bin'); fs.writeFileSync(model, 'x');
    const promptFor = (name, text, extra = {}) => {
      const b = path.join(dir, name);
      fs.writeFileSync(`${b}.m4a`, 'x'); fs.writeFileSync(`${b}.transcript.txt`, text);
      const out = path.join(dir, `${name}.prompt`);
      const r = spawnSync('/bin/bash', [path.join(ROOT, 'tools/recording/post-meet.sh'), `${b}.m4a`, 'Weekly'], {
        cwd: dir, encoding: 'utf8',
        env: { PATH: process.env.PATH, HOME: dir, YCAL_SUMMARY_ONLY: '1', YCAL_CLAUDE_BIN: claude, YCAL_WHISPER_BIN: whisper, YCAL_WHISPER_MODEL: model, PROMPT_OUT: out, ...extra },
      });
      return { code: r.status, prompt: fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : '', err: r.stderr };
    };
    const SAME = 'each [SPKn] consistently refers to the same person throughout.';
    const plain = promptFor('plain', '[00:01] SPK1: hello\n[00:05] SPK2: hi\n');
    const merged = promptFor('merged', C.mergeTranscripts([
      { segment: { eventId: 'meet-a', title: '', meetCode: null, startedAt: at('09:00'), endedAt: at('09:30') }, text: '[00:01] SPK1: hello\n' },
      { segment: { eventId: 'meet-b', title: '', meetCode: null, startedAt: at('09:32'), endedAt: at('10:00') }, text: '[00:01] SPK1: again\n' },
    ], TZ));
    const outside = (p) => p.replace(/```[\s\S]*?```/, '```…```');   // the prompt minus the transcript itself
    check('P8: a plain summary prompt is unchanged ("same person throughout")', plain.code === 0 && plain.prompt.includes(SAME), plain.err.slice(-400));
    check('P8: the merged summary prompt says labels are per segment, never "the same person throughout"', merged.code === 0
      && !merged.prompt.includes('same person throughout') && /per segment \(S1·SPK1, S2·SPK1, …\)[^\n]*S1·SPK1 and S2·SPK1 are NOT known to be the same person/.test(outside(merged.prompt)),
      merged.err.slice(-400));
    check('P8: …the rest of the merged prompt is the plain one', outside(merged.prompt).replace(/the labels are per segment \(S1·SPK1[^\n]*?another's\./, SAME) === outside(plain.prompt), outside(merged.prompt));
    // A prompt file (custom template, or the default with a glossary) gets the same treatment.
    const tmpl = path.join(dir, 'custom.txt');
    fs.writeFileSync(tmpl, 'Notes for __TITLE__.\nWhen the transcript contains [SPK1]/[SPK2]/… labels, each [SPKn] consistently refers to the same person throughout.\n__CONTEXT__\n__TRANSCRIPT__\n');
    const custom = promptFor('merged2', read(path.join(dir, 'merged.transcript.txt')), { YCAL_SUMMARY_PROMPT: tmpl });
    check('P8: a prompt file with the sentence is corrected for a merged transcript too', custom.code === 0 && !custom.prompt.includes('same person throughout') && custom.prompt.includes('NOT known to be the same person'));
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 10. Write order: the record before the merged transcript, so a quit
  //     between the two never leaves a merged transcript unmerge refuses.
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-o10-'));
    const bA = mk(dir, 'meet-a', '09:00', '09:30');
    mk(dir, 'meet-b', '09:32', '10:00');
    const own = read(`${bA}.transcript.txt`);
    fs.chmodSync(`${bA}.transcript.txt`, 0o444);   // the merged-transcript write fails (stands in for a quit)
    let threw = false;
    try { M.mergeSegmentsFor({ dir, eventIds: ['meet-a', 'meet-b'], gapMinutes: 1e9, overlayNotes: {}, tzOffsetMin: TZ }); } catch { threw = true; }
    fs.chmodSync(`${bA}.transcript.txt`, 0o644);
    const un = M.unmergeSegments(dir, 'meet-a');
    check('P10 plain: stopped at the transcript write → the record is there, unmerge undoes it', threw && un.ok && read(`${bA}.transcript.txt`) === own
      && !fs.existsSync(`${bA}.merge.json`) && !fs.existsSync(`${bA}.segment-transcript.txt`), un.refused);
    // --into: stopped before the record's transcript → the same merge can be run again.
    const rec = path.join(dir, '2026-12-18_0900__Plan__cal-x');
    fs.mkdirSync(`${rec}.transcript.txt`);
    threw = false;
    try { M.mergeSegmentsFor({ dir, eventIds: ['meet-a', 'meet-b'], gapMinutes: 1e9, overlayNotes: {}, tzOffsetMin: TZ, into: { eventId: 'cal-x', title: 'Plan' } }); } catch { threw = true; }
    fs.rmdirSync(`${rec}.transcript.txt`);
    const again = M.mergeSegmentsFor({ dir, eventIds: ['meet-a', 'meet-b'], gapMinutes: 1e9, overlayNotes: {}, tzOffsetMin: TZ, into: { eventId: 'cal-x', title: 'Plan' }, force: true });
    check('P10 --into: stopped half-way → the record is recognised, running it again completes it', threw && again.written && fs.existsSync(`${rec}.merge.json`)
      && read(`${rec}.transcript.txt`).includes('in meet-b'), again.refused);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ── Q. closing PR: stop-rule leftovers after PR #26 ①–⑤ ─────────────────
{
  const CD = 3 * MIN;
  const t0 = Date.parse('2026-12-21T02:00:00Z');
  const newBook = () => SFB.createStartFailureBook({ cooldownMs: CD });
  const app = { urlCode: undefined, title: 'com.google.meet', source: 'bundle' };
  // ① A Meet app's key follows a mic session that outlives a short mic gap.
  {
    let m = C.appMicSession(null, t0, t0);
    const steps = [m.id];
    m = C.appMicSession(m, null, t0 + 30_000); steps.push(m?.id);              // probe answered null
    m = C.appMicSession(m, t0 + 60_000, t0 + 60_000); steps.push(m?.id);      // held again, new micHeldSince
    m = C.appMicSession(m, t0 + 60_000, t0 + 5 * MIN); steps.push(m?.id);     // still held
    const quiet = C.appMicSession(m, null, t0 + 5 * MIN + C.APP_MIC_GAP_MS);  // not held for the whole gap
    const after = C.appMicSession(m, t0 + 5 * MIN + C.APP_MIC_GAP_MS, t0 + 5 * MIN + C.APP_MIC_GAP_MS);
    check('Q①: appMicSession keeps its id across a short mic gap; a gap ≥ APP_MIC_GAP_MS (10 min) ends it — a new id, or none while the mic stays off',
      eq(steps, [t0, t0, t0, t0]) && quiet === null && after.id === t0 + 5 * MIN + C.APP_MIC_GAP_MS && C.APP_MIC_GAP_MS === 10 * MIN
      && C.appMicSession(null, null, t0) === null, JSON.stringify({ steps, quiet, after }));
  }
  {
    // Two meetings in the Meet app, driven through the book as the recorder does.
    const b = newBook();
    const at = (ms, micHeldSince) => { b.observe({ source: 'bundle', micHeldSince }, ms); return b.keyFor(app); };
    const k1 = at(t0, t0);
    const f1 = b.noteFailure({ eventId: 'meet-1', key: k1, now: t0, manual: false });
    const kGap = at(t0 + 40_000, null);                       // mic released while muted
    const kBack = at(t0 + 4 * MIN, t0 + 4 * MIN);             // mic back: the detector's micHeldSince changed
    const f2 = b.noteFailure({ eventId: 'meet-2', key: kBack, now: t0 + 4 * MIN, manual: false });
    check('Q①: one Meet-app call with a short mic gap keeps its key — the count goes on, no second notification',
      k1 === `app:bundle:${t0}` && kGap === k1 && kBack === k1 && f1.notify && !f2.notify && f2.count === 2, JSON.stringify({ k1, kGap, kBack, f2 }));
    b.noteFailure({ eventId: 'meet-3', key: k1, now: t0 + 8 * MIN, manual: false });
    const third = b.gate(k1, t0 + 20 * MIN);
    at(t0 + 9 * MIN, null);
    const kNext = at(t0 + 30 * MIN, t0 + 30 * MIN);           // next meeting after a long gap
    check('Q①: after a long mic gap the next Meet-app meeting has its own key; three failures never block a Meet-app key',
      third === 'allow' && kNext !== k1 && b.gate(kNext, t0 + 30 * MIN) === 'allow', JSON.stringify({ third, kNext }));
    b.clearOnLeave();
    check('Q①: leaving the Meet clears the mic session (no session yet → na)', b.keyFor(app) === 'app:bundle:na' && b.record(k1) === undefined);
    const tab = newBook();
    tab.observe({ source: 'title', micHeldSince: t0 }, t0);
    check('Q①: browser-tab and room keys do not use the mic session',
      tab.keyFor({ urlCode: undefined, title: 'Meet - Weekly sync', source: 'title' }) === C.failureKey(null, 'Weekly sync')
      && tab.keyFor({ urlCode: 'abc-defg-hij', title: 'x', source: 'chrome' }) === 'room:abc-defg-hij');
  }
  {
    // Back-to-back in the Meet app (mira): the first meeting fails more than
    // three times; the second joins within 5 min — the same mic session.
    const b = newBook();
    const at = (ms, micHeldSince) => { b.observe({ source: 'bundle', micHeldSince }, ms); return b.keyFor(app); };
    let now = t0;
    const k = at(now, t0);
    const notes = [];
    for (let n = 1; n <= 4; n++) {                            // four failures, each at the earliest allowed retry
      for (let guard = 0; b.gate(k, now) !== 'allow' && guard < 7200; guard++) now += 1000;   // ≤ 2 h, so a block fails the check instead of hanging
      at(now, t0);                                            // the detector keeps reporting the held mic
      notes.push(b.noteFailure({ eventId: `meet-a${n}`, key: k, now, manual: false }).notify);
    }
    const lastFail = now;
    at(lastFail + 60_000, null);                              // first meeting ends: mic let go
    const k2 = at(lastFail + 4 * MIN, lastFail + 4 * MIN);     // second meeting joins within 5 min
    const wait = b.retryAfterMs(k2);
    const before = b.gate(k2, lastFail + wait - 1000);
    const due = b.gate(k2, lastFail + wait);
    const n5 = b.noteFailure({ eventId: 'meet-b1', key: k2, now: lastFail + wait, manual: false });
    check('Q①: Meet app back-to-back — after the first meeting fails 4×, the second (within 5 min, same session) is tried again when the next wait runs out; one notification in all',
      k2 === k && wait === 6 * MIN && before === 'cooldown' && due === 'allow' && eq(notes, [true, false, false, false]) && n5.notify === false,
      JSON.stringify({ k, k2, wait, before, due, notes }));
  }
  check('Q① tripwire: every inMeet signal advances the mic session; the key comes from the book',
    /const backCode = signalMeetCode\(signalRoomCode\(signal\), signal\.title\);[\s\S]{0,200}failureBook\.observe\(signal, Date\.now\(\)\);/.test(SRC)
    && /return failureBook\.keyFor\(\{ urlCode: signalCode, title: signal\.title, source: signal\.source \}\);/.test(SRC)
    && !/micHeldSince: signal\.micHeldSince \}\)/.test(SRC));
  // ② A key that never gives up backs off; one failed row per key.
  {
    const b = newBook();
    const na = b.keyFor(app);
    const waits = [];
    let now = t0;
    for (let n = 1; n <= 8; n++) {
      b.noteFailure({ eventId: `meet-${n}`, key: na, now, manual: false });
      let w = CD;                                // smallest wait that the gate lets through, in CD steps of 1 s
      for (let guard = 0; b.gate(na, now + w) !== 'allow' && guard < 7200; guard++) w += 1000;
      waits.push(w / MIN);
      now += w;
    }
    check('Q②: a Meet-app key never gives up but backs off after three failures — 3, 3, 3, 6, 12, 24, 30, 30 min',
      na === 'app:bundle:na' && eq(waits, [3, 3, 3, 6, 12, 24, 30, 30]) && b.retryAfterMs(na) === 30 * MIN, JSON.stringify(waits));
    const capped = newBook();
    for (let n = 0; n < 3; n++) capped.noteFailure({ eventId: `e${n}`, key: 'room:abc-defg-hij', now: t0 + n * CD, manual: false });
    check('Q②: a capped key still gives up after three (no backoff in its place)', capped.gate('room:abc-defg-hij', t0 + 10 * 60 * MIN) === 'blocked'
      && C.startFailureBackoffMs(1, CD) === CD && C.startFailureBackoffMs(4, CD) === 2 * CD);
  }
  {
    const b = newBook();
    const rows = new Map();
    const fail = (eventId, key, manual = false) => {
      rows.set(eventId, { state: 'failed' });
      const r = b.noteFailure({ eventId, key, now: t0, manual });
      SFB.pruneFailedRow(rows, r.dropRow);
    };
    fail('meet-1', 'app:bundle:na');
    fail('meet-2', 'app:bundle:na');
    fail('meet-3', 'room:abc-defg-hij');
    fail('meet-4', 'app:bundle:na');
    check('Q②: a failed start drops the earlier failed row of the same key — one row per key, other keys untouched', eq([...rows.keys()], ['meet-3', 'meet-4']));
    rows.set('meet-4', { state: 'recording' });   // e.g. a later start of that event took the row
    fail('meet-5', 'app:bundle:na');
    fail('cal-1', 'room:abc-defg-hij', true);     // a manual failure is the user's own: kept, and not tracked
    fail('meet-6', 'room:abc-defg-hij');
    check('Q②: a row that is no longer failed is not dropped; a manual failure row is kept',
      eq([...rows.keys()], ['meet-4', 'meet-5', 'cal-1', 'meet-6']) && rows.get('meet-4').state === 'recording', JSON.stringify([...rows.keys()]));
  }
  check('Q② tripwire: a failed start drops the earlier failed row, then pushes the status; the log names the real wait',
    /const failed = failureBook\.noteFailure\(\{ eventId: ev\.id, key: fKey, now: Date\.now\(\), manual: untracked \}\);[\s\S]{0,300}if \(pruneFailedRow\(recordings, failed\.dropRow\)\)[^\n]*\n\s*pushStatus\(\);/.test(SRC)
    && /retry after \$\{failureBook\.retryAfterMs\(meetFailureKey\(signal, signalCode\)\) \/ 1000\}s/.test(SRC));
  // ③ The keys a recording is known by survive a relaunch.
  {
    // Started from a title-only signal, attributed to a calendar event (code
    // abc-defg-hij, a guess); then the real room xyz-wxyz-xyz was adopted.
    const keys = ['title:Meet - Weekly sync', 'room:xyz-wxyz-xyz'];
    const meta = JSON.parse(JSON.stringify({ meetCode: 'abc-defg-hij', roomUnconfirmed: false, meetKeys: C.recordingKeysForMeta(keys) }));
    const restored = C.recordingKeysFromMeta(meta.meetKeys);
    const graceBack = (sessionKeys) => {
      const codes = C.graceSessionCodes(meta.meetCode, sessionKeys, meta.roomUnconfirmed, false);
      const urlCode = 'xyz-wxyz-xyz', title = 'Meet - Weekly sync';
      const backCode = C.signalMeetCode(urlCode, title);
      const facts = C.graceFactsFor({ urlCode, title, backCode, session: { roomUnconfirmed: meta.roomUnconfirmed, meetCodeFromTitle: false }, micInCall: true, backLeftRecently: false });
      return C.gateGraceSplit({ graceSplit: true }, () => C.judgeGraceReturnKeys(codes, backCode, sessionKeys, P.resumeKeys(urlCode, title, 'chrome'), facts));
    };
    check('Q③: after a relaunch the restored keys (incl. the adopted room) make the real room\'s grace return a resume; without them it split the meeting',
      eq(restored, keys) && graceBack(restored) === 'resume' && graceBack([]) === 'split', JSON.stringify({ restored, with: graceBack(restored), without: graceBack([]) }));
    check('Q③: meta keys — missing / malformed → none, duplicates once',
      eq(C.recordingKeysFromMeta(undefined), []) && eq(C.recordingKeysFromMeta('room:x'), []) && eq(C.recordingKeysFromMeta(['room:a', 3, null, '', 'room:a']), ['room:a'])
      && eq(C.recordingKeysForMeta(undefined), []));
  }
  check('Q③ tripwire: the meta carries the recording\'s keys (rewritten on adoption) and recovery restores them',
    /meetKeys: recordingKeysForMeta\(activeMeetKeysByEventId\.get\(s\.eventId\)\),/.test(SRC)
    && /const meetKeys = recordingKeysFromMeta\(meta\.meetKeys\);\s*if \(meetKeys\.length > 0\) activeMeetKeysByEventId\.set\(eventId, meetKeys\);/.test(SRC)
    && /activeMeetKeysByEventId\.set\(s\.eventId, sessionKeys\);[\s\S]{0,200}persistRecordingMeta\(s\);/.test(SRC));
  // ④ A code is guessed only when it came from a meeting NAME.
  {
    const f = (urlCode, title) => C.graceFactsFor({ urlCode, title, backCode: C.signalMeetCode(urlCode, title), session: { roomUnconfirmed: false, meetCodeFromTitle: false }, micInCall: true, backLeftRecently: false });
    check('Q④: guessed — a spaced / cased name reads like a code; not guessed — a canonical hyphenated code in the title, a URL / probe code, no code',
      f(undefined, 'Meet - Eng Team Hub').signalCodeGuessed === true && f(undefined, 'Meet - xyz abcd efg').signalCodeGuessed === true
      && f(undefined, 'Meet - abc-defg-hij').signalCodeGuessed === false && f(undefined, 'abc-defg-hij').signalCodeGuessed === false
      && f('abc-defg-hij', 'Meet - Eng Team Hub').signalCodeGuessed === false && f(undefined, 'Meet - Weekly sync').signalCodeGuessed === false);
    // A link-confirmed segment; the tab comes back title-only as another real room.
    const codes = ['tcb-hwaf-dzn'], sessionKeys = ['room:tcb-hwaf-dzn'];
    const title = 'Meet - xyz-wxyz-xyz';
    const backCode = C.signalMeetCode(undefined, title);
    const facts = f(undefined, title);
    check('Q④: a link-confirmed segment + a real hyphenated code in a title-only signal is another meeting (split), not a guess',
      C.judgeGraceReturnKeys(codes, backCode, sessionKeys, P.resumeKeys(undefined, title, 'title'), facts) === 'split'
      && facts.sessionCodeConfirmed === true
      && C.graceFactsFor({ urlCode: undefined, title, backCode, session: null, micInCall: true, backLeftRecently: false }).sessionCodeConfirmed === false);
  }
  check('Q④ tripwire: the recorder builds the grace facts only through graceFactsFor',
    (SRC.match(/graceFactsFor\(/g) || []).length === 1 && !/signalCodeGuessed:/.test(SRC));
  // ⑤ The bookkeeping, driven through the module meetRecorder calls.
  {
    const b = newBook();
    // A title-only signal ("Meet - Weekly sync") picked a calendar event with its own code.
    const sig = { urlCode: undefined, title: 'Meet - Weekly sync', source: 'title' };
    const key = b.keyFor(sig);
    const eventKey = C.failureKey('abc-defg-hij', 'Weekly sync');
    const gates = [];
    let now = t0;
    for (let n = 0; n < 3; n++) {
      gates.push(b.gate(key, now));
      b.noteFailure({ eventId: 'cal-1', key, now, manual: false });
      gates.push(b.gate(key, now + CD - 1));
      now += CD;
    }
    check('Q⑤: a title-only signal that picked a calendar event fails 3× → blocked under the signal key (the event\'s own key is never the one held)',
      eq(gates, ['allow', 'cooldown', 'allow', 'cooldown', 'allow', 'blocked']) && b.gate(key, now + 60 * MIN) === 'blocked'
      && b.record(eventKey) === undefined && key !== eventKey, JSON.stringify(gates));
    b.manualDoOver('cal-1', eventKey);
    check('Q⑤: a manual do-over of that event clears the auto key it failed under', b.gate(key, now) === 'allow' && b.record(key) === undefined);
    b.noteFailure({ eventId: 'meet-9', key, now, manual: false });
    b.noteFailure({ eventId: 'meet-10', key, now: now + CD, manual: false });
    const cleared = b.noteStarted('meet-11', key);
    b.noteFailure({ eventId: 'meet-12', key, now: now + 2 * CD, manual: false });
    b.noteFailure({ eventId: 'meet-13', key, now: now + 3 * CD, manual: false });
    check('Q⑤: a start that works resets the count — two later failures do not give up', cleared && b.record(key).count === 2 && b.gate(key, now + 4 * CD) === 'allow');
    const m = b.noteFailure({ eventId: 'cal-2', key: 'room:qqq-wwww-eee', now, manual: true });
    check('Q⑤: a manual failure notifies but is not recorded', m.notify && b.record('room:qqq-wwww-eee') === undefined);
    b.noteFailure({ eventId: 'meet-14', key: 'room:abc-defg-hij', now, manual: false });
    b.clearOnLeave();
    check('Q⑤: leaving clears every record', b.record(key) === undefined && b.record('room:abc-defg-hij') === undefined && b.gate(key, now) === 'allow');
  }
  check('Q⑤ tripwire: meetRecorder keeps no start-failure state of its own — it calls startFailureBook only',
    !/\bstartFailures\b|failureKeyByEventId|noteStartFailure\(|startFailureGate\(|signalFailureKey\(/.test(SRC)
    && /const failureBook = createStartFailureBook\(\{ cooldownMs: ACTIVE_MEET_COOLDOWN_MS \}\);/.test(SRC));
}

// ── R. merge closeout: stale kept note, per-line edits, double counting, ─
//      the retried merged summary, Drive order, busy unmerge, retired members
{
  const TZ = 480;
  const at = (hm) => Date.parse(`2026-12-18T${hm}:00+08:00`);
  const mk = (dir, id, from, to, opts = {}) => {
    const b = path.join(dir, opts.stem ?? `2026-12-18_${from.replace(':', '')}__tcb-hwaf-dzn__${id}`);
    fs.writeFileSync(`${b}.m4a`, `audio ${id}`);
    if (opts.transcript !== false) fs.writeFileSync(`${b}.transcript.txt`, `[00:01] Me: in ${path.basename(b)}\n`);
    if (opts.summary) {
      fs.writeFileSync(`${b}.summary.md`, `## TL;DR\nown summary of ${id}\n`);
      fs.writeFileSync(`${b}.note.json`, JSON.stringify({ summary: [`own note of ${id}`] }));
    }
    M.writeSegmentInfo(`${b}.m4a`, { eventId: id, title: 'tcb-hwaf-dzn', meetCode: null, startedAt: at(from), endedAt: at(to), reason: 'x' });
    return b;
  };
  const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
  const plainMerge = (dir, ids, o = {}) => M.mergeSegmentsFor({ dir, eventIds: ids, gapMinutes: 1e9, overlayNotes: {}, tzOffsetMin: TZ, ...o });
  const info = (b) => JSON.parse(read(`${b}.merge.json`) || 'null');
  const marker = (b) => (fs.existsSync(`${b}.merged-into.json`) ? JSON.parse(read(`${b}.merged-into.json`)) : null);

  // 0. A successful re-process whose summary came back markdown-only (the
  //    post-meet.sh fallback removes note.json): the kept note goes too.
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-r0-'));
    const bA = mk(dir, 'meet-a', '09:00', '09:30', { summary: true });
    mk(dir, 'meet-b', '09:32', '10:00');
    plainMerge(dir, ['meet-a', 'meet-b']);
    fs.writeFileSync(`${bA}.summary.md`, 'merged summary\n'); fs.writeFileSync(`${bA}.note.json`, '{"summary":["merged"]}');
    M.markMergeSummarized(bA);
    const since = Date.now() - 1000;
    fs.writeFileSync(`${bA}.transcript.txt`, '[00:02] Me: A again\n');
    fs.writeFileSync(`${bA}.summary.md`, 'A alone, markdown only\n'); fs.rmSync(`${bA}.note.json`);
    M.rebuildMergeAfterReprocess(`${bA}.m4a`, { since, summaryOk: true, overlayNotes: {}, tzOffsetMin: TZ });
    check('R0: markdown-only re-process → the kept summary is the new one, the old kept note is gone',
      read(`${bA}.segment-summary.md`) === 'A alone, markdown only\n' && !fs.existsSync(`${bA}.segment-note.json`), read(`${bA}.segment-note.json`));
    fs.writeFileSync(`${bA}.note.json`, '{"summary":["merged v2"]}');   // the merged summary run writes one again
    const un = M.unmergeSegments(dir, 'meet-a');
    check('R0: unmerge then restores the markdown-only summary and leaves no structured note (notesStore would prefer it)',
      un.ok && read(`${bA}.summary.md`) === 'A alone, markdown only\n' && !fs.existsSync(`${bA}.note.json`));
    fs.rmSync(dir, { recursive: true, force: true });
    // The summary step failed: nothing of the summary is adopted, the kept note stays.
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-r0b-'));
    const cA = mk(dir2, 'meet-a', '09:00', '09:30', { summary: true });
    mk(dir2, 'meet-b', '09:32', '10:00');
    plainMerge(dir2, ['meet-a', 'meet-b']);
    const keptNote = read(`${cA}.segment-note.json`);
    fs.rmSync(`${cA}.note.json`);
    fs.writeFileSync(`${cA}.transcript.txt`, '[00:02] Me: A again\n');
    M.rebuildMergeAfterReprocess(`${cA}.m4a`, { since, summaryOk: false, overlayNotes: {}, tzOffsetMin: TZ });
    check('R0: summary step failed → the kept note is left alone', keptNote !== '' && read(`${cA}.segment-note.json`) === keptNote);
    fs.rmSync(dir2, { recursive: true, force: true });
  }

  // a. Per-line hand edits on the merged note (keyed by line number): a
  //    member's re-process does not rebuild the merge under them.
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-ra-'));
    const bA = mk(dir, 'meet-a', '09:00', '09:30', { summary: true });
    const bB = mk(dir, 'meet-b', '09:32', '10:00');
    plainMerge(dir, ['meet-a', 'meet-b']);
    M.markMergeSummarized(bA);
    const merged0 = read(`${bA}.transcript.txt`);
    const since = Date.now() - 1000;
    fs.writeFileSync(`${bB}.transcript.txt`, '[00:01] Me: B again\n[00:09] Me: and a new line\n');
    for (const [field, ov] of [['segHtml', { segHtml: { g3: '<b>fixed</b>' } }], ['segSpeakers', { segSpeakers: { g2: 'spk-2' } }], ['transcriptTouchedAt', { transcriptTouchedAt: 1766000000000 }]]) {
      const p = M.rebuildMergeAfterReprocess(`${bB}.m4a`, { since, summaryOk: true, overlayNotes: { 'meet-a': ov }, tzOffsetMin: TZ });
      check(`Ra: ${field} on the merged note → re-processing member B leaves the merge as it is (one line says why)`,
        p !== null && p.written === false && new RegExp(`per-line.*${field}`).test(p.refused ?? '') && read(`${bA}.transcript.txt`) === merged0 && info(bA).summarized === true,
        `${p?.written} ${p?.refused}`);
    }
    const emptyMaps = M.rebuildMergeAfterReprocess(`${bB}.m4a`, { since, summaryOk: true, overlayNotes: { 'meet-a': { segHtml: {}, segSpeakers: {} } }, tzOffsetMin: TZ });
    check('Ra: empty per-line maps are no edits → rebuilt', emptyMaps?.written === true && read(`${bA}.transcript.txt`).includes('B again'));
    M.markMergeSummarized(bA);
    fs.writeFileSync(`${bB}.transcript.txt`, '[00:01] Me: B a third time\n');
    const titled = M.rebuildMergeAfterReprocess(`${bB}.m4a`, { since, summaryOk: true, overlayNotes: { 'meet-a': { title: 'Renamed', summary: ['mine'], decisions: ['d'], actions: [{ text: 'x' }] } }, tzOffsetMin: TZ });
    check('Ra: title / summary / decisions / actions edits → still rebuilt', titled?.written === true && read(`${bA}.transcript.txt`).includes('B a third time') && info(bA).summarized === false);
    // The primary itself re-processed: its transcript.txt was already rewritten
    // under the edits (as for any re-processed note); the merge is rebuilt so
    // the other segments' speech comes back.
    fs.writeFileSync(`${bA}.transcript.txt`, '[00:02] Me: A again\n');
    const self = M.rebuildMergeAfterReprocess(`${bA}.m4a`, { since, summaryOk: true, overlayNotes: { 'meet-a': { segHtml: { g1: 'x' } } }, tzOffsetMin: TZ });
    check('Ra: the primary re-processed (edits or not) → rebuilt, B\'s speech back in the merged transcript', self?.written === true
      && read(`${bA}.transcript.txt`).includes('A again') && read(`${bA}.transcript.txt`).includes('B a third time'));
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // b. Each recorded minute counts once on this Mac: a merged note adds only
  //    the segments that are not listed as their own row.
  {
    const N = await load('src/shared/noteEvent.ts');
    const listed = (dir) => {
      const sup = M.supersededTakes(dir);
      return M.loadSegments(dir).filter((s) => !sup.has(s.key)).map((s) => {
        const d = M.mergeAwareDuration(s.audioFile);
        const sec = d && 'seconds' in d ? d.seconds : Math.round((s.endedAt - s.startedAt) / 1000);
        return { id: s.eventId, eventId: s.eventId, title: s.title, date: '2026-12-18', startedAt: s.startedAt, durationSec: sec, accountId: null };
      });
    };
    const minutes = (rows) => N.noteOnlyEvents(rows, new Set(), 0).reduce((t, e) => t + (Date.parse(e.end) - Date.parse(e.start)) / 60_000, 0);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-rb-'));
    const bA = mk(dir, 'meet-a', '09:00', '09:30');
    mk(dir, 'meet-b', '09:32', '10:00');
    plainMerge(dir, ['meet-a', 'meet-b']);
    const rows = listed(dir);
    check('Rb: ad-hoc A + B merged, B still listed → A reads its own 30 min, B its 28', rows.length === 2
      && rows.find((r) => r.eventId === 'meet-a')?.durationSec === 30 * 60 && rows.find((r) => r.eventId === 'meet-b')?.durationSec === 28 * 60, JSON.stringify(rows));
    check('Rb: the intent minutes (note-only events, as the panel, the page and `ycal intents` read them) add up to 58, not 86', minutes(rows) === 58, String(minutes(rows)));
    check('Rb tripwire: the Notes list hands its superseded set to mergeAwareDuration',
      /const merged = mergeAwareDuration\(r\.audioFile, hidden\);/.test(fs.readFileSync(path.join(ROOT, 'src/main/notesStore.ts'), 'utf8')));
    M.unmergeSegments(dir, 'meet-a');
    check('Rb: unmerged → back to transcript.txt as before', M.mergeAwareDuration(`${bA}.m4a`) === null);
    fs.rmSync(dir, { recursive: true, force: true });
    // A retired primary (hidden) is counted by the new primary; a listed member is not.
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-rb2-'));
    const rA = mk(dir2, 'meet-a', '09:00', '09:30', { transcript: false });
    mk(dir2, 'meet-b', '09:32', '10:00');
    mk(dir2, 'meet-c', '10:02', '10:30');
    M.mergeSegmentsFor({ dir: dir2, targetId: 'meet-c', gapMinutes: 20, overlayNotes: {}, tzOffsetMin: TZ });
    fs.writeFileSync(`${rA}.transcript.txt`, '[00:01] Me: in meet-a\n');
    M.mergeSegmentsFor({ dir: dir2, targetId: 'meet-a', gapMinutes: 20, overlayNotes: {}, tzOffsetMin: TZ });
    const rows2 = listed(dir2);
    check('Rb: A+B+C with B retired (hidden) and C listed → A = A + B, C its own; 86 min in all', eq(rows2.map((r) => `${r.eventId}:${r.durationSec / 60}`).sort(), ['meet-a:58', 'meet-c:28'])
      && minutes(rows2) === 86, JSON.stringify(rows2.map((r) => [r.eventId, r.durationSec])));
    fs.rmSync(dir2, { recursive: true, force: true });
    // Two takes of one calendar meeting (the later one superseded) and --into: the merged note stands for all.
    const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-rb3-'));
    const t1 = mk(dir3, 'cal-1', '10:00', '10:30', { stem: '2026-12-18_1000__Weekly__cal-1' });
    mk(dir3, 'cal-1', '10:32', '10:57', { stem: '2026-12-18_1032__Weekly__cal-1' });
    plainMerge(dir3, ['2026-12-18_1000__Weekly__cal-1', '2026-12-18_1032__Weekly__cal-1']);
    check('Rb: same-event takes → the primary reads 55 min, the later take is not listed', eq(listed(dir3).map((r) => r.durationSec / 60), [55]) && M.mergeAwareDuration(`${t1}.m4a`).seconds === 55 * 60);
    fs.rmSync(dir3, { recursive: true, force: true });
    const dir4 = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-rb4-'));
    mk(dir4, 'meet-a', '09:00', '09:30'); mk(dir4, 'meet-b', '09:32', '10:00');
    plainMerge(dir4, ['meet-a', 'meet-b'], { into: { eventId: 'cal-x', title: 'Plan' } });
    check('Rb: --into → the record reads 58 min, its segments are not listed', eq(listed(dir4).map((r) => `${r.eventId}:${r.durationSec / 60}`), ['cal-x:58']));
    fs.rmSync(dir4, { recursive: true, force: true });
  }

  // c + d. After a re-process rebuilt a merge: the merged summary runs whether
  //    or not the take's own summary step worked, and the primary's own
  //    upload waits for it (Drive never gets merged transcript + one-segment summary).
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-rc-'));
    const bA = mk(dir, 'meet-a', '09:00', '09:30', { summary: true });
    const bB = mk(dir, 'meet-b', '09:32', '10:00');
    const plan = plainMerge(dir, ['meet-a', 'meet-b']);
    const fu = (p, f) => M.reprocessFollowUp(p, f);
    check('Rc/Rd: no merge rebuilt → nothing to run, upload as always', eq(fu(null, `${bA}.m4a`), { mergedSummary: null, uploadNow: true, mergedAccountId: undefined, heldForEdits: false })
      && eq(fu({ ...plan, written: false }, `${bA}.m4a`), { mergedSummary: null, uploadNow: true, mergedAccountId: undefined, heldForEdits: false }));
    const forA = fu(plan, `${bA}.m4a`);
    check('Rd: the primary re-processed → the merged summary runs, its own upload is left to that run', forA.mergedSummary?.key === path.basename(bA) && forA.uploadNow === false);
    const forB = fu(plan, `${bB}.m4a`);
    check('Rc: a member re-processed → the merged summary of its primary runs; the member uploads its own files', forB.mergedSummary?.key === path.basename(bA) && forB.uploadNow === true);
    // codex P2 on #29: the upload this run skips goes out with the merged
    // summary. A calendar recording whose event was cancelled or deleted has
    // no account to look up, so the account this run knows must ride along.
    const cancelled = M.reprocessFollowUp(plan, `${bA}.m4a`, 'acct-owner');
    check('Rd: the primary of a cancelled event re-processed with its account → the deferred upload (the merged summary run) keeps that account',
      cancelled.uploadNow === false && cancelled.mergedAccountId === 'acct-owner');
    check('Rd: a member re-processed → it uploads with its own account now; the primary\'s merged summary looks its account up as before',
      M.reprocessFollowUp(plan, `${bB}.m4a`, 'acct-member').mergedAccountId === undefined && M.reprocessFollowUp(plan, `${bB}.m4a`, 'acct-member').uploadNow === true);
    // A failed merged summary retried until it works, uploaded and marked:
    // through the real recorder in tests/merge-pipeline (section 2).
    // A summary-only run that succeeded on a merged record is the merged summary:
    // the retry sweep's success closes a merge left `summarized: false`.
    check('Rc: summary-only success on a rebuilt merge → summarized', info(bA).summarized === false && M.markMergeSummarizedIfMerged(bA) === true && info(bA).summarized === true);
    // …but not when transcript.txt is not the merged one (a quit between the record and the transcript).
    fs.writeFileSync(`${bA}.merge.json`, JSON.stringify({ ...info(bA), summarized: false }));
    fs.writeFileSync(`${bA}.transcript.txt`, '[00:01] Me: own\n');
    check('Rc: transcript.txt not merged → left unsummarized (the next merge redoes it)', M.markMergeSummarizedIfMerged(bA) === false && info(bA).summarized === false);
    check('Rc: not a merge → nothing', M.markMergeSummarizedIfMerged(bB) === false && !fs.existsSync(`${bB}.merge.json`));
    const post = SRC.slice(SRC.indexOf('async function postProcess('), SRC.indexOf('// ── Helpers ──'));
    check('Rc tripwire: the merged summary after a re-process runs from postProcess\'s outer finally (success or failure)',
      /\} finally \{\s*\/\/[^\n]*\n[\s\S]{0,400}const follow = reprocessFollowUp\(reprocessedMerge as MergePlan \| null, audioFile, accountId\);\s*if \(follow\.mergedSummary\) \{[\s\S]{0,200}void summarizeMerge\(primary, follow\.mergedAccountId, explicit && primary\.audioFile === audioFile\)/.test(post)
      && (post.match(/summarizeMerge\(/g) || []).length === 1, (post.match(/summarizeMerge\(/g) || []).length);
    check('Rc tripwire: a summary-only success marks a merged record summarized',
      /clearSummaryPending\(audioFile\);\s*if \(summaryOnly && markMergeSummarizedIfMerged\(audioFile\.replace\(\/\\\.m4a\$\/, ''\)\)\) finishMergedSummary\(/.test(post));
    check('Rd tripwire: the success path\'s upload is skipped when the merged summary will upload',
      /const nowFollow = reprocessFollowUp\(reprocessedMerge as MergePlan \| null, audioFile\);[\s\S]{0,700}const uploadedKinds = nowFollow\.uploadNow \? await uploadArtifacts\(\{/.test(post));
    check('Rd tripwire: summarizeMerge hands the account to resummarizeRecording (its upload and pending marker carry it)',
      /async function summarizeMerge\(primary: \{ eventId: string; audioFile: string; title: string; base: string \}, accountId\?: string[,)]/.test(SRC)
      && /await resummarizeRecording\(primary\.eventId, primary\.audioFile, primary\.title, accountId, notesPort\.overlay\(primary\.eventId\)\?\.reprocessContext, !asked\);/.test(SRC)
      && /accountId: accountId \?\? null, summaryOnly, explicit/.test(SRC));
    check('Rc/Rd tripwire: the success path uploads unless a merged summary will (summary-only runs never rebuild, so they upload)',
      /const nowFollow = reprocessFollowUp\(reprocessedMerge as MergePlan \| null, audioFile\);[\s\S]{0,700}const uploadedKinds = nowFollow\.uploadNow \? await uploadArtifacts\(\{/.test(post)
      && /if \(!summaryOnly && scriptStartedAt > 0\) \{/.test(post));
    check('Ra tripwire: the primary re-processed with per-line edits → rebuilt, one log line says they may move',
      /perLineEdits\(overlayNotes\[reprocessedMerge\.primary\.eventId\]\)[\s\S]{0,40}: \[\];\s*if \(lineEdits\.length > 0\) rlog\(`postProcess\(\$\{eventId\}\) merged note/.test(post));
    check('Rc tripwire: summary-only / background runs never rebuild (no loop)', /if \(!summaryOnly && scriptStartedAt > 0\) \{\s*try \{\s*const overlayNotes = [^\n]*\n\s*reprocessedMerge = rebuildMergeAfterReprocess/.test(post));
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // e. Unmerge refuses while a take of that merge is in the pipeline or its
  //    merged summary is running.
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-re-'));
    const bA = mk(dir, 'meet-a', '09:00', '09:30');
    const bB = mk(dir, 'meet-b', '09:32', '10:00');
    mk(dir, 'meet-z', '11:00', '11:30');
    plainMerge(dir, ['meet-a', 'meet-b']);
    const none = new Set();
    check('Re: nothing running → not busy', eq(M.unmergeBusy(dir, 'meet-a', [{ eventId: 'meet-a', audioFile: `${bA}.m4a`, state: 'done' }, { eventId: 'meet-z', state: 'processing' }], none), []));
    check('Re: the primary processing → busy', M.unmergeBusy(dir, 'meet-a', [{ eventId: 'meet-a', audioFile: `${bA}.m4a`, state: 'processing' }], none).length === 1);
    check('Re: a member uploading → busy (named by its stem)', eq(M.unmergeBusy(dir, path.basename(bA), [{ eventId: 'meet-b', audioFile: `${bB}.m4a`, state: 'uploading' }], none), [path.basename(bB)]));
    check('Re: the merged summary in flight → busy', M.unmergeBusy(dir, 'meet-a', [], new Set([path.basename(bA)])).some((x) => /merged summary/.test(x)));
    check('Re: no such merge → not busy here (unmerge refuses it itself)', eq(M.unmergeBusy(dir, 'meet-q', [{ eventId: 'meet-q', state: 'processing' }], none), []));
    check('Re tripwire: unmergeRecordingCli asks unmergeBusy (statuses + merged summaries in flight) before it undoes anything',
      /export async function unmergeRecordingCli[\s\S]{0,300}const isBusy = \(\): string\[\] => unmergeBusy\(recordingsDir\(\), primaryId, \[\.\.\.recordings\.values\(\)\], mergeSummariesInFlight\);[\s\S]{0,300}if \(!opts\.dryRun && isBusy\(\)\.length > 0\) return refuse\(isBusy\(\)\);\s*const undo = [\s\S]{0,2200}await removeMergedArchive\([\s\S]{0,1800}if \(isBusy\(\)\.length > 0\) return refuse\(isBusy\(\)\);[\s\S]{0,400}plan = undo\(false\);/.test(SRC));
    check('Re tripwire: summarizeMerge holds its primary in mergeSummariesInFlight until it ends',
      /async function summarizeMerge\([^)]*\): Promise<void> \{\s*const key = path\.basename\(primary\.base\);\s*mergeSummariesInFlight\.add\(key\);\s*try \{[\s\S]{0,900}\} finally \{\s*mergeSummariesInFlight\.delete\(key\);\s*\}/.test(SRC));
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // f. A re-merge that retires an earlier merge also releases that merge's
  //    other members (or takes them in); a marker another merge owns stays.
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-rf-'));
    const s = (hm) => `2026-12-18_${hm}__Weekly__cal-1`;
    mk(dir, 'cal-1', '09:00', '09:30', { stem: s('0900') });
    const tB = mk(dir, 'cal-1', '09:32', '10:00', { stem: s('0932') });
    const tC = mk(dir, 'cal-1', '10:02', '10:30', { stem: s('1002') });
    plainMerge(dir, [s('0932'), s('1002')]);
    check('Rf setup: B+C merged, C hidden behind B', M.supersededTakes(dir).has(s('1002')) && marker(tC)?.primaryKey === s('0932'));
    const re = plainMerge(dir, [s('0900'), s('0932')]);
    check('Rf: A+B retires B\'s merge → C is released (shown again, reported), not hidden with no unmerge path',
      re.written && marker(tC) === null && !M.supersededTakes(dir).has(s('1002')) && re.released.includes(s('1002')) && !fs.existsSync(`${tB}.merge.json`),
      `${JSON.stringify(marker(tC))} ${re.released}`);
    M.unmergeSegments(dir, s('0900'));
    // C in the new merge: it moves to it.
    plainMerge(dir, [s('0932'), s('1002')]);
    const all3 = plainMerge(dir, [s('0900'), s('0932'), s('1002')]);
    check('Rf: A+B+C retires B\'s merge → C joins A\'s merge', all3.written && marker(tC)?.primaryKey === s('0900') && !all3.released.includes(s('1002')));
    M.unmergeSegments(dir, s('0900'));
    // C's marker owned by another merge: left as it is.
    plainMerge(dir, [s('0932'), s('1002')]);
    const foreign = { version: 1, primary: 'cal-f', primaryKey: '2026-12-18_0800__Plan__cal-f', hidden: true };
    fs.writeFileSync(`${tC}.merged-into.json`, JSON.stringify(foreign));
    const re2 = plainMerge(dir, [s('0900'), s('0932')]);
    check('Rf: a member whose marker another merge owns keeps it', re2.written && eq(marker(tC), foreign) && !re2.released.includes(s('1002')));
    fs.rmSync(dir, { recursive: true, force: true });
    // --into retires a plain merge the same way.
    const dirI = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-rf2-'));
    mk(dirI, 'meet-a', '09:00', '09:30');
    const iB = mk(dirI, 'meet-b', '09:32', '10:00');
    const iC = mk(dirI, 'meet-c', '10:02', '10:30');
    plainMerge(dirI, ['meet-b', 'meet-c']);
    const into = plainMerge(dirI, ['meet-a', 'meet-b'], { into: { eventId: 'cal-y', title: 'Plan' } });
    check('Rf: --into retiring B\'s merge releases C too', into.written && marker(iC) === null && into.released.includes(path.basename(iC)) && !fs.existsSync(`${iB}.merge.json`));
    fs.rmSync(dirI, { recursive: true, force: true });
  }
}

// ── S. PR H: start-failure leftovers after #28 ①–④ ─────────────────────
{
  const CD = 3 * MIN;
  const t0 = Date.parse('2026-12-21T04:00:00Z');
  const newBook = () => SFB.createStartFailureBook({ cooldownMs: CD });
  const app = { urlCode: undefined, title: 'com.google.meet', source: 'bundle' };
  // Drive rows the way startRecording does: a failed row, then prune what noteFailure drops.
  const driver = (b) => {
    const rows = new Map();
    const fail = (eventId, key, now, manual = false) => {
      rows.set(eventId, { state: 'failed' });
      const r = b.noteFailure({ eventId, key, now, manual });
      SFB.pruneFailedRow(rows, r.dropRow);
      return r;
    };
    return { rows, fail };
  };
  // ① Leaving forgets which row each key last failed on.
  {
    const b = newBook();
    const { rows, fail } = driver(b);
    fail('meet-1', 'room:abc-defg-hij', t0);
    b.clearOnLeave();                                         // meeting 1 over
    fail('meet-2', 'room:abc-defg-hij', t0 + 20 * MIN);       // same fixed room, next meeting
    check('S①: a fixed room reused by the next meeting — its failure keeps the earlier meeting\'s failed row', eq([...rows.keys()], ['meet-1', 'meet-2']), JSON.stringify([...rows.keys()]));
    const a = newBook();
    const d = driver(a);
    d.fail('meet-3', a.keyFor(app), t0);                      // Meet app, no mic session: app:bundle:na
    a.clearOnLeave();
    d.fail('meet-4', a.keyFor(app), t0 + 20 * MIN);
    check('S①: two Meet-app calls both without a mic session — the second keeps the first one\'s failed row', eq([...d.rows.keys()], ['meet-3', 'meet-4']));
  }
  {
    // codex on #28 (:85): an auto start of A fails, the user retries A by hand and that fails too.
    const b = newBook();
    const { rows, fail } = driver(b);
    const key = 'title:Meet - Weekly sync';
    fail('meet-A', key, t0);
    b.manualDoOver('meet-A', C.failureKey(null, 'Weekly sync'));
    fail('meet-A', key, t0 + MIN, true);                      // the manual attempt fails
    fail('meet-B', key, t0 + 5 * MIN);                        // a later auto start under the same key
    check('S①: a manual retry\'s failed row is not dropped by a later automatic failure of the same key',
      eq([...rows.keys()], ['meet-A', 'meet-B']) && rows.get('meet-A').state === 'failed', JSON.stringify([...rows.keys()]));
  }
  // ② The same Meet-app call taking the mic: na → session key, one record.
  {
    const b = newBook();
    const { rows, fail } = driver(b);
    b.observe({ source: 'bundle', micHeldSince: null }, t0);
    const kNa = b.keyFor(app);
    const f1 = fail('meet-1', kNa, t0);
    b.observe({ source: 'bundle', micHeldSince: t0 + MIN }, t0 + MIN);   // joined, mic now held
    const kS = b.keyFor(app);
    const gateAtOnce = b.gate(kS, t0 + MIN);
    const f2 = fail('meet-2', kS, t0 + CD);
    check('S②: na → app:bundle:<t> in one call carries the record — still in cooldown, count goes on, no second notification, one failed row',
      kNa === 'app:bundle:na' && kS === `app:bundle:${t0 + MIN}` && gateAtOnce === 'cooldown' && f1.notify && !f2.notify && f2.count === 2
      && b.record(kNa) === undefined && eq([...rows.keys()], ['meet-2']), JSON.stringify({ kS, gateAtOnce, f2, rows: [...rows.keys()] }));
    // A manual do-over of meet-1 clears the record it moved to.
    const m = newBook();
    m.noteFailure({ eventId: 'meet-1', key: m.keyFor(app), now: t0, manual: false });
    m.observe({ source: 'bundle', micHeldSince: t0 + MIN }, t0 + MIN);
    const moved = m.keyFor(app);
    m.manualDoOver('meet-1', 'title:whatever');
    check('S②: after the move, a manual do-over of that event still clears its record', m.record(moved) === undefined, JSON.stringify(m.record(moved)));
    // A mic session that only continues does not pull in a later na record.
    const c = newBook();
    c.observe({ source: 'bundle', micHeldSince: t0 }, t0);
    const k1 = c.keyFor(app);
    c.noteFailure({ eventId: 'meet-9', key: 'app:bundle:na', now: t0, manual: false });
    c.observe({ source: 'bundle', micHeldSince: t0 }, t0 + MIN);
    check('S②: only a first session takes over na — a running session is left alone', c.record(k1) === undefined && c.record('app:bundle:na')?.count === 1);
  }
  // ③ A 3-4-3 meeting NAME is not a canonical code.
  {
    const f = (title) => C.graceFactsFor({ urlCode: undefined, title, backCode: C.signalMeetCode(undefined, title), session: { roomUnconfirmed: false, meetCodeFromTitle: false }, micInCall: true, backLeftRecently: false });
    check('S③: "Eng-Team-Hub" reads like a code but is a name — guessed; "abc-defg-hij" is canonical — not guessed',
      f('Meet - Eng-Team-Hub').signalCodeGuessed === true && f('Meet - ENG-TEAM-HUB').signalCodeGuessed === true
      && f('Meet - abc-defg-hij').signalCodeGuessed === false && C.isCanonicalMeetCode('abc-defg-hij') && !C.isCanonicalMeetCode('Abc-defg-hij'),
      JSON.stringify({ a: f('Meet - Eng-Team-Hub'), b: f('Meet - abc-defg-hij') }));
    // Through the grace judgment: a confirmed room, and the tab comes back as the meeting NAME "Eng-Team-Hub".
    const codes = ['tcb-hwaf-dzn'], sessionKeys = ['room:tcb-hwaf-dzn'];
    const title = 'Meet - Eng-Team-Hub';
    const backCode = C.signalMeetCode(undefined, title);
    const facts = f(title);
    const verdict = C.gateGraceSplit({ graceSplit: true }, () => C.judgeGraceReturnKeys(codes, backCode, sessionKeys, P.resumeKeys(undefined, title, 'chrome'), facts));
    const asCode = C.gateGraceSplit({ graceSplit: true }, () => C.judgeGraceReturnKeys(codes, backCode, sessionKeys, P.resumeKeys(undefined, title, 'chrome'), { ...facts, signalCodeGuessed: false }));
    check('S③: graceSplit — a confirmed room\'s tab coming back as "Eng-Team-Hub" is not split off as another room (it was, read as a code)',
      backCode === 'eng-team-hub' && verdict !== 'split' && asCode === 'split', JSON.stringify({ backCode, verdict, asCode }));
  }
  // ④ Starts the book does not gate: notified every time, nothing recorded.
  {
    const U = (manual, activeMeet) => C.untrackedStartFailure({ manual, activeMeet });
    check('S④: only a detector-driven auto start is tracked — schedule / room-prompt / manual starts are not',
      U(false, false) === true && U(true, false) === true && U(true, true) === true && U(false, true) === false);
    // Calendar mode: two events in the same room fail, nothing ever leaves the Meet.
    const b = newBook();
    const notes = [];
    for (const [id, at] of [['cal-1', t0], ['cal-2', t0 + 60 * MIN], ['cal-3', t0 + 120 * MIN]]) {
      const untracked = U(false, false);
      const r = b.noteFailure({ eventId: id, key: 'room:abc-defg-hij', now: at, manual: untracked });
      notes.push(untracked || r.notify);
    }
    check('S④: calendar mode — every event that fails to start in a room is announced, and no record is left behind',
      eq(notes, [true, true, true]) && b.record('room:abc-defg-hij') === undefined, JSON.stringify(notes));
  }
  check('S④ tripwire: startRecording decides tracked vs untracked by untrackedStartFailure and notifies on it',
    /const untracked = untrackedStartFailure\(\{ manual, activeMeet: opts\.activeMeet === true \}\);\s*const failed = failureBook\.noteFailure\(\{ eventId: ev\.id, key: fKey, now: Date\.now\(\), manual: untracked \}\);/.test(SRC)
    && /if \(untracked \|\| failed\.notify\) notify\('yCal · recording failed to start'/.test(SRC));
}

// ── T. PR H: merge leftovers after #29 ⑥–⑦ ────────────────────────────
{
  const TZ = 480;
  const at = (hm) => Date.parse(`2026-12-18T${hm}:00+08:00`);
  const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
  const take = (dir, stem, id, from, to) => {
    const b = path.join(dir, stem);
    fs.writeFileSync(`${b}.m4a`, `audio ${stem}`);
    fs.writeFileSync(`${b}.transcript.txt`, `[00:01] Me: in ${stem}\n`);
    M.writeSegmentInfo(`${b}.m4a`, { eventId: id, title: 'Weekly', meetCode: null, startedAt: at(from), endedAt: at(to), reason: 'x' });
    return b;
  };
  // ⑥ A hidden take of the same calendar event re-processed under per-line edits.
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-th-'));
    const p1 = take(dir, '2026-12-18_1000__Weekly__cal-1', 'cal-1', '10:00', '10:30');
    const p2 = take(dir, '2026-12-18_1032__Weekly__cal-1', 'cal-1', '10:32', '10:57');
    M.mergeSegmentsFor({ dir, eventIds: [path.basename(p1), path.basename(p2)], gapMinutes: 1e9, overlayNotes: {}, tzOffsetMin: TZ });
    M.markMergeSummarized(p1);
    const merged0 = read(`${p1}.transcript.txt`);
    const since = Date.now() - 1000;
    fs.writeFileSync(`${p2}.transcript.txt`, '[00:01] Me: second take again\n');
    const plan = M.rebuildMergeAfterReprocess(`${p2}.m4a`, { since, summaryOk: true, overlayNotes: { 'cal-1': { segHtml: { g2: '<b>x</b>' } } }, tzOffsetMin: TZ });
    const f = M.reprocessFollowUp(plan, `${p2}.m4a`, 'acct');
    check('T⑥: a hidden take of the same event re-processed while the merged note has per-line edits → merge kept, and the take is NOT uploaded (Drive keeps the merged note)',
      plan?.written === false && plan.reprocessed?.key === path.basename(p2) && f.heldForEdits === true && f.uploadNow === false && f.mergedSummary === null
      && read(`${p1}.transcript.txt`) === merged0, JSON.stringify({ written: plan?.written, f }));
    // Without per-line edits the merge is rebuilt and the member uploads as before.
    const rebuilt = M.rebuildMergeAfterReprocess(`${p2}.m4a`, { since, summaryOk: true, overlayNotes: {}, tzOffsetMin: TZ });
    const g = M.reprocessFollowUp(rebuilt, `${p2}.m4a`, 'acct');
    check('T⑥: no per-line edits → rebuilt, the merged summary runs; nothing held', rebuilt?.written === true && g.heldForEdits === false && g.mergedSummary?.key === path.basename(p1));
    fs.rmSync(dir, { recursive: true, force: true });
    // A member of another event (ad-hoc meet-b under meet-a's merge) uploads under its OWN id — not held.
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-th2-'));
    const a = take(dir2, '2026-12-18_0900__x__meet-a', 'meet-a', '09:00', '09:30');
    const b = take(dir2, '2026-12-18_0932__x__meet-b', 'meet-b', '09:32', '10:00');
    M.mergeSegmentsFor({ dir: dir2, eventIds: ['meet-a', 'meet-b'], gapMinutes: 1e9, overlayNotes: {}, tzOffsetMin: TZ });
    fs.writeFileSync(`${b}.transcript.txt`, '[00:01] Me: B again\n');
    const p3 = M.rebuildMergeAfterReprocess(`${b}.m4a`, { since: Date.now() - 1000, summaryOk: true, overlayNotes: { 'meet-a': { segHtml: { g2: 'y' } } }, tzOffsetMin: TZ });
    const h = M.reprocessFollowUp(p3, `${b}.m4a`, 'acct');
    check('T⑥: a member of a different event keeps uploading its own note under its own id', p3?.written === false && h.heldForEdits === false && h.uploadNow === true && !!a);
    fs.rmSync(dir2, { recursive: true, force: true });
  }
  // ⑦ The merged summary's retries run out: a notice of its own.
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-tg-'));
    const p1 = take(dir, '2026-12-18_1000__Weekly__cal-1', 'cal-1', '10:00', '10:30');
    const p2 = take(dir, '2026-12-18_1032__Weekly__cal-1', 'cal-1', '10:32', '10:57');
    M.mergeSegmentsFor({ dir, eventIds: [path.basename(p1), path.basename(p2)], gapMinutes: 1e9, overlayNotes: {}, tzOffsetMin: TZ });
    const missing = M.mergedSummaryMissing(`${p1}.m4a`);
    const n = M.summaryGaveUpNotice('Weekly', 6, missing);
    M.markMergeSummarized(p1);
    const after = M.mergedSummaryMissing(`${p1}.m4a`);
    check('T⑦: a merge whose merged summary never landed → a merged-summary notice (says the note has no summary yet); once summarized → no longer missing',
      missing === true && n.title === 'yCal · merged summary failed' && /merged transcript is saved/.test(n.body) && /no summary yet/.test(n.body) && /Re-summarize/.test(n.body) && after === false,
      JSON.stringify({ missing, n, after }));
    const plain = M.summaryGaveUpNotice('Standup', 6, M.mergedSummaryMissing(path.join(dir, 'nope.m4a')));
    fs.writeFileSync(`${p1}.merge.json`, JSON.stringify({ ...JSON.parse(read(`${p1}.merge.json`)), summarized: false }));
    fs.writeFileSync(`${p1}.transcript.txt`, '[00:01] Me: own\n');
    check('T⑦: not a merge, or transcript.txt not the merged one → the usual summary notice',
      plain.title === 'yCal · summary failed' && /the transcript is saved/.test(plain.body) && M.mergedSummaryMissing(`${p1}.m4a`) === false);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  check('T⑦ tripwire: the give-up notice is built from mergedSummaryMissing',
    /const merged = mergedSummaryMissing\(audioFile\);[\s\S]{0,300}const notice = summaryGaveUpNotice\(title, next\.attempts, merged\);\s*notify\(notice\.title, notice\.body\);/.test(SRC));
  const post = SRC.slice(SRC.indexOf('async function postProcess('), SRC.indexOf('// ── Helpers ──'));
  check('T⑥ tripwire: postProcess skips the upload and tells the user when the take is held',
    /const nowFollow = reprocessFollowUp\(reprocessedMerge as MergePlan \| null, audioFile\);\s*if \(nowFollow\.heldForEdits\) \{[\s\S]{0,300}notify\('yCal · merged note kept'/.test(post)
    && /const uploadedKinds = nowFollow\.uploadNow \? await uploadArtifacts\(\{/.test(post));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
