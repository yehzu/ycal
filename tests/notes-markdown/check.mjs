// A meeting note's full text and its action items. The ways of being wrong
// here are quiet: a paragraph that isn't shown, somebody else's to-do kept
// open as the user's, a tick that comes undone, a word fix that turns up
// twice. Fictional data only.
//
//   npm run test:notes-markdown
//
// The mixed-version half runs the ACTUAL 0.8.76 merge code (`git show
// 5e8f253:…`), so it needs that commit in the local history.
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Marked } from 'marked';
import * as esbuild from 'esbuild';
import { ROOT, checker, loadShared } from '../intents/store-harness.mjs';

const T = checker();
const eq = (name, got, want) => T.check(name, JSON.stringify(got) === JSON.stringify(want), got);
const [M, O, A, D, V] = await Promise.all(['noteMarkdown', 'noteOwner', 'noteActions', 'noteActionDone', 'notesOverlayMerge'].map((f) => loadShared(`src/shared/${f}.ts`)));
const html = await (async () => {
  const b = await esbuild.build({ entryPoints: [path.join(ROOT, 'src/renderer/src/noteHtml.ts')], bundle: true, format: 'esm', platform: 'node', write: false });
  return import('data:text/javascript;base64,' + Buffer.from(b.outputFiles[0].text).toString('base64'));
})();

const NOTE = `## TL;DR
The team ([SPK4]) runs two tracks. See [the plan](https://example.com/a_(b)?q=1) and *decide* soon.

## Decisions
- **Two tracks**（[SPK4]）：
  - **Demo**：first week of January
    - only for sales
  - **POC（暫稱 workspace）**驗證 email
- **Scope**: email only

## Speaker mapping
- [SPK1] — Ann
- [SPK4] — unmapped

## Action items
| Owner | What | Due |
|---|---|---|
| [SPK4] | Finish the demo with **Carl** | 1/8 |
| Ann | Fix the two tickets \\| both | — |
| Me | Send the *summary* | 今天 |
| [SPK1] | Tell the team | Q1 |
| carl | First screens | — |
| [SPK4] | Post the notes | today |
| Me / Carl | Review [the draft](https://example.com/d) | — |

## Open questions
1. Which details?
2. Who owns it?

## Follow-ups for me
- Check the numbers
`;

// ── sections ──
const S = M.splitSections(NOTE);
const arranged = (md) => { const a = M.arrangeNote(M.splitSections(md)); return [a.open.map((s) => s.head || s.body), a.folded.map((s) => s.head)]; };
eq('opens with the summary; the rest folded in its order, no speaker mapping', arranged(NOTE), [['TL;DR'], ['Decisions', 'Action items', 'Open questions', 'Follow-ups for me']]);
eq('text and title before the first section are read at once, later ones folded', arranged('# Weekly\nRoom 3\n\n## TL;DR\nx\n\n## Numbers\ny\n\n## Decisions\n- z'), [['Weekly', 'TL;DR'], ['Numbers', 'Decisions']]);
eq('a bare title line is not repeated under the page\'s own', arranged('# Weekly 12/10\n\n## TL;DR\nx'), [['TL;DR'], []]);
eq('a note with no known section is not folded', arranged('Just text.\n\n## Numbers\ny'), [['Just text.', 'Numbers'], []]);
eq('counts: top-level bullets, numbers, table rows, prose', ['- a\n  - b\n- c', '1. a\n   - b\n2. c\n\n3) d', 'Two things:\n\n- a\n- b', '| Q | By |\n|---|---|\n| a | b |\n| c | d |', 'Only prose. 1. no', '---', '```\n- a\n```', '- a\n\n---\n\n- b'].map(M.itemCount), [2, 3, 2, 2, null, null, null, 2]);
eq('every section, in the order written', S.map((s) => [s.key, s.head]), [['summary', 'TL;DR'], ['decisions', 'Decisions'], ['speakers', 'Speaker mapping'], ['actions', 'Action items'], ['questions', 'Open questions'], ['followups', 'Follow-ups for me']]);
const lines = (s) => s.split('\n').map((l) => l.trim()).filter(Boolean);
const joined = (secs) => secs.flatMap((s) => [...(s.level ? ['#'.repeat(s.level) + ' ' + s.head] : []), s.body]).join('\n');
eq('no line of the file is lost', lines(joined(S)), lines(NOTE));
const odd = '開場白\n\n# Daily — 12/14\n日期\n## Decisions\n- a\n### Summary of Q1\n- b\n```\n# not a heading\n```\n## Decisions\n- c\n## 參考數據\n| x |\n|---|\n| 1 |\n';
eq('preamble, title, sub-heading, code fence, a repeated and an unknown section', M.splitSections(odd).map((s) => [s.key, s.level, s.head]), [['other', 0, ''], ['other', 1, 'Daily — 12/14'], ['decisions', 2, 'Decisions'], ['other', 2, 'Decisions'], ['other', 2, '參考數據']]);
eq('…and still no line lost', lines(joined(M.splitSections(odd))), lines(odd));

