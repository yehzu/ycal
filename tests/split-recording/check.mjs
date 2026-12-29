// npm run test:split-recording
// One recording that holds two meetings, cut in two (src/main/recordingSplit.ts,
// rules in @shared/splitRecording). Its way of being wrong is the worst there
// is here: a meeting's only recording lost or half moved, or one meeting's
// words under the other's name. Real files in a temp dir, real ffmpeg, the real
// overlay ops; every name and sentence is made up.
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-split-'));
let failed = 0, passed = 0;
const check = (what, ok, got) => { if (ok) passed++; else { failed++; console.error(`FAIL     ${what}${got === undefined ? '' : `\n  ${JSON.stringify(got).slice(0, 900)}`}`); } };
const same = (what, got, want) => check(what, JSON.stringify(got) === JSON.stringify(want), { got, want });

const entry = path.join(T, 'entry.ts');
fs.writeFileSync(entry, `export * from '${ROOT}/src/main/recordingSplit'; export * as rules from '@shared/splitRecording'; export { applyNoteOverlayOps } from '@shared/notesOverlayMerge'; export { parseTranscript } from '@shared/noteTranscript'; export { loadSegments } from '${ROOT}/src/main/recordingMerge';`);
await esbuild.build({ entryPoints: [entry], bundle: true, format: 'cjs', platform: 'node', outfile: path.join(T, 'm.cjs'), logLevel: 'error', alias: { '@shared': path.join(ROOT, 'src/shared') },
  plugins: [{ name: 'stub', setup(b) { b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 's' })); b.onLoad({ filter: /.*/, namespace: 's' }, () => ({ contents: 'module.exports={app:{getPath:()=>"/nonexistent"}}' })); } }] });
const M = createRequire(import.meta.url)(path.join(T, 'm.cjs'));
const { rules: R } = M;

// ── the rules ────────────────────────────────────────────────────────────
const TEXT = '[00:05] Me: good morning\n[01:10] SPK1: the falcon plan\n[gap 10:02–10:03] system audio missing, mic only\n[02:00] SPK2: see you\n[03:20] SPK1: now about the orbit budget\n[04:10] Me: twelve crates by friday\n';
same('until: the lines before the cut, as they are', R.transcriptUntil(TEXT, 130), TEXT.slice(0, TEXT.indexOf('[03:20]')));
same('until: a mark of missing audio goes with the line after it', R.transcriptUntil(TEXT, 120), TEXT.slice(0, TEXT.indexOf('[gap')));
same('until: a cut after the last line keeps all of it', R.transcriptUntil(TEXT, 900), TEXT);
same('until: hours', R.transcriptUntil('[59:59] Me: a\n[1:00:01] Me: b\n', 3600), '[59:59] Me: a\n');
same('neither part under a minute, nor past the end', [[30, 300, 300], [250, 300, 300], [100, 400, 300], [100, 300, 300]].map(([atSec, untilSec, durationSec]) => !!R.splitProblem({ atSec, untilSec, durationSec })), [true, true, true, false]);
const overlay = { status: 'corrected', summary: ['mine'], textFixes: [{ heard: 'falcan', correct: 'Falcon' }], speakerNames: { 'sp-spk1': 'Ada' }, segSpeakers: { g2: 'sp-spk2', g4: 'sp-me' },
  segHtml: { g2: 'the <b>Falcon</b> plan', g5: 'twelve crates by Friday' }, resolvedTermIds: ['t-0'] };
const ed = R.splitEdits(overlay, TEXT, 180);
same('edits: the first part\'s stay on their lines, the rest is carried', [ed.first.segHtml, ed.first.segSpeakers, ed.first.speakerNames, ed.first.textFixes, ed.first.status, ed.first.resolvedTermIds ?? null],
  [{ g2: 'the <b>Falcon</b> plan' }, { g2: 'sp-spk2' }, overlay.speakerNames, overlay.textFixes, 'corrected', null]);
same('edits: carried on the second part\'s clock', ed.carried, [{ t: 20, was: 'now about the orbit budget', speaker: 'sp-me' }, { t: 70, was: 'twelve crates by friday', html: 'twelve crates by Friday' }]);
same('edits: a list the user wrote is said to stay', ed.ownLists, ['summary']);
const line = (t, text) => ({ t, label: 'SPK1', text });
const put = (c, l) => { const p = R.placeCarried(c, l); return [p.html, p.done, p.left.length]; };
const crate = [{ t: 70, was: 'twelve crates by fridey', html: 'twelve <i>crates</i> by Friday' }];
same('place: the same words at the same time', put(crate, [line(60, 'hello there'), line(72, 'twelve crates by fridey')]), [{ g2: 'twelve <i>crates</i> by Friday' }, 1, 0]);
same('place: right already, nothing to do', put(crate, [line(71, 'Twelve crates by Friday.')]), [{}, 1, 0]);
same('place: other words are left alone', put(crate, [line(70, 'something else entirely')]), [{}, 0, 1]);
same('place: the same words at another time are not that line', put(crate, [line(200, 'twelve crates by fridey')]), [{}, 0, 1]);
same('place: two corrections never on one line', put([...crate, { ...crate[0], t: 74 }], [line(72, 'twelve crates by fridey')]), [{ g1: 'twelve <i>crates</i> by Friday' }, 1, 1]);

