// Intents data layer + guess parsing — framework-free, like tests/notes-overlay.
//
//   npm run test:intents
//
// intents.json / event-intents.json ride the same two whole-file
// last-writer-wins channels as meeting-notes.json. Their way of being wrong
// is silent: a rename, a filing or an archive made on one Mac quietly
// reverted by the other Mac's older copy, a tree nested deeper than the UI
// can show, or a recurring meeting filed in one place and not the others.
// @shared/intents is pure, so esbuild only supplies the `@shared/*` alias.
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const built = await esbuild.build({
  entryPoints: [path.join(ROOT, 'src/shared/intents.ts')],
  bundle: true, format: 'esm', platform: 'node', write: false,
  alias: { '@shared': path.join(ROOT, 'src/shared') },
});
const I = await import(
  'data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].text).toString('base64')
);

const empty = () => ({ intents: I.emptyLww(), assign: I.emptyLww() });
const run = (state, cmd, at) => {
  const r = I.applyIntentCommand(state, cmd, at);
  if (!r.ok) throw new Error(`${cmd.type}: ${r.error}`);
  return r.state;
};
const tryRun = (state, cmd, at) => I.applyIntentCommand(state, cmd, at);
const names = (s) => I.intentsFromFile(s.intents).map((i) => `${i.name}<${i.parent ?? '-'}>${i.archived ? '[A]' : ''}`).sort();

// A small tree used by several cases: work › studio › agents ; personal.
let tree = empty();
tree = run(tree, { type: 'create', id: 'work', name: 'Work', parent: null }, 1000);
tree = run(tree, { type: 'create', id: 'studio', name: 'AI-first studio', parent: 'work' }, 1100);
tree = run(tree, { type: 'create', id: 'agents', name: 'Agent pipeline', parent: 'studio' }, 1200);
tree = run(tree, { type: 'create', id: 'personal', name: 'Personal', parent: null }, 1300);

