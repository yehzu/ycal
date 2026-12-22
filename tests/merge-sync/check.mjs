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
const Y = await import('data:text/javascript;base64,' + Buffer.from((await esbuild.build({
  entryPoints: [path.join(ROOT, 'src/main/mergeSync.ts')], bundle: true, format: 'esm', platform: 'node', write: false, alias: { '@shared': path.join(ROOT, 'src/shared') },
})).outputFiles[0].text).toString('base64'));
const S = await import('data:text/javascript;base64,' + Buffer.from((await esbuild.build({
  entryPoints: [path.join(ROOT, 'src/shared/noteMerge.ts')], bundle: true, format: 'esm', platform: 'node', write: false,
})).outputFiles[0].text).toString('base64'));
let pass = 0, fail = 0;
const check = (name, ok, got) => { if (ok) { pass++; console.log(`ok       ${name}`); } else { fail++; console.error(`FAIL     ${name}\n  got ${JSON.stringify(got)}`); } };
const list = (s) => [...s].sort().join();

const T = Date.parse('2026-12-20T09:58:00+08:00'), H = 3600_000;
const id = S.mergeIdOf('2026-12-20_0958__Club__meet-a', 111);
const AT = '2026-12-20T03:00:00.000Z';
const mark = (more = {}) => ({ v: 1, eventId: 'cal', mergeId: id, deviceId: 'm5', hostname: 'M5', ready: true, hides: [{ eventId: 'meet-a', startedAt: T }, { eventId: 'meet-b', startedAt: T + H }], noteAt: AT, ...more });
const ask = (more = {}) => ({ v: 1, eventId: 'cal', mergeId: id, deviceId: 'air', hostname: 'Air', askedAt: 5, ...more });
const note = (eventId, startedAt, more = {}) => ({ eventId, startedAt, hasTranscript: true, hasSummary: true, transcriptAt: AT, ...more });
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
  'the note there was written since, by whichever Mac': { listed: [note('cal', T, { transcriptAt: '2026-12-20T04:00:00.000Z' }), ...all.slice(1)] },
  'the mark does not say which note it is about': { marks: [mark({ noteAt: undefined })] },
  'the mark is only a claim': { marks: [mark({ claimedAt: 1 })] },
  'the event was recorded here too': { local: ['cal'] },
  'this Mac made the merge': { self: 'm5' },
})) check(`${what}: every recording is shown`, list(see(o).hidden) === '', list(see(o).hidden));
check('recorded on this Mac: never hidden, the other one is', list(see({ local: ['meet-a'] }).hidden) === 'meet-b', list(see({ local: ['meet-a'] }).hidden));
check('the same id at another time is another recording: shown', list(see({ listed: [all[0], note('meet-a', T + 2 * H), all[2]] }).hidden) === 'meet-b');
check('the start is not known: shown', list(see({ listed: [all[0], note('meet-a', null), all[2]] }).hidden) === 'meet-b');
check('a merge does not hide its own note', list(see({ marks: [mark({ hides: [{ eventId: 'cal', startedAt: T }] })] }).hidden) === '');
check('asked: the merged note says so', see({ asks: [ask()] }).merged.get('cal').unmerging === true && see().merged.get('cal').unmerging === false);
check('asked for an earlier merge of the same recordings: the new one stays merged', list(see({ asks: [ask({ mergeId: S.mergeIdOf('2026-12-20_0958__Club__meet-a', 110) })] }).hidden) === 'meet-a,meet-b');

const mn = S.mergeMarkName('cal/1 x', 'dev_1'), an = S.unmergeAskName('cal/1 x', 'dev_2', 'dev_1');
check('file names: safe, told apart, not the archive\'s', S.isMergeSyncName(mn) && S.isMergeSyncName(an) && mn !== an && ![mn, an].some((n) => n.startsWith('meet__') || /[/ ]/.test(n)) && !S.isMergeSyncName('meet__cal.meta.json'), [mn, an]);
const parsed = S.parseMergeSync(mn, JSON.stringify(mark())), askBack = S.parseMergeSync(an, JSON.stringify(ask()));
check('written and read back the same', JSON.stringify(parsed.mark) === JSON.stringify(mark()) && JSON.stringify(askBack.ask) === JSON.stringify(ask()), { parsed, askBack });
check('broken, half-written, or from a later version: says nothing', ['', '{', 'null', '[]', JSON.stringify(mark({ v: 2 })), JSON.stringify(mark({ hides: 'x' })), JSON.stringify(mark({ mergeId: '' }))].every((t) => S.parseMergeSync(mn, t) === null) && S.parseMergeSync(an, JSON.stringify(ask({ askedAt: null }))) === null);
check('one bad entry in the list of recordings: only that one is dropped', S.parseMergeSync(mn, JSON.stringify(mark({ hides: [null, { eventId: 'x' }, { eventId: 'meet-a', startedAt: T }] }))).mark.hides.length === 1);

