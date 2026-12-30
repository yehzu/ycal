// `ycal recorder rehome` and `backfill` on one of several Macs that share one Drive.
//
//   npm run test:keep-others
//
// The way this is wrong: a repair command writes over, or deletes, another
// Mac's note of the same meeting, and nobody asked for that. A recorded the
// meeting too, B runs the command. In rehome the event is acct2's.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { CLI, MR, REC, USERDATA, body, cleanup, drive, on, reset, retry, signed, take, time } from './macs.mjs';

let pass = 0, fail = 0;
const check = (name, ok, got) => { if (ok) { pass++; console.log(`ok       ${name}`); } else { fail++; console.error(`FAIL     ${name}\n  got ${JSON.stringify(got)}`); } };
const BIG = 1_300_000, KINDS = ['transcript.txt', 'summary.md', 'audio.m4a', 'meta.json'];
const F = (acct, k) => `${acct === 'acct' ? '' : `${acct}|`}meet__cal.${k}`;
const uuidA = '11111111-1111-4111-8111-111111111111';
/** A's note; its recording is the smaller one, so the size alone would let B's over it. */
const theirs = (size = 5000) => { const f = { 'transcript.txt': '[00:01] Me: said on mac-A\n', 'summary.md': 'summary by mac-A', 'audio.m4a': 'a'.repeat(size) }; return { ...f, 'meta.json': JSON.stringify({ eventId: 'cal', title: 'Club', accountId: 'acct', uploadedAt: new Date().toISOString(), sizes: { transcript: f['transcript.txt'].length, summary: f['summary.md'].length, audio: size }, audioBytes: size, hostname: 'mac-A', deviceId: uuidA }) }; };
const put = (acct, files, kinds = KINDS) => { for (const k of kinds) drive.put(F(acct, k), files[k]); };
const whole = (acct, files, kinds = KINDS) => kinds.every((k) => body(F(acct, k)) === files[k]);
const at = (acct) => [...drive.keys()].filter((k) => k.startsWith(F(acct, ''))).map((k) => k.replace(F(acct, ''), '')).sort().join();
const by = (acct) => /mac-([AB])/.exec(body(F(acct, 'transcript.txt')))?.[1] ?? '-';
const file = (stem, ext) => path.join(REC, `${stem}.${ext}`);
const settle = () => MR.repairsDone();
const start = () => { reset(); for (const m of ['A', 'B']) { on(m); fs.writeFileSync(path.join(USERDATA, 'settings.json'), JSON.stringify({ ui: { recordingUploadAudio: true } })); signed[m] = ['acct', 'acct2']; } on('B'); drive.owner = () => 'acct2'; };
const mineIn = async (acct) => { const stem = take('1001', 'cal', { size: 9000, acct }); await retry(); return stem; };
/** Runs `go`, with `then` just before request number `n` (a write or delete itself: Drive has no "if unchanged"). null = there was none. */
const before = async (n, then, go) => { let i = 0, did = null; drive.hook = (op, name) => { if (op === 'upsert' || op === 'delete') return; if (++i === n) { did = `${op} ${name}`; drive.hook = null; then(); } }; await go(); await settle(); drive.hook = null; return did; };

