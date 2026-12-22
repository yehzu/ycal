// A merge seen from the other Macs — the rules, framework-free.
//
//   npm run test:merge-sync
//
// The way this is wrong: a recording is missing from a Mac's Notes list and
// nothing there says why, or the merged note shows up beside all its parts.
import { createHash } from 'node:crypto';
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

const H = (t) => createHash('sha256').update(t).digest('hex');
const A1 = '2026-12-20T03:00:00.000Z', A2 = '2026-12-20T02:00:00.000Z', A3 = '2026-12-20T02:30:00.000Z', LATER = '2026-12-20T04:00:00.000Z';
const id = S.mergeIdOf('2026-12-20_0958__Club__meet-a', 111);
const mark = (more = {}) => ({ v: 1, eventId: 'cal', mergeId: id, deviceId: 'm5', hostname: 'M5', ready: true, noteAt: A1, hides: [{ eventId: 'meet-a', at: A2 }, { eventId: 'meet-b', at: A3 }], ...more });
const ask = (more = {}) => ({ v: 1, eventId: 'cal', mergeId: id, deviceId: 'air', hostname: 'Air', to: 'm5', askedAt: 5, ...more });
const note = (eventId, transcriptAt, more = {}) => ({ eventId, accountId: 'work', hasTranscript: true, hasSummary: true, transcriptAt, ...more });
const all = [note('cal', A1), note('meet-a', A2), note('meet-b', A3), note('other', A1)];
const see = ({ listed = all, marks = [mark()], asks = [], local = [], self = 'mini', in: accountId = 'work' } = {}) => S.mergesSeen(listed, marks.map((m) => ({ accountId, mark: m })), asks, new Set(local), self);

check('another Mac: the merged note stays, its recordings go, nothing else does', list(see().hidden) === 'meet-a,meet-b' && see().merged.get('cal').hostname === 'M5', list(see().hidden));
for (const [what, o] of Object.entries({
  'the merged note is not in this listing yet': { listed: all.slice(1) },
  'the merged note has no summary there yet': { listed: [note('cal', A1, { hasSummary: false }), ...all.slice(1)] },
  'the merged note has no transcript there yet': { listed: [note('cal', A1, { hasTranscript: false }), ...all.slice(1)] },
  'the merged summary is still being made': { marks: [mark({ ready: false })] },
  'somebody asked to unmerge': { asks: [ask()] },
  'no merge at all': { marks: [] },
  'the note there was written since, by whichever Mac': { listed: [note('cal', LATER), ...all.slice(1)] },
  'two transcripts of that name are there': { listed: [note('cal', null), ...all.slice(1)] },
  'the mark does not say which note it is about': { marks: [mark({ noteAt: undefined })] },
  'the mark is only a claim': { marks: [mark({ claimedAt: 1 })] },
  'the mark is in another account than the note': { in: 'home' },
  'the event has a newer note in another account, and that is the one shown': { listed: [note('cal', LATER, { accountId: 'home' }), ...all] },
  'the event was recorded here too': { local: ['cal'] },
  'this Mac made the merge': { self: 'm5' },
})) check(`${what}: every recording is shown, and no badge`, list(see(o).hidden) === '' && (o.asks || !see(o).merged.size), list(see(o).hidden));
check('…while an older one in another account changes nothing', list(see({ listed: [...all, note('cal', A2, { accountId: 'home' })] }).hidden) === 'meet-a,meet-b');
check('recorded on this Mac: never hidden, the other one is', list(see({ local: ['meet-a'] }).hidden) === 'meet-b', list(see({ local: ['meet-a'] }).hidden));
check('the note of a merged recording\'s event is another Mac\'s: shown', list(see({ listed: [all[0], note('meet-a', LATER), all[2]] }).hidden) === 'meet-b');
check('…also when it is one of two, in another account', list(see({ listed: [...all, note('meet-a', LATER, { accountId: 'home' })] }).hidden) === 'meet-b');
check('a merge does not hide its own note', list(see({ marks: [mark({ hides: [{ eventId: 'cal', at: A1 }] })] }).hidden) === '');
check('asked: the merged note says so', see({ asks: [ask()] }).merged.get('cal').unmerging === true && see().merged.get('cal').unmerging === false);
check('asked for an earlier merge of the same recordings: the new one stays merged', list(see({ asks: [ask({ mergeId: S.mergeIdOf('2026-12-20_0958__Club__meet-a', 110) })] }).hidden) === 'meet-a,meet-b');