// ── a recording on disk ──────────────────────────────────────────────────
const START = new Date(2026, 0, 5, 10, 0, 0).getTime();
const KEY = '2026-01-05_1000__Harbor-Weekly__ev1', TWO = '2026-01-05_1003__Ada-Bo__ev2';
const wav = path.join(T, 'src.m4a');
execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=300', '-ac', '2', '-c:a', 'aac', '-b:a', '64k', wav]);
const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8' });
const audio = {
  cut: async (i, a, b, o) => { run('ffmpeg', ['-v', 'error', '-n', '-ss', String(a), '-i', i, '-t', String(b - a), '-map', '0:a:0', '-c', 'copy', '-map_metadata', '-1', o]); },
  probe: async (f) => { try { return { durationSec: parseFloat(run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f])), whole: true }; } catch { return null; } },
};
const fast = { cut: async (i, a, b, o) => fs.writeFileSync(o, `sound ${a}-${b}`), probe: async (f) => { const m = /^sound (\S+)-(\S+)$/.exec(fs.readFileSync(f, 'utf8')); return { durationSec: m ? m[2] - m[1] : 300, whole: true }; } };
let n = 0;
function world({ real = false, entries = { ev1: overlay } } = {}) {
  const dir = path.join(T, `rec${n++}`); fs.mkdirSync(dir);
  const w = (ext, v) => fs.writeFileSync(path.join(dir, `${KEY}.${ext}`), typeof v === 'string' ? v : JSON.stringify(v));
  if (real) fs.copyFileSync(wav, path.join(dir, `${KEY}.m4a`)); else w('m4a', 'whole');
  w('transcript.txt', TEXT); w('summary.md', '# both'); w('note.json', { summary: ['both'], terms: [{ heard: 'falcan', suggestion: 'Falcon' }, { heard: 'orbet', suggestion: 'Orbit' }] });
  w('segment.json', { version: 1, eventId: 'ev1', title: 'Harbor Weekly', meetCode: 'abc', startedAt: START, endedAt: START + 300_000, manual: false, reason: 'x' });
  w('context.json', { title: 'Harbor Weekly', startedAt: new Date(START).toISOString() }); w('speakers.json', { mode: 'remote' }); w('speakers.log', 'x'); w('sent.json', { transcripts: ['a'] });
  let file = { version: 1, notes: structuredClone(entries), updatedAt: 0 }, clockMs = 1000;
  const state = { readable: true, busy: false };
  const notes = { readable: () => state.readable, overlay: (id) => file.notes[id], apply: (id, ops) => { file = M.applyNoteOverlayOps(file, id, ops, clockMs++); }, glossary: () => [] };
  return { dir, notes, state, ports: { audio: real ? audio : fast, notes, busy: () => state.busy } };
}
const REQ = { take: 'ev1', cutSec: 180, accountId: 'acc', endsAt: START + 180_000, into: { eventId: 'ev2', title: 'Ada / Bo', accountId: 'acc', endsAt: START + 360_000, context: { title: 'Ada / Bo' } } };
const snap = (dir) => Object.fromEntries(fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => fs.statSync(path.join(dir, f)).isFile()).sort().map((f) => [f, createHash('md5').update(fs.readFileSync(path.join(dir, f))).digest('hex')]));
const flat = (dir) => Object.fromEntries(Object.entries(snap(dir)).filter(([f]) => !f.includes('/')));
const content = (o) => { if (!o) return null; const { clocks: _c, updatedAt: _u, ...r } = o; return r; };
const J = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
const live = (dir) => fs.readdirSync(dir).filter((f) => f !== 'split-originals').sort();

