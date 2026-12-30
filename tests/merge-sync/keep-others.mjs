// `ycal recorder rehome` and `backfill` on one of several Macs that share one Drive.
//
//   npm run test:keep-others
//
// The way this is wrong: a repair command writes over, or deletes, another
// Mac's note of the same meeting, and nobody asked for that. A recorded the
// meeting too, B runs the command. In rehome the event is acct2's.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { AR, MR, REC, USERDATA, YCAL, body, cleanup, drive, on, reset, retry, signed, take, time } from './macs.mjs';

let pass = 0, fail = 0;
const check = (name, ok, got) => { if (ok) { pass++; console.log(`ok       ${name}`); } else { fail++; console.error(`FAIL     ${name}\n  got ${JSON.stringify(got)}`); } };
fs.writeFileSync(path.join(YCAL, 'post-meet.sh'), `#!/bin/sh
base="\${1%.m4a}"
[ -f "$base.transcript.txt" ] || printf '[00:01] Me: mac-B made again\\n' > "$base.transcript.txt"
printf '## TL;DR\\nmac-B summary made again\\n' > "$base.summary.md"
echo "$base.summary.md"
`, { mode: 0o755 });
const BIG = 1_300_000, KINDS = ['transcript.txt', 'summary.md', 'audio.m4a', 'meta.json'];
const F = (acct, k) => `${acct === 'acct' ? '' : `${acct}|`}meet__cal.${k}`;
const uuidA = '11111111-1111-4111-8111-111111111111';
/** A's note; its recording is the smaller one, so the size alone would let B's over it. */
const theirs = (size = 5000) => { const f = { 'transcript.txt': '[00:01] Me: said on mac-A\n', 'summary.md': 'summary by mac-A', 'audio.m4a': 'a'.repeat(size) }; return { ...f, 'meta.json': JSON.stringify({ eventId: 'cal', title: 'Club', accountId: 'acct', uploadedAt: new Date().toISOString(), sizes: { transcript: f['transcript.txt'].length, summary: f['summary.md'].length, audio: size }, audioBytes: size, hostname: 'mac-A', deviceId: uuidA }) }; };
const put = (acct, files, kinds = KINDS) => { for (const k of kinds) drive.put(F(acct, k), files[k]); };
const marker = (stem) => path.join(REC, `${stem}.keep-others.json`);
const whole = (acct, files, kinds = KINDS) => kinds.every((k) => body(F(acct, k)) === files[k]);
const at = (acct) => [...drive.keys()].filter((k) => k.startsWith(F(acct, ''))).map((k) => k.replace(F(acct, ''), '')).sort().join();
const by = (acct) => /mac-([AB])/.exec(body(F(acct, 'transcript.txt')))?.[1] ?? '-';
const rlog = () => { try { return fs.readFileSync(path.join(process.env.HOME, 'Library/Logs/yCal/recorder.log'), 'utf8'); } catch { return ''; } };
/** Until the queue has been still for a while: the commands answer before their work is done. */
const settle = async () => { for (let n = -1, same = 0; same < 6;) { await new Promise((r) => setTimeout(r, 25)); const now = drive.calls.length + rlog().length; same = now === n ? same + 1 : 0; n = now; } };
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
  start(); await mineIn('acct'); drive.hook = (op, n) => { if (op === 'upsert' && /summary/.test(n)) throw new Error('timeout'); };
  await rehome(); drive.hook = null; const kept = by('acct'); time.off += 60_000; const f = theirs(); put('acct2', f); time.off += 60_000; await retry(); await settle();
  check('rehome half-way, then another Mac uploads: the retry leaves that note alone', kept === 'B' && whole('acct2', f) && by('acct') === 'B', { kept, b: KINDS.map((k) => body(F('acct2', k)).slice(0, 30)) });
}
{
  start(); await mineIn('acct'); drive.away.add('acct2'); drive.hook = () => {}; const f = theirs(); const go = MR.rehomeArchives(['cal']); const [p] = await go; await settle(); drive.away.clear(); drive.hook = null;
  check('rehome, the right account does not answer: nothing deleted', p.action === 'could-not-check' && by('acct') === 'B' && f, { p });
}
{
  start(); const stem = await mineIn('acct'); const [p] = await MR.rehomeArchives(['cal'], { dryRun: true }); await settle();
  check('rehome --dry-run writes nothing, here or on Drive', p.action === 'move' && by('acct') === 'B' && at('acct2') === '' && !fs.existsSync(marker(stem)), { p });
}
{
  start(); await mineIn('acct'); take('1101', 'late', { size: 9000 }); await retry(); const had = [...drive.keys()].filter((k) => k.includes('meet__late.')).length;
  drive.hook = (op) => { if (op === 'upsert') { drive.hook = null; for (const n of fs.readdirSync(REC)) if (n.includes('__late.')) fs.rmSync(path.join(REC, n)); } };
  const ps = await MR.rehomeArchives(['cal', 'late']); await settle(); const now = [...drive.keys()].filter((k) => k.includes('meet__late.'));
  check('rehome of two, the second recording is deleted while the first goes up: its note stays where it is', ps[1].action === 'move' && had === 4 && now.length === 4 && now.every((k) => !k.includes('|')) && by('acct2') === 'B', { ps, now });
}