eq('a title that reads like a section swallows nothing', M.splitSections('# Meeting summary: Weekly\nx\n## TL;DR\na\n## Decisions\n### Decision 1\nb\n### Decision 2\nc\n## Action items\nd').map((s) => s.key), ['other', 'summary', 'decisions', 'actions']);
eq('sections one level down', M.splitSections('## Weekly\n### TL;DR\na\n### Decisions\nb').map((s) => s.key), ['other', 'summary', 'decisions']);

// ── html ──
const plainMd = new Marked({ gfm: true });
const squash = (s) => s.replace(/\s+/g, ' ').replace(/> </g, '><').trim();
for (const s of S.filter((x) => x.key !== 'decisions')) {
  eq(`${s.key}: the same HTML as a plain markdown viewer`, squash(html.noteHtml(s.body)), squash(plainMd.parse(s.body)));
}
const dec = html.noteHtml(S[1].body);
T.check('decisions: three levels of nesting', (dec.match(/<ul>/g) ?? []).length === 3, dec);
T.check('bold closes after a full-width bracket too', dec.includes('<strong>POC（暫稱 workspace）</strong>驗證') && !dec.includes('**'), dec);
T.check('a link keeps its address, brackets and all', html.noteHtml(S[0].body).includes('href="https://example.com/a_(b)?q=1"') && html.noteHtml(S[0].body).includes('<em>decide</em>'));
T.check('raw HTML is text, not a tag', html.noteHtml('said <SPK1> and <img src=x onerror=alert(1)>').includes('&lt;SPK1&gt;') && !/<img/.test(html.noteHtml('<img src=x>')));
T.check('code keeps its asterisks', html.noteHtml('`a**b**`').includes('<code>a**b**</code>'));

// ── table ──
const table = M.readActionTable(S[3].body);
eq('the action table, Due and escaped pipe included', table.rows.slice(0, 3), [{ owner: '[SPK4]', text: 'Finish the demo with **Carl**', due: '1/8' }, { owner: 'Ann', text: 'Fix the two tickets | both', due: null }, { owner: 'Me', text: 'Send the *summary*', due: '今天' }]);
eq('text around the table and an extra column are kept', M.readActionTable('Intro\n\n| 負責人 | 事項 | 期限 | Note |\n|:--|---|---|---|\n| 我 | 寫 | 明天 | hard |\n\nOutro'), { before: 'Intro', rows: [{ owner: '我', text: '寫 · Note: hard', due: '明天' }], after: 'Outro' });
eq('no table, two tables, no Owner column → shown as written', [M.readActionTable('- Bob: do it'), M.readActionTable('| Owner | What |\n|---|---|\n| a | b |\n\n| Owner | What |\n|---|---|\n| c | d |'), M.readActionTable('| x | y |\n|---|---|\n| a | b |')], [null, null, null]);