{
  const w = world({ real: true }), before = flat(w.dir);
  const dry = await M.splitRecording(w.dir, REQ, w.ports, { dryRun: true });
  check('dry run says what it would do and touches nothing', dry.ok && dry.lines.length >= 4 && JSON.stringify(snap(w.dir)) === JSON.stringify(before), dry);
  const r = await M.splitRecording(w.dir, REQ, w.ports);
  check('real sound: split', r.ok, r);
  const kept = snap(path.join(w.dir, 'split-originals', KEY));
  same('the original is kept whole, byte for byte', Object.fromEntries(Object.entries(kept).filter(([f]) => f !== 'split.json' && f !== 'on-drive.txt')), before);
  const len = async (k) => (await audio.probe(path.join(w.dir, `${k}.m4a`))).durationSec;
  check('the parts are as long as they should be', Math.abs(await len(KEY) - 180) < 0.1 && Math.abs(await len(TWO) - 120) < 0.1, [await len(KEY), await len(TWO)]);
  same('the first part\'s transcript is the old one up to the cut', fs.readFileSync(path.join(w.dir, `${KEY}.transcript.txt`), 'utf8'), R.transcriptUntil(TEXT, 180));
  same('two recordings, each of its own event and time', M.loadSegments(w.dir).map((s) => [s.key, s.eventId, s.title, s.startedAt - START, s.endedAt - START]).sort(), [[KEY, 'ev1', 'Harbor Weekly', 0, 180_000], [TWO, 'ev2', 'Ada / Bo', 180_000, 300_000]]);
  check('no summary of both meetings is left on either', !live(w.dir).some((f) => /summary\.md|note\.json/.test(f)), live(w.dir));
  const up = J(w.dir, `${KEY}.upload-pending.json`);
  check('each owes its work on disk: the short one may replace the long one on Drive, the second is to be transcribed', up.force === true && !!up.asked && J(w.dir, `${KEY}.summary-pending.json`).attempts === 1 && J(w.dir, `${TWO}.post-pending.json`).summaryOnly === false, up);
  same('the words corrected hold for both', content(w.notes.overlay('ev2')), { textFixes: overlay.textFixes });
  // the summaries land
  const note = (k, text) => { if (text) fs.writeFileSync(path.join(w.dir, `${k}.transcript.txt`), text); fs.writeFileSync(path.join(w.dir, `${k}.note.json`), JSON.stringify({ terms: [{ heard: 'new' }, { heard: 'Falcan' }] })); return M.settleSplitEdits(w.dir, path.join(w.dir, `${k}.m4a`), w.notes); };
  check('settle: only once', note(KEY) !== null && note(KEY) === null);
  same('settle: a word confirmed before is confirmed again, by the word', w.notes.overlay('ev1').resolvedTermIds, ['t-1']);
  const said = note(TWO, '[00:02] SPK1: hello\n[01:12] SPK2: twelve crates by friday\n');
  same('settle: right already, so no edit; what fits nowhere is kept and said', [w.notes.overlay('ev2').segHtml ?? null, J(path.join(w.dir, 'split-originals', KEY), 'split.json').left, /1 of 2 .* 1 kept/.test(said.line) && /^Ada \/ Bo: 1 of your corrections/.test(said.tell)], [null, [{ t: 20, was: 'now about the orbit budget', speaker: 'sp-me' }], true]);

  // ── and back ──
  fs.rmSync(path.join(w.dir, `${TWO}.post-pending.json`));
  const p = M.planUnsplit(w.dir, 'ev2', w.ports);
  check('undo: known by either part, and what the split itself wrote is no edit', p.ok, p);
  M.unsplitRecording(w.dir, p.record, w.notes);
  const after = flat(w.dir), pend = J(w.dir, `${KEY}.upload-pending.json`); delete after[`${KEY}.upload-pending.json`];
  same('undo: every file is back, byte for byte', after, before);
  same('undo: and the edits', [content(w.notes.overlay('ev1')), content(w.notes.overlay('ev2')) ?? {}], [overlay, {}]);
  check('undo: Drive is owed the whole one; it can be split again', pend.force === true && (await M.splitRecording(w.dir, REQ, w.ports)).ok, pend);
}

