// Intent goal / description in the summary prompt (0.8.61):
//   - with NO goal / description anywhere, the intents block — and so the
//     whole prompt post-meet.sh sends — is byte-for-byte the 0.8.60 one
//     (0.8.60's buildIntentPromptBlock extracted with `git show`, and the
//     REAL post-meet.sh run with each block, stub claude recording its prompt);
//   - with context: each intent's goal / description, a child's ancestors'
//     first; "already filed" said explicitly, else the guessing ask; the
//     decisions / action-items filter rule; placeholders refused;
//   - seriesIdFromEventId (how main finds a series rule for a recording).
//
//   part of: npm run test:intents
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as esbuild from 'esbuild';
import { ROOT, checker, loadShared } from './store-harness.mjs';

const BASE = 'ab27f34'; // 0.8.60
const OLD = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-0860p-'));
fs.writeFileSync(path.join(OLD, 'intents.ts'), execFileSync('git', ['show', `${BASE}:src/shared/intents.ts`], { cwd: ROOT }));
const Old = await import('data:text/javascript;base64,' + Buffer.from((await esbuild.build({
  entryPoints: [path.join(OLD, 'intents.ts')], bundle: true, format: 'esm', platform: 'node', write: false,
})).outputFiles[0].text).toString('base64'));
const I = await loadShared('src/shared/intents.ts');
const T = checker();

// Build a state through commands (the real write path).
let clock = 1_970_000_000_000;
function build(cmds) {
  let st = { intents: I.emptyLww(), assign: I.emptyLww() };
  for (const c of cmds) {
    clock += 1000;
    const r = I.applyIntentCommand(st, c, clock);
    if (!r.ok) throw new Error(`${c.type}: ${r.error}`);
    st = r.state;
  }
  return st;
}
const TREE = [
  { type: 'create', id: 'work', name: 'Work', parent: null },
  { type: 'create', id: 'studio', name: 'AI-first studio', parent: 'work' },
  { type: 'create', id: 'pipe', name: 'Agent pipeline', parent: 'studio' },
  { type: 'create', id: 'home', name: 'Home', parent: null },
  { type: 'create', id: 'old', name: 'Old stuff', parent: null },
  { type: 'archive', id: 'old', archived: true },
];
const plain = build(TREE);
const plainIntents = I.intentsFromFile(plain.intents);

// ── unchanged when empty ──
T.check('no context: block identical to 0.8.60 (no options)',
  I.buildIntentPromptBlock(plainIntents) === Old.buildIntentPromptBlock(plainIntents));
T.check('no context: block identical to 0.8.60 even when the meeting is filed',
  I.buildIntentPromptBlock(plainIntents, { filedIds: ['pipe'] }) === Old.buildIntentPromptBlock(plainIntents));
T.check('no intents: still empty', I.buildIntentPromptBlock([]) === '' && I.buildIntentPromptBlock([], { filedIds: ['x'] }) === '');
// A goal on an ARCHIVED intent only is no context (archived intents are not in the prompt).
const archivedOnly = build([...TREE, { type: 'goal', id: 'old', goal: 'ignored' }]);
T.check('a goal on an archived intent only: block identical to 0.8.60',
  I.buildIntentPromptBlock(I.intentsFromFile(archivedOnly.intents)) === Old.buildIntentPromptBlock(plainIntents));
// Set then cleared → back to the old prompt.
const cleared = build([...TREE, { type: 'goal', id: 'work', goal: 'x' }, { type: 'goal', id: 'work', goal: '   ' }]);
T.check('goal set then cleared: block identical to 0.8.60',
  I.buildIntentPromptBlock(I.intentsFromFile(cleared.intents)) === Old.buildIntentPromptBlock(plainIntents));

// ── with context ──
const ctx = build([...TREE,
  { type: 'goal', id: 'work', goal: 'Ship what the team committed to this quarter' },
  { type: 'goal', id: 'studio', goal: 'Agents take the routine work off the team' },
  { type: 'description', id: 'pipe', description: 'Build pipeline: spec → implement → review.\r\n\r\n\r\nTrack adoption blockers.  ' },
]);
const ci = I.intentsFromFile(ctx.intents);
const blk = I.buildIntentPromptBlock(ci);
const filedBlk = I.buildIntentPromptBlock(ci, { filedIds: ['pipe'] });
console.log('--- sample block (filed under pipe) ---\n' + filedBlk + '--- end ---');
T.check('context: still lists every live intent, archived left out', /- work — Work\n- studio — Work › AI-first studio\n- pipe — Work › AI-first studio › Agent pipeline\n- home — Home\n/.test(blk) && !/old/.test(blk));
T.check('context: a child carries its ancestors\' goals first, then its own description',
  blk.includes('- pipe — Work › AI-first studio › Agent pipeline\n  Goal (from Work): Ship what the team committed to this quarter\n  Goal (from AI-first studio): Agents take the routine work off the team\n  Description:\n    Build pipeline: spec → implement → review.\n\n    Track adoption blockers.\n'));
