// What a hand edit in Notes does to a note's split (@shared/splitLines). Its
// way of being wrong: one action changed, and others fall out of their intent
// or take each other's place.
//   npm run test:intent-split
import * as path from 'node:path';
import * as esbuild from 'esbuild';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const built = await esbuild.build({
  stdin: { contents: ['splitLines', 'intentSegments', 'noteActions', 'noteMarkdown'].map((f) => `export * from ${JSON.stringify(path.join(ROOT, `src/shared/${f}.ts`))};`).join('\n'), resolveDir: ROOT, loader: 'ts' },
  bundle: true, format: 'esm', platform: 'node', write: false, alias: { '@shared': path.join(ROOT, 'src/shared') },
});
const M = await import('data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].text).toString('base64'));
let pass = 0, fail = 0;
const eq = (name, got, want) => { const ok = JSON.stringify(got) === JSON.stringify(want); if (ok) { pass++; console.log(`ok       ${name}`); } else { fail++; console.error(`FAIL     ${name}\n  got  ${JSON.stringify(got)}\n  want ${JSON.stringify(want)}`); } };
const freeze = (o) => { if (o && typeof o === 'object') { Object.values(o).forEach(freeze); Object.freeze(o); } return o; };

// ── a standup's note: nine actions, five with a date, split into eight parts ──
// [owner, text in the table, Due, text in the structured list]
const ACTS = [
  ['Ann', 'Ask Dana which paint to buy', 'after lunch', 'Ask Dana which paint to buy (after lunch)'],
  ['Robin', 'Hand the key list to Carl', null, 'Hand the key list to Carl'],
  ['Bob', 'Have Carl change every lock, and plan the notice', '1/6', 'Have Carl change every lock, and plan the notice (1/6)'],
  ['Bob', 'Join the locks channel', null, 'Join the locks channel'],
  ['[SPK8]', 'Test the lamp in the hall, then hang it in room 1', '1/6 or 1/7', 'Test the lamp in the hall, then hang it in room 1 (1/6 or 1/7)'],
  ['Eve?', 'Look at the lamp', 'today', 'Look at the lamp (today)'],
  ['[SPK2]', 'Prepare the roof samples, close the item after the meeting', 'today', 'Today prepare the roof samples, close the item after the meeting'],
  ['[SPK6]', 'Check that the photos arrived in the archive', null, 'Check that the photos arrived in the archive'],
  ['[SPK6]', 'Close the finished door items', null, 'Close the finished door items'],
];
const table = (rows) => `| Owner | What | Due |\n|---|---|---|\n${rows.map(([o, t, d]) => `| ${o} | ${t} | ${d ?? '—'} |`).join('\n')}\n`;
const acts = (rows) => rows.map(([owner, , , text], i) => ({ id: `a-${i}`, text, owner, done: false }));
const base = freeze({
  summary: ['Paint: which one is open', 'Locks: a key is missing', 'Lamp: hang one first'],
  decisions: ['Paint stays with Ann', 'Change every lock (Bob agrees)', 'Hang one lamp first, then the rest', 'Tell people when a comment is left'],
  actions: acts(ACTS),
  openQuestions: ['Green or blue?', 'Two coats?', 'Lamp before the holiday?', 'Who had the key?', 'Tell the landlord?', 'Is the plan of the garden ready?'],
  followups: ['Ask Ann about the paint', 'Give Carl the background'],
  terms: [], markdown: `## TL;DR\nPaint, locks and a lamp.\n\n## Decisions\n- **Paint stays with Ann**: no one else picks it up.\n- **Change every lock (Bob agrees)**: with a notice first.\n- **Hang one lamp first**: then the rest.\n- **Tell people when a comment is left**: so none is missed.\n\n## Action items\n${table(ACTS)}`,
});
const LINES = M.noteLines(base);
const label = new Map();
{ const n = {}; for (const l of LINES) label.set(l.key, l.kind + (n[l.kind] = (n[l.kind] ?? 0) + 1)); }
const keyOf = new Map([...label].map(([k, v]) => [v, k]));
const PARTS = [
  ['Paint', 'ops', 's1 d1 a1 q1 q2 f1'], ['Locks', 'ops', 's2 d2 a2 a3 a4 q4 q5 f2'], ['Lamp', 'exec', 's3 d3 a5 a6 q3'], ['Garden', 'ai', 'q6'],
  ['Doors', 'ops', 'a9'], ['Roof', 'ops', 'a7'], ['Photos', null, 'a8'], ['Comments', null, 'd4'],
];
const textOf = new Map(LINES.map((l) => [l.key, l.text]));
const split = freeze({ record: { at: 1, lines: LINES.map((l) => l.key), segs: PARTS.map(([heading, to, ls]) => ({ heading, to, refs: ls.split(' ').map((x) => ({ line: keyOf.get(x), from: 0, to: textOf.get(keyOf.get(x)).length })) })) }, failed: null, corrections: [] });
const ctx = { intents: ['ops', 'exec', 'ai'].map((id) => ({ id, name: id, parent: null })) };
const tally = (lines) => { const v = M.splitView(split, ctx, lines); const n = { ops: 0, exec: 0, ai: 0, none: 0 }; for (const p of v.parts) n[p.to ?? 'none']++; return Object.values(n).join('/'); };
/** The lines of the split that are gone. */
const gone = (lines) => { const now = new Set(lines.map((l) => l.key)); return [...label].filter(([k]) => !now.has(k)).map(([, v]) => v).join(' '); };
const fresh = (lines) => lines.filter((l) => !label.has(l.key)).map((l) => M.pieceNow(l, l.text, true));

const list = (ov = {}, b = base) => M.asOwnList(M.shownActions(b, ov));
const own = (f, ov = {}, b = base) => freeze({ ...ov, actions: f(list(ov, b)), actionsOwn: true });
const set = (i, patch) => (l) => l.map((a, j) => (j === i ? { ...a, ...patch } : a));
const read = (ov, b = base) => M.splitLines(b, ov);

eq('as split: 4 under one intent, 2 not sorted', [tally(read(undefined)), gone(read({}))], ['4/1/1/2', '']);
const owner = own(set(1, { owner: 'Bob' }));
// How it was read up to 0.8.92: the list as it is stored.
const before = M.noteLines({ ...base, actions: owner.actions });
eq('the case this is for: as stored, one new owner costs a part and five lines', [tally(before), gone(before)], ['3/1/1/7', 'a1 a3 a5 a6 a7']);
eq('another owner: every line stays, the note counts as unchanged', [tally(read(owner)), gone(read(owner)), M.splitIsStale(split.record, read(owner)), read(owner).find((l) => label.get(l.key) === 'a2').owner], ['4/1/1/2', '', false, 'Bob']);

for (const [i, what] of [[0, 'with a date'], [3, 'without one']]) {
  const n = `a${i + 1}`, t = ACTS[i][1];
  const line = (ov) => read(ov).find((l) => label.get(l.key) === n);
  eq(`an action ${what}: another owner`, [gone(read(own(set(i, { owner: 'Zoe' })))), line(own(set(i, { owner: 'Zoe' }))).owner], ['', 'Zoe']);
  eq(`an action ${what}: another date stays, and shows it`, [gone(read(own(set(i, { due: '2/2' })))), ((l) => M.pieceNow(l, l.text, true))(line(own(set(i, { due: '2/2' })))), tally(read(own(set(i, { due: '2/2' }))))], ['', i ? `${t} (due 2/2)` : `${t} (2/2)`, '4/1/1/2']);
  eq(`an action ${what}: other words, that line alone is new`, [gone(read(own(set(i, { text: 'Something else' })))), fresh(read(own(set(i, { text: 'Something else' })))).length], [n, 1]);
  eq(`an action ${what}: removed, the others stay`, [gone(read(own((l) => l.filter((_, j) => j !== i)))), fresh(read(own((l) => l.filter((_, j) => j !== i))))], [n, []]);
  const tick = M.toggleShown({}, M.shownActions(base, {})[i]), tickOwn = M.toggleShown(owner, M.shownActions(base, owner)[i]);
  eq(`an action ${what}: ticked, on the note's list and on an edited one`, [M.shownActions(base, tick)[i].done, gone(read(tick)), M.shownActions(base, tickOwn)[i].done, gone(read(tickOwn))], [true, '', true, '']);
}
eq('a date taken away no longer shows', read(own(set(0, { due: undefined }))).filter((l) => label.get(l.key) === 'a1').map((l) => M.pieceNow(l, l.text, true)), ['Ask Dana which paint to buy']);
eq('an untouched line shows the note\'s own words', read(owner).filter((l) => l.date), []);
{
  // A line cut in two, under two intents; its date changed since.
  const l = { key: 'k', kind: 'a', text: 'Book the hall and send the list (Monday)', owner: null };
  const say = (now, was = 'Monday') => [M.pieceNow({ ...l, date: { was, now } }, 'Book the hall', false), M.pieceNow({ ...l, date: { was, now } }, 'send the list (Monday)', true)];
  eq('a line in pieces: the piece with the date shows the new one', [say('Friday'), say('')], [['Book the hall', 'send the list (Friday)'], ['Book the hall', 'send the list']]);
  const early = { ...l, text: 'Call Ann (Monday) and send the list', date: { was: 'Monday', now: 'Friday' } };
  eq('…and only that piece', [M.pieceNow(early, 'Call Ann (Monday)', false), M.pieceNow(early, 'send the list', true)], ['Call Ann (Friday)', 'send the list']);
  const now = (text, was, to) => M.pieceNow({ ...l, text, date: { was, now: to } }, text, true);
  eq('…the sentence itself is never touched', [now('Call May about launch', 'May', 'June'), now('Call May about launch (May)', 'May', 'June'), now('Today call May', 'today', ''), now('寄出清單（週一）', '週一', '週五'), now('Pay $5 (due 1/8?)', '1/8?', '$& 2/2')],
    ['Call May about launch (due June)', 'Call May about launch (June)', 'Today call May', '寄出清單（週五）', 'Pay $5 (due $& 2/2)']);
  eq('…a date that was not in it goes to the last piece', M.pieceNow({ ...l, date: { was: '', now: 'Friday' } }, 'send the list', true), 'send the list (due Friday)');
}
eq('one added: new, alone', (([l]) => [gone(l), fresh(l)])([read(own((l) => [...l, { id: 'a99', text: 'New action…', owner: 'Me', done: false }]))]), ['', ['New action…']]);
eq('all at once', (([l]) => [gone(l), fresh(l)])([read(own((l) => [...set(4, { text: 'Test it outside' })(set(5, { due: 'Friday' })(set(0, { owner: 'Zoe' })(l))).filter((_, j) => j !== 7), { id: 'a99', text: 'Extra', owner: null, done: false }]))]), ['a5 a8', ['Test it outside (due 1/6 or 1/7)', 'Extra']]);
eq('the list in another order', gone(read(own((l) => [...l].reverse()))), '');
eq('every action removed', gone(read(own(() => []))), 'a1 a2 a3 a4 a5 a6 a7 a8 a9');

// ── nearly the same sentence ──
{
  const R = [
    ['Ann', 'Hang the lamp in room 1', 'today', 'Hang the lamp in room 1 (today)'], ['Ann', 'Hang the lamp in room 2', 'today', 'Hang the lamp in room 2 (today)'], ['Ann', 'Hang the lamp in room 2', 'Friday', 'Hang the lamp in room 2 (Friday)'],
    ['Ann', 'Call Dana', null, 'Call Dana'], ['Bob', 'Call Dana', null, 'Call Dana'], ['Bob', 'Hang the lamp in room 1', null, 'Hang the lamp in room 1'],
  ];
  const b = freeze({ ...base, summary: [], decisions: [], openQuestions: [], followups: [], actions: acts(R), markdown: `## Action items\n${table(R)}` });
  const K = M.noteLines(b).map((l) => l.key);
  const at = (f) => read(own(f, {}, b), b).map((l) => K.indexOf(l.key));
  eq('look-alikes: six lines, each found again', [new Set(K).size, at((l) => l)], [6, [0, 1, 2, 3, 4, 5]]);
  eq('…one removed: no other takes its line', [0, 1, 2, 3, 4, 5].map((i) => at((l) => l.filter((_, j) => j !== i)).join('')), ['12345', '02345', '01345', '01245', '01235', '01234']);
  eq('…another owner or date: still its own line', [0, 1, 2, 3, 4, 5].map((i) => at(set(i, { owner: 'Zoe', due: '9/9' })).join('')), Array(6).fill('012345'));
  eq('…reversed', at((l) => [...l].reverse()), [5, 4, 3, 2, 1, 0]);
  eq('…reworded: only that one is new', [0, 1, 2, 3, 4, 5].map((i) => at(set(i, { text: 'Hang the lamp in room 3' })).indexOf(-1)), [0, 1, 2, 3, 4, 5]);
  const twice = read(own((l) => [...l, { id: 'x', text: 'New', owner: null, done: false }, { id: 'y', text: 'New', owner: null, done: false }], {}, b), b).map((l) => l.key);
  eq('…a copy of a line is a line of its own', at((l) => [...l, { ...l[3], id: 'x' }]), [0, 1, 2, 3, 4, 5, -1]);
  const noId = (f) => at((l) => f(l.map(({ id: _id, ...a }) => ({ ...a, id: 'z' }))));
  eq('…without the row to go by, the owner tells, or the date', [noId((l) => [l[4]]), noId((l) => [{ ...l[2], owner: 'Zoe' }])], [[4], [2]]);
  const S = [['Ann', 'Water it', null, 'Water it'], ['Ann', 'Water it', null, 'Water it']], sb = freeze({ ...b, actions: acts(S), markdown: `## Action items\n${table(S)}` });
  eq('…the very same twice: the row tells', read(own((l) => l.slice(1), {}, sb), sb).map((l) => M.noteLines(sb).findIndex((x) => x.key === l.key)), [1]);
  eq('…two equal new ones are two lines', new Set(twice).size, 8);
}

// ── decisions, word fixes ──
{
  const full = ['**Paint stays with Ann**: no one else picks it up.', '**Change every lock (Bob agrees)**: with a notice first.', '**Hang one lamp first**: then the rest.', '**Tell people when a comment is left**: so none is missed.'];
  eq('a decision changed in the full text: that line alone', gone(read({ decisions: full.map((t, i) => (i === 1 ? 'Change two locks' : t)), decisionsOwn: true })), 'd2');
  eq('…removed', gone(read({ decisions: full.slice(1), decisionsOwn: true })), 'd1');
  eq('…in a note shown from its lists', gone(read({ decisions: base.decisions.map((t, i) => (i === 1 ? 'Change two locks' : t)), decisionsOwn: true }, { ...base, markdown: undefined })), 'd2');
  eq('…one bullet became two, two became one', [
    read({ decisions: ['Paint it: no one else does.', 'More'], decisionsOwn: true }, { ...base, decisions: ['Paint it'], markdown: '## Decisions\n- Paint it: no one else does.\n' }).filter((l) => l.kind === 'd').map((l) => l.text),
    gone(read({ decisions: [`- ${full[0]}`], decisionsOwn: true })),
  ], [['Paint it', 'More'], 'd2 d3 d4']);
  // Two lists in another order, and reasons that say much more than the point: better a new line than another's.
  const far = { ...base, decisions: ['Change every lock', 'Ann picks the paint'], markdown: '## Decisions\n- **Colour of the walls**: she knows the shop and has the time, so nobody else needs to look at it before spring.\n- **Doors**: one of the keys is missing since autumn and the landlord has agreed to pay for all of it.\n' };
  const fw = M.sectionToList(far.markdown.split('\n').slice(1).join('\n'));
  eq('…a decision never takes another one’s line', read({ decisions: ['Reworded', fw[1]], decisionsOwn: true }, far).filter((l) => l.kind === 'd').map((l) => l.text), ['Reworded', fw[1]]);
  eq('an edited summary: its own lines are new, no other is lost', gone(read({ summary: ['Something else'], summaryOwn: true })), 's1 s2 s3');
  const fixes = { textFixes: [{ heard: 'Dana', correct: 'Dana Q' }, { heard: 'Bob', correct: 'Rob' }] };
  const l = read(own(set(1, { owner: 'Zoe' }), fixes));
  eq('after a word fix the lines are still the note\'s', [list(fixes)[0].text, gone(l)], ['Ask Dana Q which paint to buy', '']);
}

// ── notes edited by older versions ──
{
  const noMd = freeze({ ...base, markdown: undefined });
  const old = (f) => freeze({ actions: f(base.actions.map((a) => ({ ...a }))) });   // the structured list, no actionsOwn, no due
  eq('older: a frozen copy with a tick', gone(read(old(set(2, { done: true })))), '');
  eq('older: an owner changed there, with and without a full text', [gone(read(old(set(0, { owner: 'Zoe' })))), gone(read(old(set(0, { owner: 'Zoe' })), noMd))], ['', '']);
  eq('older: words changed there', gone(read(old(set(0, { text: 'Buy paint' })))), 'a1');
  eq('older: a line the user wrote keeps the name it had, so a split of it still counts', read(old(set(0, { text: 'Buy paint' }))).map((l) => l.key), M.noteLines({ ...base, actions: set(0, { text: 'Buy paint' })(base.actions) }).map((l) => l.key));
  eq('a note with no edits, or none of the lists', [read(undefined), read({ title: 'x' }, noMd)].map((l) => JSON.stringify(l) === JSON.stringify(LINES)), [true, true]);
}
// Everything above ran on frozen notes and edits: a write to either would have thrown.
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