// ── what it will not do ──────────────────────────────────────────────────
const refused = async (what, change, want, req = REQ) => {
  const w = world(); change(w); const before = snap(w.dir), e = JSON.stringify([w.notes.overlay('ev1'), w.notes.overlay('ev2')]);
  const r = await M.splitRecording(w.dir, req, w.ports);
  check(`refused, and nothing touched: ${what}`, !r.ok && want.test(r.refused) && JSON.stringify(snap(w.dir)) === JSON.stringify(before) && JSON.stringify([w.notes.overlay('ev1'), w.notes.overlay('ev2')]) === e, r);
};
const file = (w, name, v = '{}') => fs.writeFileSync(path.join(w.dir, name), v);
await refused('still being processed', (w) => { w.state.busy = true; }, /still being recorded/);
await refused('waiting to be transcribed', (w) => file(w, `${KEY}.post-pending.json`), /still being recorded/);
await refused('part of a merge', (w) => file(w, `${KEY}.merge.json`), /unmerge/);
await refused('note edits unreadable', (w) => { w.state.readable = false; }, /can’t be read/);
await refused('that meeting was recorded too', (w) => file(w, '2026-01-05_1100__x__ev2.m4a'), /already is a recording/);
await refused('the same event twice', () => {}, /another event/, { ...REQ, into: { ...REQ.into, eventId: 'ev1' } });
await refused('a cut at the very start', () => {}, /under 60 s/, { ...REQ, cutSec: 20 });
await refused('holes in the sound', (w) => { w.ports.audio = { ...fast, probe: async () => ({ durationSec: 300, whole: false }) }; }, /holes/);
await refused('ffmpeg fails', (w) => { w.ports.audio = { ...fast, cut: async () => { throw new Error('no space left'); } }; }, /no space left — nothing was changed/);
await refused('the cut comes out short', (w) => { w.ports.audio = { ...fast, cut: async (i, a, b, o) => fs.writeFileSync(o, 'sound 0-90') }; }, /came out 90 s/);
{
  const w = world(); w.ports.audio = { ...fast, cut: async (i, a, b, o) => { await fast.cut(i, a, b, o); w.notes.apply('ev1', [{ field: 'title', value: 'typed meanwhile' }]); } };
  const before = flat(w.dir), r = await M.splitRecording(w.dir, REQ, w.ports);
  check('an edit made while the sound was cut: refused, and kept', !r.ok && /changed meanwhile/.test(r.refused) && w.notes.overlay('ev1').title === 'typed meanwhile' && JSON.stringify(snap(w.dir)) === JSON.stringify(before), r);
}
{
  const w = world(); await M.splitRecording(w.dir, REQ, w.ports);
  check('a part is not split again', /split before/.test((await M.splitRecording(w.dir, { ...REQ, cutSec: 60, into: { ...REQ.into, eventId: 'ev3' } }, w.ports)).refused ?? ''));
  check('undo waits for the transcription', /still being processed/.test(M.planUnsplit(w.dir, 'ev1', w.ports).refused ?? ''));
  fs.rmSync(path.join(w.dir, `${TWO}.post-pending.json`)); w.notes.apply('ev2', [{ field: 'title', value: 'mine' }]);
  const no = M.planUnsplit(w.dir, 'ev1', w.ports), yes = M.planUnsplit(w.dir, 'ev1', w.ports, true);
  check('undo asks before edits made since are set aside', !no.ok && no.edited.join() === 'title' && yes.ok, no);
  M.unsplitRecording(w.dir, yes.record, w.notes);
  const all = Object.keys(snap(w.dir)).filter((f) => /edits-\d+\.json$/.test(f));
  check('…and keeps a copy of them', all.length === 1 && J(w.dir, all[0]).second.title === 'mine', all);
  fs.rmSync(path.join(w.dir, `${KEY}.upload-pending.json`));
}

