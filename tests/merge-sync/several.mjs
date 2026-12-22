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
import { MR, N, REC, USERDATA, body, cleanup, drive, mergeInto, mergePlain, names, on, own, pendings, reset, retry, rowIds, rows, signed, sync, take, time } from './macs.mjs';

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

// ── more than one Google account ─────────────────────────────────────────
const W = 'work';
{
  // The event is in both calendars: A's merged note goes to one, B's recording to the other. C sees both.
  reset(); signed.B = [W]; signed.C = ['acct', W];
  on('A'); const s = [take('1000', 'cal', { size: 5000 }), take('1100', 'meet-a')]; await retry(); await mergePlain(s); await sync();
  const before = await seenByC();
  on('B'); take('1001', 'cal', { size: 3000, acct: W }); await retry(); const waited = pendings().length;
  on('C'); const l = await rows(), cal = l.find((n) => n.eventId === 'cal');
  check('the event has another Mac\'s note in another account, and that one is shown: the merged recordings are listed, no badge, and nobody waited for a note that is elsewhere',
    before === 'cal' && !waited && cal.accountId === W && !cal.mergedOn && l.some((n) => n.eventId === 'meet-a'), { before, waited, l: l.map((n) => [n.eventId, n.accountId, n.mergedOn]) });
}
{
  // both merged, each in its own account
  reset(); signed.B = [W]; signed.C = ['acct', W];
  on('A'); const s = [take('1000', 'cal'), take('1100', 'meet-a')]; await retry(); await mergePlain(s); await sync();
  on('B'); const t = [take('1001', 'cal', { acct: W }), take('1101', 'meet-b', { acct: W })]; await retry(); await mergePlain(t, W); await sync();
  on('C'); const shown = (await rows()).find((n) => n.eventId === 'cal'), is = /mac-[AB]/.exec(body(drive.key('meet__cal.transcript.txt', shown.accountId)))[0];
  const ask = await MR.askOtherMacToUnmerge('cal', shown.mergedOn?.mergeId);
  on('A'); await sync(); on('B'); await sync();
  const undone = [on('A'), fs.existsSync(path.join(REC, `${s[0]}.merge.json`)), on('B'), fs.existsSync(path.join(REC, `${t[0]}.merge.json`))];
  check('merged on two Macs into two accounts: the badge and the request go by the note that is shown', shown.mergedOn?.hostname === is && ask.on === is && undone[1] === (is !== 'mac-A') && undone[3] === (is !== 'mac-B'), { is, shown: shown.mergedOn, ask, undone });
}
{
  reset(); signed.A = ['acct', W]; on('A'); drive.away.add(W);
  const s = [take('1000', 'cal'), take('1100', 'meet-a')]; await retry(); await mergePlain(s); await sync();
  check('another account of this Mac is signed out: the merged note goes up all the same, and is told', body('meet__cal.transcript.txt').startsWith('[merged') && !pendings().length && (await seenByC()) === 'cal', { pend: pendings(), ids: await seenByC() });
}

// ── whose recording is it ────────────────────────────────────────────────
{
  // Both Macs recorded cal2 from the same minute; B's is the longer, so the note there is B's. A merges its own into cal.
  reset(); on('A'); const s = [take('1100', 'cal2', { size: 1000 }), take('1150', 'meet-a', { size: 5000 })]; await retry();
  on('B'); take('1100', 'cal2', { size: 90000 }); await retry();
  on('A'); const r = await mergeInto(s, 'cal'); await sync();
  check('a merged recording\'s event has another Mac\'s longer recording on Drive: that one stays listed', r.ok && /mac-B/.test(body('meet__cal2.transcript.txt')) && (await seenByC()) === 'cal,cal2', { r: r.refused, ids: await seenByC() });
}
{
  // one failed request (the metadata), then a change before the retry: what is there is this Mac's own, of an hour ago
  reset(); on('A'); const s = [take('1000', 'cal', { size: 5000 }), take('1100', 'meet-a')]; await retry(); const add = take('1200', 'cal', { size: 700, pending: false });
  let n = 0; drive.hook = (op, f) => { if (op === 'upsert' && /cal\.meta/.test(f) && n++ === 0) throw new Error('503'); };
  await mergePlain(s); drive.hook = null; const waits = pendings().length === 1;
  await MR.addToMergedNote('cal', add, { dryRun: false, wait: true }); own(); await retry(); await sync();
  check('one Mac: the metadata of its merged note failed once, and a recording was added since: the note on Drive has it', waits && body('meet__cal.transcript.txt').includes('_1200__') && !pendings().length && !drive.told.some((t) => /kept/.test(t)), { waits, told: drive.told, pend: pendings() });
}
{
  // two Macs of one name
  reset(); names.A = names.B = 'MacBook-Pro.local';
  on('A'); take('1000', 'cal', { size: 90000 }); await retry();
  on('B'); const r = await mergePlain([take('1001', 'cal', { size: 1000, pending: false }), take('1101', 'meet-b')]);
  check('another Mac with the same name: its note is still another Mac\'s', !r.ok && /another Mac/.test(r.refused) && /mac-A/.test(body('meet__cal.transcript.txt')), r);
}