// ── whose is it ──
const me = { accounts: [{ name: 'Robin Vale', email: 'robin.vale@example.com' }, { name: null, email: 'rv@example.org' }], aliases: ['小羅'] };
const spk = (label, name, voice) => ({ id: 'sp-' + label.toLowerCase(), label, name, ...(voice ? { voice } : {}) });
const speakers = [spk('SPK1', 'Ann', { status: 'auto', name: 'Ann', personId: 'e', score: 0.7 }), spk('SPK2', 'Robin Vale', { status: 'auto', name: 'Robin Vale', personId: 'owner', score: 0.8, owner: true }), spk('SPK3', 'Speaker 3', { status: 'candidate', name: 'Me', personId: 'owner', score: 0.5, owner: true }), spk('SPK4', 'Speaker 4'), spk('SPK5', 'Robin Vale')];
const rules = (owners, over = {}) => { const r = O.ownerRules({ me, speakers, owners, ...over }); return owners.map((o) => r.isMine(o)); };
const mineCells = ['Me', '[Me]', '**Me**', '我', '我（小羅）', 'Me（錄音者）', 'Robin Vale', 'robin', 'robin.vale', 'RV', '小羅', '[SPK2]', 'SPK2', 'SPK5', 'Me / Dana', 'Dana + 我', '小羅 + Sam（推測）', 'Dana, Me, Carl', 'Robin Vale (absent)', '所有成員（含 SPK1、我）', '全員（包含：小羅）', 'Everyone (including Dana, me)'];
eq('the user\'s own', mineCells.filter((_, i) => !rules(mineCells)[i]), []);
const notMine = [null, '', '—', 'Me?', 'Robin?', '[SPK3]', '[SPK4]', '[SPK9]', 'Ann', '[SPK1]', 'Robin 團隊', 'Team', 'Everyone', '所有成員（含 SPK1、Dana）', '所有成員（不含我）', 'Everyone (includingme)', 'Dana（我會提醒）', 'Mei', 'James', '未明確（有人說「我來改」）'];
eq('somebody else, or unsure', notMine.filter((_, i) => rules(notMine)[i]), []);
eq('a name with an underscore, from the address or the setting; emphasis around one', ['robin_vale', '_r_v_', '__Me__'].map((o) => O.ownerRules({ me: { accounts: [{ name: null, email: 'robin_vale@example.com' }], aliases: ['_r_v'] }, speakers: [], owners: [o] }).isMine(o)), [true, true, true]);
eq('no alias set → the nickname is somebody else', O.ownerRules({ me: { ...me, aliases: [] }, speakers, owners: ['小羅'] }).isMine('小羅'), false);
eq('two Robins in the note → the given name alone is nobody\'s, the full name still is', rules(['Robin', 'Robin Vale', 'Robin Ostrom']), [false, true, false]);
eq('a name given by hand beats the voice', [rules(['[SPK4]'], { manualNames: { 'sp-spk4': 'Robin Vale' } }), rules(['[SPK2]'], { manualNames: { 'sp-spk2': 'Dana' } })], [[true], [false]]);

eq('…also of the user\'s own mic', O.ownerRules({ me, speakers: [{ id: 'sp-me', label: 'Me', name: 'Dana' }], owners: ['Me'], manualNames: { 'sp-me': 'Dana' } }).isMine('Me'), false);
const mic = (name, over = {}) => O.ownerRules({ me, speakers: [{ id: 'sp-me', label: 'Me', name }], owners: ['Me'], manualNames: { 'sp-me': name }, ...over }).isMine('Me');
eq('…but the mic renamed to the user\'s own name is still theirs: the recording\'s, its given name, an alias', [mic('Roberta Q', { meName: 'Roberta Q' }), mic('Roberta', { meName: 'Roberta Q' }), mic('小羅'), mic('Roberta Q')], [true, true, true, false]);
const solo = { accounts: [{ name: 'Robin Vale', email: 'robin@example.com' }], aliases: [] };
eq('an address that is just the given name is no more certain than it', [['Robin', 'Robin Ostrom'], ['Robin', 'Ann']].map((owners) => O.ownerRules({ me: solo, speakers: [], owners }).isMine('Robin')), [false, true]);
const parts = [1, 2].map((k) => ({ id: `sp-s${k}-me`, label: `S${k}·Me`, name: `Robin Vale (part ${k})` }));
eq('a merged note: Me of either part, and the given name still counts', ['S2·Me', '[S1·Me]', 'Robin'].map((o) => O.ownerRules({ me, speakers: parts, owners: [o] }).isMine(o)), [true, true, true]);