// ── what an independent review broke ─────────────────────────────────────
const donePost = (w) => fs.rmSync(path.join(w.dir, `${TWO}.post-pending.json`), { force: true });
const put_ = (w, k, text) => { if (text) file(w, `${k}.transcript.txt`, text); file(w, `${k}.summary.md`, 'S'); file(w, `${k}.note.json`, '{"terms":[]}'); fs.rmSync(path.join(w.dir, `${k}.summary-pending.json`), { force: true }); fs.rmSync(path.join(w.dir, `${k}.post-pending.json`), { force: true }); };
const land = (w, k, text) => { put_(w, k, text); return M.settleSplitEdits(w.dir, path.join(w.dir, `${k}.m4a`), w.notes); };
const NEW2 = '[00:20] SPK1: x\n[01:12] SPK2: twelve crates by fridey\n';
await refused('another recording of the first event, whose corrections they may be', (w) => { file(w, '2026-01-05_1010__Harbor-Weekly__ev1.m4a', 'x'.repeat(5000)); }, /more than one recording/, { ...REQ, take: KEY });
{
  const w = world(); w.ports.audio = { ...fast, cut: async (i, a, b, o) => { await fast.cut(i, a, b, o); file(w, '2026-01-05_1005__Ada-Bo__ev2.m4a', 'live'); } };
  const r = await M.splitRecording(w.dir, REQ, w.ports);
  check('the second meeting begins to be recorded during the cut: refused', !r.ok && /began meanwhile/.test(r.refused) && !live(w.dir).some((f) => f.startsWith(TWO)), r);
  const v = world(); v.ports.busy = (s) => s.eventId === 'ev2';
  check('…or is being recorded already, with no file yet', /already is a recording/.test((await M.splitRecording(v.dir, REQ, v.ports)).refused ?? ''));
  const u = world(); u.ports.audio = { ...fast, cut: async (i, a, b, o) => { await fast.cut(i, a, b, o); u.notes.apply('ev2', [{ field: 'title', value: 'mine' }]); } };
  check('an edit on the second note during the cut: refused', /changed meanwhile/.test((await M.splitRecording(u.dir, REQ, u.ports)).refused ?? ''));
}
{
  const w = world(); await M.splitRecording(w.dir, REQ, w.ports);
  w.notes.apply('ev1', [{ field: 'segHtml', key: 'g1', value: 'typed after the split' }]); w.notes.apply('ev2', [{ field: 'title', value: 'my title' }]);
  land(w, KEY); land(w, TWO, NEW2);
  const p = M.planUnsplit(w.dir, 'ev1', w.ports);
  same('edits made before the summaries landed are the user\'s: an undo asks', [p.ok, p.edited], [false, ['segHtml', 'title']]);
  same('…and the split\'s own are not', w.notes.overlay('ev2').segHtml, { g2: 'twelve crates by Friday' });
}
{ // the undo is cut short, and at the next launch the edits can't be read: the real store then sees none, and would write a file with only these
  const w = world(); await M.splitRecording(w.dir, REQ, w.ports); donePost(w);
  const p = M.planUnsplit(w.dir, 'ev1', w.ports);
  fs.writeFileSync(path.join(w.dir, 'split-originals', KEY, 'split.json'), JSON.stringify({ ...p.record, state: 'undoing', at: new Date().toISOString() }));
  const applied = [], blind = { readable: () => false, overlay: () => undefined, apply: (...a) => applied.push(a), glossary: () => [] };
  const said = M.finishSplits(w.dir, blind).said;
  check('undo at launch, edits unreadable: waits, writes nothing', applied.length === 0 && /waits/.test(said[0]) && M.splitsUnfinished(w.dir), { applied, said });
  M.finishSplits(w.dir, w.notes);
  same('…and is done when they can be', [content(w.notes.overlay('ev1')), M.splitsUnfinished(w.dir)], [overlay, false]);
}
for (const how of ['unreadable', 'fails to be written']) {
  const w = world(), real = { ...w.notes }; let calls = 0;
  if (how === 'unreadable') w.notes.readable = () => ++calls <= 2; else w.notes.apply = () => { throw new Error('cloudStore: failed to write'); };
  const r = await M.splitRecording(w.dir, REQ, w.ports);
  check(`note edits ${how} once the files are moved: split all the same, and said to be going on`, r.ok && !!r.later && r.record.state === 'placed' && live(w.dir).includes(`${TWO}.m4a`), r);
  put_(w, KEY); put_(w, TWO, NEW2); check('…a note landing meanwhile settles nothing', M.settleSplitEdits(w.dir, path.join(w.dir, `${TWO}.m4a`), w.notes) === null);
  Object.assign(w.notes, real);
  const f = M.finishSplits(w.dir, w.notes), rec = M.splitRecords(w.dir)[0];
  same('…and the corrections are carried later', [rec.state, rec.settled, w.notes.overlay('ev2').segHtml, content(w.notes.overlay('ev1')).segHtml, f.tell.length], ['done', { first: true, second: true }, { g2: 'twelve crates by Friday' }, { g2: 'the <b>Falcon</b> plan' }, 1]);
}
{
  const w = world(); await M.splitRecording(w.dir, REQ, w.ports); w.state.readable = false;
  const s = land(w, TWO, NEW2); w.state.readable = true; M.finishSplits(w.dir, w.notes);
  check('edits unreadable just as the second note lands: carried later', s === null && w.notes.overlay('ev2').segHtml?.g2 === 'twelve crates by Friday' && M.splitRecords(w.dir)[0].settled.first === undefined);
}
{
  const w = world(); await M.splitRecording(w.dir, REQ, w.ports); donePost(w);
  const p = M.planUnsplit(w.dir, 'ev1', w.ports), ap = w.notes.apply; w.notes.apply = () => { throw new Error('cloudStore: failed to write'); };
  let threw = false; try { M.unsplitRecording(w.dir, p.record, w.notes); } catch { threw = true; } w.notes.apply = ap;
  w.notes.apply('ev1', [{ field: 'segHtml', key: 'g1', value: 'typed on the whole one' }, { field: 'segHtml', key: 'g5', value: 'this one too' }]);
  const f = M.finishSplits(w.dir, w.notes);
  same('undo whose edits could not be written: tried again, over nothing typed since', [threw, f.said.length, ['g1', 'g2', 'g5'].map((k) => w.notes.overlay('ev1').segHtml[k]), w.notes.overlay('ev1').resolvedTermIds], [true, 1, ['typed on the whole one', overlay.segHtml.g2, 'this one too'], ['t-0']]);
}
{
  const w = world({ entries: { ev1: { speakerNames: { 'sp-spk1': 'Ada', 'sp-spk2': 'Bo', 'sp-me': 'Cy' } } } });
  file(w, `${KEY}.transcript.txt`, '[00:05] Me: a\n[03:20] SPK1: b\n[03:30] SPK2: c\n');
  file(w, `${KEY}.system-audio.json`, JSON.stringify({ version: 1, startedAt: START, gaps: [{ from: START + 100_000, to: START + 200_000 }], micGaps: [{ from: START + 250_000, to: START + 280_000 }] }));
  const r = await M.splitRecording(w.dir, REQ, w.ports), at = START + 180_000;
  check('names of people heard only after the cut: said', r.lines.some((l) => /^2 name\(s\) given/.test(l)), r.lines);
  same('missing sound is known for each part, from its own start', [KEY, TWO].map((k) => J(w.dir, `${k}.system-audio.json`)), [{ version: 1, startedAt: START, gaps: [{ from: START + 100_000, to: at }] }, { version: 1, startedAt: at, gaps: [{ from: at, to: START + 200_000 }], micGaps: [{ from: START + 250_000, to: START + 280_000 }] }]);
  check('the first owes a summary, and until then Drive\'s is of both; the second replaces nobody\'s longer one', J(w.dir, `${KEY}.summary-pending.json`).unmerged === true && J(w.dir, `${TWO}.post-pending.json`).explicit === false);
  same('the parts are known by their events', [...M.splitEvents(w.dir)], [['ev1', 'first'], ['ev2', 'second']]);
  same('a part that is still there was not deleted', [M.originalsAfterDelete(w.dir, 'ev2', [TWO]), [...M.lastParts(w.dir)]], [{ kept: [KEY], gone: [] }, []]);
  check('labels: the first part\'s are the original\'s, until it is transcribed again', !M.relabelled(w.dir, M.splitRecords(w.dir)[0]) && (file(w, `${KEY}.transcript.txt`, '[00:05] SPK1: a\n'), M.relabelled(w.dir, M.splitRecords(w.dir)[0])));
}