T.check('context: an intent with no context of its own or above is not repeated', !/- home — Home\n  /.test(blk));
T.check('context, unfiled: the guessing ask is kept verbatim', blk.includes('In the JSON object, also include "intents": [{"id": "…"}] — the intents above this meeting belongs to, at most 3'));
T.check('context, unfiled: no "already filed" line', !/already filed/.test(blk));
T.check('context: the decisions / action-items rule (relevant to the goal, worth following up, omit the rest, never fabricate)',
  /keep only items relevant to that goal and worth following up; omit the rest/.test(blk) && /Never fabricate/.test(blk) && /When no intent with a goal fits, keep the usual rules/.test(blk));
T.check('context: the goal filter covers open questions and follow-ups too, and forbids moving omitted items',
  [blk, filedBlk].every((b) => b.includes('"## Open questions"') && b.includes('"## Follow-ups for me"') && b.includes('"openQuestions"') && b.includes('"followups"') && b.includes('do not move an omitted item into another section') && b.includes('Omit only items clearly unrelated to the goal; when unsure, or when someone was named to do it, keep the item.')));
T.check('context, filed: says so explicitly, with the path', filedBlk.includes('This meeting is already filed under: pipe — Work › AI-first studio › Agent pipeline. Treat that as its intent; do not guess another.'));
T.check('context, filed: JSON intents pinned to the filed ids, no guessing ask', filedBlk.includes('"intents": [{"id": "pipe"}]') && !/most likely first/.test(filedBlk));
T.check('context, filed under unknown / archived ids only: falls back to the guessing flow',
  I.buildIntentPromptBlock(ci, { filedIds: ['old', 'nope'] }) === blk);
T.check('context: no template placeholder can reach the prompt', !/__[A-Z][A-Z0-9_]*__/.test(filedBlk));

// ── validation ──
const st0 = build(TREE);
const bad = (c) => { const r = I.intentCommandOps(st0, c, clock + 1); return r.ok ? null : r.error; };
T.check('goal with a __PLACEHOLDER__ refused', /PLACEHOLDER/.test(bad({ type: 'goal', id: 'work', goal: 'see __TRANSCRIPT__' }) ?? ''));
T.check('description with a __PLACEHOLDER__ refused', /PLACEHOLDER/.test(bad({ type: 'description', id: 'work', description: 'a\n__INTENTS__\nb' }) ?? ''));
T.check('goal longer than the limit refused', /longer/.test(bad({ type: 'goal', id: 'work', goal: 'x'.repeat(I.INTENT_GOAL_MAX + 1) }) ?? ''));
T.check('description longer than the limit refused', /longer/.test(bad({ type: 'description', id: 'work', description: 'x'.repeat(I.INTENT_DESCRIPTION_MAX + 1) }) ?? ''));
T.check('unknown intent refused', bad({ type: 'goal', id: 'nope', goal: 'x' }) === 'intent not found');
const goalOps = I.intentCommandOps(st0, { type: 'goal', id: 'work', goal: ' line one\nline   two ' }, clock + 1);
T.check('goal is one line (whitespace collapsed)', goalOps.ok && goalOps.intentOps[0].value === 'line one line two');

// ── read side: synced values re-checked with the write rules ──
{
  const raw = I.applyLwwOps(plain.intents, [
    { key: 'i|work|goal', value: 'x'.repeat(50_000) },
    { key: 'i|studio|description', value: 'see\n__TRANSCRIPT__\nagain' },
    { key: 'i|pipe|goal', value: '  two\nlines  ' },
  ], clock + 10);
  const byId = Object.fromEntries(I.intentsFromFile(raw).map((i) => [i.id, i]));
  T.check('read: an over-long synced goal is cut to the limit', byId.work.goal.length === I.INTENT_GOAL_MAX);
  T.check('read: a synced description with a __PLACEHOLDER__ is dropped (never reaches the prompt)', !('description' in byId.studio)
    && !/__TRANSCRIPT__/.test(I.buildIntentPromptBlock(Object.values(byId))));
  T.check('read: a synced goal is cleaned to one line', byId.pipe.goal === 'two lines');
}