const mn = S.mergeMarkName('cal/1 x', 'dev_1'), an = S.unmergeAskName('cal/1 x', 'dev_2', 'dev_1');
check('file names: safe, told apart, not the archive\'s', S.isMergeSyncName(mn) && S.isMergeSyncName(an) && mn !== an && ![mn, an].some((n) => n.startsWith('meet__') || /[/ ]/.test(n)) && !S.isMergeSyncName('meet__cal.meta.json'), [mn, an]);
check('a mark\'s event is told from its name, not from part of it', S.isMarkFor(S.mergeMarkName('cal', 'd-1'), 'cal') && !S.isMarkFor(S.mergeMarkName('cal.x', 'd-1'), 'cal') && !S.isMarkFor(S.mergeMarkName('cal-2', 'd-1'), 'cal'));
const parsed = S.parseMergeSync(mn, JSON.stringify(mark())), askBack = S.parseMergeSync(an, JSON.stringify(ask()));
check('written and read back the same', JSON.stringify(parsed.mark) === JSON.stringify(mark()) && JSON.stringify(askBack.ask) === JSON.stringify(ask()), { parsed, askBack });
check('broken, half-written, or from a later version: says nothing', ['', '{', 'null', '[]', JSON.stringify(mark({ v: 2 })), JSON.stringify(mark({ hides: 'x' })), JSON.stringify(mark({ mergeId: '' }))].every((t) => S.parseMergeSync(mn, t) === null) && S.parseMergeSync(an, JSON.stringify(ask({ askedAt: null }))) === null);
check('one bad entry in the list of recordings: only that one is dropped', S.parseMergeSync(mn, JSON.stringify(mark({ hides: [null, { eventId: 'x' }, { eventId: 'meet-a', at: A2 }] }))).mark.hides.length === 1);