{ // Finder leaves its own file in a folder the user looked into
  const w = world(); fs.mkdirSync(path.join(w.dir, 'split-originals')); file(w, 'split-originals/.DS_Store', 'x');
  check('a file of Finder\'s among the originals stops nothing', (await M.splitRecording(w.dir, REQ, w.ports)).ok && M.finishSplits(w.dir, w.notes).said.length === 0);
}
{ // the first note was deleted: its files and its entry are gone, the original is not
  const w = world(); await M.splitRecording(w.dir, REQ, w.ports); donePost(w);
  for (const f of live(w.dir)) if (f.startsWith(KEY)) fs.rmSync(path.join(w.dir, f));
  const o = w.notes.overlay('ev1'); w.notes.apply('ev1', M.rules.overlayOps(o, undefined));
  const r = M.splitRecords(w.dir)[0]; check('a part that is gone: nobody can say its labels are the original\'s', M.relabelled(w.dir, r));
  M.unsplitRecording(w.dir, r, w.notes, Date.now(), ['ev2']);
  same('undo after the first note was deleted: every edit of the original is back', content(w.notes.overlay('ev1')), overlay);
}
{
  const w = world(); await M.splitRecording(w.dir, REQ, w.ports); donePost(w);
  const ap = w.notes.apply; w.notes.apply = () => { throw new Error('no'); };
  try { M.unsplitRecording(w.dir, M.planUnsplit(w.dir, 'ev1', w.ports).record, w.notes, Date.now(), ['ev2']); } catch { /* goes on later */ } w.notes.apply = ap;
  same('an undo finished later: whose voices go is still known, and until then nothing of it goes to Drive', [[...M.undoingEvents(w.dir)], M.finishSplits(w.dir, w.notes).voices, [...M.undoingEvents(w.dir)]], [['ev1', 'ev2'], ['ev2'], []]);
}
{
  const w = world(); await M.splitRecording(w.dir, REQ, w.ports); donePost(w); file(w, `${TWO}.transcript.txt`, NEW2);
  file(w, `${TWO}.summary-pending.json`, '{"attempts":6,"gaveUp":true}'); M.finishSplits(w.dir, w.notes);
  same('no summary for good: the corrections go on its lines all the same', w.notes.overlay('ev2').segHtml, { g2: 'twelve crates by Friday' });
}
{
  const w = world(); await M.splitRecording(w.dir, REQ, w.ports); donePost(w);
  file(w, `${KEY}.summary-pending.json`, '{"attempts":6,"gaveUp":true}'); M.finishSplits(w.dir, w.notes); const before = w.notes.overlay('ev1').resolvedTermIds ?? null;
  fs.rmSync(path.join(w.dir, `${KEY}.summary-pending.json`)); file(w, `${KEY}.summary.md`, 'x'); file(w, `${KEY}.note.json`, JSON.stringify({ terms: [{ heard: 'new' }, { heard: 'falcan' }] }));
  M.settleSplitEdits(w.dir, path.join(w.dir, `${KEY}.m4a`), w.notes);
  same('…and a summary made after all by hand: the words confirmed before are confirmed again', [before, w.notes.overlay('ev1').resolvedTermIds], [null, ['t-1']]);
}
{
  const w = world(); await M.splitRecording(w.dir, REQ, w.ports); donePost(w);
  const gone = M.planUnsplit(w.dir, 'ev1', w.ports).record; file(w, `${KEY}.late.txt`, 'mine');
  fs.mkdirSync(path.join(w.dir, 'split-originals', KEY, `undone-5000`)); fs.writeFileSync(path.join(w.dir, 'split-originals', KEY, 'undone-5000', 'moved-aside'), '');
  file(w, `${KEY}.summary.md`, 'written meanwhile'); M.unsplitRecording(w.dir, gone, w.notes, 5000);
  const all = fs.readdirSync(path.join(w.dir, 'split-originals'), { recursive: true }).filter((f) => /in-the-way\/.*summary\.md$/.test(f));
  same('what is in the way of the original is put aside, not written over', [fs.readFileSync(path.join(w.dir, `${KEY}.summary.md`), 'utf8'), all.map((f) => fs.readFileSync(path.join(w.dir, 'split-originals', f), 'utf8'))], ['# both', ['written meanwhile']]);
}