// ── backfill ─────────────────────────────────────────────────────────────
const local = (how) => take('1001', 'cal', { size: BIG, pending: false, summary: how === 'note' });   // --reprocess: no transcript yet
const make = (how) => { const s = local(how); if (how !== 'note') fs.rmSync(path.join(REC, `${s}.transcript.txt`)); return s; };
const backfill = (how) => MR.backfillArchive({ reprocess: how !== 'note' });
for (const how of ['note', 'reprocess']) {
  const cmd = how === 'note' ? 'backfill' : 'backfill --reprocess';
  {
    start(); const s = make(how); const r = await backfill(how); await settle();
    check(`${cmd}: a recording Drive has nothing of goes up, and is an ordinary one again`, !fs.existsSync(marker(s)) && (how === 'note' ? r.uploaded : r.needsReprocess).length === 1 && by('acct2') === 'B' && at('acct2').split(',').length === 4, { r, b: at('acct2') });
  }
  for (const acct of ['acct2', 'acct']) {
    let n = 0, bad = [], did;
    do {
      start(); make(how); const f = theirs();
      did = await before(++n, () => put(acct, f), () => backfill(how));
      if (did && !whole(acct, f)) bad.push([n, did, KINDS.filter((k) => body(F(acct, k)) !== f[k]).join()]);
    } while (did);
    check(`${cmd}, another Mac uploads its note to ${acct === 'acct' ? 'another account' : 'that account'} before each of ${n - 1} requests in turn: it is whole every time`, n > 8 && bad.length === 0, bad);
  }
  {
    start(); make(how); const f = theirs(); put('acct2', f, ['transcript.txt', 'audio.m4a', 'meta.json']); await backfill(how); await settle();
    check(`${cmd}, another Mac's note has no summary yet: it stays`, whole('acct2', f, ['transcript.txt', 'audio.m4a', 'meta.json']) && !drive.has(F('acct2', 'summary.md')), { b: at('acct2') });
  }
  for (const [what, size] of [['smaller', 5000], ['bigger', BIG * 2]]) {
    start(); make(how); const f = theirs(size); put('acct2', f, ['audio.m4a', 'meta.json']); await backfill(how); await settle();
    check(`${cmd}, another Mac has only its recording there, a ${what} one: ${what === 'bigger' ? 'it stays' : 'the finished note replaces it, as ever'}`, what === 'bigger' ? whole('acct2', f, ['audio.m4a', 'meta.json']) && by('acct2') === '-' : by('acct2') === 'B', { b: at('acct2') });
  }
  for (const asks of ['Reprocess', 'Re-summarize']) {
    start(); const s = make(how); drive.hook = (op, n) => { if (op === 'upsert' && /summary/.test(n)) throw new Error('timeout'); };
    await backfill(how); await settle(); drive.hook = null; time.off += 60_000; const f = theirs(); put('acct2', f); time.off += 60_000; await retry(); await settle();
    const left = whole('acct2', f); await MR[asks === 'Reprocess' ? 'reprocessRecording' : 'resummarizeRecording']('cal', path.join(REC, `${s}.m4a`), 'Club', 'acct2'); await settle();
    check(`${cmd} half-way, then another Mac uploads: the retry leaves that note alone; the user's own ${asks} replaces it`, left && by('acct2') === 'B', { left, now: by('acct2') });
  }
  {
    start(); const s = make(how); let i = 0; drive.hook = () => { if (++i === 3) for (const n of fs.readdirSync(REC)) fs.rmSync(path.join(REC, n)); };
    await backfill(how); await settle(); drive.hook = null;
    check(`${cmd}, the recording is deleted before its turn: nothing goes up`, at('acct2') === '' && at('acct') === '' && s, { b: at('acct2') });
  }
}

cleanup();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
