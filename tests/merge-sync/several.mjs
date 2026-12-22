// The same event merged, recorded and unmerged on more than one Mac.
//
//   npm run test:merge-sync
//
// The way this is wrong: a recording is missing from every list though no note
// on Drive holds it, one Mac's note is replaced by another's that came later,
// or a request to unmerge reaches the wrong Mac. A and B have recordings, C
// only looks. Files on Drive say which Mac wrote them (`mac-A`).
import * as fs from 'node:fs';
import * as path from 'node:path';
import { MR, REC, USERDATA, body, cleanup, drive, mergeInto, mergePlain, on, own, pendings, reset, retry, rowIds, rows, sync, take, time } from './macs.mjs';

let pass = 0, fail = 0;
const check = (name, ok, got) => { if (ok) { pass++; console.log(`ok       ${name}`); } else { fail++; console.error(`FAIL     ${name}\n  got ${JSON.stringify(got)}`); } };
const from = (k) => (k === 'meta.json' ? /"hostname": ?"([^"]+)"/ : /(mac-[A-D])/).exec(body(`meet__cal.${k}`))?.[1] ?? null;
// Whose note is there (a summary made by the stub names no Mac).
const whole = () => [...new Set(['transcript.txt', 'summary.md', 'meta.json'].map(from).filter(Boolean))].join();
const marks = () => [...drive.keys()].filter((n) => n.startsWith('note-')).map((n) => [n, body(n)]);
const settle = () => new Promise((r) => setTimeout(r, 300));
const seenByC = async () => { on('C'); return rowIds(); };
// Everything on Drive under its own id is listed on C, or in the note that is there for the event.
const missing = async () => { const ids = await seenByC(), t = body('meet__cal.transcript.txt'); return [...drive.keys()].map((n) => /^meet__(meet-\w+)\.meta/.exec(n)?.[1]).filter((x) => x && !ids.includes(x) && !(t.startsWith('[merged') && t.includes(`__${x}`))); };
const MIN = 60_000;

// ── both merged the same event ───────────────────────────────────────────
{
  // Before the update neither yCal left a mark; Drive has the later one's note.
  reset();
  const older = async (fn) => { drive.hook = (op, n) => { if (op === 'upsert' && n.startsWith('note-')) throw new Error('0.8.72 knows no marks'); }; await fn(); await sync(); drive.hook = null; };
  on('A'); const s = [take('0958', 'cal', { size: 1000 }), take('1049', 'meet-a')]; await retry(); await older(() => mergePlain(s));
  on('B'); const t = [take('0959', 'meet-c', { size: 1000 }), take('1050', 'meet-d')]; await retry();
  // …which 0.8.71 still put over the other's
  await older(async () => { await MR.mergeRecordingsCli(t, { dryRun: false, force: true, into: 'cal', title: 'Club', accountId: 'acct', hideSegments: true }); });
  const before = [whole(), (await missing()).length];
  const steps = [];
  for (const m of ['A', 'C', 'B', 'A', 'B']) { if (m !== 'C') { on(m); await sync(); await retry(); } steps.push(await missing()); }
  const ids = await seenByC(), hides = !ids.includes('meet-c') && !ids.includes('meet-d') && ids.includes('meet-a');
  check('both Macs had merged the event before the update, updated one after the other: no recording goes missing at any step; the note that is on Drive hides its own, the other hides nothing',
    before[0] === 'mac-B' && steps.every((x) => x.length === 0) && hides && whole() === 'mac-B' && marks().length === 1, { before, steps, ids, marks: marks() });
}

// ── cut off half-way for more than half an hour ──────────────────────────
for (const [a, b] of [[1000, 1000], [5000, 1000], [1000, 5000]]) {
  reset();
  on('A'); const s = [take('0958', 'meet-a', { size: a }), take('1049', 'meet-b')]; await retry();
  on('B'); const t = [take('0959', 'meet-c', { size: b }), take('1050', 'meet-d')]; await retry();
  on('A');
  let claimed = false, cut = false;
  drive.hook = (op, n) => { if (cut) throw new Error('offline'); if (op === 'upsert' && n.startsWith('note-merge')) { if (claimed) { cut = true; throw new Error('offline'); } claimed = true; } };
  const ra = await mergeInto(s, 'cal'); await sync(); drive.hook = null;
  time.off += 31 * MIN;
  on('B'); const rb = await mergeInto(t, 'cal'); await sync();
  const first = whole(), lost1 = await missing();
  on('A'); await sync(); await retry(); await sync(); const waits = pendings().some((p) => p.endsWith('__cal'));
  const lost2 = await missing(), kept = whole();
  on('C'); await MR.askOtherMacToUnmerge('cal'); on('B'); await sync(); on('A'); await retry(); await sync();
  check(`merged, then cut off from Drive for 31 minutes while another Mac merged into the same event (${a} / ${b} B): that Mac's note stays, nothing goes missing, and this one follows once that is unmerged`,
    ra.ok && rb.ok && first === 'mac-B' && kept === 'mac-B' && waits && !lost1.length && !lost2.length && whole() === 'mac-A' && !(await missing()).length, { first, kept, waits, lost1, lost2, end: whole() });
}

