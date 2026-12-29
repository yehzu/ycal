// A note split by intent: the pure part (@shared/intentSegments) and the
// splitter (src/main/intentSplitter.ts) around a fake model. Its ways of being
// wrong: a correction undone by a new split or another Mac, a line that
// disappears, a part put where nobody asked, and a failure that looks like
// "nothing to split".
//   npm run test:intent-split
import * as path from 'node:path';
import * as esbuild from 'esbuild';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const built = await esbuild.build({
  stdin: { contents: ['src/shared/intentSegments.ts', 'src/shared/intents.ts', 'src/main/intentSplitter.ts', 'src/shared/noteActions.ts'].map((f) => `export * from ${JSON.stringify(path.join(ROOT, f))};`).join('\n'), resolveDir: ROOT, loader: 'ts' },
  bundle: true, format: 'esm', platform: 'node', write: false, alias: { '@shared': path.join(ROOT, 'src/shared') },
});
// No electron stub: these files may not import it.
const M = await import('data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].text).toString('base64'));
let pass = 0, fail = 0;
const check = (name, ok, detail) => { if (ok) { pass++; console.log(`ok       ${name}`); } else { fail++; console.error(`FAIL     ${name}${detail === undefined ? '' : `\n  ${JSON.stringify(detail)}`}`); } };

// ── the tree: Standup is a format; AI and Ops are goals, Old is archived ──
let st = { intents: M.emptyLww(), assign: M.emptyLww() };
let T = 1000;
const cmd = (c) => { const r = M.applyIntentCommand(st, c, ++T); if (!r.ok) throw new Error(r.error); st = r.state; };
for (const [id, name] of [['fmt', 'Standup'], ['ai', 'AI'], ['ops', 'Ops'], ['old', 'Old']]) cmd({ type: 'create', id, name, parent: null });
cmd({ type: 'archive', id: 'old', archived: true });
cmd({ type: 'format', id: 'fmt', format: true });
const intents = () => M.intentsFromFile(st.intents);
check('format: set on the intent, read back', intents().find((i) => i.id === 'fmt').format === true && !intents().find((i) => i.id === 'ai').format);
cmd({ type: 'format', id: 'fmt', format: false });
check('format: off removes the key’s value', st.intents.entries['i|fmt|format'].v === undefined && !intents().find((i) => i.id === 'fmt').format);
cmd({ type: 'format', id: 'fmt', format: true });
const ctx = { get intents() { return intents(); } };

const NOTE = {
  summary: ['Updates: Rollout is late; Rundeck is ready; and the load testing is done too'], decisions: ['Ship the wireframe'],
  actions: [{ text: 'Write the runbook', owner: 'Me' }, { text: 'Ping Bob', owner: 'Ann' }, { text: 'Ping Bob', owner: 'Ann' }],
  openQuestions: ['Who signs?'], followups: [],
};
const L = M.noteLines(NOTE);
check('lines: one per item, the same text twice gets two keys', L.length === 6 && new Set(L.map((l) => l.key)).size === 6);
const EV = 'series_20261207T023000Z';
{
  // A list the user changed is stored whole, in the full text's words (an action's Due in its own column).
  const base = {
    summary: ['Rollout is late'], openQuestions: [], followups: [], terms: [{ id: 't', heard: 'Akme', suggestion: 'Acme', type: 'org' }],
    decisions: ['Ship the wireframe to Akme first', 'Paint the lobby green'],
    actions: [{ id: 'a-0', text: 'Book a room with Akme (1/8)', owner: 'Ann', done: false }, { id: 'a-1', text: 'Water the plants', owner: 'Bob', done: false }, { id: 'a-2', text: 'Order the lamps (today)', owner: 'Bob', done: false }],
    markdown: `## TL;DR\nRollout is late.\n\n## Decisions\n- **Ship the wireframe to Akme first**: the others wait.\n- **Paint the lobby green**: no change.\n\n## Action items\n| Owner | What | Due |\n|---|---|---|\n| Ann | Book a room with Akme | 1/8 |\n| Bob | Water the plants | — |\n| Bob | Order the lamps | today |\n`,
  };
  const keys = (ov) => M.noteLines({ ...M.splitLists(base, ov), openQuestions: [], followups: [] }).map((l) => l.key);
  const was = keys(undefined);
  const lost = (ov) => { const now = new Set(keys(ov)); return was.flatMap((k, i) => (now.has(k) ? [] : [i])); };   // 0 summary, 1-2 decisions, 3-5 actions
  const list = (ov) => M.asOwnList(M.shownActions(base, ov));
  const own = (f, ov = {}) => ({ ...ov, actions: f(list(ov)), actionsOwn: true });
  check('hand edit: another owner moves no line', lost(own((l) => l.map((a, i) => (i === 1 ? { ...a, owner: 'Cat' } : a)))).length === 0);
  check('…and the line shows the new owner', M.splitLists(base, own((l) => l.map((a, i) => (i === 1 ? { ...a, owner: 'Cat' } : a)))).actions[1].owner === 'Cat');
  check('…a reworded action is a new line, alone', lost(own((l) => l.map((a, i) => (i === 0 ? { ...a, text: 'Book two rooms' } : a)))).join() === '3');
  check('…so is one with another date', lost(own((l) => l.map((a, i) => (i === 2 ? { ...a, due: 'Friday' } : a)))).join() === '5');
  check('…a removed or added one leaves the others', lost(own((l) => l.slice(1))).join() === '3' && lost(own((l) => [...l, { id: 'a9', text: 'New', owner: 'Me', done: false }])).length === 0);
  const fixed = { textFixes: [{ heard: 'Akme', correct: 'Acme' }] };
  check('…also after a word fix', list(fixed)[0].text.includes('Acme') && lost(own((l) => l.map((a) => ({ ...a, owner: 'Cat' })), fixed)).length === 0);
  const md = ['**Ship the wireframe to Akme first**: the others wait.', '**Paint the lobby green**: no change.'];
  check('…a decision rewritten in the full text is a new line, alone', lost({ decisions: [md[0], 'Paint it blue'], decisionsOwn: true }).join() === '2');
  check('…a decision changed in a note shown from its lists too', lost({ decisions: ['Ship nothing', base.decisions[1]], decisionsOwn: true }).join() === '1');
  check('…an emptied list has no lines', M.splitLists(base, { actions: [], actionsOwn: true }).actions.length === 0);
}
const good = JSON.stringify({ parts: [
  { heading: 'Rollout', intent: 'ai', lines: [{ line: 's1', quote: 'Rollout is late' }, 'd1'] },
  { heading: 'Rundeck', intent: 'ops', lines: [{ line: 's1', quote: 'Rundeck is ready' }, 'a1'] },
  { heading: 'Bob', intent: null, lines: ['a2', 'a3'] },
] });
const prompt = M.buildSplitPrompt('Daily', L, ctx);
check('prompt: a format or archived intent is no target', prompt.prompt.includes('- ai: AI') && !prompt.prompt.includes('- fmt:') && !prompt.prompt.includes('- old:'));
{
  // "What belongs here": for the split alone. The notes prompt must not move by a byte, with or without goals.
  const say = (s, c) => { const r = M.applyIntentCommand(s, c, ++T); if (!r.ok) throw new Error(r.error); return r.state; };
  const notesPrompt = (s) => [M.intentPromptBlockForEvent(s, 'nobody'), M.intentPromptBlockForEvent({ ...s, assign: M.applyLwwOps(M.emptyLww(), [{ key: 'e|m1', value: { ids: ['ops'] } }], 1) }, 'm1')].join('|||');
  for (const [name, base] of [['no goals', st], ['a goal', say(st, { type: 'goal', id: 'ai', goal: 'Two deals' })], ['a description', say(st, { type: 'description', id: 'ops', description: 'Background' })]]) {
    const hinted = say(say(base, { type: 'splitHint', id: 'ops', splitHint: 'Incidents,\ncertificates' }), { type: 'splitHint', id: 'ai', splitHint: 'Demos' });
    check(`what belongs here (${name}): the notes prompt is the same, byte for byte`, notesPrompt(hinted) === notesPrompt(base) && notesPrompt(base).includes('ops'));
    check(`…and the split is told`, /- ops: Ops.* — Incidents, certificates\n/.test(M.buildSplitPrompt('Daily', L, { intents: M.intentsFromFile(hinted.intents) }).prompt));
  }
  const h = say(st, { type: 'splitHint', id: 'ops', splitHint: 'Incidents' });
  check('…cleared: nothing is left of it', M.buildSplitPrompt('Daily', L, { intents: M.intentsFromFile(say(h, { type: 'splitHint', id: 'ops', splitHint: ' ' }).intents) }).prompt === prompt.prompt);
  check('…too long, or a __PLACEHOLDER__: refused', !M.applyIntentCommand(st, { type: 'splitHint', id: 'ops', splitHint: 'x'.repeat(501) }, ++T).ok && !M.applyIntentCommand(st, { type: 'splitHint', id: 'ops', splitHint: '__NOTE__' }, ++T).ok);
}
const rec = M.readSplitAnswer(good, prompt, L, ctx, 5000);
let file = M.applySplitOps(M.emptyLww(), M.splitDoneOps(EV, rec), 5000);
const meeting = () => M.indexSplits(file).get(EV);
const view = (lines = L) => M.splitView(meeting(), ctx, lines);
const textOf = (p, lines = L) => p.refs.map((r) => lines.find((l) => l.key === r.line).text.slice(r.from, r.to));
const part = (h, lines) => view(lines).parts.find((p) => p.heading === h);
check('a line about several topics goes to several intents', part('Rollout').to === 'ai' && textOf(part('Rollout')).some((t) => t.includes('Rollout is late')) && textOf(part('Rundeck')).includes('Rundeck is ready'));
{
  const seen = view().parts.flatMap((p) => p.refs.map((r) => [r.line, r.from, r.to]));
  const covered = L.every((l) => { const chars = new Array(l.text.length).fill(0); for (const [k, a, b] of seen) if (k === l.key) for (let i = a; i < b; i++) chars[i]++; return chars.every((n, i) => n === 1 || (n === 0 && !/[\p{L}\p{N}]/u.test(l.text[i]))); });
  check('every word of the note is in exactly one part', covered, seen);
}
check('the joints of a line used in pieces stay with a piece, and are no part of their own', textOf(part('Rollout'))[0] === 'Updates: Rollout is late; ' && !view().parts.some((p) => p.by === 'rest' && textOf(p).some((t) => t.includes('Updates'))), view());
check('what the answer left out is there, not sorted', view().parts.some((p) => p.by === 'rest' && p.to === null && textOf(p).some((t) => t.includes('load testing is done'))) && view().parts.some((p) => p.by === 'rest' && textOf(p).includes('Who signs?')));
check('without the note’s text the same filed parts are known (map counts)', M.splitView(meeting(), ctx).parts.filter((p) => p.to).length === 2);

// ── answers that can't be trusted ─────────────────────────────────────────
const read = (o) => M.readSplitAnswer(typeof o === 'string' ? o : JSON.stringify(o), prompt, L, ctx, 1);
check('no JSON / not the asked shape / nothing usable = no split', read('sorry') === null && read({ x: 1 }) === null && read('{"parts": [') === null && read({ parts: [{ heading: 'x', intent: 'ai', lines: ['z9'] }] }) === null);
{
  const r = read({ parts: [] });
  check('"no parts" is an answer: every line is there, not sorted', r?.segs.length === 0 && M.splitView({ record: r, failed: null, corrections: [] }, ctx, L).parts.length === L.length && M.splitView({ record: r, failed: null, corrections: [] }, ctx, L).parts.every((p) => p.to === null));
}
check('JSON inside a code fence is read', read('```json\n' + good + '\n```').segs.length === 3);
{
  const r = read({ parts: [
    { heading: 'a', intent: 'made-up', lines: ['d1'] }, { heading: 'b', intent: 'fmt', lines: ['a1'] }, { heading: 'c', intent: 'old', lines: ['q1'] },
    { heading: 'd', intent: 'ai', lines: ['d1', 'a2', { line: 's1', quote: 'not in the line' }] }] });
  check('an invented, format or archived intent becomes not sorted', r.segs.slice(0, 3).every((s) => s.to === null));
  check('a line used twice stays where it was first; a made-up quote is dropped', r.segs[3].refs.length === 1 && r.segs[3].refs[0].line === L[2 + 1].key, r.segs[3]);
}

{
  // An edited list keeps its nested bullets inside one line; the prompt shows it without the line breaks.
  const nested = 'Alpha launch\n  - is ready (100%); Beta migration\nis blocked';
  const LM = M.noteLines({ summary: [nested], decisions: [], actions: [], openQuestions: [], followups: [] }), pm = M.buildSplitPrompt('Daily', LM, ctx);
  const quotes = ['Alpha launch - is ready (100%)', 'Beta migration is blocked'];
  const r = M.readSplitAnswer(JSON.stringify({ parts: [{ heading: 'A', intent: 'ai', lines: [{ line: 's1', quote: quotes[0] }] }, { heading: 'B', intent: 'ops', lines: [{ line: 's1', quote: quotes[1] }] }] }), pm, LM, ctx, 1);
  check('a quote as the prompt shows it is found in a line with line breaks, at the right place', quotes.every((q) => pm.prompt.includes(q)) && r?.segs.length === 2
    && nested.slice(r.segs[0].refs[0].from, r.segs[0].refs[0].to).startsWith('Alpha launch\n  - is ready (100%)') && nested.slice(r.segs[1].refs[0].from, r.segs[1].refs[0].to) === 'Beta migration\nis blocked', r);
}

// ── corrections ───────────────────────────────────────────────────────────
const move = (h, to, lines = L) => { const p = part(h, lines); const r = M.correctionOps(ctx, { type: 'move', eventId: EV, refs: p.refs, heading: p.heading, to, texts: textOf(p, lines) }); if (!r.ok) throw new Error(r.error); return r.ops; };
for (const to of ['fmt', 'old', 'nope']) check(`can't move a part to ${to}`, !M.correctionOps(ctx, { type: 'move', eventId: EV, refs: part('Bob').refs, heading: 'x', to, texts: [] }).ok);
file = M.applySplitOps(file, move('Rundeck', 'ai'), 6000);
check('moved: under the new intent, and it says where the split had it', part('Rundeck').to === 'ai' && part('Rundeck').by === 'user' && part('Rundeck').aiTo === 'ops');
{
  // Another split, grouping the same words differently and filing them elsewhere.
  const other = M.readSplitAnswer(JSON.stringify({ parts: [{ heading: 'All', intent: null, lines: ['s1', 'd1', 'a1', 'a2', 'a3', 'q1'] }] }), prompt, L, ctx, 9e12);
  const before = JSON.stringify(Object.entries(file.entries).filter(([k]) => k.startsWith('u|')));
  file = M.applySplitOps(file, M.splitDoneOps(EV, other), 9e12);
  check('a later split writes no correction entry', JSON.stringify(Object.entries(file.entries).filter(([k]) => k.startsWith('u|'))) === before);
  check('…and the moved part is still where the user put it', part('Rundeck').to === 'ai' && part('Rundeck').by === 'user' && textOf(part('Rundeck')).join('|') === 'Rundeck is ready|Write the runbook', view());
  check('…the rest of the split line is not lost', textOf(part('All')).some((t) => t.includes('Rollout is late')) && textOf(part('All')).some((t) => t.includes('load testing is done')));
}
{
  const undo = M.correctionOps(ctx, { type: 'forget', eventId: EV, keys: part('Rundeck').keys });
  const f2 = M.applySplitOps(file, undo.ops, 9.1e12);
  check('undo: back to what the split says', !M.splitView(M.indexSplits(f2).get(EV), ctx, L).parts.some((p) => p.by === 'user'));
  check('undo takes only this meeting’s corrections', !M.correctionOps(ctx, { type: 'forget', eventId: 'other', keys: part('Rundeck').keys }).ok && !M.correctionOps(ctx, { type: 'forget', eventId: EV, keys: [`r|${EV}`] }).ok);
}
{
  // Two Macs, offline: one moves a part, the other splits again. Either order.
  const base = M.applySplitOps(M.emptyLww(), M.splitDoneOps(EV, rec), 5000);
  const p = M.splitView(M.indexSplits(base).get(EV), ctx, L).parts.find((x) => x.heading === 'Bob');
  const a = M.applySplitOps(base, M.correctionOps(ctx, { type: 'move', eventId: EV, refs: p.refs, heading: 'Bob', to: 'ops', texts: textOf(p) }).ops, 6000);
  const b = M.applySplitOps(base, M.splitDoneOps(EV, { ...rec, at: 7000 }), 7000);
  const ab = M.mergeLww(a, b), ba = M.mergeLww(b, a);
  check('moved here, split again there: both survive, in either merge order', M.lwwSignature(ab) === M.lwwSignature(ba)
    && M.splitView(M.indexSplits(ab).get(EV), ctx, L).parts.find((x) => x.heading === 'Bob').to === 'ops' && M.indexSplits(ab).get(EV).record.at === 7000);
}
{
  // The note was summarized again: one moved line is unchanged, the other reworded.
  const L2 = M.noteLines({ ...NOTE, summary: ['Rollout is late and Rundeck can go'] });
  check('summarized again: known as changed', M.splitIsStale(meeting().record, L2) && !M.splitIsStale(meeting().record, L));
  const v = view(L2);
  check('…an unchanged line stays where the user put it', v.parts.find((p) => p.by === 'user' && textOf(p, L2).includes('Write the runbook'))?.to === 'ai');
  check('…a correction whose line is gone is reported, with its heading', v.lost.length === 1 && v.lost[0].heading === 'Rundeck' && v.lost[0].to === 'ai' && v.lost[0].keys.length === 1);
  check('…and told to the next split', M.buildSplitPrompt('Daily', L2, ctx, meeting().corrections).prompt.includes('"Rundeck is ready" → ai'));
}
{
  const s2 = st; cmd({ type: 'format', id: 'ai', format: true });
  check('a part under an intent that became a format is not sorted', M.splitView(meeting(), ctx, L).parts.every((p) => p.to !== 'ai'));
  st = s2;
  check('a part under a merged intent counts for the one it became', M.liveTarget({ intents: intents(), alias: { ops: 'ai' } }, 'ops') === 'ai');
}
{
  // One corrected part over what the split now files in two places, or only partly.
  const two = (parts) => { const r = M.readSplitAnswer(JSON.stringify({ parts }), prompt, L, ctx, 9e12); return M.splitView(M.indexSplits(M.applySplitOps(file, M.splitDoneOps(EV, r), 9.2e12)).get(EV), ctx, L).parts.find((p) => p.by === 'user'); };
  const s1 = { line: 's1', quote: 'Rundeck is ready' };
  check('corrected lines the split has under two intents: no one place to put them back to', two([{ heading: 'x', intent: 'ai', lines: [s1] }, { heading: 'y', intent: 'ops', lines: ['a1'] }]).aiTo === undefined);
  check('…nor when the split left one of them out', two([{ heading: 'x', intent: 'ops', lines: [s1] }]).aiTo === undefined);
  check('…all under one intent, in two parts: that one', two([{ heading: 'x', intent: 'ops', lines: [s1] }, { heading: 'y', intent: 'ops', lines: ['a1'] }]).aiTo === 'ops');
}
check('garbage in the file is left out, not thrown on', M.indexSplits({ entries: { 'r|x': { c: 1, v: { at: 1, lines: ['a'], segs: [{ p: [[5, 0, 1], [0, 3, 1], 'x'] }] } }, 'r|y': { c: 1, v: 3 }, 'u|z': { c: 1, v: {} }, 'u|z|k|5-2': { c: 1, v: {} } } }).get('x').record.segs.length === 0);

// ── the splitter ──────────────────────────────────────────────────────────
const filed = { ...st, assign: M.applyLwwOps(M.emptyLww(), [{ key: 's|series_R20261112T023000', value: { ids: ['fmt'] } }, { key: 'e|goal-1', value: { ids: ['ai'] } }, { key: 'e|series_20261210T023000Z', value: { ids: ['ops'] } }], 1) };
function rig(o = {}) {
  const r = { on: true, asked: 0, writable: true, state: filed, file: M.emptyLww(), log: [], now: 10_000, saves: true, note: NOTE, answer: () => ({ ok: true, text: good, usage: { inputTokens: 10, outputTokens: 2, costUsd: null } }), ...o };
  r.s = new M.IntentSplitter({
    enabled: () => r.on, state: () => r.state, series: (id) => (id.startsWith('series_') ? 'series_R20261112T023000' : null), loadNote: async () => (r.note ? { title: 'Daily', lists: r.note } : null),
    ask: async (p) => { r.asked++; r.prompt = p; return r.answer(p); }, file: () => r.file, canSave: () => r.writable,
    commit: (ops) => { if (!r.saves) return false; r.file = M.applySplitOps(r.file, ops, r.now); return true; },
    now: () => ++r.now, changed: () => {}, log: (l) => r.log.push(l),
  });
  r.status = () => { const m = M.indexSplits(r.file).get(EV); return M.splitStatus(m, m ? M.splitView(m, ctx, L) : null); };
  return r;
}
{
  const r = rig({ on: false });
  const x = await r.s.split(EV, true);
  check('switch off: the model is not asked, nothing is written', x.why === 'off' && r.asked === 0 && Object.keys(r.file.entries).length === 0 && !r.s.command({ type: 'forget', eventId: EV, keys: ['u|x|a|0-1'] }).ok);
}
{
  const r = rig();
  check('not under a format: not asked (another intent; this one instance filed elsewhere)', (await r.s.split('goal-1', true)).why === 'not-a-format' && (await r.s.split('series_20261210T023000Z', true)).why === 'not-a-format' && (await r.s.split('nobody', true)).why === 'not-a-format' && r.asked === 0);
  const [a, b] = await Promise.all([r.s.split(EV, true), r.s.split(EV, true)]);
  check('under a format by its series, whose id the event’s own id does not show (Google’s _R…): split once, asked twice at the same time or not', a.result === 'split' && a === b && r.asked === 1 && r.status() === 'done' && a.usage.inputTokens === 10);
  check('already split: skipped unless asked again', (await r.s.split(EV, false)).why === 'already-split' && r.asked === 1 && (await r.s.split(EV, true)).result === 'split' && r.asked === 2);
}
{
  const r = rig({ answer: () => ({ ok: true, text: JSON.stringify({ parts: [{ heading: 'x', intent: null, lines: ['s1'] }] }), usage: null }) });
  await r.s.split(EV, true);
  check('nothing fits any intent: "nothing", not a failure', r.status() === 'nothing');
}
for (const [name, answer, why] of [['timeout', () => ({ ok: false, why: 'timeout', detail: '' }), 'timeout'], ['claude fails', () => ({ ok: false, why: 'model', detail: 'login' }), 'model'],
  ['an unusable answer', () => ({ ok: true, text: 'SECRET', usage: null }), 'answer'], ['a crash', () => { throw new Error('boom'); }, 'model']]) {
  const r = rig(); await r.s.split(EV, true);
  r.answer = answer; const x = await r.s.split(EV, true);
  const m = M.indexSplits(r.file).get(EV);
  check(`${name}: says failed, keeps the split before it`, x.result === 'failed' && x.why === why && r.status() === 'failed' && m.failed.why === why && m.record.segs.length === 3);
  check(`${name}: the log has no meeting content`, !r.log.join().includes('SECRET'));
  r.answer = rig().answer; await r.s.split(EV, false);
  check(`${name}: a retry clears it`, r.status() === 'done');
}
{
  // The note is made again while the model still reads the one before it.
  const NEW = { ...NOTE, decisions: ['Ship on Friday instead'] };
  const keys = (n) => M.noteLines(n).map((l) => l.key).join();
  const during = (o) => { const r = rig(); const real = r.answer; r.answer = (p) => { if (r.asked === 1) { o(r); } return real(p); }; return r; };
  const r = during((x) => { x.note = NEW; x.second = x.s.split(EV, true); });
  const x = await r.s.split(EV, true);
  check('a new note while the old one is being split: it is split too', r.asked === 2 && r.prompt.includes('Ship on Friday instead') && M.indexSplits(r.file).get(EV).record.lines.join() === keys(NEW) && x.result === 'split' && (await r.second) === x && !r.s.running().length);
  const same = during((y) => { void y.s.split(EV, true); });
  await same.s.split(EV, true);
  check('…asked again for the same note: one call is enough', same.asked === 1);
  const bad = during((y) => { y.note = NEW; void y.s.split(EV, true); throw new Error('boom'); });
  await bad.s.split(EV, true);
  check('…also when the first call failed', bad.asked === 2 && bad.status() !== 'failed' && M.indexSplits(bad.file).get(EV).record.lines.join() === keys(NEW));
}
{
  // A line written after the split, filed by hand: known without the note's text too (map, panel, which notes a page reads).
  const L3 = M.noteLines({ ...NOTE, followups: ['Call the landlord'] }), k = L3.at(-1).key;
  const base = M.applySplitOps(M.emptyLww(), M.splitDoneOps(EV, rec), 5000);
  const mv = M.correctionOps(ctx, { type: 'move', eventId: EV, refs: [{ line: k, from: 0, to: 17 }], heading: 'Landlord', to: 'ops', texts: ['Call the landlord'] }).ops;
  const seen = (f, lines) => { const v = M.splitView(M.indexSplits(f).get(EV), ctx, lines); return { n: v.parts.filter((p) => p.heading === 'Landlord' && p.to === 'ops').length, lost: v.lost.length }; };
  const f = M.applySplitOps(base, mv, 6000);
  check('a line newer than the split, filed by hand: there with the note and without it', JSON.stringify([seen(f, L3), seen(f)]) === '[{"n":1,"lost":0},{"n":1,"lost":0}]', [seen(f, L3), seen(f)]);
  const later = M.applySplitOps(f, M.splitDoneOps(EV, { ...rec, at: 9000 }), 9000);
  check('…gone from the note by the next split: lost, not counted', JSON.stringify([seen(later, L), seen(later)]) === '[{"n":0,"lost":1},{"n":0,"lost":1}]', [seen(later, L), seen(later)]);
}
{
  // What a background retry, a merge or a Re-summarize tells the splitter: the note is ready (again).
  const r = rig();
  check('note ready, never split: asked', (await r.s.split(EV, 'if-changed')).result === 'split' && r.asked === 1);
  const same = await r.s.split(EV, 'if-changed');
  check('note ready again with the same lines: not asked', same.why === 'unchanged' && r.asked === 1);
  r.note = { ...NOTE, decisions: ['Something else'] };
  check('…with other lines: asked', (await r.s.split(EV, 'if-changed')).result === 'split' && r.asked === 2);
  r.answer = () => ({ ok: false, why: 'timeout', detail: '' }); r.note = NOTE; await r.s.split(EV, 'if-changed');
  r.answer = rig().answer;
  check('…with lines whose split failed: asked again, for they were never split', r.asked === 3 && (await r.s.split(EV, 'if-changed')).result === 'split' && r.asked === 4);
  // These lines were split; then the user's own Split again failed.
  r.answer = () => ({ ok: false, why: 'timeout', detail: '' }); await r.s.split(EV, true);
  r.answer = rig().answer;
  check('split before, then a Split again by hand failed: the automatic way does not ask, the failure stays on the row', r.asked === 5 && (await r.s.split(EV, 'if-changed')).why === 'unchanged' && r.asked === 5 && r.status() === 'failed');
  check('…Try again (by hand) always asks, and clears it', (await r.s.split(EV, true)).result === 'split' && r.asked === 6 && r.status() === 'done');
  const [, byHand] = await Promise.all([r.s.split(EV, 'if-changed'), r.s.split(EV, true)]);
  check('…also while the automatic one is waiting', byHand.result === 'split' && r.asked === 7);
}
{
  const r = rig({ writable: false });
  const x = await r.s.split(EV, true);
  check('the file can’t be written yet: said before asking, no call wasted', x.result === 'failed' && x.why === 'save' && r.asked === 0);
  const none = { ...filed, intents: M.applyLwwOps(filed.intents, ['ai', 'ops'].map((id) => ({ key: `i|${id}|archived`, value: true })), 9e12) };
  const n = rig({ state: none });
  check('no intent to file under: not asked, and no failure is written', (await n.s.split(EV, true)).why === 'no-intents' && n.asked === 0 && Object.keys(n.file.entries).length === 0);
  const e = rig({ answer: () => ({ ok: true, text: '{"parts":[]}', usage: null }) });
  check('the model finds no parts: "nothing", not a failure', (await e.s.split(EV, true)).result === 'split' && e.status() === 'nothing');
}
{
  const r = rig({ note: null });
  check('no note: skipped, not asked', (await r.s.split(EV, true)).why === 'no-note' && r.asked === 0);
  const s = rig({ saves: false });
  check('can’t save yet (iCloud): says so', (await s.s.split(EV, true)).why === 'save');
  const q = rig(); q.answer = () => { q.on = false; q.saves = false; return rig().answer(); };
  check('switched off while asking: nothing is written', (await q.s.split(EV, true)).result === 'failed' && Object.keys(q.file.entries).length === 0);
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