// ── several Macs on one Drive ────────────────────────────────────────────
{
  // acct → name → body. A Mac is signed in to some accounts; `down` = accounts it can't reach; `failAfter` = quits after n changes.
  const accts = { work: new Map(), home: new Map() };
  let clock = 1_000_000;
  const born = new Map(), wrote = new Map();   // Drive's createdTime, kept when a file is written again; its modifiedTime
  const transcriptName = (ev) => `meet__${ev}.transcript.txt`;
  const write = (a, n, b) => { if (!accts[a].has(n)) born.set(a + n, ++clock); wrote.set(a + n, ++clock); accts[a].set(n, b); };
  const upload = (text, a = 'home', ev = 'cal') => write(a, transcriptName(ev), text);
  let turn = async () => {};   // whose turn it is, when two run at once
  const mac = (deviceId, signedIn, merges = []) => {
    const m = { deviceId, hostname: deviceId.toUpperCase(), merges: () => m.list, list: merges, down: [], busy: false, undone: [], failAfter: Infinity, log: () => {}, transcriptName, now: () => clock, wait: async () => { clock++; } };
    const at = (a) => { if (m.down.includes(a)) throw new Error('offline'); return accts[a]; };
    const change = () => { if (m.failAfter-- <= 0) throw new Error('quit'); };
    m.unmerge = async (ev) => { if (m.busy) return false; m.undone.push(ev); m.list = m.list.filter((x) => x.eventId !== ev); return true; };
    m.drive = {
      accountIds: () => signedIn, list: async (a) => { await turn(m); return [...at(a).keys()].filter((n) => { const left = m.lag?.get(a + n) ?? 0; if (left > 0) m.lag.set(a + n, left - 1); return left <= 0; }).map((n) => ({ id: n, name: n, createdTime: new Date(born.get(a + n)).toISOString(), modifiedTime: new Date(wrote.get(a + n)).toISOString() })); },
      read: async (a, n) => { if (m.unread?.test(n)) throw new Error('503'); return at(a).get(n); }, put: async (a, n, b) => { await turn(m); change(); at(a); write(a, n, b); }, remove: async (a, n) => { await turn(m); change(); at(a).delete(n); },
    };
    return m;
  };
  const merge = (n = 111, more = {}) => ({ eventId: 'cal', mergeId: S.mergeIdOf('k', n), accountId: 'home', owes: false, ending: false, fresh: false, hash: () => H('merged'), parts: [{ eventId: 'meet-a', hashes: () => [H('a')] }, { eventId: 'meet-b', hashes: () => [H('b'), H('b before')] }], ...more });
  // What a Mac's list leaves out, read the way the list reads it: newest note first.
  const seen = async (m) => { const marks = [], asks = [], rows = []; for (const a of m.drive.accountIds()) { const l = await m.drive.list(a); for (const f of l) { const ev = /^meet__(.+)\.transcript\.txt$/.exec(f.name)?.[1]; if (ev) rows.push(note(ev, f.modifiedTime, { accountId: a })); } const f = await Y.readMergeFiles(l, (i) => m.drive.read(a, i)); marks.push(...f.marks.map((x) => ({ accountId: a, mark: x.mark }))); asks.push(...f.asks.map((x) => x.ask)); } rows.sort((x, y) => y.transcriptAt.localeCompare(x.transcriptAt)); return S.mergesSeen(rows, marks, asks, new Set(), m.deviceId); };
  const hidden = async (m) => list((await seen(m)).hidden);
  const names = () => [...accts.work.keys(), ...accts.home.keys()].filter((n) => n.startsWith('note-')).length;
  const clear = () => { accts.work.clear(); accts.home.clear(); };
  // The merged note is in `home`; its first recording's own note is in `work`.
  const start = () => { clear(); upload('a', 'work', 'meet-a'); upload('b', 'home', 'meet-b'); upload('merged'); return { m5: mac('m5', ['work', 'home'], [merge()]), mini: mac('mini', ['work', 'home']), air: mac('air', ['home']) }; };
  const waitsFor = async (m, merged = false, a = 'home') => (await Y.otherMacsMerge('cal', a, merged, m))?.hostname ?? null;

  let { m5, mini, air } = start();
  m5.list = [merge(111, { accountId: null })];
  await Y.syncMerges(m5);
  check('a merge made before (0.8.69) is told by the next run, in the account that has its note', names() === 1 && await hidden(mini) === 'meet-a,meet-b' && await hidden(air) === 'meet-b', [names(), await hidden(mini), await hidden(air)]);
  const again = await Y.syncMerges(m5);
  check('…and nothing is written again when nothing changed', again.written === 0 && again.removed === 0, again);
  await Y.syncMerges(mini);
  check('another Mac\'s run touches none of it', names() === 1);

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
  check('merged again before the request was seen: the new merge stays, the old request goes', re.unmerged.length === 0 && m5.list.length === 1 && await hidden(mini) === 'meet-a,meet-b' && names() === 1, { re, n: names() });
  accts.home.set(S.unmergeAskName('cal', 'm5', 'air'), JSON.stringify(ask({ mergeId: 'long gone' }))); born.set('home' + S.unmergeAskName('cal', 'm5', 'air'), 1); wrote.set('home' + S.unmergeAskName('cal', 'm5', 'air'), 1);
  await Y.syncMerges(m5);
  check('a request for a merge that is gone, mark and all: taken away', names() === 1, names());

  // cut short after every single change, then run again
  let ok = true, runs = 0;
  for (let n = 0; n < 10; n++) {
    ({ m5, mini, air } = start());
    m5.failAfter = n; await Y.syncMerges(m5).catch(() => {}); m5.failAfter = Infinity; await Y.syncMerges(m5);
    ok &&= names() === 1 && await hidden(mini) === 'meet-a,meet-b';
    await Y.askToUnmerge('cal', undefined, mini);
    m5.failAfter = n; await Y.syncMerges(m5).catch(() => {}); m5.failAfter = Infinity;
    ok &&= await hidden(mini) === '' && await hidden(air) === '';      // half-way: too many rows, never too few
    await Y.syncMerges(m5);
    ok &&= names() === 0 && m5.undone.length === 1; runs++;
  }
  check(`cut short after each change (${runs} points): the next run finishes, and no recording is missing meanwhile`, ok, { n: names(), undone: m5.undone });

  // ── which note is there ──
  ({ m5, mini, air } = start());
  await Y.syncMerges(m5); upload('mini\'s recording');
  const over = [await hidden(mini), await waitsFor(mini)];
  const gone = await Y.syncMerges(m5);
  check('another note took its place on Drive: its recordings are shown, and nobody waits for it, at once; then its mark goes', over.join() === ',' && names() === 0 && gone.removed === 1, { over, gone, n: names() });
  const quiet = await Y.syncMerges(m5);
  check('…and stays away', quiet.written === 0 && quiet.removed === 0 && names() === 0, quiet);
  upload('merged'); await Y.syncMerges(m5);
  check('…until the merged note is there again', await hidden(mini) === 'meet-a,meet-b', await hidden(mini));
  accts.home.delete(transcriptName('cal'));
  const del = [await waitsFor(mini), await hidden(mini)]; await Y.syncMerges(m5);
  check('the merged note is deleted from Drive: nobody waits for it, its recordings are shown, its mark goes', del.join() === ',' && names() === 0, { del, n: names() });
  ({ m5, mini, air } = start()); accts.home.delete(transcriptName('cal')); m5.list = [merge(111, { fresh: true })];
  await Y.syncMerges(m5);
  check('…but one uploaded just now, that Drive does not list yet, keeps its place', await waitsFor(mini) === 'M5' && names() === 1);
  ({ m5, mini, air } = start()); await Y.syncMerges(m5); upload('merged');
  const mid = await hidden(mini); await Y.syncMerges(m5);
  check('uploaded again by the same Mac: shown until it has looked, then hidden again', mid === '' && await hidden(mini) === 'meet-a,meet-b', mid);
  ({ m5, mini, air } = start()); upload('mini\'s longer recording', 'home', 'meet-b'); await Y.syncMerges(m5);
  check('the note of a merged recording\'s event is another Mac\'s: that one is never hidden', await hidden(mini) === 'meet-a', await hidden(mini));
  ({ m5, mini, air } = start()); upload('b before', 'home', 'meet-b'); await Y.syncMerges(m5);
  check('…while an earlier transcript of the same recording is still its own', await hidden(mini) === 'meet-a,meet-b', await hidden(mini));
  ({ m5, mini, air } = start()); m5.down = ['work']; await Y.syncMerges(m5);
  const partly = await hidden(mini); m5.down = []; await Y.syncMerges(m5); m5.down = ['work']; await Y.syncMerges(m5);
  check('the account of one recording can\'t be reached: that one is shown; once known, it stays known', partly === 'meet-b' && await hidden(mini) === 'meet-a,meet-b', { partly, now: await hidden(mini) });

  // ── the note is still on its way ──
  ({ m5, mini, air } = start()); accts.home.delete(transcriptName('cal')); m5.list = [merge(111, { owes: true })];
  await Y.syncMerges(m5);
  check('the merged note still has to go up: nothing hidden, others wait for it — in that account only', names() === 1 && await hidden(mini) === '' && await waitsFor(mini) === 'M5' && await waitsFor(mini, false, 'work') === null);
  clock += S.MERGE_PENDING_MS + 1;
  check('…not for longer than a day', await waitsFor(mini) === null && await waitsFor(mini, true) === null);
  ({ m5, mini, air } = start()); m5.list = [merge(111, { ending: true })];
  await Y.syncMerges(m5);
  check('being unmerged: nothing hidden', names() === 1 && await hidden(mini) === '');

  ({ m5, mini, air } = start());
  air.down = ['home'];
  const off = await Y.askToUnmerge('cal', undefined, air);
  check('asked while offline: refused, and it says why', !off.ok && /could not be reached/.test(off.error), off);
  air.down = [];
  const none = await Y.askToUnmerge('other', undefined, air);
  check('asked for a note no Mac merged: refused', !none.ok && /no other Mac/.test(none.error), none);

  // ── two Macs merging into one event at the same moment: many orders of their Drive calls ──
  const race = async (order, a, b) => {
    clear();
    const waiting = new Map(); let k = 0;
    turn = (m) => new Promise((r) => waiting.set(m, r));
    const done = new Set(), out = new Map();
    for (const m of [a, b]) void Y.claimMerge('cal', 'home', m).then((r) => { out.set(m, r); done.add(m); });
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
  for (let order = 0; order < 2048; order++) { const w = await race(order, mac('m5', ['work', 'home']), mac('mini', ['home'])); wins[w] = (wins[w] ?? 0) + 1; }
  check('two Macs merge into one event at once, 2,048 orders of their Drive calls: never both', !wins[2], wins);
  check('…and one of them does get to', !wins[0], wins);

  const claim = (m, ev = 'cal') => Y.claimMerge(ev, 'home', m);
  ({ m5, mini, air } = start());
  await Y.syncMerges(m5);
  const late = await claim(mini);
  check('merged on another Mac already: refused, it names that Mac, and takes its own claim back', !late.ok && /M5 has already merged/.test(late.refused) && names() === 1, { late, n: names() });
  const same = await claim(m5);
  check('this Mac merges its own again: it keeps its place', same.ok && names() === 1, same);
  mini.down = ['work'];
  check('an account that has nothing to do with it can\'t be reached: no matter', /M5 has already merged/.test((await claim(mini)).refused) && await waitsFor(mini) === 'M5'); mini.down = [];
  clear();
  await claim(mini);                       // …and yCal quits there
  const soon = await claim(air);
  clock += S.MERGE_CLAIM_MS + 1;
  const later = await claim(air);
  check('a claim left by a quit holds the others off for half an hour, no longer', !soon.ok && /is merging/.test(soon.refused) && later.ok, { soon, later });
  const back = await claim(mini);
  check('…and the Mac that left it goes to the back of the line', !back.ok, back);
  clear(); air.list = []; mini.list = [];
  await claim(mini); mini.list = [merge(5, { owes: true })];   // merged, then cut off from Drive
  clock += S.MERGE_CLAIM_MS + 1;
  await claim(air); air.list = [merge(6, { owes: true })]; await Y.syncMerges(air);
  await Y.syncMerges(mini);
  check('…also when it had merged by then, and only fills its claim in now', await waitsFor(mini, true) === 'AIR' && await waitsFor(air, true) === null);
  clear(); mini.down = ['home'];
  const cut = await claim(mini); mini.down = [];
  check('the account can\'t be reached: refused, nothing left behind', !cut.ok && /could not be checked/.test(cut.refused) && names() === 0, { cut, n: names() });
  mini.list = []; mini.lag = new Map([['homenote-merge.cal.mini.json', 2]]);
  const slow = await claim(mini);
  check('Drive lists the new mark a little late: waited for', slow.ok, slow);
  await Y.syncMerges(mini);
  check('a claim under way is not swept as a merge that is gone', names() === 1, names());

  // ── asked before an upload ──
  ({ m5, mini, air } = start());
  const free = await waitsFor(mini);
  await Y.syncMerges(m5);
  check('before an upload: nobody merged → goes; merged on another Mac → waits; this Mac\'s own merge, another event → goes',
    free === null && await waitsFor(mini) === 'M5' && await waitsFor(m5) === null && await Y.otherMacsMerge('cal-2', 'home', false, mini) === null);
  check('merged here with no mark yet, and another Mac has one: that Mac was first', await waitsFor(mini, true) === 'M5' && await waitsFor(m5, true) === null);
  mini.list = [merge(5, { hash: () => H('mini\'s') , owes: true })];
  await Y.syncMerges(mini);
  check('merged on both all the same: only the one whose note is not there waits', await waitsFor(m5, true) === null && await waitsFor(mini, true) === 'M5');
  mini.down = ['home'];
  let threw = 0; for (const merged of [true, false]) { try { await waitsFor(mini, merged); } catch { threw++; } }
  check('the account can\'t be asked: it waits, as the upload could not go there either', threw === 2); mini.down = [];

  // ── who is asked to unmerge ──
  const one = await Y.askToUnmerge('cal', undefined, air);
  await Y.syncMerges(mini); await Y.syncMerges(m5);
  check('two Macs merged into one event: the one whose note is on Drive is asked, the other is left alone', one.on === 'M5' && m5.undone.length === 1 && mini.undone.length === 0, { one, m5: m5.undone, mini: mini.undone });
  ({ m5, mini, air } = start());
  await Y.syncMerges(m5); mini.list = [merge(5, { hash: () => H('mini\'s'), owes: true })]; await Y.syncMerges(mini);
  const a1 = await Y.askToUnmerge('cal', merge().mergeId, air), a2 = await Y.askToUnmerge('cal', merge(5).mergeId, air), a3 = await Y.askToUnmerge('cal', 'gone', air);
  await Y.syncMerges(mini); await Y.syncMerges(m5);
  check('…asked by name for one and then the other: neither request replaces the other; one that is gone is refused', a1.on === 'M5' && a2.on === 'MINI' && !a3.ok && m5.undone.length === 1 && mini.undone.length === 1 && names() === 0, { a1, a2, a3, n: names() });
  ({ m5, mini, air } = start());
  mini.list = [merge(5, { hash: () => H('mini\'s'), owes: true })]; await Y.syncMerges(mini); await Y.syncMerges(m5);
  check('merged on both, and the one whose note is not there has the older mark: it still waits', await waitsFor(mini, true) === 'M5' && await waitsFor(m5, true) === null);
  ({ m5, mini, air } = start()); accts.home.delete(transcriptName('cal')); m5.list = [merge(111, { owes: true })]; await Y.syncMerges(m5);
  check('merged here with no mark yet, and another Mac\'s note is still on its way: that Mac was first', await waitsFor(mini, true) === 'M5' && await waitsFor(m5, true) === null);
  // the event has a merged note in each of two accounts
  ({ m5, mini, air } = start());
  mini.list = [merge(5, { accountId: 'work', hash: () => H('mini\'s'), parts: [{ eventId: 'meet-c', hashes: () => [H('c')] }] })];
  upload('c', 'work', 'meet-c'); upload('mini\'s', 'work'); await Y.syncMerges(m5); await Y.syncMerges(mini);
  const both = mac('fourth', ['work', 'home']), s1 = await seen(both), to = await Y.askToUnmerge('cal', s1.merged.get('cal').mergeId, both);
  check('a merged note of the event in each of two accounts: the list goes by the one it shows, badge, hidden recordings and request alike', list(s1.hidden) === 'meet-c' && s1.merged.get('cal').hostname === 'MINI' && to.on === 'MINI', { hidden: list(s1.hidden), to });

  // ── a mark is listed but can't be read just now ──
  ({ m5, mini, air } = start());
  await Y.syncMerges(m5);
  mini.unread = /note-merge\.cal\.m5/;
  const blind = await claim(mini), other2 = await claim(mini, 'cal-2');
  const waits = []; for (const merged of [true, false]) { try { waits.push(await waitsFor(mini, merged)); } catch { waits.push('waits'); } }
  check('another Mac\'s mark can\'t be read: not taken for "no merge" — a merge is refused, an upload waits; other events go on', !blind.ok && /could not be read/.test(blind.refused) && other2.ok && waits.join() === 'waits,waits' && await Y.otherMacsMerge('cal-2', 'home', true, mini) === null, { blind, other2, waits });
  clear(); mini.unread = null;
  await claim(mini); mini.unread = /mini/; mini.list = [merge(5, { owes: true })]; clock += S.MERGE_CLAIM_MS + 1;
  const born1 = born.get('homenote-merge.cal.mini.json'), r1 = await Y.syncMerges(mini); mini.unread = null; await Y.syncMerges(mini);
  check('this Mac\'s own expired claim can\'t be read: not written over, which would keep its old place in line', r1.written === 0 && r1.unreachable > 0 && born.get('homenote-merge.cal.mini.json') > born1, r1);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