// ── rehome ───────────────────────────────────────────────────────────────
const rehome = async () => { const [p] = await MR.rehomeArchives(['cal']); await settle(); return p; };
{
  start(); await mineIn('acct'); const p = await rehome();
  check('rehome, this Mac\'s own: moved, and gone from the other account', p.action === 'move' && by('acct2') === 'B' && at('acct') === '' && at('acct2').split(',').length === 4, { p, a: at('acct'), b: at('acct2') });
}
{
  start(); take('1001', 'cal', { size: 9000, pending: false }); const f = theirs(); put('acct', f); const p = await rehome();
  check('rehome, the copy that would go is another Mac\'s: nothing moved, nothing deleted, and it says whose', p.action === 'other-mac' && p.notOurs.mac === 'mac-A' && p.notOurs.account === 'acct@example.com' && whole('acct', f) && at('acct2') === '', { p, b: at('acct2') });
}
{
  start(); await mineIn('acct'); const f = theirs(); put('acct2', f); const p = await rehome();
  check('rehome, the right account has another Mac\'s note: not written over, this Mac\'s stays where it is', p.action === 'other-mac' && p.notOurs.account === 'acct2@example.com' && whole('acct2', f) && by('acct') === 'B', { p, a: at('acct'), b: at('acct2') });
}
for (const acct of ['acct', 'acct2']) {
  start(); if (acct === 'acct2') await mineIn('acct'); else take('1001', 'cal', { size: 9000, pending: false }); const f = theirs(); put(acct, f, ['transcript.txt', 'summary.md']); const p = await rehome();
  check(`rehome, it can't be told whose the note in ${acct} is: nothing moved`, p.action === 'other-mac' && p.notOurs.mac === null && whole(acct, f, ['transcript.txt', 'summary.md']), { p });
}
for (const [what, stop, plan] of [
  ['when it is asked whose the notes are', (op) => op === 'read', 'could-not-check'],
  ['once this Mac\'s is up in the right account', () => drive.has(F('acct2', 'meta.json')), 'move'],
]) {
  start(); await mineIn('acct'); drive.hook = (op) => { if (stop(op)) throw new Error('timeout'); }; const p = await rehome(); drive.hook = null;
  check(`rehome, Drive stops answering ${what}: the copy in the other account stays`, p.action === plan && at('acct').split(',').length === 4 && at('acct2') === (plan === 'move' ? at('acct') : ''), { p, a: at('acct'), b: at('acct2') });
}
for (const acct of ['acct2', 'acct']) {
  let n = 0, bad = [], did;
  do {
    start(); await mineIn('acct'); drive.calls.length = 0; const f = theirs();
    did = await before(++n, () => put(acct, f), () => MR.rehomeArchives(['cal']));
    if (did && !whole(acct, f)) bad.push([n, did, KINDS.filter((k) => body(F(acct, k)) !== f[k]).join()]);
  } while (did);
  check(`rehome, another Mac uploads its note to ${acct === 'acct' ? 'the account it is moved from' : 'the right account'} before each of ${n - 1} requests in turn: it is whole every time`, n > 15 && bad.length === 0, bad);
}
{
  start(); const stem = await mineIn('acct'); drive.hook = (op, n) => { if (op === 'upsert' && /summary/.test(n)) throw new Error('timeout'); };
  await rehome(); drive.hook = null; const kept = by('acct'), marked = fs.existsSync(file(stem, 'upload-pending.json')); drive.calls.length = 0; await retry(); const quiet = drive.calls.length === 0; const p = await rehome();
  check('rehome half-way: the copy stays, nothing is tried again by itself, and running it again finishes', kept === 'B' && !marked && quiet && p.action === 'move' && by('acct2') === 'B' && at('acct') === '' && at('acct2').split(',').length === 4, { kept, marked, quiet, p, b: at('acct2') });
}
{
  start(); await mineIn('acct'); drive.hook = (op, n) => { if (op === 'upsert' && /summary/.test(n)) throw new Error('timeout'); };
  await rehome(); drive.hook = null; const f = theirs(); put('acct2', f); await retry(); const p = await rehome();
  check('rehome half-way, then another Mac uploads: neither the sweep nor running it again touches that note', p.action === 'other-mac' && whole('acct2', f) && by('acct') === 'B', { p });
}
{
  let n = 0, bad = [], did; const kinds = ['audio.m4a', 'meta.json'];
  do {
    start(); await mineIn('acct'); drive.calls.length = 0; const f = theirs(BIG);
    did = await before(++n, () => put('acct2', f, kinds), () => MR.rehomeArchives(['cal']));
    if (did && !whole('acct2', f, kinds)) bad.push([n, did]);
  } while (did);
  check(`rehome, another Mac has a bigger recording, no text yet, put there before each of ${n - 1} requests in turn: it is whole every time`, n > 15 && bad.length === 0, bad);
}
{
  start(); await mineIn('acct'); drive.away.add('acct2'); drive.hook = () => {}; const f = theirs(); const go = MR.rehomeArchives(['cal']); const [p] = await go; await settle(); drive.away.clear(); drive.hook = null;
  check('rehome, the right account does not answer: nothing deleted', p.action === 'could-not-check' && by('acct') === 'B' && f, { p });
}
{
  start(); await mineIn('acct'); const [p] = await MR.rehomeArchives(['cal'], { dryRun: true }); await settle();
  check('rehome --dry-run writes nothing, here or on Drive', p.action === 'move' && by('acct') === 'B' && at('acct2') === '', { p });
}
for (const gone of ['', '.m4a']) {
  start(); await mineIn('acct'); take('1101', 'late', { size: 9000 }); await retry(); const had = [...drive.keys()].filter((k) => k.includes('meet__late.')).length;
  drive.hook = (op) => { if (op === 'upsert') { drive.hook = null; for (const n of fs.readdirSync(REC)) if (n.includes(`__late${gone || '.'}`)) fs.rmSync(path.join(REC, n)); } };
  const ps = await MR.rehomeArchives(['cal', 'late']); await settle(); const now = [...drive.keys()].filter((k) => k.includes('meet__late.'));
  check(`rehome of two, the second recording${gone && '\'s sound'} is deleted while the first goes up: its note stays where it is`, ps[1].action === 'move' && had === 4 && now.length === 4 && now.every((k) => !k.includes('|')) && by('acct2') === 'B', { ps, now });
}

