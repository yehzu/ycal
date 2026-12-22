// A merge keeps hand edits — framework-free.
//
//   npm run test:merge-edits
//
// The way this is wrong: nothing fails, and the user's corrections sit on
// somebody else's line, or a name given to one recording's speaker shows on
// another's, or unmerge brings back a note that is almost what it was.
// Drives the real recordingMerge.ts / mergeEditsStore.ts on files in a temp
// dir, with the real overlay merge (@shared/notesOverlayMerge) in memory.
import * as fs from 'node:fs';
import fsd from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const bundled = await esbuild.build({
  stdin: {
    contents: `export * as M from './src/main/recordingMerge.ts'; export * as S from './src/main/mergeEditsStore.ts';
      export * as E from './src/shared/mergeEdits.ts'; export * as T from './src/shared/noteTranscript.ts';
      export * as O from './src/shared/notesOverlayMerge.ts'; export * as N from './src/shared/addedSpeaker.ts';`,
    resolveDir: ROOT, loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'node', write: false, alias: { '@shared': path.join(ROOT, 'src/shared') },
});
const { M, S, E, T, O, N } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'));

let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`ok       ${name}`); }
  else { fail++; console.error(`FAIL     ${name}${detail ? `\n  ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`); }
}
const eq = (a, b) => O.stableStringify(a) === O.stableStringify(b);
const throws = (f) => { try { f(); return false; } catch { return true; } };
const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };
const TZ = 480;
const at = (hm) => Date.parse(`2026-12-20T${hm}:00+08:00`);

// The overlay file, as main keeps it (clocks stamped by applyNoteOverlayOps).
function overlayStore(notes = {}, glossary = []) {
  let file = { version: 1, notes: structuredClone(notes), updatedAt: 1 };
  let tick = 1000;
  return {
    port: {
      readable: () => true,
      overlay: (id) => file.notes[id],
      apply: (id, ops) => { file = O.applyNoteOverlayOps(file, id, ops, ++tick); },
      glossary: () => glossary,
    },
    notes: () => file.notes,
    edit: (id, patch) => { file = O.applyNoteOverlayOps(file, id, O.diffNoteOverlay(file.notes[id] ?? {}, { ...file.notes[id], ...patch }), ++tick); },
    content: (id) => { const { clocks, updatedAt, ...rest } = file.notes[id] ?? {}; return rest; },
  };
}
function world() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-me-'));
  const take = (stem, eventId, from, to, lines, note, size = 10) => {
    const b = path.join(dir, stem);
    fs.writeFileSync(`${b}.m4a`, 'x'.repeat(size));
    fs.writeFileSync(`${b}.transcript.txt`, lines.join('\n') + '\n');
    fs.writeFileSync(`${b}.summary.md`, `## TL;DR\n${note?.summary?.[0] ?? 'own'}\n`);
    if (note) fs.writeFileSync(`${b}.note.json`, JSON.stringify(note));
    M.writeSegmentInfo(`${b}.m4a`, { eventId, title: 'abc-defg-hij', meetCode: 'abc-defg-hij', startedAt: at(from), endedAt: at(to), reason: 'x' });
    return b;
  };
  return { dir, take, end: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
// What an unmerge owes Drive is not one of the recordings' files: 8a and 8d look at it.
const files = (dir) => Object.fromEntries(fs.readdirSync(dir).filter((n) => !n.endsWith('.upload-pending.json')).sort().map((n) => [n, fs.readFileSync(path.join(dir, n), 'utf8')]));
const merge = (dir, st, eventIds, o = {}) => M.mergeSegmentsFor({ dir, eventIds, gapMinutes: 1e9, overlayNotes: st.notes(), notes: st.port, tzOffsetMin: TZ, ...o });
// What Notes would show: the merged transcript's lines with the overlay on.
function shown(base, ov = {}) {
  const { lines } = T.parseTranscript(read(`${base}.transcript.txt`));
  const names = ov.speakerNames ?? {};
  const id = (l) => 'sp-' + l.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-');
  return lines.map((l, i) => {
    const s = ov.segSpeakers?.[`g${i + 1}`] ?? id(l.label);
    return `${names[s] ?? s}| ${ov.segHtml?.[`g${i + 1}`] ?? l.text}`;
  });
}

// Three recordings of one meeting, each corrected by hand.
function bookClub() {
  const w = world();
  const A = w.take('2026-12-20_0958__room__meet-a', 'meet-a', '09:58', '10:40',
    ['[00:01] SPK1: a1 hello', '[00:05] Me: a2 fine', '[00:09] SPK2: a3 kwami'],
    { summary: ['A own'], decisions: ['A decided'], actions: [{ text: 'A todo', owner: 'Ann' }], speakerMap: { SPK2: 'Guess A2' }, terms: [{ heard: 'kwami' }, { heard: 'openA' }] });
  const B = w.take('2026-12-20_1049__room__meet-b', 'meet-b', '10:49', '11:50',
    ['[00:02] SPK1: b1 hi', '  wrapped tail', '[00:06] SPK2: b2 nemo', '[00:08] Me: b3 ok', '[00:10] Other: b4 far'],
    { summary: ['B own'], terms: [{ heard: 'first' }, { heard: 'nemo' }] });
  const C = w.take('2026-12-20_1200__room__meet-c', 'meet-c', '12:00', '12:20',
    ['[00:03] SPK1: c1 yo', '[00:07] Other: c2 end'], { summary: ['C own'], terms: [{ heard: 'openA' }] });
  const st = overlayStore({
    'meet-a': { summary: ['A corrected'], speakerNames: { 'sp-spk1': 'Kim' }, segHtml: { g3: 'a3 <mark class="nt-hl">Kwame</mark>' }, resolvedTermIds: ['t-0', 't-1'], transcriptTouchedAt: 50, updatedAt: 5 },
    'meet-b': { speakerNames: { 'sp-spk1': 'Bella', 'sp-other': 'Olive' }, segHtml: { g1: 'b1 &amp; wrapped', g4: 'b4 near' }, segSpeakers: { g2: 'sp-me' }, resolvedTermIds: ['t-1'], transcriptTouchedAt: 90, reprocessContext: 'book: Dune', updatedAt: 6 },
    'meet-c': { decisions: ['C corrected decision'], updatedAt: 7 },
  });
  return { ...w, A, B, C, st, ids: ['meet-a', 'meet-b', 'meet-c'] };
}
const INTO = { eventId: 'cal-book', title: 'Reading group' };

// ── 1. edits land on their own lines, names on their own speakers ────────
{
  const w = bookClub();
  const before = structuredClone(w.st.notes());
  const f0 = files(w.dir);
  const dry = merge(w.dir, w.st, w.ids, { into: INTO, dryRun: true });
  check('1: --dry-run without --force lists what is kept, writes nothing',
    dry.ok && dry.refused === null && /keeps {5}meet-b: 2 speaker names, 2 edited lines, 1 reassigned line/.test(M.formatMergePlan(dry, { tzOffsetMin: TZ }))
    && eq(files(w.dir), f0) && eq(w.st.notes(), before), M.formatMergePlan(dry, { tzOffsetMin: TZ }));
  const p = merge(w.dir, w.st, w.ids, { into: INTO });
  const ov = w.st.content('cal-book');
  check('1: every edited line, name and reassigned speaker sits where it was, seen as Notes shows it',
    p.written && eq(shown(p.primary.base, ov), [
      'Kim| a1 hello', 'sp-me| a2 fine', 'sp-s1-spk2| a3 <mark class="nt-hl">Kwame</mark>',
      'Bella| b1 &amp; wrapped', 'sp-me| b2 nemo', 'sp-me| b3 ok', 'Olive| b4 near',
      'sp-s3-spk1| c1 yo', 'sp-s3-other| c2 end',
    ]), shown(p.primary.base, ov));
  check('1: a name never crosses recordings — SPK1 of the third and its Other stay unnamed',
    !('sp-s3-spk1' in ov.speakerNames) && !('sp-s3-other' in ov.speakerNames) && ov.speakerNames['sp-s2-other'] === 'Olive' && !('sp-other' in ov.speakerNames), ov.speakerNames);
  check('1: the parts\' own entries are untouched; the edited summary is not laid over the new one',
    w.ids.every((id) => eq(w.st.notes()[id], before[id])) && !ov.summary && !ov.decisions && !ov.actions);
  check('1: the latest transcript edit and the reprocess context come along', ov.transcriptTouchedAt === 90 && ov.reprocessContext === 'book: Dune');

  // the summary's input
  const inp = S.prepareMergedSummary(p.primary.base, w.st.port, TZ);
  const t = read(inp.transcript), c = read(inp.context);
  check('1: the summary reads the corrected words, not the misheard ones, under the right labels',
    t.includes('S1·SPK2: a3 Kwame') && !t.includes('kwami') && t.includes('S2·SPK1: b1 & wrapped\n') && !t.includes('wrapped tail') && t.includes('Me: b2 nemo') && t.includes('[gap 10:40–10:49]') && t.startsWith('[merged transcript of 3'), t);
  check('1: …the confirmed names per label, the guess marked as one, and each part\'s note with the edits marked',
    c.includes('- [S1·SPK1] — Kim') && c.includes('- [S2·Other] — Olive') && /not confirmed[^\n]*\n- \[S1·SPK2\] — Guess A2/.test(c)
    && c.includes('Summary (edited by the user):\n- A corrected') && !c.includes('A own') && c.includes('Decisions:\n- A decided') && c.includes('- Ann: A todo')
    && c.includes('Decisions (edited by the user):\n- C corrected decision') && c.includes('=== Recording 2: 10:49–11:50'), c);
  check('1: the transcript on disk keeps the original words', read(`${p.primary.base}.transcript.txt`).includes('a3 kwami'));

  // terms: the new note.json numbers them differently
  fs.writeFileSync(`${p.primary.base}.note.json`, JSON.stringify({ terms: [{ heard: 'opena' }, { heard: 'brand new' }, { heard: 'Nemo' }, { heard: 'kwami' }] }));
  M.markMergeSummarizedIfMerged(p.primary.base);
  S.finishMergedSummary(p.primary.base, w.st.port, 12345);
  check('1: confirmed terms are matched by word against the new list; one still open in a recording stays open',
    eq(w.st.content('cal-book').resolvedTermIds, ['t-2', 't-3']), w.st.content('cal-book').resolvedTermIds);
  check('1: the new summary covers the edits: not "out of date"', w.st.content('cal-book').noteAt === 12345);

  // Re-summarize later: terms confirmed on the merged note survive another renumbering
  w.st.edit('cal-book', { resolvedTermIds: ['t-1', 't-2', 't-3'], segHtml: { ...w.st.content('cal-book').segHtml, g1: 'a1 HELLO' } });
  const again = S.prepareMergedSummary(p.primary.base, w.st.port, TZ);
  check('1: a later Re-summarize reads edits made on the merged note too', read(again.transcript).includes('S1·SPK1: a1 HELLO'));
  fs.writeFileSync(`${p.primary.base}.note.json`, JSON.stringify({ terms: [{ heard: 'brand new' }, { heard: 'other' }] }));
  S.finishMergedSummary(p.primary.base, w.st.port, 12346);
  check('1: …and keeps the terms confirmed there', eq(w.st.content('cal-book').resolvedTermIds, ['t-0']));
  S.clearMergedSummaryInput(p.primary.base);

  // unmerge
  const f1 = files(w.dir), n1 = structuredClone(w.st.notes());
  const no = M.unmergeSegments(w.dir, 'cal-book', { notes: w.st.port });
  check('1: unmerge refuses a merged note edited since, says which fields, changes nothing',
    !no.ok && eq([...no.edited].sort(), ['resolvedTermIds', 'segHtml']) && eq(files(w.dir), f1) && eq(w.st.notes(), n1), no);
  const u = M.unmergeSegments(w.dir, 'cal-book', { notes: w.st.port, force: true });
  const left = files(w.dir);
  const copy = Object.keys(left).find((n) => /\.unmerged-edits-\d+\.json$/.test(n));
  check('1: unmerge --force: every recording\'s files are byte for byte what they were', u.ok && copy && (delete left[copy], eq(left, f0)), Object.keys(left));
  check('1: unmerge: every recording\'s edits are what they were, the event\'s entry is empty again',
    w.ids.every((id) => eq(w.st.notes()[id], before[id])) && eq(w.st.content('cal-book'), {}), w.st.content('cal-book'));
  check('1: unmerge: edits made on the merged note are kept in a file, and said so',
    JSON.parse(files(w.dir)[copy]).overlay.segHtml.g1 === 'a1 HELLO' && u.lines.some((l) => l.includes(copy)), u.lines);
  const re = merge(w.dir, w.st, w.ids, { into: INTO });
  check('1: merging again after unmerge gives the same result', re.written && eq(shown(re.primary.base, w.st.content('cal-book')).slice(3), shown(p.primary.base, ov).slice(3)));
  w.end();
}

// ── 2. plain merge: the first recording's own entry is taken over and given back ─
{
  const w = bookClub();
  w.st.edit('meet-a', { status: 'corrected', title: 'Book club' });
  const before = structuredClone(w.st.content('meet-a'));
  const f0 = files(w.dir);
  const p = merge(w.dir, w.st, w.ids, { hideSegments: true });
  const ov = w.st.content('meet-a');
  check('2: plain merge into the first recording: its names move to S1·, its title stays, its old summary and status go',
    p.written && ov.speakerNames['sp-s1-spk1'] === 'Kim' && !('sp-spk1' in ov.speakerNames) && ov.title === 'Book club' && !ov.summary && !ov.status && ov.segHtml.g4 === 'b1 &amp; wrapped', ov);
  check('2: no term id before the new summary has terms', !ov.resolvedTermIds);
  check('2: …nor is the first recording\'s summary taken for the meeting\'s', M.mergedSummaryMissing(`${p.primary.base}.m4a`) === true);
  fs.writeFileSync(`${w.A}.summary-pending.json`, '{}');
  check('2: hideSegments leaves one row; without it the others stay listed', eq([...M.supersededTakes(w.dir)].sort(), ['2026-12-20_1049__room__meet-b', '2026-12-20_1200__room__meet-c']));
  const u = M.unmergeSegments(w.dir, 'meet-a', { notes: w.st.port });
  check('2: unmerge gives it back exactly, files included', u.ok && eq(w.st.content('meet-a'), before) && eq(files(w.dir), f0) && M.supersededTakes(w.dir).size === 0, w.st.content('meet-a'));
  w.end();
}

// ── 3. a merge that carried edits is made once: nothing rebuilds, absorbs or re-processes it ─
{
  const w = bookClub();
  const p = merge(w.dir, w.st, ['meet-b', 'meet-c'], { hideSegments: true });
  M.markMergeSummarized(p.primary.base);
  w.st.edit('meet-b', { segHtml: { ...w.st.content('meet-b').segHtml, g5: 'c1 YO' } });
  const f = files(w.dir), n = structuredClone(w.st.notes());
  const still = () => eq(files(w.dir), f) && eq(w.st.notes(), n);
  const tries = {
    'with one more recording': () => merge(w.dir, w.st, w.ids, { hideSegments: true }),
    '…forced': () => merge(w.dir, w.st, w.ids, { force: true }),
    'into an event': () => merge(w.dir, w.st, w.ids, { into: INTO, force: true }),
    'a member with a new one': () => merge(w.dir, w.st, ['meet-a', 'meet-c'], { force: true }),
    'the same ones, forced': () => merge(w.dir, w.st, ['meet-b', 'meet-c'], { force: true }),
    'by the automatic merge': () => M.mergeSegmentsFor({ dir: w.dir, targetId: 'meet-a', gapMinutes: 200, overlayNotes: {}, tzOffsetMin: TZ, force: true }),
  };
  for (const [what, run] of Object.entries(tries)) {
    const r = run();
    check(`3: merging it again ${what} is refused, nothing written`, !r.ok && !r.written && /unmerge/.test(r.refused) && still(), r.refused);
  }
  const same = merge(w.dir, w.st, ['meet-b', 'meet-c']);
  check('3: the same ones again, done already: nothing to do', same.ok && same.upToDate && !same.written && still());
  check('3: its recordings can\'t be re-processed (first, member); another one can',
    /part of a merged note/.test(M.reprocessBlocked(`${w.B}.m4a`)) && /part of a merged note/.test(M.reprocessBlocked(`${w.C}.m4a`)) && M.reprocessBlocked(`${w.A}.m4a`) === null);
  for (const t of [w.B, w.C]) {
    fs.writeFileSync(`${t}.transcript.txt`, '[00:01] Me: again\n');
    const r = M.rebuildMergeAfterReprocess(`${t}.m4a`, { since: Date.now() - 1000, summaryOk: true, overlayNotes: {}, tzOffsetMin: TZ });
    check(`3: one that got through anyway (${path.basename(t).slice(-6)}) leaves the merge's record and the kept originals alone`,
      r && !r.written && !r.ok && files(w.dir)['2026-12-20_1049__room__meet-b.segment-transcript.txt'] === f['2026-12-20_1049__room__meet-b.segment-transcript.txt'] && eq(w.st.notes(), n));
    fs.writeFileSync(`${t}.transcript.txt`, f[`${path.basename(t)}.transcript.txt`]);
  }
  M.unmergeSegments(w.dir, 'meet-b', { notes: w.st.port, force: true });
  check('3: unmerged first, all three merge', merge(w.dir, w.st, w.ids).written && shown(w.A, w.st.content('meet-a'))[3] === 'Bella| b1 &amp; wrapped');
  w.end();
}

// ── 4. merge → edit → unmerge, over and over: no edit is ever only in one overwritten place ─
{
  const w = bookClub();
  const before = structuredClone(w.st.notes());
  for (const word of ['FIRST-EDIT', 'SECOND-EDIT']) {
    merge(w.dir, w.st, w.ids, { into: INTO });
    w.st.edit('cal-book', { summary: [word] });
    M.unmergeSegments(w.dir, 'cal-book', { notes: w.st.port, force: true });
    await new Promise((r) => setTimeout(r, 5));
  }
  const all = JSON.stringify(files(w.dir));
  check('4: both rounds\' edits are kept, each in its own file', all.includes('FIRST-EDIT') && all.includes('SECOND-EDIT'));
  check('4: the recordings\' own edits are what they were', w.ids.every((id) => eq(w.st.notes()[id], before[id])));
  // every field a user can change on the merged note counts
  for (const patch of [{ title: 'T' }, { status: 'corrected' }, { actionDone: { x: true } }, { reprocessContext: 'more' }, { resolvedTermIds: ['t-9'] }, { speakerNames: { 'sp-s1-spk1': 'New' } }, { segHtml: {} }]) {
    merge(w.dir, w.st, w.ids, { into: INTO });
    const clean = M.unmergeSegments(w.dir, 'cal-book', { notes: w.st.port, dryRun: true }).ok;
    w.st.edit('cal-book', patch);
    const r = M.unmergeSegments(w.dir, 'cal-book', { notes: w.st.port });
    check(`4: a change of ${Object.keys(patch)[0]} alone stops unmerge; none does not`, clean && !r.ok && eq(r.edited, Object.keys(patch)), r);
    M.unmergeSegments(w.dir, 'cal-book', { notes: w.st.port, force: true });
  }
  // the copy can't be written: nothing is undone
  merge(w.dir, w.st, w.ids, { into: INTO });
  w.st.edit('cal-book', { summary: ['ONLY-COPY'] });
  const now = Date.now; Date.now = () => 42;
  fs.writeFileSync(`${w.A}.unmerged-edits-42.json`, 'taken');
  let threw = false;
  try { M.unmergeSegments(w.dir, 'cal-book', { notes: w.st.port, force: true }); } catch { threw = true; }
  Date.now = now;
  check('4: a copy that can\'t be written stops the unmerge before anything is undone', threw && eq(w.st.content('cal-book').summary, ['ONLY-COPY']) && Object.keys(files(w.dir)).some((n) => n.endsWith('cal-book.merge-edits.json')));
  w.end();
}

// ── 5. two takes of one event share an entry: it is about the take Notes shows ─
{
  const w = world();
  w.take('2026-12-20_1000__Weekly__cal-1', 'cal-1', '10:00', '10:05', ['[00:01] SPK1: short'], null, 5);
  w.take('2026-12-20_1010__Weekly__cal-1', 'cal-1', '10:10', '11:00', ['[00:01] SPK1: long', '[00:04] SPK1: more'], null, 500);
  const st = overlayStore({ 'cal-1': { speakerNames: { 'sp-spk1': 'Lena' }, segHtml: { g2: 'MORE' } } });
  const p = merge(w.dir, st, ['2026-12-20_1000__Weekly__cal-1', '2026-12-20_1010__Weekly__cal-1']);
  check('5: the larger take\'s edits stay with it, none reach the short one', eq(shown(p.primary.base, st.content('cal-1')), ['sp-s1-spk1| short', 'Lena| long', 'Lena| MORE']), shown(p.primary.base, st.content('cal-1')));
  M.unmergeSegments(w.dir, 'cal-1', { notes: st.port });
  check('5: unmerge gives the shared entry back', eq(st.content('cal-1'), { speakerNames: { 'sp-spk1': 'Lena' }, segHtml: { g2: 'MORE' } }));
  w.end();
}

{
  const w = world();
  w.take('2026-12-20_1000__Weekly__cal-1', 'cal-1', '10:00', '10:05', ['[00:01] SPK1: short'], null, 5);
  w.take('2026-12-20_1010__Weekly__cal-1', 'cal-1', '10:10', '11:00', ['[00:01] SPK1: long'], null, 500);
  w.take('2026-12-20_1105__room__meet-z', 'meet-z', '11:05', '11:20', ['[00:01] SPK1: z']);
  const st = overlayStore({ 'cal-1': { segHtml: { g1: 'LONG' } } });
  const f0 = files(w.dir), pick = ['2026-12-20_1000__Weekly__cal-1', 'meet-z'];
  const r = merge(w.dir, st, pick);
  check('5: the edited take of the event left out: refused, naming it', !r.ok && /2026-12-20_1010__Weekly__cal-1/.test(r.refused) && eq(files(w.dir), f0) && eq(st.content('cal-1'), { segHtml: { g1: 'LONG' } }), r.refused);
  check('5: …without edits it is no reason to refuse', merge(w.dir, overlayStore(), pick, { dryRun: true }).ok);
  w.end();
}

// ── 6. terms confirmed on the merged note, whenever the summary lands ─────
{
  const w = bookClub();
  // The glossary flags `nemo` while there is no merged summary yet.
  const st = overlayStore({ 'meet-b': { segHtml: { g1: 'x' } } }, [{ canonical: 'Nemo', aliases: ['nemo'], category: 'person' }]);
  const p = merge(w.dir, st, w.ids, { into: INTO });
  const land = (words) => { fs.writeFileSync(`${p.primary.base}.note.json`, JSON.stringify({ terms: words.map((heard) => ({ heard })) })); M.markMergeSummarizedIfMerged(p.primary.base); S.finishMergedSummary(p.primary.base, st.port); };
  S.prepareMergedSummary(p.primary.base, st.port, TZ);          // the first run, failed
  st.edit('cal-book', { resolvedTermIds: ['t-0'] });
  S.prepareMergedSummary(p.primary.base, st.port, TZ);          // its retry
  land(['kwami', 'nemo']);
  check('6: confirmed while the summary was still failing: stays confirmed under its new number', eq(st.content('cal-book').resolvedTermIds, ['t-1']), st.content('cal-book'));
  S.prepareMergedSummary(p.primary.base, st.port, TZ);
  st.edit('cal-book', { resolvedTermIds: ['t-0', 't-1'] });     // while the next one runs
  land(['nemo', 'other', 'kwami']);
  check('6: confirmed while a summary was running: read by the terms it was given for', eq(st.content('cal-book').resolvedTermIds, ['t-0', 't-2']), st.content('cal-book'));
  check('6: …and still the user\'s own edits when unmerging', eq(M.unmergeSegments(w.dir, 'cal-book', { notes: st.port }).edited, ['resolvedTermIds']));
  w.end();
}
{
  const w = bookClub();
  // C (openA flagged, nothing edited) must hold back A's confirmation of it.
  const st = overlayStore({ 'meet-a': { resolvedTermIds: ['t-0', 't-1'] } });
  const p = merge(w.dir, st, w.ids, { into: INTO });
  check('6: a word still open in a recording nobody edited is not settled by another one', eq(p.carry.file.settled, ['kwami']), p.carry.file.settled);
  w.end();
}

// ── 7. refusals ──────────────────────────────────────────────────────────
{
  const w = bookClub();
  const f0 = files(w.dir), n0 = structuredClone(w.st.notes());
  const auto = M.mergeSegmentsFor({ dir: w.dir, targetId: 'meet-b', gapMinutes: 20, overlayNotes: w.st.notes(), notes: w.st.port, tzOffsetMin: TZ });
  check('7: an automatic merge still refuses hand edits (nobody was asked)', !auto.ok && /edited by hand/.test(auto.refused) && eq(files(w.dir), f0) && eq(w.st.notes(), n0));
  w.st.edit('cal-book', { decisions: ['the event\'s own'] });
  const n1 = structuredClone(w.st.notes());
  const own = merge(w.dir, w.st, w.ids, { into: INTO });
  check('7: an event with a hand-edited note of its own refuses', !own.ok && /cal-book already has a note edited by hand/.test(own.refused) && eq(w.st.notes(), n1));
  merge(w.dir, w.st, w.ids, { into: INTO, force: true });
  check('7: --force sets it aside…', !w.st.content('cal-book').decisions);
  M.unmergeSegments(w.dir, 'cal-book', { notes: w.st.port });
  check('7: …and unmerge brings it back', eq(w.st.content('cal-book').decisions, ['the event\'s own']));
  w.end();
  {
    const w = bookClub();
    const f0 = files(w.dir), n0 = structuredClone(w.st.notes());
    const off = { ...w.st.port, readable: () => false, overlay: () => undefined };
    const r = merge(w.dir, w.st, w.ids, { notes: off });
    check('7: edits file unreadable (iCloud took it away): no merge', !r.ok && /can’t be read/.test(r.refused) && eq(files(w.dir), f0) && eq(w.st.notes(), n0), r.refused);
    const p = merge(w.dir, w.st, w.ids);
    const f1 = files(w.dir);
    const u = M.unmergeSegments(w.dir, 'meet-a', { notes: off, force: true });
    let threw = false;
    try { S.prepareMergedSummary(p.primary.base, off, TZ); } catch { threw = true; }
    check('7: …no unmerge, not even forced, and no summary that would silently miss the edits', !u.ok && threw && eq(files(w.dir), f1), u.refused);
    fs.writeFileSync(`${w.A}.merge-edits.json`, '{"half');
    check('7: a damaged record: unmerge refuses rather than skip the edits', !M.unmergeSegments(w.dir, 'meet-a', { notes: w.st.port, force: true }).ok && fs.existsSync(`${w.A}.merge.json`));
    w.end();
  }
  {
    const w = bookClub();
    fs.writeFileSync(`${w.B}.post-pending.json`, '{}');
    check('7: a recording about to be transcribed again is not merged', /still waiting/.test(merge(w.dir, w.st, w.ids).refused));
    w.end();
    const v = world();
    v.take('2026-12-20_0955__room__meet-e', 'meet-e', '09:55', '10:00', ['[00:01] Me: early']);
    v.take('2026-12-20_1001__Weekly__cal-1', 'cal-1', '10:01', '11:00', ['[00:01] Me: main']);
    const st = overlayStore();
    const r = merge(v.dir, st, ['meet-e', 'cal-1'], { hideSegments: true });
    check('7: the app never hides the calendar event\'s note under an earlier ad-hoc one', !r.ok && /not the calendar event's own/.test(r.refused), r.refused);
    check('7: …the CLI, which hides nothing, still merges them', merge(v.dir, st, ['meet-e', 'cal-1'], { dryRun: true }).ok);
    v.end();
  }
  const parts = [{ key: 'a', text: '[00:01] SPK1: x\n' }, { key: 'b', text: '[00:01] SPK1: y\n' }];
  check('7: lines that do not add up are a refusal, not a guess',
    E.alignmentProblem('[00:01] S1·SPK1: x\n[00:02] S2·SPK1: y\n', parts, new Set()) === null
    && /line 1 of b/.test(E.alignmentProblem('[00:01] S1·SPK1: x\n[00:02] S1·SPK1: stray\n[00:03] S2·SPK1: y\n', parts, new Set())));
}

// ── 8. a quit half-way ───────────────────────────────────────────────────
{
  const w = bookClub();
  const before = structuredClone(w.st.content('meet-a'));
  const f0 = files(w.dir);
  const ef = `${w.A}.merge-edits.json`;
  // the files landed, the overlay write did not
  let threw = false;
  try { merge(w.dir, w.st, w.ids, { notes: { ...w.st.port, apply: () => { throw new Error('disk full'); } } }); } catch { threw = true; }
  check('8: the overlay write fails: the entry is untouched, no summary runs on half a merge', threw && eq(w.st.content('meet-a'), before) && throws(() => S.prepareMergedSummary(w.A, w.st.port, TZ)));
  check('8: …unmerge puts everything back, and it merges as if for the first time',
    M.unmergeSegments(w.dir, 'meet-a', { notes: w.st.port }).ok && eq(files(w.dir), f0) && eq(w.st.content('meet-a'), before)
    && merge(w.dir, w.st, w.ids).written && w.st.content('meet-a').speakerNames['sp-s2-spk1'] === 'Bella');
  // the overlay landed, the record's "applied" did not
  fs.writeFileSync(ef, JSON.stringify({ ...JSON.parse(read(ef)), applied: false }));
  check('8: quit after it: unmerge still restores the original', M.unmergeSegments(w.dir, 'meet-a', { notes: w.st.port }).ok && eq(w.st.content('meet-a'), before), w.st.content('meet-a'));
  // unmerge quit after the overlay went back, before the files did
  merge(w.dir, w.st, w.ids);
  const f1 = files(w.dir);
  S.undoCarry(w.A, w.st.port);
  fs.writeFileSync(ef, f1[path.basename(ef)]);
  check('8: an unmerge cut short is finished by the next one', M.unmergeSegments(w.dir, 'meet-a', { notes: w.st.port }).ok && eq(files(w.dir), f0) && eq(w.st.content('meet-a'), before));
  w.end();
}

// ── 8a. unmerge cut short at every single write, then run again ──────────
// The second run must end exactly where an uninterrupted one does, without
// asking about edits nobody made after the merge — also when, in between, yCal
// did whatever the files said was still to do: the merged summary (its retry
// marker, or the run it quit in), an upload.
{
  const WRITES = ['writeFileSync', 'copyFileSync', 'rmSync', 'renameSync', 'linkSync', 'symlinkSync'];
  // Lets `n` writes through, then every later one fails (the app is gone).
  const cut = (n, st) => {
    const real = Object.fromEntries(WRITES.map((k) => [k, fsd[k]])), apply = st.port.apply;
    let left = n;
    const gate = (f) => (...a) => { if (left-- <= 0) throw new Error('quit'); return f(...a); };
    for (const k of WRITES) fsd[k] = gate(real[k]);
    st.port.apply = gate(apply);
    return () => { Object.assign(fsd, real); st.port.apply = apply; };
  };
  const twoTakes = () => {
    const w = world();
    const A = w.take('2026-12-20_1000__Weekly__cal-1', 'cal-1', '10:00', '10:05', ['[00:01] SPK1: short'], { summary: ['short'] }, 5);
    const B = w.take('2026-12-20_1010__Weekly__cal-1', 'cal-1', '10:10', '11:00', ['[00:01] SPK1: long', '[00:04] SPK1: more'], { summary: ['long'] }, 500);
    const st = overlayStore({ 'cal-1': { speakerNames: { 'sp-spk1': 'Lena' }, segHtml: { g2: 'MORE' }, summary: ['long, corrected'] } });
    return { ...w, A, B, st, ids: [A, B].map((x) => path.basename(x)) };
  };
  // yCal is open again for a while before the second run.
  const reopened = (w, base) => {
    const json = (f) => { try { return JSON.parse(read(f)); } catch { return null; } };
    const s = json(`${base}.summary-pending.json`);   // the sweep leaves one that waits for the merge to be gone
    const due = (s && !s.after) || json(`${base}.post-pending.json`)?.summaryOnly === true;
    if (due && fs.existsSync(`${base}.m4a`) && fs.existsSync(`${base}.merge.json`)) {
      S.prepareMergedSummary(base, w.st.port, TZ);
      fs.writeFileSync(`${base}.summary.md`, 'WHOLE, retried'); fs.writeFileSync(`${base}.note.json`, '{"summary":["WHOLE"],"terms":[{"heard":"nemo"},{"heard":"kwami"}]}');
      M.markMergeSummarizedIfMerged(base); S.finishMergedSummary(base, w.st.port); S.clearMergedSummaryInput(base);
      for (const x of ['summary', 'post']) fs.rmSync(`${base}.${x}-pending.json`, { force: true });
    }
    // Once the merge is gone Drive is owed a recording's own note (a plain merge); before, nothing goes up in its place.
    const owed = fs.readdirSync(w.dir).filter((n) => n.endsWith('.upload-pending.json')).map((n) => json(path.join(w.dir, n)));
    return fs.existsSync(`${base}.merge.json`) ? owed.every((o) => o.after === path.basename(base)) : owed.length === 1 && owed[0].force === true;
  };
  const bare = () => { const w = bookClub(); for (const x of ['summary.md', 'note.json']) fs.rmSync(`${w.A}.${x}`); return w; };
  const own = () => { const w = bookClub(); w.st.edit('cal-book', { summary: ['the event\'s own'] }); return w; };
  const cases = {
    'plain': [bookClub, 'meet-a', { hideSegments: true }],
    'plain, the first without a summary': [bare, 'meet-a', { hideSegments: true }],
    'two takes of one event': [twoTakes, 'cal-1', { hideSegments: true }],
    'into an event': [bookClub, 'cal-book', { into: INTO }],
    'into an event with edits of its own': [own, 'cal-book', { into: INTO, force: true }],
  };
  for (const [what, [make, id, how]] of Object.entries(cases)) {
    let points = 0;
    const bad = [];
    for (const landed of [true, false]) for (let n = 0; ; n++) {
      const w = make();
      const f0 = files(w.dir), n0 = w.st.notes(), o0 = Object.fromEntries(Object.keys(n0).map((k) => [k, w.st.content(k)]));
      const p = merge(w.dir, w.st, w.ids, how);
      const base = p.primary.base;
      fs.writeFileSync(`${base}.extra-context.txt`, 'book: Dune');   // the merged run's
      if (!landed) for (const x of ['summary', 'post']) fs.writeFileSync(`${base}.${x}-pending.json`, JSON.stringify({ eventId: id, attempts: 1, accountId: 'acct', summaryOnly: true }));
      if (landed) {
        fs.writeFileSync(`${p.primary.base}.summary.md`, 'WHOLE'); fs.writeFileSync(`${p.primary.base}.note.json`, '{"summary":["WHOLE"],"terms":[{"heard":"kwami"}]}');
        M.markMergeSummarizedIfMerged(p.primary.base); S.finishMergedSummary(p.primary.base, w.st.port);
      }
      const back = cut(n, w.st);
      let done = null;
      try { done = M.unmergeSegments(w.dir, id, { notes: w.st.port }); } catch { /* quit */ } finally { back(); }
      const right = done || reopened(w, base) || how.into;
      const again = done ?? M.unmergeSegments(w.dir, id, { notes: w.st.port });
      const left = files(w.dir);
      // Harmless once merge.json is gone or has no audio: nothing reads them (checked below).
      const stray = Object.keys(left).filter((k) => !(k in f0));
      const gone = !again.ok && /no merge recorded/.test(again.refused);
      const restored = Object.keys(f0).every((k) => left[k] === f0[k])
        && [...new Set([...Object.keys(o0), id])].every((k) => eq(w.st.content(k), o0[k] ?? {}))
        && M.supersededTakes(w.dir).size === 0 && w.ids.every((k) => M.reprocessBlocked(`${path.join(w.dir, Object.keys(f0).find((x) => x.includes(k) && x.endsWith('.m4a')))}`) === null)
        && stray.every((k) => (gone ? /\.(segment-(transcript|summary|note|extra-context)\.\w+|merge-edits\.json|merge\.json|summary-pending\.json)$/ : /\.summary-pending\.json$/).test(k));
      const remerged = merge(w.dir, w.st, w.ids, how);
      if ((!again.ok && !gone) || !restored || !right || !remerged.written) bad.push({ landed, right, n, refused: again.refused, stray, restored, re: remerged.refused });
      w.end();
      if (done) break;
      points++;
    }
    check(`8a: ${what}: cut short at any of ${points} writes, running it again finishes it, asking nothing`, points > 8 && bad.length === 0, bad.slice(0, 3));
  }
}

// ── 8b. whose note goes to Drive once a merge is undone ───────────────────
{
  const w = world();
  const A = w.take('2026-12-20_1000__Weekly__cal-1', 'cal-1', '10:00', '10:05', ['[00:01] Me: short'], null, 5);
  const B = w.take('2026-12-20_1010__Weekly__cal-1', 'cal-1', '10:10', '11:00', ['[00:01] Me: long'], null, 500);
  const st = overlayStore(), ids = [A, B].map((x) => path.basename(x));
  const run = (o) => { merge(w.dir, st, ids, { hideSegments: true }); return M.unmergeSegments(w.dir, 'cal-1', { notes: st.port, ...o }); };
  const dry = run({ dryRun: true }), u = M.unmergeSegments(w.dir, 'cal-1', { notes: st.port });
  check('8b: two takes of one event: the one Notes shows, not the merge\'s first', u.reupload?.key === path.basename(B) && u.resummarize === null, u.reupload?.key);
  check('8b: …and the dry run says the same', eq(dry.lines, u.lines) && u.lines.some((l) => l.includes(path.basename(B))), dry.lines);
  fs.rmSync(`${B}.summary.md`);
  const v = run();
  check('8b: …without a summary of its own: it is the one summarized', v.resummarize?.key === path.basename(B) && v.reupload === null && fs.existsSync(`${B}.summary-pending.json`) && !fs.existsSync(`${A}.summary-pending.json`));
  w.end();
}

// ── 8d. what an unmerge leaves to be done, and calls off ─────────────────
{
  const marker = (b, x = 'upload') => { try { return JSON.parse(read(`${b}.${x}-pending.json`)); } catch { return null; } };
  for (const [what, how] of [['plain', { hideSegments: true }], ['into an event', { into: INTO }]]) {
    const w = bookClub();
    fs.writeFileSync(`${w.A}.extra-context.txt`, 'A\'s own');
    const p = merge(w.dir, w.st, w.ids, how), id = p.primary.eventId, base = p.primary.base;
    if (!how.into) fs.writeFileSync(`${base}.extra-context.txt`, 'book: Dune');
    const L = [['1300', 40], ['1400', 60], ['1500', 50]].map(([hm, size]) => w.take(`2026-12-20_${hm}__Club__${id}`, id, '13:00', '13:20', ['[00:02] Me: d1'], { summary: ['LATE'] }, size));
    if (!how.into) fs.writeFileSync(`${base}.m4a`, 'x'.repeat(100));   // the first one stays the one Notes shows
    for (const l of L) fs.writeFileSync(`${l}.upload-pending.json`, JSON.stringify({ eventId: id, title: 'Club', accountId: 'acct-9', error: 'held' }));
    fs.writeFileSync(`${w.B}.upload-pending.json`, '{"eventId":"meet-b","accountId":"b"}');   // its own event's: none of this merge's business
    const next = how.into ? L[1] : w.A;
    if (how.into) { fs.rmSync(`${next}.summary.md`); fs.rmSync(`${next}.note.json`); }
    const u = M.unmergeSegments(w.dir, id, { notes: w.st.port });
    const m = marker(next);
    check(`8d: ${what}: Drive is owed the recording Notes shows, in the account one of them knew; the others wait no more, another event's still does`,
      u.ok && m?.accountId === 'acct-9' && m.eventId === id && m.after === path.basename(base) && (m.force === true) === !how.into && L.every((l) => l === next || !marker(l)) && marker(w.B)?.accountId === 'b', { u, m });
    check(`8d: ${what}: …and says which stay on this Mac`, u.lines.filter((l) => /stays on this Mac/.test(l)).length === (how.into ? 2 : 3), u.lines);
    check(`8d: ${what}: the first recording's own extra context is back`, read(`${w.A}.extra-context.txt`) === 'A\'s own' && !fs.existsSync(`${w.A}.segment-extra-context.txt`));
    if (how.into) check('8d: into an event: the recording taking its place has no summary: the one on Drive is not its own', M.unmergeSegments && marker(next, 'summary')?.unmerged === true && u.own?.key === path.basename(next));
    w.end();
  }
  // into an event recorded since, but not transcribed: no note to put there, so its own upload still waits
  {
    const w = bookClub(), p = merge(w.dir, w.st, w.ids, { into: INTO }), id = p.primary.eventId, base = p.primary.base;
    const l = w.take(`2026-12-20_1300__Club__${id}`, id, '13:00', '13:20', ['x'], null, 40); fs.rmSync(`${l}.transcript.txt`);
    for (const x of [l, base]) fs.writeFileSync(`${x}.upload-pending.json`, JSON.stringify({ eventId: id, title: 'Club', accountId: 'acct-9' }));
    const u = M.unmergeSegments(w.dir, id, { notes: w.st.port });
    check('8d: into an event, its own recording has no transcript: that one still goes up, the merged note does not', u.ok && u.own === null && marker(l)?.accountId === 'acct-9' && !marker(base) && !u.lines.some((x) => /stays on this Mac/.test(x)), u);
    w.end();
  }
  // a merge by a build that kept no extra context: its file is left alone
  const w = bookClub();
  merge(w.dir, w.st, w.ids, { hideSegments: true });
  const f = `${w.A}.merge.json`, { contextKept: _k, ...old } = JSON.parse(read(f));
  fs.writeFileSync(f, JSON.stringify(old)); fs.writeFileSync(`${w.A}.extra-context.txt`, 'kept');
  // …and a Reprocess of its first recording's own audio, waiting since a quit, is still wanted
  fs.writeFileSync(`${w.A}.post-pending.json`, '{"summaryOnly":false}');
  M.unmergeSegments(w.dir, 'meet-a', { notes: w.st.port });
  check('8d: an older merge: the extra context there is left as it is; a full run still waiting too', read(`${w.A}.extra-context.txt`) === 'kept' && !!marker(w.A, 'post'));
  w.end();
}

// ── 8c. a recording of the event made after the merge ────────────────────
{
  const late = (w, how) => {
    const p = merge(w.dir, w.st, w.ids, how);
    fs.writeFileSync(`${p.primary.base}.note.json`, '{"summary":["WHOLE"],"terms":[{"heard":"kwami"},{"heard":"nemo"}]}');
    M.markMergeSummarizedIfMerged(p.primary.base); S.finishMergedSummary(p.primary.base, w.st.port);
    const id = p.primary.eventId;
    const L = w.take(`2026-12-20_1300__Club__${id}`, id, '13:00', '13:20', ['[00:02] Me: d1 back', '[00:05] SPK1: d2 kwami', '[00:09] Other: d3 bye'], { summary: ['LATE'], terms: [{ heard: 'kwami' }], speakerMap: { SPK1: 'Dora' } }, 50);
    return { p, id, L, key: path.basename(L), base: p.primary.base };
  };
  for (const [what, how] of [['into an event', { into: INTO }], ['plain', { hideSegments: true }]]) {
    const w = bookClub();
    if (how.hideSegments) w.st.edit('meet-a', { title: 'Book club' });
    const n0 = structuredClone(Object.fromEntries(['meet-a', 'meet-b', 'meet-c', 'cal-book'].map((k) => [k, w.st.content(k)])));
    const f0 = files(w.dir);
    const { id, L, key, base } = late(w, how);
    const fL = Object.fromEntries(Object.entries(files(w.dir)).filter(([k]) => k.startsWith(key)));
    w.st.edit(id, { segHtml: { ...w.st.content(id).segHtml, g2: 'a2 FINE' }, speakerNames: { ...w.st.content(id).speakerNames, 'sp-me': 'Yehzu' } });
    const was = shown(base, w.st.content(id)), ov = structuredClone(w.st.content(id));
    const out = M.takesOutside(`${base}.m4a`);
    check(`8c: ${what}: it is held from Drive and offered on the note; the parts and other recordings are not`,
      M.besideMerge(`${L}.m4a`) && eq(out.map((x) => [x.key, x.blocked]), [[key, null]]) && ![w.A, w.B, w.C, base].some((x) => x !== L && x !== w.A && M.besideMerge(`${x}.m4a`)), out);
    const f1 = files(w.dir);
    const dry = M.addToMerge(w.dir, id, key, { notes: w.st.port, tzOffsetMin: TZ, dryRun: true });
    check(`8c: ${what}: a dry run writes nothing`, dry.ok && eq(files(w.dir), f1));
    const r = M.addToMerge(w.dir, id, key, { notes: w.st.port, tzOffsetMin: TZ });
    const now = shown(base, w.st.content(id)), t = read(`${base}.transcript.txt`);
    check(`8c: ${what}: added at the end — every line, name and edit before it as it was, its own speakers unnamed`,
      r.ok && eq(now.slice(0, was.length), was) && eq(w.st.content(id), ov) && eq(now.slice(was.length), ['sp-s4-me| d1 back', 'sp-s4-spk1| d2 kwami', 'sp-s4-other| d3 bye'])
      && t.startsWith('[merged transcript of 4 ') && t.includes('[gap 12:20–13:00]\n[3:02:02] S4·Me: d1 back'), { r, now, t });
    check(`8c: ${what}: …it is a part now: hidden, not offered, held as one; a summary is due`,
      M.takesOutside(`${base}.m4a`).length === 0 && M.supersededTakes(w.dir).has(key) && !!M.heldByMerge(`${L}.m4a`) && M.mergedSummaryMissing(`${base}.m4a`) && S.mergedParts(base).length === 4 && !!M.reprocessBlocked(`${L}.m4a`));
    const c = read(S.prepareMergedSummary(base, w.st.port, TZ).context);
    check(`8c: ${what}: the summary reads its note, and its guessed name under its own label`, c.includes('=== Recording 4: 13:00–13:20') && c.includes('- LATE') && c.includes('- [S4·SPK1] — Dora'), c);
    S.clearMergedSummaryInput(base);
    fs.writeFileSync(`${base}.note.json`, '{"terms":[{"heard":"nemo"},{"heard":"kwami"}]}');
    M.markMergeSummarizedIfMerged(base); S.finishMergedSummary(base, w.st.port);
    check(`8c: ${what}: a word flagged in it is open again, the other confirmed ones stay`, eq(w.st.content(id).resolvedTermIds ?? [], ['t-0']), w.st.content(id).resolvedTermIds);
    const u = M.unmergeSegments(w.dir, id, { notes: w.st.port, force: true });
    const left = files(w.dir);
    for (const k of Object.keys(left)) if (/unmerged-edits/.test(k)) delete left[k];
    check(`8c: ${what}: unmerged, all four are what they were, files and edits`, u.ok && eq(left, { ...f0, ...fL }) && Object.entries(n0).every(([k, v]) => eq(w.st.content(k), v)) && !M.besideMerge(`${L}.m4a`), Object.keys(left));
    w.end();
  }

  // a term confirmed on the note, then a recording added: read by the terms it was given for, whatever the dictionary flags meanwhile
  for (const dict of [[], ['hello', 'fine', 'nemo'].map((x) => ({ canonical: x.toUpperCase(), aliases: [x], category: 'person' }))]) {
    const w = bookClub(), st = w.st, { id, key, base } = late(w, { into: INTO });
    const port = { ...st.port, glossary: () => dict };
    const land = (words) => { fs.writeFileSync(`${base}.note.json`, JSON.stringify({ terms: words.map((heard) => ({ heard })) })); M.markMergeSummarizedIfMerged(base); S.finishMergedSummary(base, port); };
    land(['hello', 'zed', 'kwami']);
    const own = st.content(id).resolvedTermIds ?? [];
    st.edit(id, { resolvedTermIds: [...own, 't-1', ...(own.includes('t-2') ? [] : ['t-2'])] });   // zed, and kwami: flagged in the late one too
    const r = M.addToMerge(w.dir, id, key, { notes: port, tzOffsetMin: TZ });
    S.prepareMergedSummary(base, port, TZ);   // failed
    S.prepareMergedSummary(base, port, TZ);   // its retry
    land(['fine', 'kwami', 'hello', 'zed']);
    check(`8c: confirmed on the note before one was added (${dict.length ? 'a' : 'no'} dictionary): still confirmed, nothing else is, and a word the new one flags is open`, r.ok && eq(st.content(id).resolvedTermIds, ['t-3']), st.content(id).resolvedTermIds);
    check('8c: …and nothing of that is left in the record', !('counted' in JSON.parse(read(`${base}.merge-edits.json`))));
    w.end();
  }

  // …confirmed once, gone from the next summary, then flagged in the one added: nobody confirmed it there
  {
    const w = bookClub(), st = w.st, { id, key, base, L } = late(w, { into: INTO });
    fs.writeFileSync(`${L}.note.json`, '{"summary":["LATE"],"terms":[{"heard":"zed"}]}');
    const land = (words) => { fs.writeFileSync(`${base}.note.json`, JSON.stringify({ terms: words.map((heard) => ({ heard })) })); M.markMergeSummarizedIfMerged(base); S.finishMergedSummary(base, st.port); };
    land(['zed']); st.edit(id, { resolvedTermIds: ['t-0'] });
    S.prepareMergedSummary(base, st.port, TZ); land(['other']);
    const gone = st.content(id).resolvedTermIds;
    const r = M.addToMerge(w.dir, id, key, { notes: st.port, tzOffsetMin: TZ });
    S.prepareMergedSummary(base, st.port, TZ); land(['zed']);
    check('8c: a word confirmed before, no longer flagged, then flagged in the one added: open', r.ok && !gone && !st.content(id).resolvedTermIds, { gone, now: st.content(id).resolvedTermIds });
    w.end();
  }

  // a quit at every write, then added again
  const WR = ['writeFileSync', 'renameSync'];
  let points = 0; const bad = [];
  const clean = (() => { const w = bookClub(); const { id, key, base } = late(w, { into: INTO }); M.addToMerge(w.dir, id, key, { notes: w.st.port, tzOffsetMin: TZ }); const f = files(w.dir); w.end(); return f; })();
  for (let n = 0; ; n++) {
    const w = bookClub();
    const { id, key, base, L } = late(w, { into: INTO });
    const real = Object.fromEntries(WR.map((k) => [k, fsd[k]]));
    let left = n, done = false;
    for (const k of WR) fsd[k] = (...a) => { if (left-- <= 0) throw new Error('quit'); return real[k](...a); };
    try { done = M.addToMerge(w.dir, id, key, { notes: w.st.port, tzOffsetMin: TZ }).ok; } catch { /* quit */ } finally { Object.assign(fsd, real); }
    const held = done || M.besideMerge(`${L}.m4a`) || M.heldByMerge(`${L}.m4a`);
    const listed = JSON.parse(read(`${base}.merge.json`)).segments.length === 4;
    if (!done && !listed) { const r = M.addToMerge(w.dir, id, key, { notes: w.st.port, tzOffsetMin: TZ }); if (!r.ok) bad.push({ n, r }); }
    const f = files(w.dir);
    const norm = (o) => Object.fromEntries(Object.entries(o).filter(([k]) => !/\.tmp$|merged-into/.test(k)).map(([k, v]) => [k, v.replace(/"(mergedAt|noteAt)": ?\d+/g, '').replace(/"(first|last)\w+At": ?"[^"]*"/g, '')]));
    if (!held || !eq(norm(f), norm(clean))) bad.push({ n, held, off: Object.keys(norm(clean)).filter((k) => norm(f)[k] !== norm(clean)[k]) });
    const u = M.unmergeSegments(w.dir, id, { notes: w.st.port });
    if (!u.ok || M.supersededTakes(w.dir).size) bad.push({ n, u: u.refused });
    w.end();
    if (done) break;
    points++;
  }
  check(`8c: a quit at any of ${points} writes: adding it again gives the same note once, never twice; unmerge still works`, points >= 6 && bad.length === 0, bad);
  {
    // …edited where it already shows, then another one added instead
    const w = bookClub();
    const { id, key, base, L } = late(w, { into: INTO });
    const K = w.take(`2026-12-20_1400__Club__${id}`, id, '14:00', '14:20', ['[00:02] Me: e1 other', '[00:05] SPK1: e2 one'], { summary: ['K'] }, 50);
    const real = fsd.renameSync; let left = 2;   // "adding", the transcript — not the record
    fsd.renameSync = (...a) => { if (left-- <= 0) throw new Error('quit'); return real(...a); };
    let quit = false;
    try { M.addToMerge(w.dir, id, key, { notes: w.st.port, tzOffsetMin: TZ }); } catch { quit = true; } finally { fsd.renameSync = real; }
    const n = shown(base).length;
    w.st.edit(id, { segHtml: { ...w.st.content(id).segHtml, [`g${n}`]: 'd3 FIXED' }, speakerNames: { ...w.st.content(id).speakerNames, 'sp-s4-spk1': 'Dora' } });
    const r = M.addToMerge(w.dir, id, path.basename(K), { notes: w.st.port, tzOffsetMin: TZ });
    check('8c: an add cut short, its lines edited: another recording can\'t take their place, nor can it be transcribed again', quit && !r.ok && /add that one first/.test(r.refused) && /being added/.test(M.reprocessBlocked(`${L}.m4a`)) && !M.reprocessBlocked(`${K}.m4a`), r);
    const a = M.addToMerge(w.dir, id, key, { notes: w.st.port, tzOffsetMin: TZ });
    const b = M.addToMerge(w.dir, id, path.basename(K), { notes: w.st.port, tzOffsetMin: TZ });
    check('8c: …added first, the edits are on its lines, and the other one follows', a.ok && b.ok && eq(shown(base, w.st.content(id)).slice(n - 2), ['Dora| d2 kwami', 'sp-s4-other| d3 FIXED', 'sp-s5-me| e1 other', 'sp-s5-spk1| e2 one']) && !('adding' in JSON.parse(read(`${base}.merge.json`))), { a, b, s: shown(base, w.st.content(id)).slice(n - 2) });
    check('8c: …a summary of it all is due, a quit now included', JSON.parse(read(`${base}.summary-pending.json`)).attempts === 0);
    w.end();
  }
  {
    const w = bookClub();
    const { id, key, base, L } = late(w, { into: INTO });
    const K = w.take(`2026-12-20_1400__Club__${id}`, id, '14:00', '14:20', ['[00:02] Me: e1 other'], null, 50);
    const f = `${base}.merge.json`; fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(read(f)), adding: key }));
    fs.rmSync(`${L}.m4a`);
    check('8c: …the one being added is gone: unmerge first', /unmerge the note first/.test(M.addToMerge(w.dir, id, path.basename(K), { notes: w.st.port }).refused));
    w.end();
  }
  {
    // the note's last line wraps into words that look like a gap
    const w = bookClub();
    fs.appendFileSync(`${w.C}.transcript.txt`, '[gap year] is what she called it\n');
    const { id, key, base } = late(w, { into: INTO });
    const r = M.addToMerge(w.dir, id, key, { notes: w.st.port, tzOffsetMin: TZ });
    check('8c: a wrapped line that starts like a gap is kept', r.ok && read(`${base}.transcript.txt`).includes('[gap year] is what she called it'), r);
    w.end();
  }

  // what can't be added says so, and nothing changes
  const w = bookClub();
  const { id, L, key, base } = late(w, { into: INTO });
  const seg = (o) => M.writeSegmentInfo(`${L}.m4a`, { eventId: id, title: 'Club', meetCode: null, startedAt: at('13:00'), endedAt: at('13:20'), reason: 'x', ...o });
  const no = (why, re, set, undo) => {
    set(); const f = files(w.dir);
    const r = M.addToMerge(w.dir, id, key, { notes: w.st.port, tzOffsetMin: TZ }), o = M.takesOutside(`${base}.m4a`);
    check(`8c: ${why}: refused, nothing written`, !r.ok && re.test(r.refused) && eq(files(w.dir), f), { r, o });
    undo();
  };
  no('it overlaps the note\'s recordings', /overlaps/, () => seg({ startedAt: at('12:10') }), () => seg({}));
  no('started by hand', /by hand/, () => seg({ manual: true }), () => seg({}));
  const own = read(`${L}.transcript.txt`);
  no('no transcript yet', /no transcript yet/, () => fs.rmSync(`${L}.transcript.txt`), () => fs.writeFileSync(`${L}.transcript.txt`, own));
  no('its text would run into the line before it', /placed safely/, () => fs.writeFileSync(`${L}.transcript.txt`, 'stray words\n' + own), () => fs.writeFileSync(`${L}.transcript.txt`, own));
  const e = read(`${base}.merge-edits.json`);
  no('a merge without a record of its edits', /older version/, () => fs.rmSync(`${base}.merge-edits.json`), () => fs.writeFileSync(`${base}.merge-edits.json`, e));
  no('a damaged record', /interrupted/, () => fs.writeFileSync(`${base}.merge-edits.json`, '{"half'), () => fs.writeFileSync(`${base}.merge-edits.json`, e));
  const f = files(w.dir);
  check('8c: the edits file can\'t be read: refused', /can’t be read/.test(M.addToMerge(w.dir, id, key, { notes: { ...w.st.port, readable: () => false } }).refused) && eq(files(w.dir), f));
  check('8c: a recording of another event is never taken', /not a recording of this event/.test(M.addToMerge(w.dir, id, path.basename(w.A), { notes: w.st.port }).refused));
  w.st.edit(id, { summary: ['MINE'] });
  check('8c: lists edited on the merged note are named, so the app can ask', eq(M.addToMerge(w.dir, id, key, { notes: w.st.port, dryRun: true }).frozen, ['summary']));
  w.end();
}
{
  // with no merge on this Mac nothing is even looked at; with one, only its own event's recordings wait
  const w = bookClub();
  const reads = fsd.statSync; let n = 0;
  fsd.statSync = (...a) => { n++; return reads(...a); };
  const none = [w.A, w.B, w.C].map((x) => M.besideMerge(`${x}.m4a`));
  fsd.statSync = reads;
  const X = w.take('2026-12-20_1500__Other__cal-other', 'cal-other', '15:00', '15:30', ['[00:01] Me: x']);
  merge(w.dir, w.st, w.ids, { into: INTO });
  check('8c: no merge → no recording waits, none is examined; a merge → other events\' recordings still go up', eq(none, [false, false, false]) && n === 0 && !M.besideMerge(`${X}.m4a`) && !M.heldByMerge(`${X}.m4a`));
  w.end();
}

// ── 9. the app's dialog: what can be merged ──────────────────────────────
{
  const w = bookClub();
  w.take('2026-12-20_1500__Other__meet-x', 'meet-x', '15:00', '15:10', ['[00:01] Me: x']);
  M.writeSegmentInfo(path.join(w.dir, '2026-12-20_1500__Other__meet-x.m4a'), { eventId: 'meet-x', title: 'Other', meetCode: 'zzz-zzzz-zzz', startedAt: at('15:00'), endedAt: at('15:10'), manual: true, reason: 'x' });
  const c = M.mergeCandidates(w.dir, 'meet-b', w.st.notes(), TZ);
  check('9: same-day recordings, the same room ticked, a manual one blocked',
    eq(c.map((x) => [x.eventId, x.sameMeet, !!x.blocked, x.edited.length > 0]), [['meet-a', true, false, true], ['meet-b', true, false, true], ['meet-c', true, false, true], ['meet-x', false, true, false]]), c);
  merge(w.dir, w.st, ['meet-a', 'meet-b'], { into: INTO });
  const c2 = M.mergeCandidates(w.dir, 'meet-c', w.st.notes(), TZ);
  check('9: hidden recordings are not offered, the merged note is blocked', eq(c2.map((x) => [x.eventId, x.blocked && /already a merged note/.test(x.blocked)]), [['cal-book', true], ['meet-c', null], ['meet-x', false]]), c2);
  check('9: the merged note lists its recordings with their own notes', eq(S.mergedParts(path.join(w.dir, fs.readdirSync(w.dir).find((n) => n.endsWith('cal-book.m4a')).slice(0, -4))).map((p) => p.summary), [['A corrected'], ['B own']]));
  w.end();
}

// ── 9a. what surrounds a merge ───────────────────────────────────────────
{
  // one event, one merge
  const w = world();
  const x1 = w.take('2026-12-20_1000__Weekly__cal-x', 'cal-x', '10:00', '10:20', ['[00:01] SPK1: x1']);
  w.take('2026-12-20_1025__Weekly__cal-x', 'cal-x', '10:25', '10:50', ['[00:01] SPK1: x2']);
  w.take('2026-12-20_1100__room__meet-p', 'meet-p', '11:00', '11:10', ['[00:01] SPK1: p']);
  w.take('2026-12-20_1115__room__meet-q', 'meet-q', '11:15', '11:30', ['[00:01] SPK1: q']);
  const st = overlayStore({ 'meet-q': { segHtml: { g1: 'QQQ' }, speakerNames: { 'sp-spk1': 'Bella' } } });
  merge(w.dir, st, [path.basename(x1), 'meet-p'], { hideSegments: true });
  const f = files(w.dir), n = structuredClone(st.notes());
  const r = merge(w.dir, st, ['2026-12-20_1025__Weekly__cal-x', 'meet-q'], { hideSegments: true });
  const c = M.mergeCandidates(w.dir, 'meet-q', st.notes(), TZ);
  check('9a: a second merge on an event that has one is refused, and its other take is not offered', !r.ok && /already has a merged note/.test(r.refused) && eq(files(w.dir), f) && eq(st.notes(), n)
    && /already has a merged note/.test(c.find((k) => k.key === '2026-12-20_1025__Weekly__cal-x')?.blocked ?? ''), { r: r.refused, c });
  w.end();
}
{
  // --into an event recorded here afterwards
  const w = bookClub();
  merge(w.dir, w.st, ['meet-a', 'meet-b'], { into: INTO });
  w.take('2026-12-20_1300__Club__cal-book', 'cal-book', '13:00', '13:20', ['[00:01] Me: late']);
  check('9a: …the same for a recording of an event that --into already filed a merge under', /already has a merged note/.test(merge(w.dir, w.st, ['2026-12-20_1300__Club__cal-book', 'meet-c']).refused));
  w.end();
}
for (const into of [null, INTO]) {
  // a merge with no record of edits (automatic, or an older build's)
  const w = bookClub();
  const st = overlayStore(into ? {} : { 'meet-a': { actionDone: { 'a todo#0': true } } });
  M.mergeSegmentsFor({ dir: w.dir, eventIds: w.ids, gapMinutes: 1e9, overlayNotes: {}, tzOffsetMin: TZ, ...(into ? { into } : {}) });
  const id = into ? 'cal-book' : 'meet-a', what = into ? '--into' : 'plain';
  check(`9a: a merge without a record (${what}), untouched: unmerges without asking`, M.unmergeSegments(w.dir, id, { notes: st.port, dryRun: true }).ok);
  st.edit(id, { title: 'Club', summary: ['WHOLE'], segHtml: { g4: 'b1 X' }, speakerNames: { 'sp-s2-spk1': 'Bella' } });
  const f = files(w.dir), n = structuredClone(st.notes());
  const no = M.unmergeSegments(w.dir, id, { notes: st.port });
  check(`9a: …edited: refused, nothing changed (${what})`, !no.ok && no.edited.includes('segHtml') && eq(files(w.dir), f) && eq(st.notes(), n), no);
  const u = M.unmergeSegments(w.dir, id, { notes: st.port, force: true });
  const copy = Object.entries(files(w.dir)).find(([k]) => /unmerged-edits/.test(k))?.[1] ?? '';
  check(`9a: …forced: a copy is kept, and none of it is left on one recording's note (${what})`, u.ok && copy.includes('WHOLE') && copy.includes('Bella') && eq(st.content(id), into ? {} : { title: 'Club', actionDone: { 'a todo#0': true } }), st.content(id));
  w.end();
}
{
  // a take the Meet importer will delete
  const w = bookClub();
  fs.writeFileSync(`${w.A}.meet-import.json`, '{}');
  check('9a: a take made from a Meet recording is neither merged nor offered', /Meet recording/.test(merge(w.dir, w.st, w.ids).refused) && /Meet recording/.test(M.mergeCandidates(w.dir, 'meet-b', w.st.notes(), TZ)[0].blocked));
  fs.rmSync(`${w.A}.meet-import.json`);
  // the merge's own files deleted by hand
  const p = merge(w.dir, w.st, w.ids, { hideSegments: true });
  const hid = M.supersededTakes(w.dir).size;
  for (const n of fs.readdirSync(w.dir)) if (n.startsWith(path.basename(p.primary.base) + '.')) fs.rmSync(path.join(w.dir, n));
  check('9a: a merge whose files are gone hides nothing', hid === 2 && M.supersededTakes(w.dir).size === 0 && M.hiddenEventIds(w.dir).size === 0);
  w.end();
}
{
  // only the merged note's audio deleted in Finder: Notes can't list it, so it hides nothing
  const w = bookClub();
  merge(w.dir, w.st, w.ids, { hideSegments: true });
  const hid = M.supersededTakes(w.dir).size;
  fs.rmSync(`${w.A}.m4a`);
  check('9a: …nor does one whose audio alone was deleted', hid === 2 && M.supersededTakes(w.dir).size === 0 && M.hiddenEventIds(w.dir).size === 0);
  w.end();
  const v = bookClub();
  merge(v.dir, v.st, v.ids, { into: INTO });
  fs.rmSync(`${v.A}.m4a`);
  check('9a: …while an --into note keeps its own link to that audio, and keeps hiding its recordings', M.supersededTakes(v.dir).size === 3);
  // where hard links don't work it is a symlink, and that one is dead now
  const link = path.join(v.dir, fs.readdirSync(v.dir).find((n) => n.endsWith('__cal-book.m4a')));
  fs.rmSync(link); fs.symlinkSync(`${path.basename(v.A)}.m4a`, link);
  check('9a: …unless that link is a symlink to audio that is gone: the recordings show again', M.supersededTakes(v.dir).size === 0 && M.hiddenEventIds(v.dir).size === 0);
  v.end();
}
{
  // the app and the CLI unmerge through one function, which asks before it drops edits
  const src = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
  const view = src('src/renderer/src/components/NotesView.tsx'), main = src('src/main/index.ts'), cli = src('src/main/cli.ts');
  check('9a: a merged note has one Unmerge button, which asks first, and again when the note was edited since',
    /base\.merged\s*\? <button[^>]*title="Split this note[^]{0,80}onClick=\{\(\) => void unmerge\(\)\}/.test(view) && (view.match(/void unmerge\(\)/g) ?? []).length === 1
    && /const unmerge = async[^]{0,120}if \(!window\.confirm\([^]{0,260}recordingsUnmerge\(base\.id\);\s*if \(!r\.ok && r\.edited\) \{\s*if \(!window\.confirm\([^]{0,360}recordingsUnmerge\(base\.id, true\)/.test(view));
  check('9a: …through the same function as the CLI, forced only on that second yes',
    /RecordingsUnmerge, async [^\n]*\n\s*try \{\n\s*const r = await unmergeRecordingCli\(eventId, \{ dryRun: false, force: force === true \}\)/.test(main) && (cli.match(/unmergeRecordingCli\(/g) ?? []).length === 1);
  check('9a: nothing says unmerge is still to come', ![view, main, cli, src('src/renderer/src/components/MergeDialog.tsx'), src('src/main/notesStore.ts'), src('src/main/recordingMerge.ts'), src('README.md')].some((x) => /UNMERGE_LATER|APP_UNMERGE|not in the app yet|next version/.test(x)));
}
{
  // the first recording's audio is gone when an edited --into merge is unmerged
  for (const gone of [['A'], ['A', 'B', 'C']]) {
    const w = bookClub();
    merge(w.dir, w.st, w.ids, { into: INTO });
    w.st.edit('cal-book', { summary: ['KEEP-ME'] });
    for (const k of gone) fs.rmSync(`${w[k]}.m4a`);
    const u = M.unmergeSegments(w.dir, 'cal-book', { notes: w.st.port, force: true });
    const left = files(w.dir);
    check(`9a: the copy of the edits survives the record's removal (${gone.length} recording(s) without audio)`, u.ok && Object.entries(left).some(([k, v]) => /unmerged-edits/.test(k) && v.includes('KEEP-ME')) && !Object.keys(left).some((k) => k.endsWith('cal-book.merge.json')), Object.keys(left));
    w.end();
  }
}
{
  // a first recording that never had a summary, or only a markdown one
  for (const had of [[], ['summary.md']]) {
    const w = bookClub();
    for (const live of ['summary.md', 'note.json']) if (!had.includes(live)) fs.rmSync(`${w.A}.${live}`);
    const f0 = files(w.dir);
    merge(w.dir, w.st, w.ids);
    fs.writeFileSync(`${w.A}.summary.md`, 'WHOLE MEETING'); fs.writeFileSync(`${w.A}.note.json`, '{"summary":["WHOLE"]}');
    M.markMergeSummarized(w.A);
    const u = M.unmergeSegments(w.dir, 'meet-a', { notes: w.st.port });
    check(`9a: the merged summary does not stay on a first recording that had ${had.length ? 'only a markdown one' : 'none'}`, u.ok && !!u.resummarize === !had.length
      && (had.length ? !fs.existsSync(`${w.A}.summary-pending.json`) : JSON.parse(read(`${w.A}.summary-pending.json`)).unmerged === true)
      && (fs.rmSync(`${w.A}.summary-pending.json`, { force: true }), eq(files(w.dir), f0)), Object.keys(files(w.dir)));
    w.end();
  }
}
{
  // two takes of one event merged: the second alone never goes to Drive
  const w = world();
  const a = w.take('2026-12-20_1000__Weekly__cal-1', 'cal-1', '10:00', '10:20', ['[00:01] Me: a']);
  const b = w.take('2026-12-20_1025__Weekly__cal-1', 'cal-1', '10:25', '10:50', ['[00:01] Me: b']);
  const c = w.take('2026-12-20_1100__room__meet-c', 'meet-c', '11:00', '11:10', ['[00:01] Me: c']);
  const st = overlayStore();
  merge(w.dir, st, [a, b, c].map((x) => path.basename(x)));
  check('9a: a part of the same event is held from Drive; the merged note and a part with its own event are not', eq([a, b, c].map((x) => M.heldByMerge(`${x}.m4a`)), [false, true, false]));
  M.unmergeSegments(w.dir, 'cal-1', { notes: st.port });
  check('9a: …unmerged, it is not held', !M.heldByMerge(`${b}.m4a`));
  w.end();
}
{
  // an unmerge of --into cut short after the audio went
  const w = bookClub();
  const p = merge(w.dir, w.st, w.ids, { into: INTO });
  const rec = p.primary.base, mj = read(`${rec}.merge.json`);
  M.unmergeSegments(w.dir, 'cal-book', { notes: w.st.port });
  fs.writeFileSync(`${rec}.merge.json`, mj);
  check('9a: a leftover merge.json with no audio does not block merging again', merge(w.dir, w.st, w.ids, { into: INTO }).written && w.st.content('cal-book').speakerNames['sp-s1-spk1'] === 'Kim');
  w.end();
}

// ── 9b. the merged note on Drive ─────────────────────────────────────────
{
  const MERGED = '[merged transcript of 2 segments — x]\n[00:01] Me: a\n';
  // accounts: id → { transcript, hostname } | null; `fail` = what throws.
  const drive = (accounts, fail = {}) => {
    const gone = [];
    return { gone, accountIds: () => Object.keys(accounts),
      archive: async (_e, id) => { if (fail.archive === id) throw new Error('offline'); const a = accounts[id]; return a ? { has: { transcript: !!a.transcript, summary: true }, meta: a.hostname ? { hostname: a.hostname, deviceId: a.deviceId } : null } : null; },
      transcript: async (_e, id) => { if (fail.transcript) throw new Error('timeout'); return accounts[id].transcript; },
      writtenSince: async () => false,
      remove: async (_e, id) => { if (fail.remove === 'error') return { error: 'expired token' }; if (fail.remove !== 'partial') accounts[id] = null; gone.push(id); return {}; } };
  };
  const run = async (accounts, fail, before = []) => { const d = drive(accounts, fail); return { ...(await M.removeMergedArchive('cal-book', d, { hostname: 'mini', deviceId: 'me' }, MERGED, (id) => { if (!d.gone.includes(id)) before.push(id); })), gone: d.gone }; };
  const ours = { transcript: MERGED, hostname: 'mini' };
  check('9b: the merged note is removed, in the account that has it', eq((await run({ a: null, b: ours })).gone, ['b']));
  check('9b: …also when this Mac\'s name changed since', eq((await run({ a: { transcript: MERGED, hostname: 'mini.local' } })).gone, ['a']));
  const real = await run({ a: { transcript: '[00:01] Me: the real meeting\n', hostname: 'mini' } });
  check('9b: a recording of the event made here since the merge is never deleted', real.ok && eq(real.gone, []) && /left as it is/.test(real.line), real);
  check('9b: …nor another Mac\'s merged note', eq((await run({ a: { transcript: MERGED + 'other', hostname: 'air' } })).gone, []));
  check('9b: …told by its install id, whatever the names: another Mac called the same keeps its note, this Mac under another name removes its own',
    eq((await run({ a: { transcript: MERGED + 'other', hostname: 'mini', deviceId: 'other' } })).gone, []) && eq((await run({ a: { transcript: MERGED + 'other', hostname: 'renamed', deviceId: 'me' } })).gone, ['a']));
  check('9b: signed out: can\'t tell, so not ok', !(await run({})).ok);
  for (const [what, fail] of Object.entries({ 'an account can\'t be asked': { archive: 'b' }, 'its transcript can\'t be read': { transcript: true }, 'the delete fails': { remove: 'error' }, 'files are left': { remove: 'partial' } })) {
    const before = [];
    const r = await run({ a: { ...ours }, b: { ...ours } }, fail, before);
    check(`9b: ${what}: ${fail.remove ? 'its account was named before the delete, and it says the note goes back up' : 'nothing is owed'}`, eq(before, fail.remove ? ['a'] : []) && /goes back up/.test(r.line) === !!fail.remove, { before, r });
    check(`9b: ${what} → not ok, so nothing is unmerged${fail.remove ? '' : ', nothing deleted'}`, !r.ok && /nothing was unmerged/.test(r.line) && (fail.remove || r.gone.length === 0), r);
  }
}

// ── 9c. a delete Drive cut short, then unmerged again ────────────────────
{
  // the real meetingArchive.ts over a Drive kept in memory
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-mea-'));
  const g = globalThis.__ycalMea = { home, files: [], stuck: [], unreadable: false };
  const stubs = {
    electron: `export const app = { getPath: () => globalThis.__ycalMea.home };`,
    './auth': 'export const authClientForAccount = () => ({});',
    './tokenStore': `export const getAccount = (id) => ({ id }); export const listAccounts = () => [{ id: 'a' }];`,
    './recorderLog': 'export const rlog = () => {};',
    './driveAppData': `const g = globalThis.__ycalMea; export class DriveAppDataAPI {
      async list() { return g.files.map((f) => ({ id: f.name, name: f.name, modifiedTime: g.untimed ? undefined : g.lag ?? f.modifiedTime })); }
      async file(name) { const f = g.files.find((x) => x.name === name); return f ? { id: f.name, name } : null; }
      async read(id) { if (g.unreadable && /meta/.test(id)) throw new Error('timeout'); return Buffer.from(g.files.find((f) => f.name === id).body); }
      async modifiedTime(id) { return g.files.find((f) => f.name === id).modifiedTime; }
      async delete(id) { if (g.stuck.some((x) => id.includes(x))) throw new Error('503'); g.files = g.files.filter((f) => f.name !== id); }
    }`,
  };
  const A = await import('data:text/javascript;base64,' + Buffer.from((await esbuild.build({
    entryPoints: [path.join(ROOT, 'src/main/meetingArchive.ts')], bundle: true, format: 'esm', platform: 'node', write: false, alias: { '@shared': path.join(ROOT, 'src/shared') },
    plugins: [{ name: 'stubs', setup(b) {
      b.onResolve({ filter: /^(electron|\.\/(auth|tokenStore|recorderLog|driveAppData))$/ }, (x) => ({ path: x.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, (x) => ({ contents: stubs[x.path], loader: 'js' }));
    } }],
  })).outputFiles[0].text).toString('base64'));
  const MERGED = '[merged transcript of 2 segments — x]\n[00:01] Me: a\n', SUFFIX = { meta: 'meta.json', transcript: 'transcript.txt', summary: 'summary.md' };
  let day = 10;
  // one upload: every file it writes gets Drive's time, as an upsert does
  const up = (hostname, kinds, transcript = MERGED) => { day++; for (const k of kinds) {
    const name = `meet__cal-book.${SUFFIX[k]}`;
    g.files = [...g.files.filter((f) => f.name !== name), { name, modifiedTime: `2026-12-${day}T00:00:00.000Z`, body: { meta: JSON.stringify({ hostname }), transcript, summary: `by ${hostname}` }[k] }];
  } };
  const drive = {
    accountIds: () => ['a'],
    archive: (e, id) => A.listMeetingArchive(e, id),
    transcript: async () => g.files.find((f) => /transcript/.test(f.name)).body,
    writtenSince: A.archiveWrittenSince,
    remove: async (e, id) => { const r = await A.deleteMeetingArchive(e, id); return r.error ? { error: r.error } : r.failed ? { error: `${r.failed} left` } : {}; },
  };
  let begun;
  const run = () => M.removeMergedArchive('cal-book', drive, { hostname: 'mini', deviceId: 'me' }, MERGED, (id, at) => { begun = { ...begun, [id]: at }; }, begun);
  const left = () => g.files.map((f) => f.name.split('.')[1]).sort();
  // our note, of which Drive would not delete `stuck`
  const cut = async (...stuck) => { g.files = []; begun = {}; up('mini', ['meta', 'transcript', 'summary']); g.stuck = stuck; const r = await run(); g.stuck = []; return !r.ok && eq(left(), [...stuck].sort()); };
  for (const [stuck, blind] of [[['summary'], false], [['meta', 'summary'], false], [['meta', 'summary'], true], [['meta'], false]]) {
    const was = await cut(...stuck); g.unreadable = blind;
    const r = await run(); g.unreadable = false;
    check(`9c: ${stuck.join(' and ')} could not be deleted${blind ? ', and the metadata can\'t be read now' : ''}: unmerged again, the rest goes`, was && r.ok && r.removed === 1 && eq(left(), []), { was, r, left: left() });
  }
  check('9c: nothing left there is fine', (await run()).ok);
  for (const [what, kinds, stuck, text] of [
    ['summary, its metadata not up', ['summary'], ['meta', 'summary']],
    ['summary, no metadata there at all', ['summary'], ['summary']],
    ['merged transcript, its metadata not up', ['transcript'], ['meta', 'summary'], MERGED + 'other'],
  ]) {
    const was = await cut(...stuck); up('air', kinds, text);
    const before = left(), r = await run();
    check(`9c: another Mac put its own ${what}: not ok, nothing deleted`, was && !r.ok && /which Mac/.test(r.line) && /open yCal there/.test(r.line) && !/when online/.test(r.line) && eq(left(), before), { was, r, left: left() });
  }
  await cut('meta', 'summary'); up('air', ['summary', 'meta']); g.unreadable = true;
  const other = await run(); g.unreadable = false;
  const kept = await run();
  check('9c: another Mac\'s whole note stays, whether or not its metadata can be read', !other.ok && kept.ok && kept.kept === 1 && eq(left(), ['meta', 'summary']), { other, kept, left: left() });
  await cut('meta', 'summary'); g.untimed = true;
  const untimed = await run(); g.untimed = false;
  check('9c: Drive gives no time for what is left: not ok, nothing deleted', !untimed.ok && eq(left(), ['meta', 'summary']), { untimed, left: left() });
  await cut('meta', 'summary'); g.lag = g.files[0].modifiedTime; up('air', ['summary']);
  const lagged = await run(); g.lag = undefined;
  check('9c: another Mac wrote its summary a moment ago, the listing still has the old time: not ok, nothing deleted', !lagged.ok && /changed just now/.test(lagged.line) && eq(left(), ['meta', 'summary']), { lagged, left: left() });
  await cut('meta', 'summary'); up('mini', ['transcript', 'summary', 'meta']);
  check('9c: our note went back up in between: it is removed whole', (await run()).ok && eq(left(), []), left());
  fs.rmSync(home, { recursive: true, force: true }); delete globalThis.__ycalMea;
}

// ── 10. the real post-meet.sh prompt (stub claude) ───────────────────────
{
  const dir = fs.mkdtempSync('/tmp/ycal-mep-');
  const put = (n, s, mode) => { const f = path.join(dir, n); fs.writeFileSync(f, s, mode ? { mode } : undefined); return f; };
  const claude = put('claude', '#!/bin/bash\ncat > "$YCAL_TEST_PROMPT_OUT"\necho "## TL;DR"\necho ok\n', 0o755);
  const prompt = (extra) => {
    put('a.m4a', 'x'); put('a.transcript.txt', '[merged transcript of 2 segments — x]\n[00:01] S1·SPK1: kwami\n');
    const r = spawnSync('/bin/bash', [path.join(ROOT, 'tools/recording/post-meet.sh'), path.join(dir, 'a.m4a'), 'Club'], { encoding: 'utf8', cwd: dir, timeout: 60_000, env: {
      PATH: process.env.PATH, HOME: path.join(dir, 'home'), YCAL_SUMMARY_ONLY: '1', YCAL_CLAUDE_BIN: claude, YCAL_WHISPER_BIN: '/usr/bin/true', YCAL_WHISPER_MODEL: put('model', 'x'), YCAL_TEST_PROMPT_OUT: path.join(dir, 'prompt'), ...extra } });
    return r.status === 0 ? read(path.join(dir, 'prompt')) : `exit ${r.status}: ${r.stderr}`;
  };
  const plain = prompt({});
  const kept = prompt({ YCAL_SUMMARY_TRANSCRIPT: put('t', '[merged transcript of 2 segments — x]\n[00:01] S1·SPK1: Kwame\n'), YCAL_MERGE_CONTEXT: put('c', 'PARTS NOTES\n'), YCAL_EXTRA_CONTEXT: put('e', 'about Dune\n') });
  check('10: post-meet.sh: the prompt holds the corrected transcript, the parts\' notes, then the user\'s own context',
    kept.includes('S1·SPK1: Kwame') && !kept.includes('kwami') && kept.indexOf('PARTS NOTES') > 0 && kept.indexOf('PARTS NOTES') < kept.indexOf('about Dune') && kept.includes('the labels are per segment'), kept);
  check('10: …transcript.txt is left alone, and without the new variables the prompt reads it', read(path.join(dir, 'a.transcript.txt')).includes('kwami') && plain.includes('kwami') && !plain.includes('PARTS NOTES'), plain);
  // a word added to the dictionary since: in the rest of the transcript, never in a line the user wrote
  const rules = put('f', '{"from":"kwami","to":"Kwame"}\n{"from":"nemo","to":"Nemo"}\n');
  const named = prompt({ YCAL_TRANSCRIPT_FILTER: rules, YCAL_MERGE_CONTEXT: put('c', 'x\n'), YCAL_SUMMARY_HAND_LINES: put('h', ''),
    YCAL_SUMMARY_TRANSCRIPT: put('t', '[00:01] kwami: hello kwami\n[1:00:02] Me: kwami\n') });
  check('10: the dictionary changes what was said, never the name a line was given to', named.includes('[00:01] kwami: hello Kwame\n[1:00:02] Me: Kwame\n'), named.slice(-400));
  const broken = prompt({ YCAL_TRANSCRIPT_FILTER: put('f2', '{"from":"nemo","to":"Ne\\nmo"}\n'), YCAL_MERGE_CONTEXT: put('c', 'x\n'), YCAL_SUMMARY_HAND_LINES: put('h', ''),
    YCAL_SUMMARY_TRANSCRIPT: put('t', '[00:01] Me: nemo\n[00:02] Me: middle\n[00:03] Gina: last words\n') });
  check('10: a line break inside a dictionary entry loses no line of the transcript', broken.includes('[00:01] Me: Ne mo\n[00:02] Me: middle\n[00:03] Gina: last words\n'), broken.slice(-400));
  const dict = prompt({ YCAL_TRANSCRIPT_FILTER: rules, YCAL_MERGE_CONTEXT: put('c', 'x\n'), YCAL_SUMMARY_HAND_LINES: put('h', '3'),
    YCAL_SUMMARY_TRANSCRIPT: put('t', '[merged transcript of 2 segments — x]\n[00:01] S1·SPK1: kwami said\n[00:02] S1·SPK1: my nemo, my kwami\n[00:03] S2·SPK1: nemo too\n') });
  check('10: a new dictionary word reaches the merged summary the first time, the user\'s own lines stay as written',
    dict.includes('S1·SPK1: Kwame said\n[00:02] S1·SPK1: my nemo, my kwami\n[00:03] S2·SPK1: Nemo too') && read(path.join(dir, 'a.transcript.txt')).includes('Kwame'), dict.slice(0, 1500));
  fs.rmSync(dir, { recursive: true, force: true });
}

// ── a speaker the user adds: somebody the transcript has no label for ────
{
  const shownNow = [{ id: 'sp-me', name: 'Yuki', label: 'Me' }, { id: 'sp-spk1', name: 'Kim', label: 'SPK1' }];
  const gina = N.speakerForName('  Gina  Lee ', shownNow);
  check('added: a new name makes a speaker with the name as typed, tidied', gina.isNew && gina.name === 'Gina Lee' && N.isAddedSpeaker(gina.id), gina);
  check('added: the same person added on another Mac is the same speaker', N.speakerForName('gina lee', []).id === gina.id);
  check('added: two different names never share an id, Chinese ones included',
    new Set(['Gina', 'Gino', '小明', '小美', '王', '黃'].map((x) => N.speakerForName(x, []).id)).size === 6);
  check('added: a name (or label) the note already shows is that speaker, not a new one',
    eq(N.speakerForName('kim', shownNow), { id: 'sp-spk1', name: 'Kim', isNew: false }) && N.speakerForName('Me', shownNow).id === 'sp-me');
  const long = N.speakerForName('名'.repeat(500), shownNow);
  check('added: a very long name is cut, and the cut name is the same speaker', [...long.name].length === N.ADDED_NAME_MAX && N.speakerForName(long.name, []).id === long.id);
  check('added: an empty name adds nobody', N.speakerForName('   ', shownNow) === null);
  const other = N.speakerForName('Gina Lee', shownNow, { [gina.id]: 'Regina' });
  check('added: a name whose speaker was renamed since makes another speaker, not a line for the renamed one', other.isNew && other.id !== gina.id, other);

  const ov = { segSpeakers: { g2: gina.id, g4: gina.id }, speakerNames: { [gina.id]: 'Gina Lee', 'sp-spk1': 'Kim', 'sp-new-00000000': 'Nobody now' } };
  check('added: shown once, with the name, only while a line is theirs', eq(N.addedSpeakers(ov, ['g1', 'g2', 'g3', 'g4']).map((x) => [x.id, x.name]), [[gina.id, 'Gina Lee']]));

  // Two Macs, one line each: both stay.
  let a = O.applyNoteOverlayOps({ version: 1, notes: {}, updatedAt: 0 }, 'e', O.diffNoteOverlay({}, { segSpeakers: { g2: gina.id }, speakerNames: { [gina.id]: 'Gina Lee' } }), 10);
  let b = O.applyNoteOverlayOps({ version: 1, notes: {}, updatedAt: 0 }, 'e', O.diffNoteOverlay({}, { segSpeakers: { g4: gina.id }, speakerNames: { [gina.id]: 'Gina Lee' } }), 11);
  const both = O.mergeNotesOverlay(a, b).notes.e;
  check('added: lines given on two Macs merge into one speaker', eq(both.segSpeakers, { g2: gina.id, g4: gina.id }) && eq(both.speakerNames, { [gina.id]: 'Gina Lee' }), both);

  // The summary of an ordinary note.
  const text = '[00:01] SPK1: one\n[00:05] Me: two\n  wrapped\n[00:09] Me: three\n[00:12] Me: four\n';
  const inp = E.editedSummaryInput(text, { ...ov, segHtml: { g3: 'three <b>fixed</b>' } });
  check('added: the summary reads those lines under the person\'s name, the others as they were',
    inp.text === '[00:01] SPK1: one\n[00:05] Gina Lee: two\n  wrapped\n[00:09] Me: three fixed\n[00:12] Gina Lee: four\n' && eq(inp.byHand, [4]), inp);
  check('added: …and is told the name is fixed', /FIXED[^\n]*\n- \[Gina Lee\]$/.test(inp.context), inp.context);
  check('added: a note without added speakers is summarized from transcript.txt, as before', E.editedSummaryInput(text, { segSpeakers: { g2: 'sp-spk1' }, segHtml: { g1: 'x' } }) === null);
  const odd = N.speakerForName('R&D: [Bo]', []);
  check('added: punctuation in a name cannot break the transcript line',
    T.parseTranscript(E.editedSummaryInput(text, { segSpeakers: { g2: odd.id }, speakerNames: { [odd.id]: odd.name } }).text).lines[1].label === 'R&D Bo');
  check('added: lines called Unsure are credited to nobody',
    /\[Unsure\] — the user could not tell/.test(E.editedSummaryInput(text, { segSpeakers: { g2: 'sp-new-1' }, speakerNames: { 'sp-new-1': 'Unsure' } }).context));

  // Files: written for the run, cleared after it; an unreadable edits file changes nothing.
  const w = bookClub();
  w.st.edit('meet-b', { segSpeakers: { g2: 'sp-me', g3: gina.id }, speakerNames: { 'sp-spk1': 'Bella', 'sp-other': 'Olive', [gina.id]: 'Gina Lee' } });
  const one = S.prepareEditedSummary(w.B, 'meet-b', w.st.port);
  check('added: Re-summarize gets the corrected text beside the untouched transcript',
    read(one.transcript).includes('[00:08] Gina Lee: b3 ok') && read(`${w.B}.transcript.txt`).includes('[00:08] Me: b3 ok') && S.prepareEditedSummary(w.C, 'meet-c', w.st.port) === null);
  S.clearMergedSummaryInput(w.B);
  check('added: …and its files are cleared afterwards', !fs.existsSync(one.transcript) && !fs.existsSync(one.context));
  const said = [];
  check('added: edits that cannot be read: summarized from transcript.txt, and the log says so',
    S.prepareEditedSummary(w.B, 'meet-b', { ...w.st.port, readable: () => false }, (l) => said.push(l)) === null && said.length === 1 && /can't be read/.test(said[0]));

  // A merge carries them.
  w.st.edit('meet-a', { segSpeakers: { g2: gina.id }, speakerNames: { 'sp-spk1': 'Kim', [gina.id]: 'Gina L.' } });
  const dry = merge(w.dir, w.st, w.ids, { into: INTO, dryRun: true });
  check('added: the merge preview counts them and drops nothing', /meet-a: 1 speaker name, 1 edited line, 1 reassigned line/.test(M.formatMergePlan(dry, { tzOffsetMin: TZ })) && !/not kept/.test(M.formatMergePlan(dry, { tzOffsetMin: TZ })), M.formatMergePlan(dry, { tzOffsetMin: TZ }));
  const p = merge(w.dir, w.st, w.ids, { into: INTO });
  const lines = shown(p.primary.base, w.st.content('cal-book'));
  check('added: in the merged note each line keeps its person, and two names stay two people', p.written && lines[1] === 'Gina L.| a2 fine' && lines[5] === 'Gina Lee| b3 ok', lines);
  const m = S.prepareMergedSummary(p.primary.base, w.st.port, TZ);
  check('added: the merged summary reads them under their names', read(m.transcript).includes('Gina L.: a2 fine') && read(m.transcript).includes('Gina Lee: b3 ok') && /- \[Gina L\.\]\n- \[Gina Lee\]/.test(read(m.context)), read(m.context));
  w.end();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