const rows = table.rows.map((r, i) => ({ ...r, i }));
const G = O.groupByOwner(rows, { me, speakers });
eq('one group a person: mine first, then by first appearance; order kept inside', G.map((g) => [g.title, g.mine, g.items.map((x) => x.i)]), [['Me', true, [2, 6]], ['[SPK4]', false, [0, 5]], ['Ann', false, [1, 3]], ['carl', false, [4]]]);
const added = [{ id: 'a1766400000000', owner: '' }, { id: 'a1766400000001', owner: null }, { id: 'a-3', owner: null }, { id: 'r-4', owner: null }, { id: 'a1766400000002', owner: 'Ann' }];
eq('an item I added and left without an owner is mine; one the summary left without is nobody\'s', O.groupByOwner(added, { me, speakers }).map((g) => [g.title, g.items.map((x) => x.id)]), [['Me', ['a1766400000000', 'a1766400000001']], ['Unassigned', ['a-3', 'r-4']], ['Ann', ['a1766400000002']]]);
eq('no owner → Unassigned, last come', O.groupByOwner([{ owner: null }, { owner: 'Ann' }, { owner: null }], { me, speakers }).map((g) => [g.title, g.items.length]), [['Unassigned', 2], ['Ann', 1]]);

// ── ticks ──
const act = (text, owner, i, done = false) => ({ id: `a-${i}`, text, owner, done });
const structured = [act('Finish demo together with Carl (1/8)', '[SPK4]', 0), act('Fix two tickets', 'Ann', 1), act('Send the summary today', 'Me', 2), act('Tell the team', '[SPK1]', 3), act('First screens', 'carl', 4), act('Post notes', '[SPK4]', 5), act('Review the draft', 'Me / Carl', 6)];
const base = { markdown: NOTE, summary: ['Two tracks with Akme', 'b'], decisions: ['Akme first', 'd2'], actions: structured, terms: [{ id: 't-0', heard: 'Akme', suggestion: 'Acme', type: 'org' }] };
const shown = (ov, b = base) => A.shownActions(b, ov);
eq('rows carry the table\'s words and Due', shown({})[2], { id: 'r-2', text: 'Send the *summary*', owner: 'Me', done: false, due: '今天', doneKey: 'send the summary today#0', baseIdx: 2 });
let ov = A.toggleShown({}, shown({})[2]);
eq('a tick writes the key older builds read, and no list', ov, { actionDone: { 'send the summary today#0': true } });
eq('…0.8.76 shows it ticked', D.applyActionDone(structured, ov.actionDone).map((a) => a.done), [false, false, true, false, false, false, false]);
eq('…and so does this build', shown(ov).map((a) => a.done), [false, false, true, false, false, false, false]);
const oldTick = D.toggleActionDone({}, structured, structured[6]);
eq('a tick made on 0.8.76 shows here, and unticks here', [shown(oldTick)[6].done, shown(A.toggleShown(oldTick, shown(oldTick)[6]))[6].done], [true, false]);
const lone = { ...base, actions: structured.filter((_, i) => i !== 2) };
const loneOv = A.toggleShown({}, shown({}, lone)[2]);
eq('a row the structured list lacks ticks by its own words', [Object.keys(loneOv.actionDone), shown(loneOv, lone).map((a) => a.done).indexOf(true)], [['send the *summary* (due 今天)#0'], 2]);
const twin = { ...base, markdown: '## Action items\n| Owner | What | Due |\n|---|---|---|\n| Me | Send report | — |\n| Ann | Send report | — |\n', actions: [act('Send report', 'Ann', 0)] };
eq('my item with the same words as a paired one of Ann\'s has a key of its own', shown({}, twin).map((a) => a.doneKey), ['send report#1', 'send report#0']);
eq('…so ticking it is not ticking hers, on 0.8.76 either', [shown(A.toggleShown({}, shown({}, twin)[0]), twin).map((a) => a.done), D.applyActionDone(twin.actions, A.toggleShown({}, shown({}, twin)[0]).actionDone)[0].done], [[true, false], false]);
eq('items in another order still find their own', A.pairRows(table.rows, [...structured].reverse()), [6, 5, 4, 3, 2, 1, 0]);
eq('nothing alike → no tick is moved over', A.pairRows([{ owner: 'Me', text: 'Order lunch', due: null }], [act('完全不同的事', 'Me', 0), act('x', 'Ann', 1)]), [-1]);
eq('the same words under another name for the same person', A.pairRows([{ owner: 'Me', text: 'Send the deck to legal', due: null }], [act('Lunch', 'Ann', 0), act('Send the deck to legal', 'Robin Vale', 1)]), [1]);
eq('other words, but the same place and owner in lists of one length', A.pairRows([{ owner: 'Ann', text: 'Lunch', due: null }, { owner: 'Me', text: '寄簡報給客戶', due: null }], [act('Lunch', 'Ann', 0), act('把 deck 傳給對方', 'Me', 1)]), [0, 1]);
eq('no table → the structured list', shown({ actionDone: { 'tell the team#0': true } }, { ...base, markdown: undefined }).map((a) => a.done), [false, false, false, true, false, false, false]);