// ── backfill ─────────────────────────────────────────────────────────────
const make = () => take('1001', 'cal', { size: BIG, pending: false });
/** A second meeting, whose turn comes after the first one's (newest file first). */
const later = () => fs.utimesSync(file(take('1101', 'late', { size: BIG, pending: false }), 'm4a'), 1, 1);
const backfill = async (opts) => { const r = await MR.backfillArchive(opts); await settle(); return r; };
{
  start(); const s = make(); const r = await backfill();
  check('backfill: a finished note Drive has nothing of goes up', r.uploaded.length === 1 && r.left.length === 0 && by('acct2') === 'B' && at('acct2').split(',').length === 4 && !fs.existsSync(file(s, 'upload-pending.json')), { r, b: at('acct2') });
}
{
  start(); make(); const r = await backfill({ dryRun: true });
  check('backfill --dry-run writes nothing', r.uploaded.length === 1 && drive.size === 0, { r });
}
for (const acct of ['acct2', 'acct']) {
  let n = 0, bad = [], did;
  do {
    start(); make(); const f = theirs();
    did = await before(++n, () => put(acct, f), () => backfill());
    if (did && !whole(acct, f)) bad.push([n, did, KINDS.filter((k) => body(F(acct, k)) !== f[k]).join()]);
  } while (did);
  check(`backfill, another Mac uploads its note to ${acct === 'acct' ? 'another account' : 'that account'} before each of ${n - 1} requests in turn: it is whole every time`, n > 8 && bad.length === 0, bad);
}
{
  // The first one's upload is when the second's turn has not come yet.
  start(); make(); later(); const f = theirs();
  drive.hook = (op) => { if (op === 'upsert') { drive.hook = null; for (const k of KINDS) drive.put(`meet__late.${k}`, f[k]); } };
  const r = await backfill(); const up = [...drive.keys()].filter((k) => k.startsWith('acct2|') && k.includes('meet__late.'));
  check('backfill of two, another Mac\'s note of the second lands in another account while the first goes up: the second is not sent', r.uploaded.length === 2 && by('acct2') === 'B' && up.length === 0 && KINDS.every((k) => body(`meet__late.${k}`) === f[k]), { r, up });
}
{
  start(); make(); later();
  drive.hook = (op) => { if (op === 'upsert') drive.away.add('acct'); };
  await backfill(); drive.hook = null; drive.away.clear(); const up = [...drive.keys()].filter((k) => k.includes('meet__late.'));
  check('backfill of two, an account stops answering before the second\'s turn: the second is not sent', by('acct2') === 'B' && up.length === 0, { up });
}
{
  start(); make(); const f = theirs(); put('acct2', f, ['transcript.txt', 'audio.m4a', 'meta.json']); await backfill();
  check('backfill, another Mac\'s note has no summary yet: it stays', whole('acct2', f, ['transcript.txt', 'audio.m4a', 'meta.json']) && !drive.has(F('acct2', 'summary.md')), { b: at('acct2') });
}
for (const [what, size] of [['smaller', 5000], ['bigger', BIG * 2]]) {
  start(); make(); const f = theirs(size); put('acct2', f, ['audio.m4a', 'meta.json']); await backfill();
  check(`backfill, another Mac has only its recording there, a ${what} one: ${what === 'bigger' ? 'it stays' : 'the finished note replaces it, as ever'}`, what === 'bigger' ? whole('acct2', f, ['audio.m4a', 'meta.json']) && by('acct2') === '-' : by('acct2') === 'B', { b: at('acct2') });
}
{
  start(); const s = make(); const fail = (op, n) => { if (op === 'upsert' && /summary/.test(n)) throw new Error('timeout'); };
  drive.hook = fail; await backfill(); drive.hook = null; const marked = fs.existsSync(file(s, 'upload-pending.json')); drive.calls.length = 0; await retry(); const quiet = drive.calls.length === 0; const r = await backfill();
  const again = r.uploaded.length === 1 && at('acct2').split(',').length === 4;
  start(); make(); drive.hook = fail; await backfill(); drive.hook = null; const f = theirs(); put('acct2', f); await retry(); await backfill();
  check('backfill half-way: nothing is tried again by itself, running it again finishes; if another Mac uploaded meanwhile, its note stays', !marked && quiet && again && whole('acct2', f), { marked, quiet, again, r });
}
{
  start(); make(); drive.owner = () => null; await backfill(); await retry();
  check('backfill, no account can see the event: nothing sent, nothing left to be tried', drive.size === 0 && !fs.readdirSync(REC).some((n) => n.endsWith('.upload-pending.json')), {});
}
{
  start(); const s = make(); let i = 0; drive.hook = () => { if (++i === 3) for (const n of fs.readdirSync(REC)) fs.rmSync(path.join(REC, n)); };
  await backfill(); drive.hook = null;
  check('backfill, the recording is deleted before its turn: nothing goes up', at('acct2') === '' && at('acct') === '' && s, { b: at('acct2') });
}
{
  // Deleted in Finder: without it there is no size to compare.
  start(); const s = make();
  let i = 0; drive.hook = () => { if (++i === 3) fs.rmSync(file(s, 'm4a')); };
  await backfill(); drive.hook = null;
  check('backfill, only the recording\'s sound is deleted before its turn: nothing goes up', drive.size === 0 && i >= 3, { b: at('acct2') });
}