// ── merged offline, then online again ────────────────────────────────────
for (const into of [true, false]) for (const order of ['uploads first, as after a launch', 'marks first']) {
  reset();
  on('B'); const t = [take('0959', into ? 'meet-c' : 'cal', { size: 1000 }), take('1050', 'meet-d')]; await retry(); await (into ? mergeInto(t, 'cal') : mergePlain(t)); await sync();
  time.off += MIN;
  on('A'); const s = [take('0958', 'cal', { size: 5000 }), take('1049', 'meet-a')]; drive.down = true; const r = await mergePlain(s); await sync(); drive.down = false;
  if (order === 'marks first') await sync();
  await retry(); await sync();
  check(`merged offline where another Mac's ${into ? 'merge into the event' : 'merge of its own recordings'} was up already; back online, ${order}: that one stays`, r.ok && whole() === 'mac-B' && !(await missing()).length, { now: whole(), missing: await missing() });
}
for (const size of [5000, 900]) {
  // the other Mac has just a recording, no merge
  reset();
  on('A'); const s = [take('0958', 'cal', { size: 1000 }), take('1049', 'meet-a')]; await retry(); drive.down = true; await mergePlain(s); await sync(); drive.down = false;
  on('B'); take('0957', 'cal', { size }); await retry(); const theirs = whole();
  on('A'); await sync(); await retry(); await sync();
  const lost = await missing();
  on('B'); const f = fs.readdirSync(REC).find((n) => n.endsWith('__cal.m4a')); await MR.resummarizeRecording('cal', path.join(REC, f), 'Club', 'acct');
  check(`…where the other Mac put up a ${size > 1000 ? 'bigger' : 'smaller'} recording meanwhile: nothing goes missing, and that Mac is not held off by a merge that is not on Drive`,
    !lost.length && (theirs !== 'mac-B' || (whole() === 'mac-B' && pendings().length === 0)), { theirs, lost, now: whole(), pend: pendings() });
}

// ── both merged, then Unmerge ────────────────────────────────────────────
for (const first of ['A', 'B']) {
  reset();
  const second = first === 'A' ? 'B' : 'A', made = {};
  for (const [m, x] of [[first, 'meet-1'], [second, 'meet-2']]) { on(m); made[m] = [take(m === 'A' ? '0958' : '0959', 'cal', { size: 1000 }), take('1049', x)]; await retry(); }
  on(first); await MR.resummarizeRecording('cal', path.join(REC, `${made[first][0]}.m4a`), 'Club', 'acct'); const r1 = await mergePlain(made[first]); await sync(); time.off += 1000;
  on(second); drive.down = true; const r2 = await mergePlain(made[second]); drive.down = false; await sync(); await retry(); await sync();
  on('C'); const shown = (await rows()).find((n) => n.eventId === 'cal')?.mergedOn;
  const ask = await MR.askOtherMacToUnmerge('cal', shown?.mergeId), at = await rowIds();
  on(second); await sync(); const left = (await rowIds()).includes('meet-2') === false;
  on(first); await sync();
  check(`both Macs merged the event, ${first} first, and a third unmerges the note it sees: that very one is undone, the other Mac's merge is left alone`,
    r1.ok && r2.ok && shown?.hostname === `mac-${first}` && ask.on === `mac-${first}` && at.includes('meet-1') && left && (await rowIds()).includes('meet-1') && !(await missing()).length, { shown, ask, at, left, end: await seenByC() });
}
{
  // a claim another Mac could not take back is not a merge to ask for
  reset(); on('A'); const s = [take('0958', 'meet-a'), take('1049', 'meet-b')]; await retry(); await mergeInto(s, 'cal'); await sync(); time.off += 1000;
  on('B'); const t = [take('0959', 'meet-c'), take('1050', 'meet-d')]; await retry();
  drive.hook = (op, n) => { if (op === 'delete' && n.startsWith('note-merge')) throw new Error('offline'); };
  const refused = await mergeInto(t, 'cal'); drive.hook = null;
  on('C'); const ask = await MR.askOtherMacToUnmerge('cal'); on('A'); await sync(); await sync();
  check('…with a claim left behind by a third Mac: the request still reaches the Mac that merged', !refused.ok && ask.on === 'mac-A' && (await seenByC()) === 'meet-a,meet-b,meet-c,meet-d', { ask, ids: await seenByC() });
}
{
  // the merge throws half-way: the claim must not hold the others off for half an hour
  reset(); on('A'); const s = [take('0958', 'meet-a'), take('1049', 'meet-b')]; await retry();
  fs.mkdirSync(path.join(REC, '2026-12-20_0958__Club__cal.merge.json'));   // its first write fails
  let threw = false; try { await mergeInto(s, 'cal'); } catch { threw = true; }
  check('a merge that throws takes its claim back', threw && marks().length === 0, { threw, marks: marks() });
}