// ── the user's own versions, and copies older builds left ──
const swap = (s) => s.split('Akme').join('Acme');
eq('a stored copy is not an edit', [A.ownList(base, { summary: [...base.summary] }, 'summary'), A.ownActionList(base, { actions: structured })], [null, null]);
const frozen = { resolvedTermIds: ['t-0'], summary: base.summary.map(swap), decisions: base.decisions.map(swap), actions: structured.map((a, i) => ({ ...a, done: i === 2 })) };
eq('nor is a copy with a term fixed; the fix goes on to the full text', [A.ownList(base, frozen, 'summary'), A.ownList(base, frozen, 'decisions'), A.noteFixes(base, frozen)], [null, null, [{ heard: 'Akme', correct: 'Acme' }]]);
eq('…its ticks are kept, and a new one goes where 0.8.76 looks', [shown(frozen)[2].done, A.toggleShown(frozen, shown(frozen)[6]).actions.map((a) => a.done)], [true, [false, false, true, false, false, false, true]]);
// The other ways 0.8.76 fixed a word left no suggestion to go by; the glossary was taught it.
const plainBase = { ...base, terms: [] }, viaGlossary = { ...plainBase, glossaryFixes: [{ heard: 'Akme', correct: 'Acme' }, { heard: 'demo', correct: 'DEMO' }] };
const copies = (extra = {}) => ({ summary: frozen.summary, decisions: frozen.decisions, actions: frozen.actions, ...extra });
const judged = (b, o) => [A.ownList(b, o, 'summary'), A.ownList(b, o, 'decisions'), A.ownActionList(b, o)].map((x) => (x ? 'edit' : 'copy'));
const three = (x) => [x, x, x];
eq('a word fixed from selected text: a copy, by the glossary', [judged(viaGlossary, copies()), A.noteFixes(viaGlossary, copies())], [three('copy'), [{ heard: 'Akme', correct: 'Acme' }]]);
eq('…the full rows show, with Due and ticks', shown(copies(), viaGlossary).filter((a) => a.done || a.due).map((a) => [a.id, a.due ?? null, a.done]), [['r-0', '1/8', false], ['r-2', '今天', true], ['r-3', 'Q1', false], ['r-5', 'today', false]]);
eq('a flagged word with no suggestion', judged({ ...viaGlossary, terms: [{ id: 't-0', heard: 'Akme', suggestion: null, type: 'org' }] }, copies({ resolvedTermIds: ['t-0'] })), three('copy'));
const typed = { ...viaGlossary, terms: [{ id: 't-0', heard: 'Akme', suggestion: 'Akamai', type: 'org' }] };
eq('a correction typed instead of the suggested one: that one is made', [judged(typed, copies({ resolvedTermIds: ['t-0'] })), A.noteFixes(typed, copies({ resolvedTermIds: ['t-0'] }))], [three('copy'), [{ heard: 'Akme', correct: 'Acme' }]]);
const twice = { ...plainBase, summary: ['ask lin.w', 'b'], glossaryFixes: [{ heard: 'lin', correct: 'lin.w' }] };
eq('a fix 0.8.76 made a second time inside the corrected word is still a copy, and shows right', [A.ownList(twice, { summary: ['ask lin.w.w', 'b'] }, 'summary'), M.applyTextFixes('ask lin.w, lin', A.noteFixes(twice, { summary: ['ask lin.w.w', 'b'] }))], [null, 'ask lin.w, lin.w']);
eq('nothing knows the word, or something else changed too → an edit', [judged(plainBase, copies())[0], judged(viaGlossary, copies({ summary: [frozen.summary[0] + ' (mine)', 'b'] }))[0]], ['edit', 'edit']);
eq('a glossary word the copy does not show fixed is not fixed in the text', A.noteFixes(viaGlossary, { summary: [...base.summary], decisions: [...base.decisions] }), []);
eq('…and none of it without a stored copy', A.noteFixes(viaGlossary, {}), []);
eq('a real edit is one', A.ownList(base, { summary: ['mine'] }, 'summary'), ['mine']);
eq('…also of the actions, shown as the user left them', shown({ actions: [act('mine', 'Me', 0, true)] }), [act('mine', 'Me', 0, true)]);
// An edit that happens to equal the short list, or undoes a fix, is still the user's.
eq('an edit equal to the summary\'s own list is kept', [A.ownList(base, { decisions: base.decisions, decisionsOwn: true }, 'decisions'), A.ownActionList(base, { actions: structured, actionsOwn: true })?.length], [base.decisions, 7]);
eq('…a word put back after a fix too', shown({ actions: [act('ask Akme', 'Me', 0)], actionsOwn: true, textFixes: [{ heard: 'Akme', correct: 'Acme' }] })[0].text, 'ask Akme');
eq('…and a section emptied on purpose', [A.ownList(base, { summary: [], summaryOwn: true }, 'summary'), A.ownList(base, { summary: [] }, 'summary')], [[], null]);
const [E, C] = await Promise.all([loadShared('src/shared/mergeEdits.ts'), loadShared('src/shared/continuousRecording.ts')]);
const emptied = { summary: [], summaryOwn: true, decisions: [], decisionsOwn: true, actions: [], actionsOwn: true };
eq('a merge is given the emptied lists as empty, and counts them as edits', [E.effectiveLists(base, emptied), C.overlayHasEdits(emptied)], [{ summary: [], decisions: [], actions: [] }, ['summary', 'decisions', 'actions']]);
eq('…an unmarked empty list is still no edit', [E.effectiveLists(base, { summary: [] }).summary, C.overlayHasEdits({ summary: [] })], [base.summary, []]);
eq('…and it reads the fixed words, with the Due dates', [E.effectiveLists(base, { textFixes: [{ heard: 'Akme', correct: 'Acme' }] }).decisions, E.effectiveLists(base, { actions: [{ ...act('x', 'Me', 0), due: '1/8' }], actionsOwn: true }).actions[0].text], [['Acme first', 'd2'], 'x (due 1/8)']);
// Before a re-summary the copies go, what they carried stays.
const dropped = A.dropCopies(base, frozen);
eq('a copy leaves its fixes and ticks behind', [Object.keys(dropped).sort(), dropped.textFixes, dropped.actionDone], [['actionDone', 'resolvedTermIds', 'textFixes'], [{ heard: 'Akme', correct: 'Acme' }], { 'send the summary today#0': true }]);
eq('…an untick in the copy too', A.dropCopies(base, { ...frozen, actionDone: { 'fix two tickets#0': true } }).actionDone, { 'fix two tickets#0': false, 'send the summary today#0': true });
const nextBase = { ...base, summary: ['new'], decisions: ['new d'], terms: [], actions: [act('Send the summary today', 'Me', 0), act('New one', 'Me', 1)], markdown: undefined };
eq('…so the next summary shows, the tick still on its item', [A.ownList(nextBase, dropped, 'summary'), shown(dropped, nextBase).map((a) => a.done)], [null, [true, false]]);
eq('a real edit is not dropped', A.dropCopies(base, { summary: ['mine'], decisions: base.decisions, decisionsOwn: true }), { summary: ['mine'], decisions: base.decisions, decisionsOwn: true });
eq('a fixed name is fixed in the Owner too', shown({ textFixes: [{ heard: 'Ann', correct: 'Anne' }] }).filter((a) => a.owner === 'Anne').length, 1);
for (const [name, md, n] of [['nested list', '- a\n  - b\n    - c\n- d **e**', 2], ['paragraph', 'One.\n\nTwo.', 1], ['one bullet', '- only', 1], ['numbered', '1. a\n2. b', 1], ['empty', ' ', 0], ['table', '| a |\n|---|\n| b |', 1]]) {
  const l = M.sectionToList(md);
  eq(`editing a section round-trips: ${name}`, [l.length, M.listToSection(l)], [n, md.trim()]);
}