// ── several Macs on one Drive ────────────────────────────────────────────
{
  // acct → name → body. A Mac is signed in to some accounts; `down` = accounts it can't reach; `failAfter` = quits after n changes.
  const accts = { work: new Map(), home: new Map() };
  let clock = 1_000_000;
  const born = new Map(), wrote = new Map();   // Drive's createdTime, kept when a file is written again; its modifiedTime
  const NOTE = 'meet__cal.transcript.txt', transcriptName = (ev) => `meet__${ev}.transcript.txt`;
  const write = (a, n, b) => { if (!accts[a].has(n)) born.set(a + n, ++clock); wrote.set(a + n, ++clock); accts[a].set(n, b); };
  const upload = (text) => { for (const a of ['work', 'home']) write(a, NOTE, text); };
  let turn = async () => {};   // whose turn it is, when two run at once
  const mac = (deviceId, signedIn, merges = []) => {
    const m = { deviceId, hostname: deviceId.toUpperCase(), merges: () => m.list, list: merges, down: [], busy: false, undone: [], failAfter: Infinity, log: () => {}, transcriptName, now: () => clock, wait: async () => { clock++; } };
    const at = (a) => { if (m.down.includes(a)) throw new Error('offline'); return accts[a]; };
    const change = () => { if (m.failAfter-- <= 0) throw new Error('quit'); };
    m.unmerge = async (ev) => { if (m.busy) return false; m.undone.push(ev); m.list = m.list.filter((x) => x.eventId !== ev); return true; };
    m.drive = {
      accountIds: () => signedIn, accountName: (a) => a, list: async (a) => { await turn(m); return [...at(a).keys()].filter((n) => { const left = m.lag?.get(a + n) ?? 0; if (left > 0) m.lag.set(a + n, left - 1); return left <= 0; }).map((n) => ({ id: n, name: n, createdTime: new Date(born.get(a + n)).toISOString(), modifiedTime: new Date(wrote.get(a + n)).toISOString() })); },
      read: async (a, n) => { if (m.unread?.test(n)) throw new Error('503'); return at(a).get(n); }, put: async (a, n, b) => { await turn(m); change(); at(a); write(a, n, b); }, remove: async (a, n) => { await turn(m); change(); at(a).delete(n); },
    };
    return m;
  };
  const merge = (n = 111) => ({ eventId: 'cal', mergeId: S.mergeIdOf('k', n), owes: false, ending: false, transcript: () => 'merged', hides: [{ eventId: 'meet-a', startedAt: T }, { eventId: 'meet-b', startedAt: T + H }] });
  // What a Mac's list leaves out, read the way the list reads it.
  const hidden = async (m) => { const marks = [], asks = [], rows = all.slice(1); for (const a of m.drive.accountIds()) { const l = await m.drive.list(a), t = l.find((x) => x.name === NOTE); if (t) rows.push(note('cal', T, { transcriptAt: t.modifiedTime })); const f = await Y.readMergeFiles(l, (i) => m.drive.read(a, i)); marks.push(...f.marks.map((x) => x.mark)); asks.push(...f.asks.map((x) => x.ask)); } return list(S.mergesSeen(rows, marks, asks, new Set(), m.deviceId).hidden); };
  const names = () => [...accts.work.keys(), ...accts.home.keys()].filter((n) => n.startsWith('note-')).length;
  const start = () => { accts.work.clear(); accts.home.clear(); upload('merged'); return { m5: mac('m5', ['work', 'home'], [merge()]), mini: mac('mini', ['work', 'home']), air: mac('air', ['home']) }; };

  let { m5, mini, air } = start();
  await Y.syncMerges(m5);
  check('a merge made before (0.8.69) is told by the next run, in every account', names() === 2 && await hidden(mini) === 'meet-a,meet-b' && await hidden(air) === 'meet-a,meet-b');
  const again = await Y.syncMerges(m5);
  check('…and nothing is written again when nothing changed', again.written === 0 && again.removed === 0, again);
  await Y.syncMerges(mini);
  check('another Mac\'s run touches none of it', names() === 2);

  const asked = await Y.askToUnmerge('cal', undefined, air);
  check('unmerge asked on a Mac without the recordings: it names the Mac, and every Mac on that account shows them at once', asked.ok && asked.on === 'M5' && await hidden(air) === '' && await hidden(mini) === '', asked);
  m5.busy = true;
  const wait = await Y.syncMerges(m5);
  check('the Mac with the recordings is busy: nothing undone, the request stays', wait.waiting.join() === 'cal' && await hidden(mini) === '' && m5.list.length === 1, wait);
  m5.busy = false;
  await Y.askToUnmerge('cal', undefined, mini);
  const did = await Y.syncMerges(m5);
  check('…then it unmerges once, though two Macs asked, and leaves no file behind', did.unmerged.join() === 'cal' && m5.undone.length === 1 && names() === 0, { did, left: names() });
  m5.list = [merge(222)];
  await Y.syncMerges(m5);
  check('merged again: hidden again, nobody asked for this one', await hidden(mini) === 'meet-a,meet-b' && (await Y.syncMerges(m5)).unmerged.length === 0);

  ({ m5, mini, air } = start());
  await Y.syncMerges(m5); await Y.askToUnmerge('cal', undefined, air);
  m5.list = [merge(222)];
  const re = await Y.syncMerges(m5);
  check('merged again before the request was seen: the new merge stays, the old request goes', re.unmerged.length === 0 && m5.list.length === 1 && await hidden(air) === 'meet-a,meet-b' && names() === 2, { re, n: names() });

  // cut short after every single change, then run again
  let ok = true, runs = 0;
  for (let n = 0; n < 10; n++) {
    ({ m5, mini, air } = start());
    m5.failAfter = n; await Y.syncMerges(m5).catch(() => {}); m5.failAfter = Infinity; await Y.syncMerges(m5);
    ok &&= names() === 2 && await hidden(air) === 'meet-a,meet-b';
    await Y.askToUnmerge('cal', undefined, mini);
    m5.failAfter = n; await Y.syncMerges(m5).catch(() => {}); m5.failAfter = Infinity;
    ok &&= await hidden(mini) === '' && await hidden(air) === '';      // half-way: too many rows, never too few
    await Y.syncMerges(m5);
    ok &&= names() === 0 && m5.undone.length === 1; runs++;
  }
  check(`cut short after each change (${runs} points): the next run finishes, and no recording is missing meanwhile`, ok, { n: names(), undone: m5.undone });

  ({ m5, mini, air } = start());
  m5.down = ['home'];
  const part = await Y.syncMerges(m5);
  check('one account can\'t be reached: the other is served, the rest follows', part.unreachable === 1 && await hidden(mini) === 'meet-a,meet-b' && await hidden(air) === '' && (m5.down = [], await Y.syncMerges(m5), await hidden(air)) === 'meet-a,meet-b', part);
  air.down = ['home'];
  const off = await Y.askToUnmerge('cal', undefined, air);
  check('asked while offline: refused, and it says why', !off.ok && /could not be reached/.test(off.error), off);
  air.down = [];
  const none = await Y.askToUnmerge('other', undefined, air);
  check('asked for a note no Mac merged: refused', !none.ok && /no other Mac/.test(none.error), none);

  // the note on Drive is not (or no longer) the merged one
  ({ m5, mini, air } = start());
  await Y.syncMerges(m5); upload('mini\'s recording');
  const over = [await hidden(mini), await hidden(air)];
  const gone = await Y.syncMerges(m5);
  check('another note took its place on Drive: its recordings are shown at once, and its mark goes, so it holds nobody off', over.join() === ',' && names() === 0 && gone.removed === 2 && await Y.otherMacsMerge('cal', false, mini) === null, { over, gone, n: names() });
  const quiet = await Y.syncMerges(m5);
  check('…and stays away', quiet.written === 0 && quiet.removed === 0 && names() === 0, quiet);
  upload('merged'); await Y.syncMerges(m5);
  check('…until the merged note is there again', await hidden(mini) === 'meet-a,meet-b', await hidden(mini));
  upload('merged');
  const mid = await hidden(mini); await Y.syncMerges(m5);
  check('uploaded again by the same Mac: shown until it has looked, then hidden again', mid === '' && await hidden(mini) === 'meet-a,meet-b', mid);
  ({ m5, mini, air } = start()); m5.list = [{ ...merge(), owes: true }]; upload('something else');
  await Y.syncMerges(m5);
  check('the merged note still has to go up: nothing hidden, but others wait for it', names() === 2 && await hidden(mini) === '' && (await Y.otherMacsMerge('cal', false, mini))?.hostname === 'M5');
  ({ m5, mini, air } = start()); m5.list = [{ ...merge(), ending: true }];
  await Y.syncMerges(m5);
  check('being unmerged: nothing hidden', names() === 2 && await hidden(mini) === '');

  // two Macs merging into one event at the same moment: many orders of their Drive calls
  const race = async (order, a, b) => {
    accts.work.clear(); accts.home.clear();
    const waiting = new Map(); let k = 0;
    turn = (m) => new Promise((r) => waiting.set(m, r));
    const done = new Set(), out = new Map();
    for (const m of [a, b]) void Y.claimMerge('cal', m).then((r) => { out.set(m, r); done.add(m); });
    while (done.size < 2) {
      await new Promise((r) => setImmediate(r));
      const ready = [a, b].filter((m) => waiting.has(m));
      if (!ready.length) continue;
      const pick = ready.length === 2 ? ready[(order >> k++) & 1] : ready[0];
      const go = waiting.get(pick); waiting.delete(pick); go();
    }
    turn = async () => {};
    return [a, b].filter((m) => out.get(m).ok).length;
  };
  const wins = {};
  for (const [what, A, B] of [['the same accounts', ['work', 'home'], ['home', 'work']], ['one account in common', ['work', 'home'], ['home']], ['the other way round', ['home'], ['work', 'home']]]) {
    const n = {};
    for (let order = 0; order < 1024; order++) { const w = await race(order, mac('m5', A), mac('mini', B)); n[w] = (n[w] ?? 0) + 1; }
    wins[what] = n;
  }
  check('two Macs merge into one event at once, 3,072 orders of their Drive calls: never both', Object.values(wins).every((n) => !n[2]), wins);
  check('…and one of them does get to', Object.values(wins).every((n) => !n[0]), wins);

  ({ m5, mini, air } = start());
  await Y.syncMerges(m5);
  const late = await Y.claimMerge('cal', mini);
  check('merged on another Mac already: refused, it names that Mac, and takes its own claim back', !late.ok && /M5 has already merged/.test(late.refused) && names() === 2, { late, n: names() });
  const same = await Y.claimMerge('cal', m5);
  check('this Mac merges its own again: it keeps its place', same.ok && names() === 2, same);
  accts.work.clear(); accts.home.clear();
  await Y.claimMerge('cal', mini);                       // …and yCal quits there
  const soon = await Y.claimMerge('cal', air);
  clock += S.MERGE_CLAIM_MS + 1;
  const later = await Y.claimMerge('cal', air);
  check('a claim left by a quit holds the others off for half an hour, no longer', !soon.ok && /is merging/.test(soon.refused) && later.ok, { soon, later });
  const back = await Y.claimMerge('cal', mini);
  check('…and the Mac that left it goes to the back of the line', !back.ok, back);
  accts.work.clear(); accts.home.clear(); air.list = []; mini.list = [];
  await Y.claimMerge('cal', mini); mini.list = [{ ...merge(5), owes: true }];   // merged, then cut off from Drive
  clock += S.MERGE_CLAIM_MS + 1;
  await Y.claimMerge('cal', air); air.list = [merge(6)]; upload('merged'); await Y.syncMerges(air);
  await Y.syncMerges(mini);
  check('…also when it had merged by then, and only fills its claim in now', (await Y.otherMacsMerge('cal', true, mini))?.hostname === 'AIR' && await Y.otherMacsMerge('cal', true, air) === null);
  accts.work.clear(); accts.home.clear(); mini.down = ['home'];
  const cut = await Y.claimMerge('cal', mini); mini.down = [];
  check('one account can\'t be reached: refused, nothing left behind', !cut.ok && /could not be checked/.test(cut.refused) && names() === 0, { cut, n: names() });
  mini.lag = new Map([['homenote-merge.cal.mini.json', 2]]);
  const slow = await Y.claimMerge('cal', mini);
  check('Drive lists the new mark a little late: waited for', slow.ok, slow);
  await Y.syncMerges(mini);
  check('a claim under way is not swept as a merge that is gone', names() === 2, names());

  // asked before an upload
  ({ m5, mini, air } = start());
  const free = await Y.otherMacsMerge('cal', false, mini);
  await Y.syncMerges(m5);
  check('before an upload: nobody merged → goes; merged on another Mac → waits; this Mac\'s own merge, another event → goes',
    free === null && (await Y.otherMacsMerge('cal', false, mini))?.hostname === 'M5' && await Y.otherMacsMerge('cal', false, m5) === null && await Y.otherMacsMerge('cal-2', false, mini) === null);
  mini.list = [{ ...merge(), mergeId: S.mergeIdOf('mini', 5) }];
  await Y.syncMerges(mini);
  check('merged on both all the same: only the later one waits', await Y.otherMacsMerge('cal', true, m5) === null && (await Y.otherMacsMerge('cal', true, mini))?.hostname === 'M5');
  ({ m5, mini, air } = start());
  await Y.syncMerges(m5);
  check('merged here with no mark yet, and another Mac has one: that Mac was first, whichever account it is in', (await Y.otherMacsMerge('cal', true, mini))?.hostname === 'M5' && (await Y.otherMacsMerge('cal', true, air))?.hostname === 'M5' && await Y.otherMacsMerge('cal', true, m5) === null);

  // two marks for one event: who is asked to unmerge
  mini.list = [{ ...merge(), mergeId: S.mergeIdOf('mini', 5), owes: true }];
  await Y.syncMerges(mini);
  const one = await Y.askToUnmerge('cal', undefined, air);
  await Y.syncMerges(mini); await Y.syncMerges(m5);
  check('two Macs merged into one event: the one whose note is on Drive is asked, the other is left alone', one.on === 'M5' && m5.undone.length === 1 && mini.undone.length === 0, { one, m5: m5.undone, mini: mini.undone });
  ({ m5, mini, air } = start());
  await Y.syncMerges(m5); mini.list = [{ ...merge(), mergeId: S.mergeIdOf('mini', 5), owes: true }]; await Y.syncMerges(mini);
  const a1 = await Y.askToUnmerge('cal', merge().mergeId, air), a2 = await Y.askToUnmerge('cal', S.mergeIdOf('mini', 5), air), a3 = await Y.askToUnmerge('cal', 'gone', air);
  await Y.syncMerges(mini); await Y.syncMerges(m5);
  check('…asked by name for one and then the other: neither request replaces the other; one that is gone is refused', a1.on === 'M5' && a2.on === 'MINI' && !a3.ok && m5.undone.length === 1 && mini.undone.length === 1 && names() === 0, { a1, a2, a3, n: names() });

  // a mark is listed but can't be read just now
  ({ m5, mini, air } = start());
  await Y.syncMerges(m5);
  mini.unread = /note-merge\.cal\.m5/;
  const blind = await Y.claimMerge('cal', mini), other2 = await Y.claimMerge('cal-2', mini);
  const asks = []; for (const merged of [true, false]) { try { asks.push(await Y.otherMacsMerge('cal', merged, mini)); } catch { asks.push('waits'); } }
  check('another Mac\'s mark can\'t be read: not taken for "no merge" — a merge is refused, an upload waits; other events go on', !blind.ok && /could not be read/.test(blind.refused) && other2.ok && asks.join() === 'waits,waits' && await Y.otherMacsMerge('cal-2', true, mini) === null, { blind, other2, asks });
  accts.work.clear(); accts.home.clear();
  await Y.claimMerge('cal', mini); mini.unread = /mini/; mini.list = [{ ...merge(5), owes: true }]; clock += S.MERGE_CLAIM_MS + 1;
  const born1 = born.get('homenote-merge.cal.mini.json'), r1 = await Y.syncMerges(mini); mini.unread = null; await Y.syncMerges(mini);
  check('this Mac\'s own expired claim can\'t be read: not written over, which would keep its old place in line', r1.written === 0 && r1.unreachable > 0 && born.get('homenote-merge.cal.mini.json') > born1, r1);
  check('a mark\'s event is told from its name, not from part of it', S.isMarkFor(S.mergeMarkName('cal', 'd-1'), 'cal') && !S.isMarkFor(S.mergeMarkName('cal.x', 'd-1'), 'cal') && !S.isMarkFor(S.mergeMarkName('cal-2', 'd-1'), 'cal'));
  ({ m5, mini, air } = start()); await Y.syncMerges(m5);

  mini.down = ['work', 'home'];
  let threw = false; try { await Y.otherMacsMerge('cal', true, mini); } catch { threw = true; }
  check('Drive can\'t be asked: a merged note waits, a recording goes up as always', threw && await Y.otherMacsMerge('cal', false, mini) === null);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