const CASES = [
  // ── tree ops ──
  ['create builds a tree with paths and depths',
    () => [I.intentPath(I.intentsFromFile(tree.intents), 'agents'),
      I.intentDepth(I.intentsFromFile(tree.intents), 'agents'),
      I.firstIntentAt(I.intentsFromFile(tree.intents))],
    ['Work › AI-first studio › Agent pipeline', 3, 1000]],
  ['no depth limit any more: a 4th level is accepted',
    () => I.intentDepth(I.intentsFromFile(run(tree, { type: 'create', id: 'deep', name: 'Deep', parent: 'agents' }, 2000).intents), 'deep'),
    4],
  ['empty name and duplicate id are refused',
    () => [tryRun(tree, { type: 'create', id: 'x', name: '   ', parent: null }, 2000).ok,
      tryRun(tree, { type: 'create', id: 'work', name: 'Again', parent: null }, 2000).ok],
    [false, false]],
  ['rename changes only the name',
    () => names(run(tree, { type: 'rename', id: 'personal', name: '  Life  ' }, 2000)),
    ['AI-first studio<work>', 'Agent pipeline<studio>', 'Life<->', 'Work<->']],
  ['move re-parents a subtree when depth allows',
    () => names(run(tree, { type: 'move', id: 'studio', parent: 'personal' }, 2000)),
    ['AI-first studio<personal>', 'Agent pipeline<studio>', 'Personal<->', 'Work<->']],
  ['no depth limit any more: a move making 4 levels is accepted',
    () => {
      const t = run(tree, { type: 'create', id: 'p2', name: 'Craft', parent: 'personal' }, 2000);
      return I.intentDepth(I.intentsFromFile(run(t, { type: 'move', id: 'studio', parent: 'p2' }, 2100).intents), 'agents');
    },
    4],
  ['move under its own descendant is refused',
    () => tryRun(tree, { type: 'move', id: 'work', parent: 'agents' }, 2000).ok,
    false],
  ['archive hides the subtree from active intents (and from new children)',
    () => {
      const t = run(tree, { type: 'archive', id: 'studio', archived: true }, 2000);
      const all = I.intentsFromFile(t.intents);
      return [I.activeIntents(all).map((i) => i.id).sort(),
        tryRun(t, { type: 'create', id: 'n', name: 'New', parent: 'studio' }, 2100).ok];
    },
    [['personal', 'work'], false]],
  ['unarchive brings it back',
    () => {
      let t = run(tree, { type: 'archive', id: 'studio', archived: true }, 2000);
      t = run(t, { type: 'archive', id: 'studio', archived: false }, 2100);
      return I.activeIntents(I.intentsFromFile(t.intents)).length;
    },
    4],
  ['colour: children inherit the parent colour; bad colours refused',
    () => {
      const all = I.intentsFromFile(tree.intents);
      const c = (id) => all.find((i) => i.id === id).color;
      return [c('agents') === c('work'), tryRun(tree, { type: 'color', id: 'work', color: 'red' }, 2000).ok];
    },
    [true, false]],

  // ── assignment + series rule ──
  ['assign files one event; unknown ids refused',
    () => {
      const t = run(tree, { type: 'assign', eventId: 'e1', ids: ['agents', 'work'] }, 3000);
      return [I.resolveAssignment(t.assign, 'e1'),
        tryRun(tree, { type: 'assign', eventId: 'e1', ids: ['ghost'] }, 3000).ok];
    },
    [{ state: 'filed', ids: ['agents', 'work'], via: 'event' }, false]],
  ['N marks an event as none; clear returns it to unfiled',
    () => {
      let t = run(tree, { type: 'none', eventId: 'e1' }, 3000);
      const a = I.resolveAssignment(t.assign, 'e1');
      t = run(t, { type: 'clear', eventId: 'e1' }, 3100);
      return [a, I.resolveAssignment(t.assign, 'e1')];
    },
    [{ state: 'none' }, { state: 'unfiled' }]],
  ['confirming one instance files the rest of the series (solid)',
    () => {
      const t = run(tree, { type: 'assign', eventId: 'r_1', seriesId: 'R', ids: ['studio'] }, 3000);
      return I.resolveAssignment(t.assign, 'r_2', 'R');
    },
    { state: 'filed', ids: ['studio'], via: 'series' }],
  ['item 2: series is A; changing one instance to B keeps the rule A and the other instances A',
    () => {
      let t = run(tree, { type: 'assign', eventId: 'r_1', seriesId: 'R', ids: ['studio'] }, 3000);
      t = run(t, { type: 'assign', eventId: 'r_2', seriesId: 'R', ids: ['personal'] }, 3100);
      return [I.seriesRule(t.assign, 'R'), I.resolveAssignment(t.assign, 'r_1', 'R').ids,
        I.resolveAssignment(t.assign, 'r_2', 'R').ids, I.resolveAssignment(t.assign, 'r_9', 'R')];
    },
    [['studio'], ['studio'], ['personal'], { state: 'filed', ids: ['studio'], via: 'series' }]],
  ['item 2: the first confirmation on a rule-less series still writes the series rule',
    () => {
      const t = run(tree, { type: 'assign', eventId: 'r_5', seriesId: 'NEW', ids: ['work'] }, 3000);
      return [I.seriesRule(tree.assign, 'NEW'), I.seriesRule(t.assign, 'NEW'), I.resolveAssignment(t.assign, 'r_6', 'NEW').via];
    },
    [null, ['work'], 'series']],
  ['item 2: an empty assignment on a rule-less series writes no rule',
    () => I.seriesRule(run(tree, { type: 'assign', eventId: 'r_5', seriesId: 'NEW', ids: [] }, 3000).assign, 'NEW'),
    null],
  ['a per-instance override wins over the series rule (incl. none and un-filed)',
    () => {
      let t = run(tree, { type: 'assign', eventId: 'r_1', seriesId: 'R', ids: ['studio'] }, 3000);
      t = run(t, { type: 'assign', eventId: 'r_2', seriesId: null, ids: ['personal'] }, 3100);
      t = run(t, { type: 'none', eventId: 'r_3' }, 3200);
      t = run(t, { type: 'assign', eventId: 'r_4', ids: [] }, 3300);
      return ['r_2', 'r_3', 'r_4', 'r_5'].map((id) => I.resolveAssignment(t.assign, id, 'R').state
        + (I.resolveAssignment(t.assign, id, 'R').ids ?? []).join(''));
    },
    ['filedpersonal', 'none', 'unfiled', 'filedstudio']],
  ['inbox starts when the first intent is created; backfill reaches further back (never forward)',
    () => {
      const a = I.inboxSince(tree.intents, tree.assign);
      let t = run(tree, { type: 'backfill', from: 500 }, 4000);
      const b = I.inboxSince(t.intents, t.assign);
      t = run(t, { type: 'backfill', from: 900 }, 4100);
      return [a, b, I.inboxSince(t.intents, t.assign), I.inboxSince(I.emptyLww(), I.emptyLww())];
    },
    [1000, 500, 500, null]],
  ['buildInbox: ended only, no all-day / declined / OOO / working location, since-gated, ordering',
    () => {
      const ev = (id, s, e, extra = {}) => ({ id, title: id, start: new Date(s).toISOString(), end: new Date(e).toISOString(), allDay: false, ...extra });
      const now = 100_000;
      const events = [
        ev('old', 100, 900),                      // ended before since
        ev('a', 2000, 3000), ev('b', 5000, 6000),
        ev('running', 90_000, 110_000),           // not ended
        ev('allday', 2000, 90_000, { allDay: true }),
        ev('declined', 2000, 3000, { rsvp: 'declined' }),
        ev('ooo', 2000, 3000, { eventType: 'outOfOffice' }),
        ev('wl', 2000, 3000, { eventType: 'workingLocation' }),
        ev('filed', 7000, 8000), ev('nope', 9000, 9500),
      ];
      let t = run(tree, { type: 'assign', eventId: 'filed', ids: ['work'] }, 50_000);
      t = run(t, { type: 'none', eventId: 'nope' }, 50_001);
      const r = I.buildInbox(events, t.assign, 1000, now);
      return [r.unfiled.map((x) => x.event.id), r.filed.map((x) => x.event.id)];
    },
    [['b', 'a'], ['nope', 'filed']]],
  ['item 7: unfiled instances of a rule-less series become one row (newest, ×N); a series with a rule is not grouped',
    () => {
      const ev = (id, end, sid) => ({ event: { id, recurringEventId: sid, title: id, start: '', end: '', allDay: false }, end });
      const rows = [ev('s3', 3, 'S'), ev('x', 2.5), ev('s2', 2, 'S'), ev('c2', 1.5, 'C'), ev('s1', 1, 'S'), ev('c1', 1, 'C')];
      const t = run(tree, { type: 'assign', eventId: 'c0', seriesId: 'C', ids: ['work'] }, 3000);
      return I.groupUnfiledSeries(rows, t.assign).map((r) => `${r.event.id}x${r.count}`);
    },
    ['s3x3', 'xx1', 'c2x1', 'c1x1']],
  ['live review 3: rowOptions renumbers after a pick (why the inbox freezes it while expanded)',
    () => {
      const live = () => true;
      const before = I.rowOptions([], ['a', 'b', 'c'], live);
      const after = I.rowOptions(['b'], ['a', 'b', 'c'], live);
      return [before, after];
    },
    [['a', 'b', 'c'], ['b', 'a', 'c']]],
  ['item 13: focusTime is not an inbox candidate (like OOO / working location)',
    () => I.isInboxCandidate({ id: 'f', title: 'Focus', start: '2026-01-01T09:00:00', end: '2026-01-01T10:00:00', allDay: false, eventType: 'focusTime' }, Date.parse('2026-02-01')),
    false],
  ['item 11: an intent name carrying a prompt placeholder is refused',
    () => [tryRun(tree, { type: 'create', id: 'p', name: 'x __TRANSCRIPT__ y', parent: null }, 2000).ok,
      tryRun(tree, { type: 'rename', id: 'work', name: '__INTENTS__' }, 2000).ok],
    [false, false]],
  ['red dot: unfiled and ended within 3h only',
    () => [I.isFreshUnfiled(0, { state: 'unfiled' }, I.INTENT_FRESH_MS - 1),
      I.isFreshUnfiled(0, { state: 'unfiled' }, I.INTENT_FRESH_MS + 1),
      I.isFreshUnfiled(0, { state: 'none' }, 10)],
    [true, false, false]],

  // ── per-entry clock merge ──
  ['concurrent rename (Mac A) and move (Mac B) both survive, either order',
    () => {
      const a = run(tree, { type: 'rename', id: 'studio', name: 'Studio' }, 5000);
      const b = run(tree, { type: 'move', id: 'studio', parent: 'personal' }, 5100);
      return [names({ intents: I.mergeLww(a.intents, b.intents) }), names({ intents: I.mergeLww(b.intents, a.intents) })];
    },
    [['Agent pipeline<studio>', 'Personal<->', 'Studio<personal>', 'Work<->'],
     ['Agent pipeline<studio>', 'Personal<->', 'Studio<personal>', 'Work<->']]],
  ['a stale peer copy cannot revert a newer filing or archive',
    () => {
      const stale = tree;
      let fresh = run(tree, { type: 'assign', eventId: 'e9', ids: ['agents'] }, 6000);
      fresh = run(fresh, { type: 'archive', id: 'personal', archived: true }, 6100);
      const intents = I.mergeLww(fresh.intents, stale.intents);
      const assign = I.mergeLww(stale.assign, fresh.assign);
      return [I.resolveAssignment(assign, 'e9').ids, I.intentsFromFile(intents).find((i) => i.id === 'personal').archived];
    },
    [['agents'], true]],
  ['an unassign (tombstone) beats the older filing a stale peer still holds',
    () => {
      const filed = run(tree, { type: 'assign', eventId: 'e9', ids: ['agents'] }, 6000);
      const cleared = run(filed, { type: 'clear', eventId: 'e9' }, 7000);
      return I.resolveAssignment(I.mergeLww(filed.assign, cleared.assign), 'e9');
    },
    { state: 'unfiled' }],
  ['the same event filed differently on two Macs: the later filing wins',
    () => {
      const a = run(tree, { type: 'assign', eventId: 'e9', ids: ['work'] }, 6000);
      const b = run(tree, { type: 'assign', eventId: 'e9', ids: ['personal'] }, 6500);
      return [I.resolveAssignment(I.mergeLww(a.assign, b.assign), 'e9').ids, I.resolveAssignment(I.mergeLww(b.assign, a.assign), 'e9').ids];
    },
    [['personal'], ['personal']]],
  ['a fresh edit lands after a peer clock running ahead',
    () => {
      const ahead = run(tree, { type: 'rename', id: 'work', name: 'Peer' }, 90_000);
      const mine = run(ahead, { type: 'rename', id: 'work', name: 'Mine' }, 7000);
      return I.intentsFromFile(I.mergeLww(ahead.intents, mine.intents)).find((i) => i.id === 'work').name;
    },
    'Mine'],
  ['merge is idempotent and garbage-tolerant',
    () => {
      const m = I.mergeLww(tree.intents, tree.intents);
      const g = I.mergeLww(tree.intents, { entries: { bad: 5, worse: { c: 'x' } }, updatedAt: 'no' });
      return [I.lwwSignature(m) === I.lwwSignature(tree.intents), I.lwwSignature(g) === I.lwwSignature(tree.intents)];
    },
    [true, true]],
  ['concurrent moves forming a cycle do not hide intents',
    () => {
      let t = empty();
      t = run(t, { type: 'create', id: 'a', name: 'A', parent: null }, 1);
      t = run(t, { type: 'create', id: 'b', name: 'B', parent: null }, 2);
      const x = run(t, { type: 'move', id: 'a', parent: 'b' }, 10);
      const y = run(t, { type: 'move', id: 'b', parent: 'a' }, 11);
      return I.intentsFromFile(I.mergeLww(x.intents, y.intents)).length;
    },
    2],

  // ── guess parsing (note.json "intents") ──
  ['valid guesses keep claude\'s order',
    () => I.parseNoteJsonIntents(JSON.stringify({ summary: [], intents: [{ id: 'studio' }, { id: 'work' }] }), new Set(['work', 'studio'])),
    ['studio', 'work']],
  ['more than 3 are truncated',
    () => I.parseIntentGuesses([{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }]),
    ['a', 'b', 'c']],
  ['unknown ids and duplicates are dropped',
    () => I.parseIntentGuesses([{ id: 'ghost' }, { id: 'work' }, { id: 'work' }, 'studio'], new Set(['work', 'studio'])),
    ['work', 'studio']],
  ['malformed JSON / absent / wrong shape give no guesses',
    () => [I.parseNoteJsonIntents('{not json'), I.parseNoteJsonIntents('{"summary":[]}'),
      I.parseNoteJsonIntents('{"intents":"work"}'), I.parseNoteJsonIntents('[1,2]'),
      I.parseIntentGuesses([null, 3, { id: 7 }, { id: '' }])],
    [[], [], [], [], []]],

  // ── local heuristics (no recording) ──
  ['heuristics: series first, then same title, attendees, then name words; max 3, live only',
    () => {
      let t = run(tree, { type: 'create', id: 'compass', name: 'Compass', parent: 'work' }, 1400);
      t = run(t, { type: 'archive', id: 'personal', archived: true }, 1500);
      const intents = I.intentsFromFile(t.intents);
      const history = [
        { title: 'Standup', recurringEventId: 'S', ids: ['studio'] },
        { title: 'Weekly sync', ids: ['agents'] },
        { title: 'Other', attendees: ['a@x', 'b@x'], ids: ['work', 'personal'] },
      ];
      return [
        I.heuristicGuesses({ title: 'Weekly sync', recurringEventId: 'S', attendees: ['a@x', 'b@x'] }, history, intents),
        I.heuristicGuesses({ title: 'Compass demo prep' }, history, intents),
        I.heuristicGuesses({ title: 'Lunch' }, history, intents),
      ];
    },
    [['studio', 'agents', 'work'], ['compass'], []]],
  ['combineGuesses: note first, then local, no archived',
    () => I.combineGuesses(['agents', 'ghost'], ['agents', 'work', 'personal', 'studio'], I.intentsFromFile(tree.intents)),
    ['agents', 'work', 'personal']],

  // ── prompt block ──
  ['prompt block lists active intents with path names, empty when none',
    () => {
      const b = I.buildIntentPromptBlock(I.intentsFromFile(tree.intents));
      return [b.includes('- agents — Work › AI-first studio › Agent pipeline'), b.includes('"intents": [{"id"'),
        I.buildIntentPromptBlock([])];
    },
    [true, true, '']],
];

const canon = (v) => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));

let pass = 0, fail = 0;
for (const [name, fn, want] of CASES) {
  let got;
  try { got = fn(); } catch (e) { got = `THREW ${e.message}`; }
  if (canon(got) === canon(want)) { pass++; console.log(`ok       ${name}`); }
  else { fail++; console.error(`FAIL     ${name}\n  want ${JSON.stringify(want)}\n  got  ${JSON.stringify(got)}`); }
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