// ── word fixes ──
const fx = [{ heard: 'Lin', correct: 'Linda' }];
eq('a fix is made once, whole words only, never in an address', M.applyTextFixes('Lin, Linda, Link, 找Lin談 [Lin](https://x.io/Lin)', fx), 'Linda, Linda, Link, 找Linda談 [Linda](https://x.io/Lin)');
eq('…and twice is the same as once', M.applyTextFixes(M.applyTextFixes('Lin 和 New Lin', [{ heard: 'Lin', correct: 'New Lin' }]), [{ heard: 'Lin', correct: 'New Lin' }]), 'New Lin 和 New Lin');
eq('a later fix of the same word wins', M.addTextFixes(fx, [{ heard: 'Lin', correct: 'Lina' }, { heard: 'x', correct: 'x' }]), [{ heard: 'Lin', correct: 'Lina' }]);

// ── two versions, one meeting-notes.json ──
const OLD = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-0876-'));
for (const f of ['src/shared/notesOverlayMerge.ts', 'src/main/settings.ts']) {
  fs.mkdirSync(path.join(OLD, path.dirname(f)), { recursive: true });
  fs.writeFileSync(path.join(OLD, f), execFileSync('git', ['show', `5e8f253:${f}`], { cwd: ROOT }));
}
const load = async (entry, extra = {}) => import('data:text/javascript;base64,' + Buffer.from((await esbuild.build({ entryPoints: [entry], bundle: true, format: 'esm', platform: 'node', write: false, alias: { '@shared': path.join(ROOT, 'src/shared') }, ...extra })).outputFiles[0].text).toString('base64'));
const oldV = await load(path.join(OLD, 'src/shared/notesOverlayMerge.ts'));
const file = (note) => ({ version: 1, notes: { ev: note }, updatedAt: 1 });
const content = ({ clocks, updatedAt, ...c }) => c;
const legacy = file({ title: 'Weekly', summary: ['old edit'], updatedAt: 5 });          // 0.8.76 data, no clocks
const newEdit = V.applyNoteOverlayOps(legacy, 'ev', [{ field: 'textFixes', value: fx }], 1000);
const oldEdit = oldV.applyNoteOverlayOps(legacy, 'ev', [{ field: 'decisions', value: ['from the old Mac'] }], 2000);
const want = { title: 'Weekly', summary: ['old edit'], decisions: ['from the old Mac'], textFixes: fx };
const sorted = (o) => Object.fromEntries(Object.entries(content(o)).sort(([a], [b]) => (a < b ? -1 : 1)));
for (const [who, mod] of [['0.8.76', oldV], ['this build', V]]) for (const [order, a, b] of [['new+old', newEdit, oldEdit], ['old+new', oldEdit, newEdit]]) {
  eq(`${who} merges ${order}: both edits stay`, sorted(mod.mergeNotesOverlay(a, b).notes.ev), sorted(want));
}
const through = oldV.applyNoteOverlayOps(JSON.parse(JSON.stringify(newEdit)), 'ev', oldV.diffNoteOverlay(newEdit.notes.ev, { ...newEdit.notes.ev, status: 'corrected' }), 3000);
eq('an edit on 0.8.76 carries the new field through its write', content(through.notes.ev).textFixes, fx);
const newer = V.applyNoteOverlayOps(newEdit, 'ev', [{ field: 'textFixes', value: [{ heard: 'Lin', correct: 'Lina' }] }], 4000);
eq('…and its older copy cannot bring an older fix back', oldV.mergeNotesOverlay(newer, through).notes.ev.textFixes, [{ heard: 'Lin', correct: 'Lina' }]);
const flagged = V.applyNoteOverlayOps(legacy, 'ev', [{ field: 'summary', value: ['mine'] }, { field: 'summaryOwn', value: true }], 1500);
eq('the mark of an edit goes through 0.8.76 as well', [oldV.mergeNotesOverlay(flagged, oldEdit), oldV.mergeNotesOverlay(oldEdit, flagged)].map((f) => [f.notes.ev.summary, f.notes.ev.summaryOwn, f.notes.ev.decisions]), Array(2).fill([['mine'], true, ['from the old Mac']]));
eq('this build reads a note without the new field', [A.noteFixes(base, legacy.notes.ev), A.ownList(base, legacy.notes.ev, 'summary')], [[], ['old edit']]);
eq('an actions list written here (with Due) reads on 0.8.76: text, owner and tick are where it looks', A.asOwnList(shown(ov)).map((a) => [typeof a.id, typeof a.text, a.done, 'doneKey' in a])[2], ['string', 'string', true, false]);