// ── unmerged here, and its mark could not be taken away ──────────────────
{
  reset(); on('A'); const s = [take('0958', 'cal', { size: 1000 }), take('1049', 'meet-a')]; await retry(); await mergePlain(s); await sync();
  const hid = !(await seenByC()).includes('meet-a'); on('A');
  drive.hook = (op, n) => { if (/upsert|delete/.test(op) && n.startsWith('note-merge')) throw new Error('503'); };
  await MR.unmergeRecordingCli('cal', { dryRun: false }); await settle(); own(); await retry(); await settle(); drive.hook = null;
  check('unmerged, its own note is up, but its mark is stuck on Drive: the recordings are shown all the same', hid && (await seenByC()) === 'cal,meet-a', { hid, ids: await seenByC(), marks: marks() });
}

// ── two uploads of one note at once ──────────────────────────────────────
const landB = (audioBytes, audio) => { for (const [k, v] of [['transcript.txt', 'mac-B full'], ['summary.md', 'mac-B summary'], ...(audio ? [['audio.m4a', 'x'.repeat(audioBytes)]] : []), ['note.json', '{"summary":["note by mac-B"]}'], ['meta.json', JSON.stringify({ hostname: 'mac-B', audioBytes, uploadedAt: new Date().toISOString() })]]) drive.put(`meet__cal.${k}`, v); };
const allB = () => ['transcript.txt', 'summary.md', 'note.json', 'meta.json'].every((k) => from(k) === 'mac-B');
for (const [what, o, when] of [['with a structured note', { note: true }, /transcript/], ['with a structured note, just before that goes up', { note: true }, /meta/], ['without one', {}, /summary/], ['with no summary of its own yet', { summary: false }, /transcript/]]) {
  reset(); on('A'); const s = take('0958', 'cal', { size: 1000, ...o });
  if (o.summary === false) fs.writeFileSync(path.join(REC, `${s}.summary-pending.json`), JSON.stringify({ eventId: 'cal', title: 'Club', accountId: 'acct', attempts: 1, firstFailedAt: new Date().toISOString(), lastAttemptAt: new Date().toISOString(), own: true, unmerged: true }));
  let landed = false;
  drive.after = (n) => { if (!landed && when.test(n)) { landed = true; landB(9000); } };   // before Drive's answer is even back
  await retry(); drive.after = null; const mid = allB(); await retry(); await retry();
  check(`another Mac's bigger note lands in the middle of an upload ${what}: all of it stays, its structured note and summary too`, landed && mid && allB() && !pendings().length, { mid, files: ['transcript.txt', 'summary.md', 'note.json', 'meta.json'].map(from), pend: pendings() });
}
{
  // …whose transcript alone is there so far, in the moment after ours
  reset(); on('A'); take('0958', 'cal', { size: 1000 }); let first = true;
  drive.after = (n) => { if (first && /transcript/.test(n)) { first = false; drive.put(n, 'mac-B full'); } };
  await retry(); drive.after = null;
  const mid = [from('transcript.txt'), from('summary.md'), from('meta.json')].join(), waits = pendings().length === 1;
  landB(9000); await retry();
  check('…of which only the transcript is there yet, written the moment ours was: ours stops there, and theirs ends up whole', mid === 'mac-B,,' && waits && allB() && !pendings().length, { mid, waits });
}
{
  reset(); on('A'); fs.writeFileSync(path.join(USERDATA, 'settings.json'), JSON.stringify({ ui: { recordingUploadAudio: true } }));
  take('0958', 'cal', { size: 1000, note: true }); let landed = false;
  drive.hook = (op, n) => { if (!landed && op === 'upsert' && /audio/.test(n)) { landed = true; landB(5000, true); } };
  await retry(); drive.hook = null; await retry();
  check('…while its audio is on the way, and that lands last: the bigger note still stays on the next try', landed && allB() && !pendings().length, { files: ['transcript.txt', 'summary.md', 'note.json', 'meta.json'].map(from), pend: pendings() });
  fs.writeFileSync(path.join(USERDATA, 'settings.json'), JSON.stringify({ ui: { recordingUploadAudio: false } }));
}
{
  // nobody else is there: nothing is held back
  const out = {};
  for (const [what, f] of Object.entries({
    'Drive does not say when a file was written': async () => { drive.untimed = true; take('0958', 'cal'); await retry(); },
    'uploaded again while the listing still shows the state before': async () => {
      const s = take('0958', 'cal'); await retry(); const old = new Map([...drive].map(([n, f]) => [n, f.at]));
      await MR.resummarizeRecording('cal', path.join(REC, `${s}.m4a`), 'Club', 'acct');
      let calls = 0; drive.listing = (l) => l.map((f) => (calls++ < 6 && old.has(f.name) ? { ...f, modifiedTime: old.get(f.name) } : f));
      await MR.resummarizeRecording('cal', path.join(REC, `${s}.m4a`), 'Club', 'acct'); },
  })) { reset(); on('A'); await f(); drive.listing = null; out[what] = [whole(), pendings().length]; }
  check('no other Mac: done at the first try, though Drive is slow to say what it has', Object.values(out).every(([w, p]) => w === 'mac-A' && p === 0), out);
}

cleanup();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