// ── a mark must not outlive its note ─────────────────────────────────────
{
  reset(); on('A'); const s = [take('1000', 'cal', { size: 5000 }), take('1100', 'meet-a')]; await retry(); await mergePlain(s); await sync();
  on('C'); await N.deleteNote('cal', 'acct'); const listed = await rowIds();
  on('B'); take('1001', 'cal', { size: 900 }); await retry(); const at = [whole(), pendings().length];
  on('A'); time.off += 11 * MIN; await sync();
  check('the merged note is deleted from another Mac: its recordings are listed, and a third Mac\'s recording goes up at once', listed === 'meet-a' && at.join() === 'mac-B,0' && !marks().length && (await seenByC()) === 'cal,meet-a', { listed, at, marks: marks() });
}
{
  // A merged and was switched off before its note was up
  reset(); on('A'); const s = [take('1000', 'cal', { size: 1000 }), take('1100', 'meet-a')]; await retry(); for (const n of [...drive.keys()]) if (n.includes('cal')) drive.delete(n);
  drive.hook = (op, n) => { if (op === 'upsert' && n.startsWith('meet__')) throw new Error('503'); }; await mergePlain(s); await sync(); drive.hook = null;
  on('B'); take('1001', 'cal', { size: 900 }); await retry(); const first = [whole(), pendings().length];
  time.off += 25 * 60 * MIN; await retry(); const then = [whole(), pendings().length];
  on('A'); await retry(); await sync();
  check('a merged note that never arrives holds another Mac\'s recording off for a day, not for good; and does not replace it when it comes', first.join() === ',1' && then.join() === 'mac-B,0' && whole() === 'mac-B' && !pendings().length, { first, then, end: whole(), pend: pendings() });
}
{
  // two files of one name (two uploads created them at once)
  reset(); on('A'); const s = [take('1000', 'cal'), take('1100', 'meet-a')]; await retry(); await mergePlain(s); await sync();
  drive.listing = (l) => l.flatMap((f) => (f.name === 'meet__cal.transcript.txt' ? [{ ...f, id: 'meet__cal.meta.json', modifiedTime: '2026-12-20T00:00:00.000Z' }, f] : [f]));
  const ids = await seenByC(); drive.listing = null;
  check('Drive has two transcripts for the merged event, and which one opens can\'t be told: every recording is listed', ids === 'cal,meet-a', ids);
}
{
  // --force says it replaces the note there: also when that is another Mac's merge
  reset(); on('A'); const s = [take('1000', 'meet-a'), take('1100', 'meet-b')]; await retry(); await mergeInto(s, 'cal'); await sync();
  on('B'); const t = [take('1001', 'meet-c'), take('1101', 'meet-d')]; await retry();
  const r = await MR.mergeRecordingsCli(t, { dryRun: false, force: true, into: 'cal', title: 'Club', accountId: 'acct', hideSegments: true }); await sync();
  const ids = await seenByC(); on('A'); await sync();
  check('merged with --force over another Mac\'s merge: replaced as it says, and that Mac\'s recordings are listed again at once', r.ok && whole() === 'mac-B' && ids === 'cal,meet-a,meet-b' && marks().length === 1 && !(await missing()).length, { ids, marks: marks() });
}
{
  // offline now and then while nobody can tell whose the files are
  reset(); on('A'); const s = [take('1000', 'cal'), take('1100', 'meet-a')]; drive.down = true; await mergePlain(s); drive.down = false;
  drive.put('meet__cal.transcript.txt', 'mac-D'); drive.put('meet__cal.summary.md', 'mac-D'); drive.told = [];
  let hours = 0; for (; pendings().length && hours < 100; hours += 4) { drive.down = hours % 20 === 0; await retry(); time.off += 4 * 60 * MIN; }
  drive.down = false;
  check('files that never say whose they are, and a network that comes and goes: given up after about a day, told once', hours <= 36 && drive.told.filter((t) => /kept/.test(t)).length === 1, { hours, told: drive.told });
}
{
  // Drive is slow to list a structured note that was just written
  reset(); on('A'); const s = take('1000', 'cal', { note: true }); await retry(); const old = new Map([...drive].map(([n, f]) => [n, f.at]));
  await MR.resummarizeRecording('cal', path.join(REC, `${s}.m4a`), 'Club', 'acct');
  let calls = 0; drive.listing = (l) => { calls++; return l.map((f) => (calls <= 2 && old.has(f.name) ? { ...f, modifiedTime: old.get(f.name) } : f)); };
  await MR.resummarizeRecording('cal', path.join(REC, `${s}.m4a`), 'Club', 'acct'); drive.listing = null;
  check('…nor is this Mac\'s own structured note taken for another Mac\'s when Drive lists it late', !pendings().length, pendings());
}

cleanup();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