// settings.json: the old build's writes keep the names.
const stub = { name: 'stub', setup(b) {
  b.onResolve({ filter: /^\.\/(cloudStore|device)$/ }, (a) => ({ path: a.path, namespace: 'stub' }));
  b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'const d = (globalThis.__disk ??= {}); export const readJsonStrict = (n) => n in d ? { status: "ok", data: JSON.parse(d[n]) } : { status: "missing", data: null }; export const writeJson = (n, v) => { d[n] = JSON.stringify(v); }; export const adoptLegacyCloudPref = () => {};', loader: 'js' }));
} };
const [oldSet, newSet] = await Promise.all([load(path.join(OLD, 'src/main/settings.ts'), { plugins: [stub] }), load(path.join(ROOT, 'src/main/settings.ts'), { plugins: [stub] })]);
eq('no names to begin with', newSet.getUiSettings().myAliases, undefined);
newSet.setUiSettings({ myAliases: [' 小羅 ', '', '小羅', 'Rob'] });
oldSet.setUiSettings({ theme: 'dark' });
eq('names are trimmed, deduplicated, and survive a write by 0.8.76', [newSet.getUiSettings().myAliases, newSet.getUiSettings().theme], [['小羅', 'Rob'], 'dark']);
newSet.setUiSettings({ units: 'C' });
eq('a save that says nothing of them leaves them', newSet.getUiSettings().myAliases, ['小羅', 'Rob']);
newSet.setUiSettings({ myAliases: [] });
eq('…and they can be cleared', newSet.getUiSettings().myAliases, []);
fs.rmSync(OLD, { recursive: true, force: true });
T.done();