// ── main's wiring: the block for one recording (intentPromptBlockForEvent) ──
{
  let st = ctx;
  const cmd = (c) => { clock += 1000; const r = I.applyIntentCommand(st, c, clock); if (!r.ok) throw new Error(r.error); st = r.state; };
  cmd({ type: 'assign', eventId: 'ev-own', ids: ['pipe'] });
  cmd({ type: 'assign', eventId: 'ser_20261201', seriesId: 'ser', ids: ['studio'] });
  const withAlias = { ...st, alias: {} };
  T.check('event filed on its own → "already filed under" that intent',
    I.intentPromptBlockForEvent(withAlias, 'ev-own').includes('already filed under: pipe —'));
  T.check('another instance of a filed series (Google instance id) → filed through the series rule',
    I.intentPromptBlockForEvent(withAlias, 'ser_20261208T090000Z').includes('already filed under: studio —'));
  T.check('unfiled event → the guessing ask, no "already filed"',
    !/already filed/.test(I.intentPromptBlockForEvent(withAlias, 'ev-unfiled')) && /most likely first/.test(I.intentPromptBlockForEvent(withAlias, 'ev-unfiled')));
  const mr = fs.readFileSync(path.join(ROOT, 'src/main/meetRecorder.ts'), 'utf8');
  T.check('meetRecorder builds the block with intentPromptBlockForEvent(state, eventId)', /intentPromptBlockForEvent\(getIntentState\(\), eventId\)/.test(mr));
}

// ── seriesIdFromEventId ──
T.check('series id from a Google instance id (date / datetime)', I.seriesIdFromEventId('abc123_20261201') === 'abc123'
  && I.seriesIdFromEventId('abc_def_20261201T090000Z') === 'abc_def');
T.check('no series id from a plain event id', I.seriesIdFromEventId('abc123') === null && I.seriesIdFromEventId('abc_2026') === null);

// ── through the REAL post-meet.sh: same prompt with the 0.8.60 block and the new one ──
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-intpc-'));
const claude = path.join(SCRATCH, 'claude');
fs.writeFileSync(claude, '#!/bin/bash\ncat > "$YCAL_TEST_PROMPT_OUT"\necho "## TL;DR"\necho "ok"\n', { mode: 0o755 });
const model = path.join(SCRATCH, 'model.bin');
fs.writeFileSync(model, 'x');
let n = 0;
function promptFor(block) {
  const dir = path.join(SCRATCH, `r${++n}`);
  fs.mkdirSync(dir, { recursive: true });
  const base = path.join(dir, '2026-12-01_0900__Standup__ev1');
  fs.writeFileSync(`${base}.m4a`, 'x');
  fs.writeFileSync(`${base}.transcript.txt`, '[00:01] Me: hello\n');
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: path.join(SCRATCH, 'home'),
    YCAL_SUMMARY_ONLY: '1', YCAL_CLAUDE_BIN: claude, YCAL_WHISPER_BIN: '/usr/bin/true', YCAL_WHISPER_MODEL: model,
    YCAL_TEST_PROMPT_OUT: path.join(dir, 'prompt.txt'),
  };
  if (block) { fs.writeFileSync(path.join(dir, 'intents.txt'), block); env.YCAL_INTENTS_BLOCK = path.join(dir, 'intents.txt'); }
  const r = spawnSync('/bin/bash', [path.join(ROOT, 'tools/recording/post-meet.sh'), `${base}.m4a`, 'Standup'], { encoding: 'utf8', cwd: dir, env, timeout: 60_000 });
  if (r.status !== 0) throw new Error(`post-meet exited ${r.status}: ${r.stderr}`);
  return fs.readFileSync(path.join(dir, 'prompt.txt'), 'utf8');
}
const oldPrompt = promptFor(Old.buildIntentPromptBlock(plainIntents));
const newPrompt = promptFor(I.buildIntentPromptBlock(plainIntents, { filedIds: ['pipe'] }));
T.check('post-meet.sh: no context → the prompt sent to the model is byte-identical to 0.8.60', oldPrompt === newPrompt && oldPrompt.length > 1000);
const ctxPrompt = promptFor(filedBlk);
T.check('post-meet.sh: with context, the block lands verbatim at the end', ctxPrompt.includes(filedBlk.trim()) && !/__INTENTS__/.test(ctxPrompt));

fs.rmSync(SCRATCH, { recursive: true, force: true });
fs.rmSync(OLD, { recursive: true, force: true });
T.done();
