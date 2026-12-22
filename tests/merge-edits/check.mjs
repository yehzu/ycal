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
      export * as O from './src/shared/notesOverlayMerge.ts';`,
    resolveDir: ROOT, loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'node', write: false, alias: { '@shared': path.join(ROOT, 'src/shared') },
});
const { M, S, E, T, O } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'));

let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`ok       ${name}`); }
  else { fail++; console.error(`FAIL     ${name}${detail ? `\n  ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`); }
}
const eq = (a, b) => O.stableStringify(a) === O.stableStringify(b);
const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };
const TZ = 480;
const at = (hm) => Date.parse(`2026-12-20T${hm}:00+08:00`);

// The overlay file, as main keeps it (clocks stamped by applyNoteOverlayOps).
function overlayStore(notes = {}) {
  let file = { version: 1, notes: structuredClone(notes), updatedAt: 1 };
  let tick = 1000;
  return {
    port: {
      overlay: (id) => file.notes[id],
      apply: (id, ops) => { file = O.applyNoteOverlayOps(file, id, ops, ++tick); },
      glossary: () => [],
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
const files = (dir) => Object.fromEntries(fs.readdirSync(dir).sort().map((n) => [n, fs.readFileSync(path.join(dir, n), 'utf8')]));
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
  const u = M.unmergeSegments(w.dir, 'cal-book', { notes: w.st.port });
  const left = files(w.dir);
  const copy = Object.keys(left).find((n) => n.endsWith('.unmerged-edits.json'));
  check('1: unmerge: every recording\'s files are byte for byte what they were', u.ok && copy && (delete left[copy], eq(left, f0)), Object.keys(left));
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
  check('2: until the new summary lands, the first recording\'s terms keep their ids', eq(ov.resolvedTermIds, ['t-0', 't-1']));
  check('2: hideSegments leaves one row; without it the others stay listed', eq([...M.supersededTakes(w.dir)].sort(), ['2026-12-20_1049__room__meet-b', '2026-12-20_1200__room__meet-c']));
  const u = M.unmergeSegments(w.dir, 'meet-a', { notes: w.st.port });
  check('2: unmerge gives it back exactly, files included', u.ok && eq(w.st.content('meet-a'), before) && eq(files(w.dir), f0) && M.supersededTakes(w.dir).size === 0, w.st.content('meet-a'));
  w.end();
}

// ── 3. a rebuild keeps what was edited on the merged note, on its line ────
{
  const w = bookClub();
  merge(w.dir, w.st, ['meet-b', 'meet-c'], { into: INTO });
  const l = shown(path.join(w.dir, fs.readdirSync(w.dir).find((n) => n.endsWith('cal-book.m4a')).replace('.m4a', '')), w.st.content('cal-book'));
  check('3 setup: two recordings merged', l.length === 6 && l[4] === 'sp-s2-spk1| c1 yo', l);
  w.st.edit('cal-book', { segHtml: { ...w.st.content('cal-book').segHtml, g5: 'c1 YO' }, segSpeakers: { ...w.st.content('cal-book').segSpeakers, g6: 'sp-s1-spk1' }, speakerNames: { ...w.st.content('cal-book').speakerNames, 'sp-s2-spk1': 'Cleo' }, summary: ['Joined, corrected'] });
  const p = merge(w.dir, w.st, w.ids, { into: INTO, force: true });
  const ov = w.st.content('cal-book');
  check('3: a recording added in front: later edits move with their lines and speakers',
    p.written && eq(shown(p.primary.base, ov).slice(3), ['Bella| b1 &amp; wrapped', 'sp-me| b2 nemo', 'sp-me| b3 ok', 'Olive| b4 near', 'Cleo| c1 YO', 'Bella| c2 end']), shown(p.primary.base, ov));
  check('3: …and the corrected merged summary goes to the new one', !ov.summary && read(S.prepareMergedSummary(p.primary.base, w.st.port, TZ).context).includes('- Joined, corrected'));
  S.clearMergedSummaryInput(p.primary.base);
  M.unmergeSegments(w.dir, 'cal-book', { notes: w.st.port });
  check('3: unmerge after a rebuild still goes back to before the FIRST merge', eq(w.st.content('cal-book'), {}));
  w.end();
}

// ── 4. a re-processed first recording changes length: the others' edits follow ─
{
  const w = bookClub();
  const p = merge(w.dir, w.st, w.ids);
  const since = Date.now() - 1000;
  fs.writeFileSync(`${w.A}.transcript.txt`, ['[00:01] SPK1: a1 hello', '[00:03] SPK1: extra', '[00:05] Me: a2 fine', '[00:09] SPK2: a3 kwami'].join('\n') + '\n');
  const r = M.rebuildMergeAfterReprocess(`${w.A}.m4a`, { since, summaryOk: true, overlayNotes: w.st.notes(), tzOffsetMin: TZ, notes: w.st.port });
  const s = shown(p.primary.base, w.st.content('meet-a'));
  check('4: the second recording\'s edits are still on its own lines', r?.written && eq(s.slice(4, 8), ['Bella| b1 &amp; wrapped', 'sp-me| b2 nemo', 'sp-me| b3 ok', 'Olive| b4 near']), s);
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

// ── 6. a merge absorbing an earlier one ──────────────────────────────────
{
  const w = bookClub();
  const before = structuredClone(w.st.notes());
  merge(w.dir, w.st, ['meet-b', 'meet-c'], { hideSegments: true });
  w.st.edit('meet-b', { segHtml: { ...w.st.content('meet-b').segHtml, g5: 'c1 YO' } });
  const p = merge(w.dir, w.st, w.ids, { hideSegments: true });
  check('6: the earlier merge\'s edits go to the right recordings', p.written && shown(p.primary.base, w.st.content('meet-a'))[7] === 'sp-s3-spk1| c1 YO' && shown(p.primary.base, w.st.content('meet-a'))[3] === 'Bella| b1 &amp; wrapped', shown(p.primary.base, w.st.content('meet-a')));
  check('6: the absorbed one\'s entry is its own again', eq(w.st.content('meet-b'), (({ updatedAt, ...r }) => r)(before['meet-b'])), w.st.content('meet-b'));
  M.unmergeSegments(w.dir, 'meet-a', { notes: w.st.port });
  check('6: unmerge restores all three', w.ids.every((id) => eq(w.st.content(id), (({ updatedAt, ...r }) => r)(before[id]))));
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
  const parts = [{ key: 'a', text: '[00:01] SPK1: x\n' }, { key: 'b', text: '[00:01] SPK1: y\n' }];
  check('7: lines that do not add up are a refusal, not a guess',
    E.alignmentProblem('[00:01] S1·SPK1: x\n[00:02] S2·SPK1: y\n', parts, new Set()) === null
    && /line 1 of b/.test(E.alignmentProblem('[00:01] S1·SPK1: x\n[00:02] S1·SPK1: stray\n[00:03] S2·SPK1: y\n', parts, new Set())));
}

// ── 8. a quit half-way ───────────────────────────────────────────────────
{
  const w = bookClub();
  const before = structuredClone(w.st.content('meet-a'));
  // the files landed, the overlay write did not
  merge(w.dir, w.st, w.ids, { notes: { ...w.st.port, apply: () => {} } });
  const ef = `${w.A}.merge-edits.json`;
  fs.writeFileSync(ef, JSON.stringify({ ...JSON.parse(read(ef)), applied: false }));
  const p = merge(w.dir, w.st, w.ids);
  check('8: quit before the overlay was written: merging again carries the edits as the first time',
    p.written && w.st.content('meet-a').speakerNames['sp-s1-spk1'] === 'Kim' && w.st.content('meet-a').speakerNames['sp-s2-spk1'] === 'Bella', w.st.content('meet-a'));
  // the overlay landed, the record's "applied" did not
  fs.writeFileSync(ef, JSON.stringify({ ...JSON.parse(read(ef)), applied: false }));
  M.unmergeSegments(w.dir, 'meet-a', { notes: w.st.port });
  check('8: quit after it: unmerge still restores the original', eq(w.st.content('meet-a'), before), w.st.content('meet-a'));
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
  check('9: hidden recordings are not offered, the merged note is blocked', eq(c2.map((x) => [x.eventId, x.blocked && /unmerge it first/.test(x.blocked)]), [['cal-book', true], ['meet-c', null], ['meet-x', false]]), c2);
  check('9: the merged note lists its recordings with their own notes', eq(S.mergedParts(path.join(w.dir, fs.readdirSync(w.dir).find((n) => n.endsWith('cal-book.m4a')).slice(0, -4))).map((p) => p.summary), [['A corrected'], ['B own']]));
  w.end();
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
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
