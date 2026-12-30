// Transcript times of recordings with holes in them (up to 0.8.80), put on the
// recording's own time — for old transcripts by `ycal recordings fix-times`,
// and for every transcript made again from such a recording.
//
//   npm run test:transcript-times      (needs ffmpeg + python3)
//
// The way this is wrong: a click that plays another sentence than the one
// clicked, times moved twice, a line more or less (the user's corrections are
// kept by line number and would land on somebody else's words), or the old
// times coming back from Drive or from a Reprocess.
//   A  the arithmetic, on packets that are known
//   B  real audio: a beep every 10 s, a sixth of the packets dropped
//   C  the run over files and Drive: apply, again, cut short, restore
//   D  the REAL recorder, archive and post-meet.sh in a throwaway HOME, with
//      whisper-cli, claude and Drive replaced
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-tt-home-'));
const USERDATA = path.join(HOME, 'userData'), REC = path.join(HOME, 'Recordings'), YCAL = path.join(HOME, '.ycal'), WORK = path.join(HOME, 'work');
for (const d of [USERDATA, REC, WORK, path.join(YCAL, 'recordings'), path.join(YCAL, 'bin')]) fs.mkdirSync(d, { recursive: true });
let pass = 0, fail = 0;
const check = (name, ok, got) => { if (ok) { pass++; console.log(`ok       ${name}`); } else { fail++; console.error(`FAIL     ${name}\n  got ${JSON.stringify(got)?.slice(0, 1500)}`); } };
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sh = (bin, args) => { const r = spawnSync(bin, args, { encoding: 'utf8', maxBuffer: 1 << 28 }); if (r.status !== 0) throw new Error(`${bin}: ${r.stderr}`); return r; };

async function load(contents) {
  const built = await esbuild.build({ stdin: { contents, resolveDir: ROOT, loader: 'ts' }, bundle: true, format: 'esm', platform: 'node', write: false, alias: { '@shared': path.join(ROOT, 'src/shared') } });
  return import('data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].text).toString('base64'));
}
const T = await load(`export * from './src/shared/transcriptTimes.ts'; export { parseTranscript } from './src/shared/noteTranscript.ts';
  export * from './src/main/transcriptTimesFiles.ts'; export * from './src/main/fixTimes.ts'; export { remapCutTranscriptFile } from './src/main/gapCutFiles.ts'; export { textHash } from './src/main/textHash.ts';`);

// ── A ───────────────────────────────────────────────────────────────────
const U = 1024 / 48000;
/** `sec` seconds of packets, those `drop` says missing. */
const packets = (sec, drop) => ({ rate: 48000, pts: Array.from({ length: Math.round(sec / U) }, (_, i) => i).filter((i) => !drop(i)).map((i) => i * U) });
// 5 % lost in the first half, 25 % in the second
const HOLED = packets(3600, (i) => (i * U < 1800 ? i % 20 === 7 : i % 4 === 1)), MAP = T.timeMap(HOLED);
const AT = '2026-12-23T00:00:00.000Z';
const judge = (text, more = {}) => T.judgeTranscript(text, MAP, { record: null, at: AT, ...more });
{
  // real second r is at decoded second: 0.95 r in the first half, 1710 + 0.75 (r - 1800) after
  const truth = (r) => (r <= 1800 ? 0.95 * r : 1710 + 0.75 * (r - 1800));
  const worst = Math.max(...[0, 10, 900, 1799, 1801, 2500, 3500].map((r) => Math.abs(MAP.real(truth(r)) - r)));
  check('A: uneven loss: every moment within a tenth of a second', worst < 0.1, worst);
  check('A: …and back again', [0, 10, 900, 1799, 1801, 2500, 3500].every((r) => Math.abs(MAP.decoded(r) - truth(r)) < 0.1), MAP.decoded(2500));
  check('A: one factor for the whole file would be minutes off, so there is none', Math.abs(truth(1800) * (MAP.wallSec / MAP.audioSec) - 1800) > 120, MAP);
}
const LINES = '[00:00] Me: hello\n[00:10] SPK1: 12:30 works, see [03:15] in the doc\nstill talking\n\n[gap 14:05–14:20] system audio missing, mic only\n[28:30] Other: half\n[50:00] Me?: late \r\n';
{
  const v = judge(LINES);
  check('A: the stamps move, nothing else does: words, blank lines, a time in a sentence, a [gap …] line, white space', v.kind === 'fix'
    && v.text === '[00:00] Me: hello\n[00:10] SPK1: 12:30 works, see [03:15] in the doc\nstill talking\n\n[gap 14:05–14:20] system audio missing, mic only\n[30:00] Other: half\n[58:40] Me?: late \r\n', v);
  const [a, b] = [T.parseTranscript(LINES), T.parseTranscript(v.text)];
  check('A: Notes reads the same lines under the same numbers', eq(a.lines.map((l) => [l.label, l.text]), b.lines.map((l) => [l.label, l.text])) && a.lines.length === 4, b);
  check('A: a second time: nothing to do', eq(judge(v.text, { record: v.record }), { kind: 'fine', why: 'done' }), judge(v.text, { record: v.record }));
  check('A: whisper\'s own times come back exactly', T.onDecodedClock(v.text, v.record) === LINES && T.onDecodedClock(LINES, v.record) === LINES);
  check('A: transcribed again since: the old record does not count', judge(LINES.replace('28:30', '28:31'), { record: v.record }).kind === 'fix');
  check('A: words the dictionary changed since do not make it a new one', judge(v.text.replace('hello', 'hallo'), { record: v.record }).why === 'done');
  check('A: [1:15:12] stays hours', T.withStamps('[1:15:12] Me: a\n[0:59:58] Me: b', [5000, 36100]) === '[1:23:20] Me: a\n[10:01:40] Me: b', T.withStamps('[1:15:12] Me: a\n[0:59:58] Me: b', [5000, 36100]));
  let threw = 0; for (const n of [[1], [1, 2, 3]]) try { T.withStamps('[00:01] a\n[00:02] b', n); } catch { threw++; }
  check('A: more or fewer times than lines: refused', threw === 2);
}
check('A: a merged note is left alone', judge(`[merged transcript of 2 segments — x]\n${LINES}`).why === 'merged');
check('A: a gap-cut one is left alone', judge(LINES, { gapCut: true }).why === 'gap-cut');
check('A: …also where only its bare [gap …] line tells; the one for missing system audio is no cut', judge(`${LINES}[gap 14:05–14:20]\r\n[50:01] Me: x\n`).why === 'gap-cut' && judge(LINES).kind === 'fix');
check('A: words after the end of the sound: not this recording, or moved already', judge('[00:01] Me: a\n[59:59] Me: b').why === 'not-this-audio', judge('[00:01] Me: a\n[59:59] Me: b'));
check('A: times out of order are left alone', judge('[10:00] Me: a\n[09:00] Me: b').why === 'out-of-order');
check('A: no holes: nothing to move, and no table for the script', (() => { const m = T.timeMap(packets(600, () => false)); return T.judgeTranscript(LINES, m, { record: null, at: AT }).why === 'no-shift' && T.secondsTable(m) === null; })());
{
  const jitter = { rate: 48000, pts: HOLED.pts.map((t, i) => t + (i % 3 === 0 ? -0.05 : 0)) }, m = T.timeMap(jitter);
  let back = 0; for (let t = 1; t < m.audioSec; t++) if (m.real(t) < m.real(t - 1)) back++;
  check('A: packet times that jitter never make a line start before the one above it', back === 0, back);
}
{
  // As recorded on 2026-12-14: 40 s in, the file's clock runs 50 s ahead (in steps of ten), and the sound catches up over the next minutes. Nothing is missing.
  const n = Math.round(1800 / U), pts = Array.from({ length: n }, (_, i) => { const t = i * U; return t + (t < 40 ? 0 : Math.max(-0.3, Math.min(10 * Math.floor(t - 39), 50) - (t - 40) / 8)); });
  const m = T.timeMap({ rate: 48000, pts }), v = T.judgeTranscript('[00:30] Me: a\n[01:00] Me: b\n[05:00] Me: c\n[15:00] Me: d\n[29:00] Me: e\n', m, { record: null, at: AT });
  check('A: a clock that ran ahead and was caught up with: the lines in that stretch move, those before and after keep their second',
    Math.abs(m.audioSec - m.wallSec) < 1 && eq(v.record?.real, [30, 107, 317, 900, 1740]), v);
}
{
  // A recording as it should be: every packet there, its time off by some milliseconds.
  const p = packets(3600, () => false), m = T.timeMap({ rate: 48000, pts: p.pts.map((t, i) => t + Math.sin(i) * 0.02) });
  check('A: a sound recording with the usual jitter: nothing to do', T.secondsTable(m) === null && T.judgeTranscript(LINES, m, { record: null, at: AT }).why === 'no-shift', m.maxShiftSec);
}
{
  // One packet time that can't be right says nothing about when things were said. Sound recording or one with holes: no line moves by it.
  const mid = 40_000, sound = packets(3600, () => false).pts, wrong = {
    'one far ahead': (t, i) => (i === mid ? 100_000 : t), 'one 20 s ahead': (t, i) => (i === mid ? t + 20 : t), 'the first far back': (t, i) => (i === 0 ? t - 50_000 : t),
    'all after it far ahead': (t, i) => (i >= mid ? t + 100_000 : t), 'the last far ahead': (t, i, a) => (i === a.length - 1 ? 100_000 : t), 'one far back': (t, i) => (i === mid ? -100_000 : t),
    'twice as long as its sound': (t) => t * 2 };
  const bad = [];
  for (const [what, by] of Object.entries(wrong)) for (const [kind, pts] of [['sound', sound], ['holes', HOLED.pts]]) {
    const m = T.timeMap({ rate: 48000, pts: pts.map(by) }), v = T.judgeTranscript(LINES, m, { record: null, at: AT });
    if (v.kind === 'fix' || T.secondsTable(m) !== null) bad.push(`${what}, ${kind}: ${v.kind}, table ${T.secondsTable(m) !== null}`);
    else if (kind === 'holes' && v.why !== 'implausible-packet-times') bad.push(`${what}, ${kind}: not said (${v.why})`);
  }
  check('A: a packet time that can\'t be right: nothing is moved by it, and it is said', bad.length === 0, bad);
  const step = T.timeMap({ rate: 48000, pts: sound.map((t, i) => (i >= mid ? t + 10.5 : t)) });
  check('A: …the largest step seen in a real recording (10.5 s) still counts as one', T.secondsTable(step) !== null && T.judgeTranscript(LINES, step, { record: null, at: AT }).kind === 'fix');
  const base = path.join(WORK, 'cut-bad'), cuts = [{ start: 600, end: 1500 }], run = (packetTimes) => { fs.writeFileSync(`${base}.transcript.txt`, '[00:05] Me: a\n[12:00] Me: b\n'); T.remapCutTranscriptFile(`${base}.m4a`, cuts, { since: 0, startedAtMs: 0, tzOffsetMin: 0, packets: packetTimes }); return fs.readFileSync(`${base}.transcript.txt`, 'utf8'); };
  const plain = run({ rate: 48000, pts: sound }), odd = run({ rate: 48000, pts: sound.map(wrong['one far ahead']) });
  check('A: …nor by a gap cut', plain === odd && !fs.existsSync(`${base}.times.json`), { plain, odd });
}
check('A: ffprobe\'s output', eq(T.parsePacketTimes('packet,0.000000\npacket,N/A\npacket,0.021333,\nstream,48000\n'), { rate: 48000, pts: [0, 0.021333] }) && T.parsePacketTimes('') === null);
{
  // a cut of 600–1500 s taken out of a recording with holes
  const base = path.join(WORK, 'cut'), cuts = [{ start: 600, end: 1500 }];
  const copy = T.timeMap(T.withoutCuts(HOLED, cuts));
  const at = `[${Math.floor(copy.decoded(1600) / 60)}:${String(Math.floor(copy.decoded(1600) % 60)).padStart(2, '0')}]`;
  fs.writeFileSync(`${base}.removed.txt`, `1 lines\n\n${at} Me: played back\n`);
  fs.writeFileSync(`${base}.transcript.txt`, `[00:05] Me: a\n[${Math.floor(copy.decoded(1600) / 60)}:${String(Math.floor(copy.decoded(1600) % 60)).padStart(2, '0')}] Me: b\n`);
  T.remapCutTranscriptFile(`${base}.m4a`, cuts, { since: 0, startedAtMs: 0, tzOffsetMin: 0, packets: HOLED });
  const text = fs.readFileSync(`${base}.transcript.txt`, 'utf8'), rec = T.readTimesRecord(base);
  check('A: gap cut on a recording with holes: the recording\'s time, the gap where it was', /^\[0:00:05\] Me: a\n\[gap 00:10–00:25\]\n\[0:26:(39|40)\] Me: b\n$/.test(text), text);
  check('A: …the loudspeaker lines left out too', new RegExp(`\\[0:26:${/0:26:(\d+)\] Me: b/.exec(text)?.[1]}\\] Me: played back`).test(fs.readFileSync(`${base}.removed.txt`, 'utf8')), fs.readFileSync(`${base}.removed.txt`, 'utf8'));
  check('A: …and the voice tools still get the clock of the decoded sound', T.isRealTime(text, rec) && Math.abs(rec.decoded[1] - MAP.decoded(1600)) <= 2, rec);
}

// ── B ───────────────────────────────────────────────────────────────────
const full = path.join(WORK, 'full.m4a'), holed = path.join(WORK, 'holed.m4a'), whole = path.join(WORK, 'whole.m4a');
sh('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', "aevalsrc='0.4*sin(2*PI*1500*t)*lt(mod(t,10),0.3)|0.4*sin(2*PI*1500*t)*lt(mod(t,10),0.3)':s=48000:d=600", '-c:a', 'aac', '-b:a', '96k', full]);
const frag = ['-movflags', '+frag_keyframe+empty_moov+default_base_moof'];
sh('ffmpeg', ['-v', 'error', '-y', '-i', full, '-c', 'copy', '-bsf:a', "noise=drop='gt(n\\,50)*lt(mod(n*7919\\,1000)\\,80+170*n/28125)'", ...frag, holed]);
sh('ffmpeg', ['-v', 'error', '-y', '-i', full, '-c', 'copy', ...frag, whole]);
const beeps = (() => {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', holed, '-ar', '16000', '-ac', '1', '-f', 's16le', '-'], { maxBuffer: 1 << 28 });
  const a = new Int16Array(r.stdout.buffer, r.stdout.byteOffset, r.stdout.length >> 1), at = [];
  for (let i = 0; i + 160 < a.length; i += 160) { let m = 0; for (let k = i; k < i + 160; k++) m = Math.max(m, Math.abs(a[k])); if (m > 3000 && (!at.length || i / 16000 - at.at(-1) > 3)) at.push(i / 16000); }
  return at;
})();
{
  const p = await T.probePacketTimes(holed, process.env), m = T.timeMap(p);
  const err = beeps.map((t) => { const r = m.real(t); return Math.abs(r - Math.round(r / 10) * 10); });
  check('B: decoded as post-meet.sh does, the last beep is early by over a minute; moved, all are where they were', beeps.length > 40 && 590 - beeps.at(-1) > 60 && Math.max(...err) < 0.2, { n: beeps.length, last: beeps.at(-1), worst: Math.max(...err) });
  check('B: a file ffprobe can\'t read', await T.probePacketTimes(path.join(ROOT, 'package.json'), process.env) === null);
}
const mmss = (s) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
/** Every line at most two seconds before the moment it was said. */
const near = (text, want) => { const s = T.stampsOf(text); return s.length === want.length && s.every((x, i) => want[i] - x >= 0 && want[i] - x <= 2); };
const WANT = await (async () => { const m = T.timeMap(await T.probePacketTimes(holed, process.env)); return beeps.map((t) => Math.round(m.real(t) / 10) * 10); })();

