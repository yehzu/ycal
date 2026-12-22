// A merge seen from the other Macs — the rules, framework-free.
//
//   npm run test:merge-sync
//
// The way this is wrong: a recording is missing from a Mac's Notes list and
// nothing there says why, or the merged note shows up beside all its parts.
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const S = await import('data:text/javascript;base64,' + Buffer.from((await esbuild.build({
  entryPoints: [path.join(ROOT, 'src/shared/noteMerge.ts')], bundle: true, format: 'esm', platform: 'node', write: false,
})).outputFiles[0].text).toString('base64'));
let pass = 0, fail = 0;
const check = (name, ok, got) => { if (ok) { pass++; console.log(`ok       ${name}`); } else { fail++; console.error(`FAIL     ${name}\n  got ${JSON.stringify(got)}`); } };
const list = (s) => [...s].sort().join();

const T = Date.parse('2026-12-20T09:58:00+08:00'), H = 3600_000;
const id = S.mergeIdOf('2026-12-20_0958__Club__meet-a', 111);
const mark = (more = {}) => ({ v: 1, eventId: 'cal', mergeId: id, deviceId: 'm5', hostname: 'M5', ready: true, hides: [{ eventId: 'meet-a', startedAt: T }, { eventId: 'meet-b', startedAt: T + H }], ...more });
const ask = (more = {}) => ({ v: 1, eventId: 'cal', mergeId: id, deviceId: 'air', hostname: 'Air', askedAt: 5, ...more });
const note = (eventId, startedAt, more = {}) => ({ eventId, startedAt, hasTranscript: true, hasSummary: true, ...more });
const all = [note('cal', T), note('meet-a', T), note('meet-b', T + H), note('other', T)];
const see = ({ listed = all, marks = [mark()], asks = [], local = [], self = 'mini' } = {}) => S.mergesSeen(listed, marks, asks, new Set(local), self);

check('another Mac: the merged note stays, its recordings go, nothing else does', list(see().hidden) === 'meet-a,meet-b' && see().merged.get('cal').hostname === 'M5', list(see().hidden));
for (const [what, o] of Object.entries({
  'the merged note is not in this listing yet': { listed: all.slice(1) },
  'the merged note has no summary there yet': { listed: [note('cal', T, { hasSummary: false }), ...all.slice(1)] },
  'the merged note has no transcript there yet': { listed: [note('cal', T, { hasTranscript: false }), ...all.slice(1)] },
  'the merged summary is still being made': { marks: [mark({ ready: false })] },
  'somebody asked to unmerge': { asks: [ask()] },
  'no merge at all': { marks: [] },
  'the event was recorded here too': { local: ['cal'] },
  'this Mac made the merge': { self: 'm5' },
})) check(`${what}: every recording is shown`, list(see(o).hidden) === '', list(see(o).hidden));
check('recorded on this Mac: never hidden, the other one is', list(see({ local: ['meet-a'] }).hidden) === 'meet-b', list(see({ local: ['meet-a'] }).hidden));
check('the same id at another time is another recording: shown', list(see({ listed: [all[0], note('meet-a', T + 2 * H), all[2]] }).hidden) === 'meet-b');
check('the start is not known: shown', list(see({ listed: [all[0], note('meet-a', null), all[2]] }).hidden) === 'meet-b');
check('a merge does not hide its own note', list(see({ marks: [mark({ hides: [{ eventId: 'cal', startedAt: T }] })] }).hidden) === '');
check('asked: the merged note says so', see({ asks: [ask()] }).merged.get('cal').unmerging === true && see().merged.get('cal').unmerging === false);
check('asked for an earlier merge of the same recordings: the new one stays merged', list(see({ asks: [ask({ mergeId: S.mergeIdOf('2026-12-20_0958__Club__meet-a', 110) })] }).hidden) === 'meet-a,meet-b');

const mn = S.mergeMarkName('cal/1 x', 'dev_1'), an = S.unmergeAskName('cal/1 x', 'dev_1');
check('file names: safe, told apart, not the archive\'s', S.isMergeSyncName(mn) && S.isMergeSyncName(an) && mn !== an && ![mn, an].some((n) => n.startsWith('meet__') || /[/ ]/.test(n)) && !S.isMergeSyncName('meet__cal.meta.json'), [mn, an]);
const back = S.parseMergeSync(mn, JSON.stringify(mark())), askBack = S.parseMergeSync(an, JSON.stringify(ask()));
check('written and read back the same', JSON.stringify(back.mark) === JSON.stringify(mark()) && JSON.stringify(askBack.ask) === JSON.stringify(ask()), { back, askBack });
check('broken, half-written, or from a later version: says nothing', ['', '{', 'null', '[]', JSON.stringify(mark({ v: 2 })), JSON.stringify(mark({ hides: 'x' })), JSON.stringify(mark({ mergeId: '' }))].every((t) => S.parseMergeSync(mn, t) === null) && S.parseMergeSync(an, JSON.stringify(ask({ askedAt: null }))) === null);
check('one bad entry in the list of recordings: only that one is dropped', S.parseMergeSync(mn, JSON.stringify(mark({ hides: [null, { eventId: 'x' }, { eventId: 'meet-a', startedAt: T }] }))).mark.hides.length === 1);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