{
  const del = (w, k) => { for (const f of fs.readdirSync(w.dir)) if (f.startsWith(`${k}.`)) fs.rmSync(path.join(w.dir, f)); };
  const orig = (w) => fs.existsSync(path.join(w.dir, 'split-originals', KEY, `${KEY}.m4a`));
  const w = world(); await M.splitRecording(w.dir, REQ, w.ports); donePost(w);
  del(w, KEY); M.finishSplits(w.dir, w.notes); same('a part that is merely missing was not deleted', [orig(w), [...M.lastParts(w.dir)]], [true, []]);
  M.originalsAfterDelete(w.dir, 'ev1', []); same('…nor when a delete took no sound of it', [orig(w), [...M.lastParts(w.dir)]], [true, []]);
  const first = M.originalsAfterDelete(w.dir, 'ev1', [KEY]);
  same('one part deleted: the original stays, and the other is known to be the last', [first, orig(w), [...M.lastParts(w.dir)]], [{ kept: [KEY], gone: [] }, true, ['ev2']]);
  fs.mkdirSync(path.join(w.dir, 'split-originals', KEY, 'in-the-way')); fs.writeFileSync(path.join(w.dir, 'split-originals', KEY, 'in-the-way', '1-x.txt'), 'not the split\'s');
  del(w, TWO); const last = M.originalsAfterDelete(w.dir, 'ev2', [TWO]), left = fs.readdirSync(path.join(w.dir, 'split-originals'), { recursive: true }).filter((f) => /\./.test(path.basename(f)) && !/\.undone-in-the-way-\d+$/.test(f));
  same('both deleted: the original goes; what was only in the way stays', [last, orig(w), left.map((f) => path.basename(f))], [{ kept: [], gone: [KEY] }, false, ['1-x.txt']]);
}
{
  const w = world(); await M.splitRecording(w.dir, REQ, w.ports); donePost(w);
  const sj = path.join(w.dir, 'split-originals', KEY, 'split.json'); fs.writeFileSync(sj, JSON.stringify({ ...JSON.parse(fs.readFileSync(sj, 'utf8')), deleted: { first: true, second: true } }));
  M.finishSplits(w.dir, w.notes); check('both deleted and then a quit: the original goes at the next launch', !fs.existsSync(path.dirname(sj)));
}