// ── C ───────────────────────────────────────────────────────────────────
{
  const dir = path.join(WORK, 'c'), backupDir = path.join(WORK, 'backup'); fs.mkdirSync(dir);
  const drive = new Map(), order = []; let recording = false, busy = new Set(), clock = Date.parse('2026-12-23T10:00:00Z');
  const note = (id, o) => drive.set(id, { eventId: id, accountId: 'a', exact: true, marked: false, settled: true, described: true, takeBytes: null, audioBytes: null, imported: false, hidden: false, ...o });
  const deps = {
    recordingsDir: dir, backupDir, now: () => new Date(clock += 1000), log: () => {}, recordingNow: () => recording, busy: (f) => busy.has(path.basename(f, '.m4a')),
    probe: async (f) => (/none/.test(f) ? null : /fine/.test(f) ? packets(3600, () => false) : HOLED),
    willSend: (f, text) => order.push(['sent', path.basename(f), T.textHash(text)]),
    drive: {
      transcripts: async (only) => [...drive.values()].filter((d) => !only || only.has(d.eventId)).map((d) => ({ ...d })),
      settle: async (id, acct, was, real) => { const d = drive.get(id); if (T.textHash(d.text) !== was) throw new Error('changed'); order.push(['settled', id]); d.settled = true; d.marked = real; },
      replace: async (id, acct, was, text, { real }) => { const d = drive.get(id); if (T.textHash(d.text) !== was) throw new Error('changed'); order.push(['drive', id, T.textHash(text)]); d.text = text; d.marked = real; },
      audio: async (id) => ({ file: path.join(WORK, 'dl-x'), done: () => order.push(['removed', id]) }),
    },
  };
  const put = (id, text, more = {}) => { const b = path.join(dir, `2026-06-01_1000__T__${id}`); fs.writeFileSync(`${b}.m4a`, 'x'.repeat(more.bytes ?? 10)); fs.writeFileSync(`${b}.transcript.txt`, text); fs.utimesSync(`${b}.transcript.txt`, 1e9, 1e9); for (const s of more.side ?? []) fs.writeFileSync(`${b}.${s}`, '{}'); return b; };
  const run = (o = {}) => T.runFixTimes(deps, o, { apply: !!o.apply, at: AT, finished: false, rows: [] });
  const of = (r, id, where) => { const x = r.rows.find((y) => y.eventId === id && y.where === where); return x && `${x.outcome}${x.why ? `:${x.why}` : ''}`; };
  const file = (b) => fs.readFileSync(`${b}.transcript.txt`, 'utf8');
  const snapshot = () => eq([...drive.values()], []) || JSON.stringify([fs.readdirSync(dir).sort().map((n) => [n, fs.readFileSync(path.join(dir, n), 'utf8')]), [...drive.values()]]);

  const both = put('both', LINES), fine = put('fine', LINES), none = put('none', LINES), merged = put('merged', `[merged transcript of 2 x]\n${LINES}`, { side: ['merge.json'] }), part = put('part', LINES, { side: ['merged-into.json'] });
  const other = put('other', LINES.replace('hello', 'hi')), same = put('same', LINES.replace('hello', 'one'), { bytes: 77 }), wait = put('wait', LINES);
  note('both', { text: LINES }); note('fine', { text: LINES }); note('part', { text: LINES, hidden: true }); note('other', { text: LINES, audioBytes: 999, takeBytes: 999 });
  note('same', { text: LINES.replace('hello', 'two'), audioBytes: 5, takeBytes: 77 }); note('gone', { text: LINES }); note('wait', { text: LINES }); note('bytes', { text: LINES, exact: false, audioBytes: 5 });
  busy = new Set(['2026-06-01_1000__T__wait']);
  const was = snapshot(), dry = await run();
  check('C: a dry run writes nothing, here or on Drive', snapshot() === was && !fs.existsSync(backupDir) && of(dry, 'both', 'local') === 'fix' && of(dry, 'both', 'drive') === 'fix', dry.rows);
  recording = true; const held = await run({ apply: true }); recording = false;
  check('C: while a meeting is recorded: nothing is written, and it says why', snapshot() === was && /recording/.test(held.stopped) && !held.finished, held.stopped);
  const r = await run({ apply: true });
  const fixed = judge(LINES).text;
  check('C: the transcript here and the one on Drive, the same text again', file(both) === fixed && drive.get('both').text === fixed && drive.get('both').marked, of(r, 'both', 'drive'));
  check('C: …its date kept, so no summary is thought due', fs.statSync(`${both}.transcript.txt`).mtimeMs === 1e12);
  check('C: …and Drive is told about only after the text is noted as this Mac\'s', eq(order.filter((o) => o[2] === T.textHash(fixed)).slice(0, 2).map((o) => o[0]), ['sent', 'drive']), order);
  check('C: what is left alone: no holes, unreadable sound, merged, part of a merge, being processed, not UTF-8',
    eq([of(r, 'fine', 'local'), of(r, 'none', 'local'), of(r, 'merged', 'local'), of(r, 'part', 'local'), of(r, 'part', 'drive'), of(r, 'wait', 'local'), of(r, 'wait', 'drive'), of(r, 'bytes', 'drive')],
      ['fine:no-shift', 'skip:unreadable-audio', 'skip:merged', 'skip:part-of-a-merge', 'skip:part-of-a-merge', 'skip:busy', 'skip:busy', 'skip:not-utf8']) && file(fine) === LINES && file(none) === LINES && file(wait) === LINES && file(part) === LINES && /^\[merged/.test(file(merged)), r.rows);
  check('C: Drive holds another Mac\'s recording of the meeting: not touched with this Mac\'s sound', of(r, 'other', 'local') === 'fixed' && of(r, 'other', 'drive') === 'skip:recorded-elsewhere' && drive.get('other').text === LINES && file(other) !== LINES, r.rows);
  check('C: …the same recording under other words: its own words, new times', of(r, 'same', 'drive') === 'fixed' && drive.get('same').text === fixed.replace('hello', 'two') && file(same) === fixed.replace('hello', 'one'), drive.get('same'));
  check('C: nothing to measure it with: said', of(r, 'gone', 'drive') === 'skip:no-audio-here-or-on-drive', of(r, 'gone', 'drive'));
  const after = snapshot(), again = await run({ apply: true });
  check('C: run again: not one byte changes', snapshot() === after && of(again, 'both', 'local') === 'fine:done' && of(again, 'both', 'drive') === 'fine:done', again.rows);
  const far = await run({ apply: true, fromDrive: true, ids: ['other'] });
  check('C: with the audio on Drive: that one too, and the download is removed', of(far, 'other', 'drive') === 'fixed' && drive.get('other').text === fixed && order.some((o) => o[0] === 'removed') && far.rows.length === 2, far.rows);
  note('mixed', { text: LINES, audioBytes: 999, takeBytes: 1000 }); note('nobodys', { text: LINES, audioBytes: 999 }); note('cutup', { text: LINES, audioBytes: 9, takeBytes: 9, settled: false }); note('meet', { text: LINES, audioBytes: 9, takeBytes: 9, imported: true });
  drive.set('unread', { eventId: 'unread', accountId: 'a', error: '503' });
  const odd = await run({ apply: true, fromDrive: true, ids: ['mixed', 'nobodys', 'cutup', 'meet', 'unread'] });
  check('C: the audio on Drive is another recording\'s, or nobody can say whose; an upload cut short; a Meet import; one Drive won\'t give: each said, none touched',
    eq(['mixed', 'nobodys', 'cutup', 'meet', 'unread'].map((x) => of(odd, x, 'drive')), ['skip:audio-there-is-another-recording', 'skip:no-word-whose-audio-is-there', 'skip:upload-cut-short-or-under-way', 'fine:not-recorded-by-ycal', 'failed:503'])
    && ['mixed', 'nobodys', 'cutup', 'meet'].every((x) => drive.get(x).text === LINES), odd.rows);
  drive.delete('unread');
  drive.get('other').settled = false;
  const tidy = await run({ apply: true, ids: ['other'] });
  check('C: moved, but cut short before the metadata was written again: only that is made good', of(tidy, 'other', 'drive') === 'fixed:metadata-only' && order.some((o) => o[0] === 'settled') && drive.get('other').text === fixed, tidy.rows);
  {
    const b = path.join(dir, '2026-06-01_1000__T___e4x'); fs.writeFileSync(`${b}.m4a`, 'x'); fs.writeFileSync(`${b}.transcript.txt`, LINES); note('_e4x', { text: LINES });
    const u = await run({ apply: true, ids: ['_e4x'] });
    check('C: an event id that begins with an underscore finds its note', of(u, '_e4x', 'local') === 'fixed' && of(u, '_e4x', 'drive') === 'fixed', u.rows);
    fs.writeFileSync(path.join(backupDir, '_e4x', '2099-01-01.drive.a.torn.json'), '{"v":1,"at":');
    const moved = [file(b), drive.get('_e4x').text], b4 = await T.restoreTimes(deps, '_e4x');
    check('C: a torn backup entry is said, and no copy is put back: nobody can say what it was of', b4.some((x) => /can't be read/.test(x.why)) && !b4.some((x) => x.outcome === 'fixed') && eq([file(b), drive.get('_e4x').text], moved) && moved[0] !== LINES, b4);
    const here = await T.restoreTimes(deps, '_e4x', path.basename(b)), half = [file(b), drive.get('_e4x').text], there = await T.restoreTimes(deps, '_e4x', 'drive');
    check('C: …but one copy named by the user is, and only that one', eq(half, [LINES, moved[1]]) && drive.get('_e4x').text === LINES && !drive.get('_e4x').marked, { here, there });
    let which = ''; try { await T.restoreTimes(deps, '_e4x', 'nope'); } catch (e) { which = e.message; }
    check('C: …a copy that is not there: said, with the ones that are', which.includes(path.basename(b)) && /drive/.test(which), which);
  }
  {
    const b = path.join(dir, '2026-06-01_1000__Q3-plan___meet-n3'); fs.writeFileSync(`${b}.m4a`, 'x'); fs.writeFileSync(`${b}.transcript.txt`, LINES); note('meet-n3', { text: LINES });
    const u = await run({ apply: true, ids: ['meet-n3'] });
    check('C: …and so does one whose title ends with one, there and back', of(u, 'meet-n3', 'local') === 'fixed' && of(u, 'meet-n3', 'drive') === 'fixed' && (await T.restoreTimes(deps, 'meet-n3')).filter((x) => x.outcome === 'fixed').length === 2 && file(b) === LINES, u.rows);
  }
  note('unsure', { text: LINES, audioBytes: 9, takeBytes: 9, hidden: null }); drive.get('same').hidden = null; drive.get('other').settled = false; busy.add('2026-06-01_1000__T__other');
  const un = await run({ apply: true, fromDrive: true, ids: ['unsure', 'other'] });
  check('C: an account\'s merges can\'t be read: another Mac\'s note is left alone; one still being uploaded here is not settled', of(un, 'unsure', 'drive') === 'skip:merges-unknown' && of(un, 'other', 'drive') === 'skip:busy' && !drive.get('other').settled, un.rows);
  busy.delete('2026-06-01_1000__T__other'); drive.get('other').settled = true; drive.get('same').hidden = false;
  drive.get('both').marked = false;
  check('C: an older version uploaded its metadata over the word of it: not moved twice, and the word is put back for the other Macs', of(await run({ apply: true }), 'both', 'drive') === 'fixed:metadata-only' && drive.get('both').text === fixed && drive.get('both').marked);

  // the record of what was moved, lost or torn
  // Its words end long before its sound does: moved twice, they would still be inside the recording.
  const SHORT = LINES.slice(0, LINES.indexOf('[50:00]')), short = judge(SHORT).text;
  {
    const b = put('lost', SHORT); note('lost', { text: SHORT });
    await run({ apply: true, ids: ['lost'] });
    const rec = fs.readFileSync(`${b}.times.json`, 'utf8'); fs.rmSync(`${b}.times.json`); drive.get('lost').marked = false;
    const l1 = await run({ apply: true, ids: ['lost'] });
    check('C: its times.json lost: not moved twice, here or on Drive; the record is made again from the backup', file(b) === short && drive.get('lost').text === short && fs.existsSync(`${b}.times.json`) && eq(JSON.parse(fs.readFileSync(`${b}.times.json`, 'utf8')).decoded, JSON.parse(rec).decoded), l1.rows);
    fs.writeFileSync(`${b}.times.json`, rec.slice(0, 40)); drive.get('lost').marked = false;
    const l2 = await run({ apply: true, ids: ['lost'] });
    check('C: …torn: the same', file(b) === short && drive.get('lost').text === short && T.isRealTime(short, T.readTimesRecord(b)), l2.rows);
    fs.writeFileSync(`${b}.transcript.txt`, short.replace('hello', 'hallo')); fs.rmSync(`${b}.times.json`, { force: true });
    const l3 = await run({ apply: true, ids: ['lost'] });
    check('C: …lost, and a word changed since: the same', file(b) === short.replace('hello', 'hallo'), l3.rows);
    // transcribed with the recording's times by this version: no backup to tell by
    fs.rmSync(path.join(backupDir, 'lost'), { recursive: true, force: true });
    fs.writeFileSync(`${b}.transcript.txt`, short); fs.writeFileSync(`${b}.times.json`, '{"version":1,'); drive.get('lost').marked = false;
    const l4 = await run({ apply: true, ids: ['lost'] });
    check('C: …torn, and no backup either: left alone and said', file(b) === short && drive.get('lost').text === short && of(l4, 'lost', 'local') === 'skip:times-record-unreadable', l4.rows);
    fs.rmSync(`${b}.times.json`); drive.get('lost').marked = true;
    const l5 = await run({ apply: true, ids: ['lost'] });
    check('C: …lost, no backup, but Drive says that text was moved: left alone and said', file(b) === short && of(l5, 'lost', 'local') === 'skip:moved-but-its-record-is-lost', l5.rows);
    drive.set('lost', { eventId: 'lost', accountId: 'a', error: '503' });
    const l6 = await run({ apply: true, ids: ['lost'] });
    check('C: …and with Drive out of reach nobody can say: left for another time', file(b) === short && of(l6, 'lost', 'local') === 'skip:drive-could-not-be-asked', l6.rows);
    drive.delete('lost');
  }
  // two recordings of one event, one line each: the second's time before is the first's time after
  {
    const line = (t) => `[${t}] Me: hello\n`, once = judge(line('10:00')).text, twice = judge(once).text;
    const stem = (h) => path.join(dir, `2026-06-01_${h}__T__pair`), [p1, p2] = [stem('1000'), stem('1100')];
    for (const [p, x] of [[p1, line('10:00')], [p2, once.replace('hello', 'second')]]) { fs.writeFileSync(`${p}.m4a`, 'x'); fs.writeFileSync(`${p}.transcript.txt`, x); }
    fs.writeFileSync(`${p2}.m4a`, 'xx'); note('pair', { text: once.replace('hello', 'second'), takeBytes: 2 });
    await run({ apply: true, ids: [path.basename(p1)] });
    const second = await run({ apply: true, ids: ['pair'] });
    check('C: the other recording of the event is not taken for the moved one, here or on Drive', once !== line('10:00') && twice !== once && file(p1) === once && file(p2) === twice.replace('hello', 'second') && drive.get('pair').text === twice.replace('hello', 'second'), { once, twice, p1: file(p1), p2: file(p2), drive: drive.get('pair').text, rows: second.rows });
    // one of them made again since: the way out
    fs.writeFileSync(`${p2}.transcript.txt`, '[00:01] Me: made again\n');
    const stuck = await T.restoreTimes(deps, 'pair'), then = [file(p1), file(p2)], out1 = await T.restoreTimes(deps, 'pair', path.basename(p1));
    check('C: one recording can\'t be put back: none is, and the other can be by name', eq(then, [once, '[00:01] Me: made again\n']) && file(p1) === line('10:00') && file(p2) === '[00:01] Me: made again\n' && stuck.some((x) => x.outcome === 'skip' && /--only/.test(x.why)), { stuck, out1 });
  }
  {
    const b = put('dented', LINES); note('dented', { text: LINES }); await run({ apply: true, ids: ['dented'] });
    const bd = path.join(backupDir, 'dented'); for (const n of fs.readdirSync(bd)) if (n.endsWith('.txt')) fs.appendFileSync(path.join(bd, n), 'x');
    const d = await T.restoreTimes(deps, 'dented');
    check('C: a damaged copy in the backup: the times kept beside it bring the very same text back', file(b) === LINES && drive.get('dented').text === LINES, d);
    await run({ apply: true, ids: ['dented'] });
    for (const n of fs.readdirSync(bd)) if (n.endsWith('.txt')) fs.appendFileSync(path.join(bd, n), 'x'); else { const e = JSON.parse(fs.readFileSync(path.join(bd, n), 'utf8')); e.decoded[1]++; fs.writeFileSync(path.join(bd, n), JSON.stringify(e)); }
    const now = file(b), d2 = await T.restoreTimes(deps, 'dented');
    check('C: …when that would not be the same text: nothing is written', file(b) === now && now !== LINES && d2.every((x) => x.outcome !== 'fixed'), d2);
  }
  // Anything says it was moved before, and it can't be told for the text from before that: not moved. However it came about.
  {
    const S = '[00:00] Me: hello\n[00:10] SPK1: yes\n[28:30] Other: half\n', M = judge(S).text, twice = judge(M).text;
    const at = (id, h = '1000') => path.join(dir, `2026-06-01_${h}__T__${id}`), rec = (b, t, bytes = 10) => { fs.writeFileSync(`${b}.m4a`, 'x'.repeat(bytes)); fs.writeFileSync(`${b}.transcript.txt`, t); return b; };
    const kept = (id, re) => fs.readdirSync(path.join(backupDir, id)).filter((n) => re.test(n)).map((n) => path.join(backupDir, id, n)), last = (t) => t.trim().split('\n').at(-1).slice(0, 7);
    const why = (r, where = 'local') => r.rows.filter((x) => x.where === where && x.outcome !== 'fine').map((x) => `${x.outcome}:${x.why ?? ''}`).join('|');
    const bad = [], want = (what, ok, got) => { if (!ok) bad.push([what, got]); };
    { const b = rec(at('d1'), S); note('d1', { text: S }); await run({ apply: true, ids: ['d1'] }); fs.writeFileSync(`${b}.transcript.txt`, M.replace('[00:10] SPK1: yes\n', '')); fs.rmSync(`${b}.times.json`);
      const x = await run({ apply: true, ids: ['d1'] }); want('a line taken out, its record lost', last(file(b)) === '[30:00]' && why(x) === 'skip:changed-since-its-times-were-moved', x.rows); }
    { const b = rec(at('d2'), S); await run({ apply: true, ids: ['d2'] }); fs.writeFileSync(`${b}.transcript.txt`, M.replace('[00:10]', '[00:11]')); fs.rmSync(path.join(backupDir, 'd2'), { recursive: true });
      const x = await run({ apply: true, ids: ['d2'] }); want('a time changed, no backup but a record', last(file(b)) === '[30:00]' && why(x) === 'skip:changed-since-its-times-were-moved', x.rows); }
    { const b = rec(at('d3'), S), n = b.replace('__T__', '__New__'); await run({ apply: true, ids: ['d3'] }); for (const e of ['.m4a', '.transcript.txt']) fs.renameSync(b + e, n + e);
      const x = await run({ apply: true, ids: ['d3'] }); want('under another name', file(n) === M && /^skip:/.test(why(x)), x.rows);
      fs.writeFileSync(`${n}.transcript.txt`, M.replace('hello', 'hallo')); const y = await run({ apply: true, ids: ['d3'] }); want('under another name, a word changed', file(n) === M.replace('hello', 'hallo') && why(y) === 'skip:can-be-a-moved-recording-under-another-name', y.rows);
      fs.writeFileSync(`${n}.transcript.txt`, S); await run({ apply: true, ids: ['d3'] }); want('…but the text from before is moved', file(n) === M, file(n)); }
    { const b = rec(at('d4'), S); await run({ apply: true, ids: ['d4'] }); note('d4', { text: M, takeBytes: 10, audioBytes: 10 }); fs.rmSync(`${b}.m4a`);
      const x = await run({ apply: true, fromDrive: true, ids: ['d4'] }); want('its recording gone, Drive has the moved text without the word of it', drive.get('d4').text === M && drive.get('d4').marked, x.rows);
      Object.assign(drive.get('d4'), { text: M.replace('hello', 'hallo'), marked: false }); const y = await run({ apply: true, fromDrive: true, ids: ['d4'] }); want('…and a word changed', drive.get('d4').text === M.replace('hello', 'hallo'), y.rows); }
    { const b = rec(at('d5'), S); await run({ apply: true, ids: ['d5'] }); for (const f of kept('d5', /json$/)) fs.truncateSync(f, 40); fs.rmSync(`${b}.times.json`);
      const x = await run({ apply: true, ids: ['d5'] }); want('the backup torn, the record lost', file(b) === M && why(x) === 'skip:a-backup-of-it-cannot-be-read', x.rows);
      for (const f of kept('d5', /json$/)) fs.rmSync(f); const y = await run({ apply: true, ids: ['d5'] }); want('…only its text left', file(b) === M && why(y) === 'skip:a-backup-of-it-cannot-be-read', y.rows);
      fs.writeFileSync(`${b}.transcript.txt`, S); await run({ apply: true, ids: ['d5'] }); want('…but the text it kept is moved', file(b) === M, file(b)); }
    { const t = '[28:30] Me: hi\n', p1 = rec(at('d6'), t), p2 = rec(at('d6', '1100'), t, 20), was = deps.probe; note('d6', { text: t, takeBytes: 20 });
      deps.probe = async (f) => (/_1100__/.test(f) ? packets(3600, (i) => i % 5 === 1) : HOLED); const x = await run({ apply: true, ids: ['d6'] });
      want('two recordings with one text: Drive goes with the one whose size it names', file(p1) !== file(p2) && drive.get('d6').text === file(p2), [file(p1), file(p2), drive.get('d6').text]);
      for (const p of [p1, p2]) { fs.writeFileSync(`${p}.transcript.txt`, t.replace('hi', 'ho')); fs.rmSync(`${p}.times.json`); } fs.rmSync(path.join(backupDir, 'd6'), { recursive: true }); Object.assign(drive.get('d6'), { text: t.replace('hi', 'ho'), marked: false, takeBytes: null });
      const z = await run({ apply: true, ids: [path.basename(p1)] }); want('…also when only one of them is asked for, and the other is not touched', drive.get('d6').text === t.replace('hi', 'ho') && file(p2) === t.replace('hi', 'ho') && !z.rows.some((q) => q.stem === path.basename(p2)), z.rows);
      const y = await run({ apply: true, ids: ['d6'] }); deps.probe = was; want('…and with neither when it names none', drive.get('d6').text === t.replace('hi', 'ho') && why(y, 'drive') === 'skip:cannot-tell-which-recording-it-is-of', y.rows); void x; }
    { const o = judge('[10:00] Me: hi\n').text, p1 = rec(at('d7'), '[10:00] Me: hi\n'), p2 = rec(at('d7', '1100'), o, 20); await run({ apply: true, ids: [path.basename(p1)] }); note('d7', { text: o });
      const x = await run({ apply: true, ids: ['d7'] }); want('the other recording\'s text is this one\'s moved text: it is moved, and Drive, which can be either\'s, is not touched or called moved', file(p2) === judge(o).text && drive.get('d7').text === o && !drive.get('d7').marked, x.rows); }
    { const R = (t) => `1 lines\n\n[${t}] Me: x\n`, p1 = rec(at('d8'), S), p2 = rec(at('d8', '1100'), S.replace('hello', 'b')); fs.writeFileSync(`${p1}.removed.txt`, R('28:30')); fs.writeFileSync(`${p2}.removed.txt`, R('30:00'));
      await run({ apply: true, ids: ['d8'] }); want('the lines left out of the other recording: moved too', fs.readFileSync(`${p2}.removed.txt`, 'utf8') === R('32:00'), fs.readFileSync(`${p2}.removed.txt`, 'utf8')); }
    { const R = (t) => `1 lines\n\n[${t}] Me: x\n`, b = rec(at('d10'), S), n = b.replace('__T__', '__New__'); fs.writeFileSync(`${b}.removed.txt`, R('28:30')); await run({ apply: true, ids: ['d10'] });
      for (const e of ['.m4a', '.transcript.txt', '.removed.txt']) fs.renameSync(b + e, n + e); fs.writeFileSync(`${n}.transcript.txt`, S.replace('hello', 'again')); const x = await run({ apply: true, ids: ['d10'] });
      want('under another name and transcribed again, the lines left out still the moved ones: not moved with it', fs.readFileSync(`${n}.removed.txt`, 'utf8') === R('30:00'), x.rows); }
    { const o = judge('[10:00] Me: hi\n').text, p1 = rec(at('d11'), '[10:00] Me: hi\n'), p2 = rec(at('d11', '1100'), o, 20); await run({ apply: true, ids: ['d11'] }); for (const e of ['.m4a', '.transcript.txt']) fs.renameSync(p1 + e, p1.replace('__T__', '__New__') + e);
      const x = await run({ apply: true, ids: ['d11'] }); want('under another name, and its moved text is what another recording\'s was before', file(p1.replace('__T__', '__New__')) === o && file(p2) === judge(o).text, x.rows); }
    { rec(at('d12'), S); note('d12', { text: '[00:00] Me: hello\n[28:30] Other: other words of the same recording\n', takeBytes: 10 }); const dry = await run({ ids: ['d12'] }), x = await run({ apply: true, ids: ['d12'] });
      want('another transcript of the same recording on Drive: what the dry run says is what is done', eq(dry.rows.map((q) => q.outcome), ['fix', 'fix']) && eq(x.rows.map((q) => q.outcome), ['fixed', 'fixed']) && last(drive.get('d12').text) === '[30:00]', [dry.rows, x.rows]); }
    { const b = rec(at('d9'), S); await run({ apply: true, ids: ['d9'] }); await T.restoreTimes(deps, 'd9'); fs.writeFileSync(`${b}.transcript.txt`, S.replace('hello', 'hallo')); await run({ apply: true, ids: ['d9'] });
      want('put back, a word changed: moved again', file(b) === M.replace('hello', 'hallo'), file(b)); }
    check('C: not known to be the text from before it was moved: never moved again, and said', bad.length === 0 && twice !== M, bad);
  }
  {
    const S = LINES, M = fixed, at = (id, h = '1000') => path.join(dir, `2026-06-01_${h}__T__${id}`), rec = (b, t) => { fs.writeFileSync(`${b}.m4a`, 'x'); fs.writeFileSync(`${b}.transcript.txt`, t); return b; };
    const kept = (id, re) => fs.readdirSync(path.join(backupDir, id)).filter((n) => re.test(n)).map((n) => path.join(backupDir, id, n)), rm = (b) => fs.readFileSync(`${b}.removed.txt`, 'utf8'), R = '1 lines\n\n[28:30] Me: half\n', RM = '1 lines\n\n[30:00] Me: half\n';
    const bad = [], want = (what, ok, got) => { if (!ok) bad.push([what, got]); };
    { const now = deps.now; deps.now = () => new Date(0); const p1 = rec(at('r1'), S), p2 = rec(at('r1', '1100'), S); await run({ apply: true, ids: ['r1'] }); deps.now = now;
      const x = await T.restoreTimes(deps, 'r1'); want('two recordings with one text, in the same millisecond', file(p1) === S && file(p2) === S && x.length === 2, x); }
    { const b = rec(at('r2'), S); fs.writeFileSync(`${b}.removed.txt`, R); await run({ apply: true, ids: ['r2'] }); fs.writeFileSync(`${b}.transcript.txt`, M.replace('[30:00]', '[30:01]'));
      const x = await T.restoreTimes(deps, 'r2', path.basename(b)); want('--only: the transcript and the lines left out of it, or neither', rm(b) === RM && x.every((y) => y.outcome !== 'fixed') && x.some((y) => /as it was first: .*txt/.test(y.why)), x); }
    { const b = rec(at('r3'), S); note('r3', { text: S }); await run({ apply: true, ids: ['r3'] }); for (const f of kept('r3', /local.*json$/)) fs.rmSync(f);
      const x = await T.restoreTimes(deps, 'r3'); want('a record gone, its text there: said with where it is, nothing written', file(b) === M && drive.get('r3').text === M && x.some((y) => y.outcome === 'failed' && y.why.includes(kept('r3', /local.*txt$/)[0])), x);
      const y = await T.restoreTimes(deps, 'r3', path.basename(b)); want('…also for that copy by name', y.length === 1 && y[0].why.includes('put back by hand'), y);
      const z = await T.restoreTimes(deps, 'r3', 'drive'); want('…and the other copy by name is put back, with nothing called failed', drive.get('r3').text === S && z.every((q) => q.outcome === 'fixed'), z); }
    { const b = rec(at('r4'), S); await run({ apply: true, ids: ['r4'] }); fs.writeFileSync(`${b}.transcript.txt`, M.replace('hello', 'hallo')); for (const f of kept('r4', /json$/)) { const j = JSON.parse(fs.readFileSync(f, 'utf8')); j.decoded[2] = 1; fs.writeFileSync(f, JSON.stringify(j)); }
      const x = await T.restoreTimes(deps, 'r4'); want('a record that is not what was written', file(b) === M.replace('hello', 'hallo'), x); }
    { const b = rec(at('r5'), S); note('r5', { text: S }); await run({ apply: true, ids: ['r5'] }); const d = drive.get('r5'); drive.delete('r5'); const x = await T.restoreTimes(deps, 'r5'); drive.set('r5', d);
      want('Drive does not have it (its account signed out): this Mac\'s stays too', file(b) === M && x.some((y) => /signed out/.test(y.why)), x); await T.restoreTimes(deps, 'r5'); want('…and later both are put back', file(b) === S && d.text === S, d); }
    { const b = rec(at('r6'), S); await run({ apply: true, ids: ['r6'] }); await T.restoreTimes(deps, 'r6'); for (const f of kept('r6', /json$/)) fs.rmSync(f); await run({ apply: true, ids: ['r6'] });
      const x = await T.restoreTimes(deps, 'r6'); want('a backup cut short before its record, made again: in nobody\'s way', file(b) === S && x.every((y) => y.outcome === 'fixed'), x); }
    { const b = rec(at('r7'), S); note('r7', { text: S }); await run({ apply: true, ids: ['r7'] }); let no = ''; try { await T.restoreTimes(deps, 'r7', 'drive:b'); } catch (e) { no = e.message; }
      await T.restoreTimes(deps, 'r7', 'drive:a'); want('--only one account on Drive', /no copy/.test(no) && drive.get('r7').text === S && file(b) === M, no); }
    check('C: put back whole or not at all, and what is in the way is said', bad.length === 0, bad);
  }
  // the loudspeaker lines left out of the transcript
  {
    const b = put('left', LINES), out = '1 lines your microphone picked up.\n\n[28:30] Me: half\n        2.0 s; the voice of SPK1 playing at that moment: 0.80\n'; note('left', { text: LINES });
    fs.writeFileSync(`${b}.removed.txt`, out);
    const beside = () => fs.readFileSync(`${b}.removed.txt`, 'utf8');
    await run({ ids: ['left'] }); const dryKept = beside() === out;
    await run({ apply: true, ids: ['left'] });
    check('C: the loudspeaker lines left out move with the transcript', dryKept && file(b) === fixed && beside() === out.replace('28:30', '30:00'), beside());
    await run({ apply: true, ids: ['left'] });
    // cut short after them, before the transcript
    fs.writeFileSync(`${b}.transcript.txt`, LINES); await run({ apply: true, ids: ['left'] });
    check('C: …once, also when cut short in between', file(b) === fixed && beside() === out.replace('28:30', '30:00'), beside());
    const undone = await T.restoreTimes(deps, 'left');
    check('C: …and are put back with it', file(b) === LINES && beside() === out && drive.get('left').text === LINES, undone);
  }
  // cut short between the record and the transcript, and between this Mac and Drive
  const cut = put('cut', LINES); note('cut', { text: LINES });
  fs.writeFileSync(`${cut}.times.json`, JSON.stringify(judge(LINES).record));
  const real = deps.drive.replace; deps.drive.replace = async () => { throw new Error('offline'); };
  const c1 = await run({ apply: true, ids: ['cut'] }); deps.drive.replace = real;
  const mid = [file(cut) === fixed, drive.get('cut').text === LINES, of(c1, 'cut', 'drive')];
  const c2 = await run({ apply: true, ids: ['cut'] });
  check('C: cut short twice: the next run finishes it, once', eq(mid, [true, true, 'failed:offline']) && file(cut) === fixed && drive.get('cut').text === fixed && of(c2, 'cut', 'local') === 'fine:done', { mid, c2 });

  // restore
  const back = await T.restoreTimes(deps, 'both');
  check('C: one meeting put back byte for byte, here and on Drive', back.every((x) => x.outcome === 'fixed') && back.length === 2 && file(both) === LINES && drive.get('both').text === LINES && !drive.get('both').marked && !fs.existsSync(`${both}.times.json`) && fs.statSync(`${both}.transcript.txt`).mtimeMs === 1e12, back);
  check('C: …the others stay as they are', drive.get('same').text === fixed.replace('hello', 'two') && file(same) === fixed.replace('hello', 'one'));
  check('C: …twice: nothing more to do', (await T.restoreTimes(deps, 'both')).every((x) => x.why === 'already as before'));
  check('C: …and it can be fixed again', of(await run({ apply: true, ids: ['both'] }), 'both', 'drive') === 'fixed' && file(both) === fixed && drive.get('both').text === fixed);
  fs.writeFileSync(`${both}.transcript.txt`, '[00:01] Me: made again\n');
  const kept = await T.restoreTimes(deps, 'both');
  check('C: transcribed again since: a restore leaves that alone, and the copy on Drive with it', kept.some((x) => x.where === 'local' && /made again/.test(x.why)) && file(both) === '[00:01] Me: made again\n' && drive.get('both').text === fixed && drive.get('both').marked, kept);
  {
    const b = put('words', LINES); note('words', { text: LINES }); await run({ apply: true, ids: ['words'] });
    fs.writeFileSync(`${b}.transcript.txt`, fixed.replace('hello', 'hallo'));
    const w = await T.restoreTimes(deps, 'words');
    check('C: a word changed since: its old times come back here and on Drive, and the word stays', file(b) === LINES.replace('hello', 'hallo') && drive.get('words').text === LINES && !fs.existsSync(`${b}.times.json`), w);
  }
  {
    // moved twice by an older version: a chain of two backups
    const b = put('twice', SHORT); await run({ apply: true, ids: ['twice'] }); const once = file(b), v2 = judge(once), at = '2026-12-23T23-00-00-000Z';
    if (v2.kind === 'fix') {
      const e = { v: 2, at, eventId: 'twice', stem: path.basename(b), where: 'local', file: `${at}.local.x.txt`, before: T.textHash(once), after: T.textHash(v2.text), decoded: v2.record.decoded, real: v2.record.real, sum: T.textHash(JSON.stringify([v2.record.decoded, v2.record.real])) };
      fs.writeFileSync(path.join(backupDir, 'twice', e.file), once); fs.writeFileSync(path.join(backupDir, 'twice', `${at}.local.x.json`), JSON.stringify(e)); fs.writeFileSync(`${b}.transcript.txt`, v2.text);
    }
    const t = await T.restoreTimes(deps, 'twice');
    check('C: a restore goes back to the text as it was first, over every backup in between', v2.kind === 'fix' && file(b) === SHORT, { v2: v2.kind, t });
  }
  let none2 = ''; try { await T.restoreTimes(deps, 'nobody'); } catch (e) { none2 = e.message; }
  check('C: nothing kept for that meeting: said', /no backup/.test(none2), none2);
}

// ── D ───────────────────────────────────────────────────────────────────
{
  Object.assign(process.env, { HOME, CFFIXED_USER_HOME: HOME, YCAL_RECORDING_DIR: REC });
  fs.writeFileSync(path.join(USERDATA, 'device.json'), JSON.stringify({ cloudStorage: 'local' }));
  fs.writeFileSync(path.join(USERDATA, 'settings.json'), JSON.stringify({ ui: { recordingUploadAudio: true } }));
  const exe = (name, body) => { const f = path.join(WORK, name); fs.writeFileSync(f, body, { mode: 0o755 }); return f; };
  const model = path.join(WORK, 'model.bin'); fs.writeFileSync(model, 'm');
  // no two alike, or the script takes one for the echo of another
  const WORDS = (i) => Array.from({ length: 6 }, (_, k) => T.textHash(`${i}.${k}`).slice(0, 7)).join(' ');
  // whisper hears a beep at each decoded time, on the two channels in turn (one speaker's lines in a row are joined)
  for (const [k, name] of ['mic', 'sys'].entries()) fs.writeFileSync(path.join(WORK, `segs.${name}`), JSON.stringify({ transcription: beeps.flatMap((t, i) => (i % 2 === k ? [{ offsets: { from: Math.round(t * 1000), to: Math.round(t * 1000) + 900 }, text: ` ${WORDS(i)}` }] : [])) }));
  const whisper = exe('whisper-cli', `#!/bin/bash\nof=""; while [ $# -gt 0 ]; do case "$1" in -of) of="$2"; shift;; esac; shift; done\ncp "${WORK}/segs.\${of##*.}" "$of.json"\n`);
  const claude = exe('claude', `#!/bin/bash\ncat > '${WORK}/prompt.txt'\nfor a in "$@"; do printf '%s\\n' "$a" >> '${WORK}/prompt.txt'; done\necho '# Note'\n`);
  Object.assign(process.env, { YCAL_CLAUDE_BIN: claude, YCAL_WHISPER_BIN: whisper, YCAL_WHISPER_MODEL: model, YCAL_SPEAKER_MODE: 'remote', YCAL_BLEED_DROP: '0' });
  const drive = globalThis.__ycalTT = new Map(); drive.at = new Map(); let tick = Date.now();
  drive.put = (name, body) => { drive.set(name, Buffer.from(body)); drive.at.set(name, new Date(tick = Math.max(tick + 5, Date.now())).toISOString()); };
  const stubs = {
    electron: `const noop = () => {};
      export const app = { getPath: () => ${JSON.stringify(USERDATA)}, getVersion: () => '0', isPackaged: false, on: noop, whenReady: () => Promise.resolve(), getName: () => 'yCal', getAppPath: () => ${JSON.stringify(ROOT)} };
      export class Notification { show() {} on() {} close() {} static isSupported() { return false; } }
      export const powerSaveBlocker = { start: () => 1, stop: noop, isStarted: () => false }; export const powerMonitor = { on: noop, getSystemIdleState: () => 'active', getSystemIdleTime: () => 0 };
      export const shell = {}; export class BrowserWindow { static getAllWindows() { return []; } } export const safeStorage = { isEncryptionAvailable: () => false };
      export const ipcMain = { handle: noop, on: noop }; export const dialog = {}; export const globalShortcut = { register: noop }; export const protocol = {};
      export default { app, Notification, powerSaveBlocker, powerMonitor, shell, BrowserWindow, safeStorage, ipcMain };`,
    './auth': 'export const authClientForAccount = (a) => a;',
    './tokenStore': `const a = { id: 'acct', email: 'a@example.com' }, b = { id: 'two', email: 'b@example.com' }; export const listAccounts = () => (globalThis.__ycalTT.two ? [a, b] : [a]); export const getAccount = (id) => (id === 'two' ? b : a);`,
    './driveAppData': `const d = globalThis.__ycalTT; const f = (n) => ({ id: n, name: n, size: String(d.get(n).length), modifiedTime: d.at.get(n) }); export class DriveAppDataAPI {
      constructor(auth) { this.two = auth.id === 'two'; }
      async list() { if (this.two) { if (d.two === 'down') throw new Error('403'); return [{ id: 'mark', name: d.two.name, modifiedTime: '2026-01-01T00:00:00Z' }]; } return [...d.keys()].map(f); } async file(n) { return d.has(n) ? f(n) : null; } async modifiedTime(id) { return d.at.get(id); } async read(id) { if (this.two) return Buffer.from(d.two.body); d.failRead?.(id); return d.get(id); }
      async upsert(n, b) { return (await this.write(n, b)).id; } async write(n, b) { d.fail?.(n); d.put(n, b); return { id: n, modifiedTime: d.at.get(n) }; } async delete(id) { d.delete(id); } }`,
  };
  const built = await esbuild.build({
    stdin: { contents: `export * as MR from './src/main/meetRecorder.ts'; export * as MA from './src/main/meetingArchive.ts'; export * as FT from './src/main/fixTimesRunner.ts';`, resolveDir: ROOT, loader: 'ts' }, bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent', alias: { '@shared': path.join(ROOT, 'src/shared') },
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
    plugins: [{ name: 'stubs', setup(b) {
      b.onResolve({ filter: /^(electron|\.\/(auth|tokenStore|driveAppData))$/ }, (x) => (x.path === 'electron' || /(meetingArchive|meetRecorder|mergeSyncDrive|fixTimesRunner)\.ts$/.test(x.importer) ? { path: x.path, namespace: 'stub' } : undefined));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, (x) => ({ contents: stubs[x.path], loader: 'js' }));
    } }],
  });
  fs.writeFileSync(path.join(HOME, 'bundle.mjs'), built.outputFiles[0].text);
  const { MR, MA, FT } = await import(path.join(HOME, 'bundle.mjs'));
  if (os.homedir() !== HOME || MR.recordingsDir() !== REC) { console.error('STOP: HOME not switched'); process.exit(2); }
  fs.copyFileSync(path.join(ROOT, 'tools/recording/post-meet.sh'), path.join(YCAL, 'post-meet.sh')); fs.chmodSync(path.join(YCAL, 'post-meet.sh'), 0o755);
  const take = (ev, audio) => { const b = path.join(REC, `2026-06-01_1000__Sync__${ev}`); fs.copyFileSync(audio, `${b}.m4a`); return b; };
  const text = (b) => fs.readFileSync(`${b}.transcript.txt`, 'utf8'), meta = (ev) => JSON.parse(drive.get(`meet__${ev}.meta.json`)), there = (ev) => String(drive.get(`meet__${ev}.transcript.txt`));
  const finish = async (o) => { FT.startFixTimes(o); for (let i = 0; i < 400; i++) { const { report } = FT.fixTimesStatus(); if (report.finished || report.stopped) return report; await new Promise((r) => setTimeout(r, 50)); } throw new Error('never finished'); };

  const h = take('ev-holed', holed), w = take('ev-whole', whole);
  await MR.reprocessRecording('ev-holed', `${h}.m4a`, 'Sync', 'acct');
  await MR.reprocessRecording('ev-whole', `${w}.m4a`, 'Sync', 'acct');
  const made = text(h), decoded = beeps.map(Math.floor);
  check('D: Reprocess of a recording with holes: every line where it was said', near(made, WANT), T.stampsOf(made).map((x, i) => [x, WANT[i]]));
  check('D: …the summary read those times', fs.readFileSync(path.join(WORK, 'prompt.txt'), 'utf8').length > 0 && !fs.existsSync(`${h}.real-times.txt`));
  check('D: …and Drive has them, and says so', there('ev-holed') === made && meta('ev-holed').transcriptTimes?.sha === T.textHash(made), meta('ev-holed'));
  check('D: a recording without holes: whisper\'s times as they are, no record, no word of it on Drive', eq(T.stampsOf(text(w)), decoded) && !fs.existsSync(`${w}.times.json`) && !('transcriptTimes' in meta('ev-whole')), T.stampsOf(text(w)).slice(0, 5));
  check('D: script and app move a line to the same second', T.judgeTranscript(T.onDecodedClock(made, T.readTimesRecord(h)), T.timeMap(await T.probePacketTimes(holed, process.env)), { record: null, at: AT }).text === made);
  await MR.resummarizeRecording('ev-holed', `${h}.m4a`, 'Sync', 'acct');
  check('D: Re-summarize: the times stay, and the summary is made from them', text(h) === made && there('ev-holed') === made && fs.readFileSync(path.join(WORK, 'prompt.txt'), 'utf8').includes(made.split('\n')[20]), made.split('\n')[20]);
  check('D: fix-times has nothing to do for it', (await finish({ apply: true, ids: ['ev-holed'] })).rows.every((r) => r.why === 'done') && text(h) === made);

  // As 0.8.80 left it: early times here and on Drive, no record.
  const old = T.onDecodedClock(made, T.readTimesRecord(h)); fs.writeFileSync(`${h}.transcript.txt`, old); fs.rmSync(`${h}.times.json`);
  { const m = meta('ev-holed'); delete m.transcriptTimes; drive.put('meet__ev-holed.transcript.txt', old); drive.put('meet__ev-holed.meta.json', JSON.stringify(m)); }
  const metaBefore = meta('ev-holed'), summaryAt = drive.at.get('meet__ev-holed.summary.md');
  const dry = await finish({ ids: ['ev-holed'] });
  check('D: an old transcript, dry run: listed, nothing written', dry.rows.length === 2 && dry.rows.every((r) => r.outcome === 'fix') && text(h) === old && there('ev-holed') === old, dry.rows);
  // Drive takes the first metadata and then nothing
  let n = 0; drive.fail = () => { if (++n > 1) throw new Error('503'); };
  const half = await finish({ apply: true, ids: ['ev-holed'] }); drive.fail = undefined;
  check('D: cut short on Drive: nothing is taken for done there', half.rows.find((r) => r.where === 'drive').outcome === 'failed' && there('ev-holed') === old, half.rows);
  const done = await finish({ apply: true, ids: ['ev-holed'] });
  check('D: …the next run finishes it: here and on Drive as if transcribed today', text(h) === made && there('ev-holed') === made && done.rows.find((r) => r.where === 'drive').outcome === 'fixed', done.rows);
  const { transcriptTimes, sizes, ...rest } = meta('ev-holed'), { sizes: _s, ...restBefore } = metaBefore;
  check('D: …the rest of the note on Drive untouched', eq(rest, restBefore) && transcriptTimes.sha === T.textHash(made) && sizes.transcript === Buffer.byteLength(made) && drive.at.get('meet__ev-holed.summary.md') === summaryAt, { rest, restBefore });
  check('D: …the note there still counts as this Mac\'s', drive.at.get('meet__ev-holed.meta.json') > drive.at.get('meet__ev-holed.transcript.txt') && await MA.otherMacsNote('ev-holed', 'acct', { audioBytes: 1 }) === null);
  fs.writeFileSync(`${h}.upload-pending.json`, JSON.stringify({ eventId: 'ev-holed', title: 'Sync', accountId: 'acct' })); await MR.retryPendingUploads();
  check('D: a later upload from this Mac sends the new times and says so', there('ev-holed') === made && meta('ev-holed').transcriptTimes?.sha === T.textHash(made), meta('ev-holed'));
  const back = await FT.undoFixTimes('ev-holed');
  check('D: put back as it was, byte for byte', back.every((r) => r.outcome === 'fixed') && text(h) === old && there('ev-holed') === old && !('transcriptTimes' in meta('ev-holed')), back);

  // Put back, with Drive failing from the n-th write on: whatever is there then, the next run moves it once at most, and it can still be put back.
  {
    // Its words end long before its sound does: times moved twice would still be inside the recording.
    const [all, early] = [old, made].map((t) => t.split('\n').slice(0, 20).join('\n') + '\n');
    const start = () => { fs.rmSync(path.join(USERDATA, 'transcript-times-backup'), { recursive: true, force: true }); fs.writeFileSync(`${h}.transcript.txt`, all); drive.put('meet__ev-holed.transcript.txt', all); drive.put('meet__ev-holed.meta.json', JSON.stringify(meta('ev-holed'))); };
    start();
    const bad = [];
    for (const at of [1, 2, 3]) {
      await finish({ apply: true, ids: ['ev-holed'] });
      if (text(h) !== early || there('ev-holed') !== early) bad.push(`${at}: not moved to begin with`);
      let k = 0; drive.fail = () => { if (++k >= at) throw new Error('503'); };
      await FT.undoFixTimes('ev-holed').catch(() => {}); drive.fail = undefined;
      await finish({ apply: true, ids: ['ev-holed'] });
      if (text(h) !== early || there('ev-holed') !== early) bad.push(`${at}: after the next run: here ${T.stampsOf(text(h)).at(-1)}, Drive ${T.stampsOf(there('ev-holed')).at(-1)}, once is ${T.stampsOf(early).at(-1)}`);
      await FT.undoFixTimes('ev-holed');
      if (text(h) !== all || there('ev-holed') !== all || 'transcriptTimes' in meta('ev-holed')) { bad.push(`${at}: not put back`); fs.rmSync(`${h}.times.json`, { force: true }); start(); }
    }
    check('D: Drive fails while a meeting is put back: never moved twice, and still put back afterwards', bad.length === 0, bad);
    await finish({ apply: true, ids: ['ev-holed'] });
    let k = 0; drive.fail = () => { if (++k >= 2) throw new Error('503'); };
    await FT.undoFixTimes('ev-holed'); drive.fail = undefined;
    await FT.undoFixTimes('ev-holed');
    check('D: …and putting it back again makes the metadata good too', there('ev-holed') === all && !('transcriptTimes' in meta('ev-holed')) && drive.at.get('meet__ev-holed.meta.json') > drive.at.get('meet__ev-holed.transcript.txt'), meta('ev-holed'));
    fs.writeFileSync(`${h}.transcript.txt`, old); drive.put('meet__ev-holed.transcript.txt', old); drive.put('meet__ev-holed.meta.json', JSON.stringify(meta('ev-holed')));
    fs.rmSync(path.join(USERDATA, 'transcript-times-backup'), { recursive: true, force: true });
  }
  {
    const before = [text(h), there('ev-holed')], no = [FT.startFixTimes({ apply: true }), FT.startFixTimes({ apply: true, ids: [] }), FT.startFixTimes({ apply: true, ids: [''] }), FT.startFixTimes({ apply: true, all: true, ids: ['ev-holed'] })];
    for (let i = 0; i < 100 && !FT.fixTimesStatus().report.finished; i++) await new Promise((r) => setTimeout(r, 50));
    check('D: writing without saying which: refused, unless --all is said', no.every((x) => !x.ok && /--all/.test(x.error)) && eq(before, [text(h), there('ev-holed')]), no);
  }
  {
    // A new recording, whole, with one stretch of packet times that can't be right.
    const jump = path.join(WORK, 'jump.m4a');
    sh('ffmpeg', ['-v', 'error', '-y', '-i', full, '-c', 'copy', '-bsf:a', "setts=ts='if(gte(N\\,9000)\\,PTS+48000*40000\\,PTS)'", ...frag, jump]);
    const p = await T.probePacketTimes(jump, process.env), j = take('ev-jump', jump);
    const logged = (id) => { const f = path.join(HOME, 'Library/Logs/yCal/recorder.log'); return (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '').split('\n').filter((l) => l.includes(`(${id})`)); };
    await MR.reprocessRecording('ev-jump', `${j}.m4a`, 'Sync', 'acct');
    check('D: a new recording with packet times that can\'t be right: its transcript keeps whisper\'s times, every line', Math.max(...p.pts) > 40_000 && eq(T.stampsOf(text(j)), decoded) && !fs.existsSync(`${j}.times.json`), { max: Math.max(...p.pts), got: T.stampsOf(text(j)).slice(-3) });
    check('D: …and recorder.log says why, in one line', logged('ev-jump').filter((l) => /can't be right/.test(l)).length === 1 && !logged('ev-whole').some((l) => /can't be right/.test(l)), logged('ev-jump'));
    // The same with long silences cut from what whisper hears: they are looked for by the file's times.
    const settings = path.join(USERDATA, 'settings.json'), was = fs.readFileSync(settings, 'utf8');
    fs.writeFileSync(settings, JSON.stringify({ ui: { ...JSON.parse(was).ui, recorderContinuous: { gapCut: true, gapCutMinutes: 1 } } }));
    // a minute and a half of silence where no beep is
    const quiet = path.join(WORK, 'quiet.m4a'), quietJump = path.join(WORK, 'quiet-jump.m4a');
    sh('ffmpeg', ['-v', 'error', '-y', '-i', full, '-af', "volume=0:enable='between(t,295,385)'", '-c:a', 'aac', '-b:a', '96k', ...frag, quiet]);
    sh('ffmpeg', ['-v', 'error', '-y', '-i', quiet, '-c', 'copy', '-bsf:a', "setts=ts='if(gte(N\\,9000)\\,PTS+48000*40000\\,PTS)'", ...frag, quietJump]);
    const g = take('ev-quiet', quiet);
    const cutting = fs.readFileSync(settings, 'utf8'); fs.writeFileSync(settings, was);
    await MR.reprocessRecording('ev-quiet', `${g}.m4a`, 'Sync', 'acct');
    const asIs = text(g);   // the same sound with sound times, nothing cut
    fs.writeFileSync(settings, cutting);
    const gj = take('ev-quiet-jump', quietJump);
    await MR.reprocessRecording('ev-quiet', `${g}.m4a`, 'Sync', 'acct'); await MR.reprocessRecording('ev-quiet-jump', `${gj}.m4a`, 'Sync', 'acct');
    check('D: long silences cut, a sound recording: the gap is marked', (text(g).match(/^\[gap /gm) ?? []).length === 1 && logged('ev-quiet').some((l) => /gapCut.*cut 1 silent/.test(l)), logged('ev-quiet'));
    check('D: …packet times that can\'t be right: nothing is cut or moved by them, and the log says why', eq(T.stampsOf(text(gj)), T.stampsOf(asIs)) && !/^\[gap /m.test(text(gj)) && !fs.existsSync(`${gj}.times.json`) && !fs.existsSync(`${gj}.gaps.json`)
      && logged('ev-quiet-jump').filter((l) => /can't be right/.test(l)).length === 1, { diff: T.stampsOf(asIs).map((x, i) => [x, T.stampsOf(text(gj))[i]]).filter(([a, b]) => a !== b).slice(0, 5), n: [T.stampsOf(asIs).length, T.stampsOf(text(gj)).length, decoded.length], got: text(gj).split('\n').filter((l) => /^\[/.test(l)).map((l) => l.slice(0, 14)).slice(-4), log: logged('ev-quiet-jump') });
    fs.writeFileSync(settings, was);
  }

  // Two recordings of one event, by the real archive. `other`: 100 bytes more, no holes, not on this Mac.
  const name = (ev, k) => `meet__${ev}.${k}`, far = (ev, o = {}) => {
    drive.put(name(ev, 'audio.m4a'), fs.readFileSync(holed)); drive.put(name(ev, 'transcript.txt'), old);
    if (o.meta !== null) drive.put(name(ev, 'meta.json'), JSON.stringify({ eventId: ev, accountId: 'acct', hostname: 'air', deviceId: 'air', sizes: {}, audioBytes: fs.statSync(holed).size, ...o.meta }));
  };
  const one = async (ev, o = {}) => (await finish({ apply: true, fromDrive: true, ids: [ev], ...o })).rows.find((r) => r.where === 'drive' && r.eventId === ev);
  far('ev-far'); far('ev-mix', { meta: { audioBytes: fs.statSync(holed).size + 100 } }); far('ev-nometa', { meta: null });
  take('ev-mix', holed); fs.writeFileSync(path.join(REC, '2026-06-01_1000__Sync__ev-mix.transcript.txt'), old.replace(/\w+$/m, 'mine'));
  const mix = await one('ev-mix'), nometa = await one('ev-nometa'), first = await one('ev-far');
  check('D: Drive has this Mac\'s audio beside another Mac\'s words: they are not moved by its holes', mix.outcome === 'skip' && there('ev-mix') === old, mix);
  check('D: no metadata to say it was moved: not moved', nometa.outcome === 'skip' && there('ev-nometa') === old, nometa);
  check('D: recorded elsewhere, with the audio on Drive: right', first.outcome === 'fixed' && there('ev-far') === made, first);
  fs.rmSync(path.join(USERDATA, 'meeting-cache'), { recursive: true, force: true });
  drive.failRead = (id) => { if (id === name('ev-far', 'meta.json')) throw new Error('429'); };
  const blind = await one('ev-far'); drive.failRead = undefined;
  check('D: its metadata can\'t be read this time: not taken for one never moved', blind.outcome === 'failed' && there('ev-far') === made, blind);
  drive.put(name('ev-far', 'transcript.txt'), made);   // newer than the metadata again, as after a run cut short
  const late = await one('ev-far');
  check('D: cut short before the last write: the metadata is made newer, the times stay', late.outcome === 'fixed' && late.why === 'metadata-only' && there('ev-far') === made && drive.at.get(name('ev-far', 'meta.json')) > drive.at.get(name('ev-far', 'transcript.txt')) && (await one('ev-far')).why === 'done', late);
  far('ev-part'); far('ev-part2');
  drive.two = { name: 'note-merge.ev-into.mini.json', body: JSON.stringify({ v: 1, eventId: 'ev-into', mergeId: 'm', deviceId: 'mini', hostname: 'mini', ready: true, noteAt: 'x', hides: [{ eventId: 'ev-part', at: 'x' }] }) };
  const part = await one('ev-part'), beside = await one('ev-part2');
  far('ev-part2'); drive.two = 'down'; const dark = await one('ev-part2'); drive.two = undefined;
  check('D: part of a merge in the user\'s other account: left alone, and so is every note recorded elsewhere while that account can\'t be asked',
    part.why === 'part-of-a-merge' && there('ev-part') === old && beside.outcome === 'fixed' && dark.why === 'merges-unknown' && there('ev-part2') === old, { part, beside, dark });
  let refused = 0;
  for (const own of [false, true]) await MA.replaceArchivedTranscript('ev-far', 'acct', T.textHash(made), 'x', { real: true, own }).catch(() => { refused++; });
  drive.put(name('ev-mix', 'transcript.txt'), old); await MA.replaceArchivedTranscript('ev-mix', 'acct', T.textHash(old), 'x', { real: true, own: false }).catch(() => { refused++; });
  check('D: the write itself refuses what the metadata there says was moved, and a note half-way through an upload', refused === 3 && there('ev-far') === made && there('ev-mix') === old, refused);

  // The loudspeaker lines post-meet.sh leaves out are kept beside the recording, on the transcript's clock: that step of the script by itself.
  const step = /\nmove_stamps\(\) \{[\s\S]*?\nfi\n(?=\n# Substitution pass)/.exec(fs.readFileSync(path.join(ROOT, 'tools/recording/post-meet.sh'), 'utf8'))[0];
  const s = path.join(WORK, 'step'), said = '[00:05] Me: a\n[09:00] Other: b\n', out = '1 lines your microphone picked up.\n\n[09:00] Me: b\n        2.0 s; the voice of SPK1 playing at that moment: 0.80\n';
  const run = (env) => { fs.writeFileSync(`${s}.transcript.txt`, said); fs.writeFileSync(`${s}.removed.txt`, out);
    const r = spawnSync('bash', ['-c', `set -euo pipefail\nbase='${s}'; transcript="$base.transcript.txt"; removed_txt="$base.removed.txt"\n${step}`], { env: { ...process.env, ...env }, encoding: 'utf8' });
    return { code: r.status, err: r.stderr, t: fs.readFileSync(`${s}.transcript.txt`, 'utf8'), r: fs.readFileSync(`${s}.removed.txt`, 'utf8') }; };
  fs.writeFileSync(`${s}.table`, T.secondsTable(MAP));
  const [as, moved, kept] = [run({}), run({ YCAL_REAL_TIMES: `${s}.table` }), T.readTimesRecord(s)];
  check('D: the lines left out get the time their line in the transcript gets, and nothing else in them changes',
    moved.code === 0 && T.stampsOf(moved.t)[1] > 545 && T.stampsOf(moved.r)[0] === T.stampsOf(moved.t)[1] && T.withoutStamps(moved.r) === T.withoutStamps(out) && kept.real.length === 2, { moved, kept });
  check('D: …and a recording without holes: neither file is touched', as.code === 0 && as.t === said && as.r === out, as);
}
fs.rmSync(HOME, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