// ── what both leave alone ────────────────────────────────────────────────
const J = (o) => JSON.stringify(o);
const states = {
  'no-transcript': (s) => fs.rmSync(file(s, 'transcript.txt')),
  'no-summary': (s) => fs.rmSync(file(s, 'summary.md')),
  'no-summary (one is due)': (s) => fs.writeFileSync(file(s, 'summary-pending.json'), J({ eventId: 'cal', attempts: 1 })),
  'being-processed': (s) => fs.writeFileSync(file(s, 'post-pending.json'), J({ eventId: 'cal' })),
  'waiting-for-upload': (s) => fs.writeFileSync(file(s, 'upload-pending.json'), J({ eventId: 'cal', title: 'Club', accountId: 'acct2' })),
  'meet-recording': (s) => fs.writeFileSync(file(s, 'meet-import.json'), J({})),
  'merged': (s) => fs.writeFileSync(file(s, 'merge.json'), J({ mergedAt: 1, segments: [] })),
  'merged (a part)': (s) => fs.writeFileSync(file(s, 'merged-into.json'), J({ primaryKey: 'x' })),
  'merged (its record can\'t be read)': (s) => fs.writeFileSync(file(s, 'merge.json'), '{'),
  'merged (another take of it)': () => { const o = take('0901', 'cal', { size: 10, pending: false }); fs.writeFileSync(file(o, 'merge.json'), J({ mergedAt: 1, segments: [] })); },
};
for (const [what, to] of Object.entries(states)) for (const cmd of ['backfill', 'rehome']) {
  const reason = what.split(' ')[0], snap = () => J([...drive].map(([k, v]) => [k, v.at]));
  const prep = async () => { start(); if (cmd === 'backfill') return make(); const s = take('1001', 'cal', { size: BIG }); await retry(); return s; };
  let s = await prep(); to(s); let was = snap();
  const r = cmd === 'backfill' ? (await backfill()).left[0] : (await rehome()).left;
  const listed = r?.reason === reason && !!r.why && !!r.todo && snap() === was;
  // ...and when it only becomes so while the command waits its turn.
  s = await prep(); take('0801', 'first', { size: BIG, pending: false }); if (cmd === 'rehome') { drive.owner = () => 'acct'; await MR.backfillArchive(); await settle(); drive.owner = () => 'acct2'; }
  const mine = () => J([...drive].filter(([k]) => k.includes('meet__cal.')).map(([k, v]) => [k, v.at])); was = mine(); let done = false;
  drive.hook = (op, n) => { if (!done && op === 'upsert' && n.includes('first')) { done = true; to(s); } };
  if (cmd === 'backfill') { fs.utimesSync(file(s, 'm4a'), 1, 1); await backfill(); } else { await MR.rehomeArchives(['first', 'cal']); await settle(); }
  drive.hook = null;
  check(`${cmd} leaves alone, and says why: ${what}; also when it becomes so before its turn`, listed && done && mine() === was, { r, done, same: mine() === was });
}
{
  // A merge finished by the user sends its own note later: the commands must not have started that.
  start(); const s = make(); fs.rmSync(file(s, 'summary.md')); await backfill(); await rehome();
  check('a recording left alone is not touched: no marker, no run', fs.readdirSync(REC).filter((n) => /pending|keep/.test(n)).length === 0, fs.readdirSync(REC));
}
{
  let err = null; const io = { out: { write() {} }, err: { write: (x) => { err = (err ?? '') + x; } } };
  start(); make(); const code = await CLI.runCli(['recorder', 'backfill', '--reprocess'], io.out, io.err).catch((e) => { err = String(e.message); return 1; }); await settle();
  check('backfill --reprocess is refused with what to do instead, and sends nothing', code !== 0 && /taken out/.test(err ?? '') && drive.size === 0, { code, err });
}

cleanup();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