// ── a quit at every single write ─────────────────────────────────────────
// The process is gone at the n-th change to the disk; the next launch goes on.
const REAL = { rmdirSync: fs.rmdirSync, renameSync: fs.renameSync, writeFileSync: fs.writeFileSync, rmSync: fs.rmSync, mkdirSync: fs.mkdirSync, copyFileSync: fs.copyFileSync };
const cfs = createRequire(import.meta.url)('node:fs');
class Quit extends Error {}
const dieAt = (at) => { let i = 0, dead = false; for (const k of Object.keys(REAL)) cfs[k] = (...a) => { if (dead || i++ === at) { dead = true; throw new Quit(); } return REAL[k](...a); }; };
const live_ = () => { for (const k of Object.keys(REAL)) cfs[k] = REAL[k]; };
const settled = (w) => ({ files: flat(w.dir), kept: Object.keys(snap(w.dir)).filter((f) => f.includes('/') && !/split\.json$|undone|edits-/.test(f)).length, notes: [content(w.notes.overlay('ev1')), content(w.notes.overlay('ev2')) ?? {}] });
const strip = (s) => ({ ...s, files: Object.fromEntries(Object.entries(s.files).map(([f, h]) => [f, /upload-pending/.test(f) ? 'x' : h])) });
const eq = (a, b) => JSON.stringify(strip(a)) === JSON.stringify(strip(b));
{
  const w0 = world(), untouched = settled(w0); await M.splitRecording(w0.dir, REQ, w0.ports); const done = settled(w0);
  let steps = 0, back = 0, on = 0; const wrong = [];
  for (let at = 0; at < 400; at++) {
    const w = world(); dieAt(at);
    let r; try { r = await M.splitRecording(w.dir, REQ, w.ports); } catch (e) { r = e; } finally { live_(); }
    if (r?.ok && M.splitRecords(w.dir)[0]?.state === 'done') break;
    steps++;
    if (!Object.entries(untouched.files).every(([, h]) => Object.values(snap(w.dir)).includes(h))) wrong.push([at, 'a file of the original is gone']);
    M.finishSplits(w.dir, w.notes); M.finishSplits(w.dir, w.notes);
    const s = settled(w);
    if (eq(s, untouched)) back++; else if (eq(s, done)) on++; else wrong.push([at, s]);
  }
  check(`a quit at any of ${steps} writes of a split: the next launch has either the one recording or the two, whole`, steps > 25 && back > 5 && on > 5 && wrong.length === 0, { steps, back, on, wrong: wrong.slice(0, 2) });

  const ready = async () => { const w = world(); await M.splitRecording(w.dir, REQ, w.ports); donePost(w); file(w, `${TWO}.transcript.txt`, 'the second, transcribed'); w.notes.apply('ev2', [{ field: 'title', value: 'mine' }]); return w; };
  // Also of the two parts and of the edits made on them, wherever they are by then.
  const keptToo = (w) => { const all = snap(w.dir); return ['the second, transcribed', 'sound 180-300', 'sound 0-180'].every((t) => Object.values(all).includes(createHash('md5').update(t).digest('hex'))) && (w.notes.overlay('ev2')?.title === 'mine' || Object.keys(all).some((f) => /edits-\d+\.json$/.test(f) && J(w.dir, f).second?.title === 'mine')); };
  const u0 = await ready(); const kept0 = settled(u0); M.unsplitRecording(u0.dir, M.planUnsplit(u0.dir, 'ev1', u0.ports, true).record, u0.notes); const undone = settled(u0);
  steps = back = on = 0; wrong.length = 0;
  for (let at = 0; at < 400; at++) {
    const w = await ready(), p = M.planUnsplit(w.dir, 'ev1', w.ports, true); dieAt(at);
    let whole = false; try { M.unsplitRecording(w.dir, p.record, w.notes); whole = true; } catch { /* quit */ } finally { live_(); }
    if (whole) break;
    steps++;
    if (!Object.entries(untouched.files).every(([, h]) => Object.values(snap(w.dir)).includes(h))) wrong.push([at, 'a file of the original is gone']);
    M.finishSplits(w.dir, w.notes); M.finishSplits(w.dir, w.notes);
    if (!keptToo(w)) wrong.push([at, 'a part or the copy of its edits is gone']);
    if (M.splitsUnfinished(w.dir)) wrong.push([at, 'still unfinished']);
    const s = settled(w), f = (x) => JSON.stringify([strip(x).files, x.notes]);
    if (f(s) === f(kept0)) back++; else if (f(s) === f(undone)) { on++; if (fs.existsSync(path.join(w.dir, 'split-originals', KEY))) wrong.push([at, 'it could not be split again']); } else wrong.push([at, s]);
  }
  check(`a quit at any of ${steps} writes of an undo: the next launch has either the two or the one, whole`, steps > 25 && on > 5 && wrong.length === 0, { steps, back, on, wrong: wrong.slice(0, 2) });
}

fs.rmSync(T, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
