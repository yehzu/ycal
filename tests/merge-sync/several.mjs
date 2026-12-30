// The same event merged, recorded and unmerged on more than one Mac.
//
//   npm run test:merge-sync
//
// The way this is wrong: a recording is missing from every list though no note
// on Drive holds it, one Mac's note is replaced by another's that came later,
// or a merged note is deleted by a Mac that did not make it. A and B have recordings, C
// only looks. Files on Drive say which Mac wrote them (`mac-A`).
import * as fs from 'node:fs';
import * as path from 'node:path';
import { AR, M, MR, N, OV, REC, USERDATA, at, body, cleanup, drive, mergeInto, mergePlain, names, on, own, pendings, reset, retry, rowIds, rows, signed, sync, take, time } from './macs.mjs';

let pass = 0, fail = 0;
const check = (name, ok, got) => { if (ok) { pass++; console.log(`ok       ${name}`); } else { fail++; console.error(`FAIL     ${name}\n  got ${JSON.stringify(got)}`); } };
const from = (k) => (k === 'meta.json' ? /"hostname": ?"([^"]+)"/ : /(mac-[A-D])/).exec(body(`meet__cal.${k}`))?.[1] ?? null;
// Whose note is there (a summary made by the stub names no Mac).
const whole = () => [...new Set(['transcript.txt', 'summary.md', 'meta.json'].map(from).filter(Boolean))].join();
const marks = () => [...drive.keys()].filter((n) => n.startsWith('note-')).map((n) => [n, body(n)]);
const undo = (id) => MR.unmergeRecordingCli(id, { dryRun: false, force: true });
const settle = () => new Promise((r) => setTimeout(r, 300));
const seenByC = async () => { on('C'); return rowIds(); };
// Everything on Drive under its own id is listed on C, or in the note that is there for the event.
const missing = async () => { const ids = await seenByC(), t = body('meet__cal.transcript.txt'); return [...drive.keys()].map((n) => /^meet__(meet-\w+)\.meta/.exec(n)?.[1]).filter((x) => x && !ids.includes(x) && !(t.startsWith('[merged') && t.includes(`__${x}`))); };
const MIN = 60_000;

// ── the text of an upload did not get through ────────────────────────────
{
  // note.json, which Notes shows first, goes up after the other files: without this Mac's text there it must not go either.
  const all = () => ['transcript.txt', 'summary.md', 'note.json'].map(from).join();
  const recorded = (m, audio) => { on(m); fs.writeFileSync(path.join(USERDATA, 'settings.json'), JSON.stringify({ ui: { recordingUploadAudio: audio } })); return take('1001', 'cal', { size: 1000, note: true }); };
  const failing = (kinds, then) => { let n = 0; drive.hook = (op, name) => { if (op !== 'upsert' || !kinds.test(name)) return; if (++n === 1) then?.(); throw new Error('timeout'); }; };
  for (const audio of [false, true]) for (const when of ['while this one is offline', 'before']) for (const [what, kinds, there] of [
    ['none of this one\'s files got through', /transcript|summary|audio/, 'mac-A,mac-A,mac-A'], ['this one\'s transcript and summary did not get through', /transcript|summary/, 'mac-A,mac-A,mac-A'], ['this one\'s transcript did not get through', /transcript/, 'mac-A,mac-B,mac-A'], ['this one\'s summary did not get through', /summary/, 'mac-B,mac-A,mac-B']]) {
    if (when !== 'before' && what !== 'none of this one\'s files got through') continue;   // seen by the check before each file
    reset(); recorded('A', audio); await retry(); const theirs = [...drive]; if (when !== 'before') drive.clear();
    recorded('B', audio); failing(kinds, when === 'before' ? null : () => { for (const [k, v] of theirs) drive.set(k, v); }); await retry(); drive.hook = null; const was = all(), pending = pendings().length;
    await retry();
    check(`another Mac's whole note got there ${when}${audio ? ', audio goes to Drive too' : ''}; ${what}: note.json is from the Mac the transcript is from; the retry sends all of this one's`, was === there && pending === 1 && all() === 'mac-B,mac-B,mac-B' && pendings().length === 0, { was, pending, then: all() });
  }
  reset(); recorded('B', false); failing(/transcript|summary/); await retry(); const nothing = drive.size === 0 && pendings().length === 1; drive.hook = null; await retry();
  check('none of them got through and nobody else was there: nothing is on Drive; the retry sends all of it', nothing && all() === 'mac-B,mac-B,mac-B' && whole() === 'mac-B' && pendings().length === 0, { nothing, there: [...drive.keys()] });
  reset(); recorded('B', true); failing(/audio/); await retry(); drive.hook = null;
  check('only the audio did not: note.json goes with the text, as before, and the upload stays pending', all() === 'mac-B,mac-B,mac-B' && pendings().length === 1, { there: [...drive.keys()], pending: pendings() });
}

// ── both merged the same event ───────────────────────────────────────────
{
  // Before the update neither yCal left a mark; Drive has the later one's note.
  reset();
  const older = async (fn) => { await fn(); await settle(); await sync(); for (const [n] of marks()) drive.delete(n); };   // 0.8.72 leaves none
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
  on('B'); await undo('cal'); await sync(); on('A'); await retry(); await sync();
  check(`merged, then cut off from Drive for 31 minutes while another Mac merged into the same event (${a} / ${b} B): that Mac's note stays, nothing goes missing, and this one follows once that is unmerged`,
    ra.ok && rb.ok && first === 'mac-B' && kept === 'mac-B' && waits && !lost1.length && !lost2.length && whole() === 'mac-A' && !(await missing()).length, { first, kept, waits, lost1, lost2, end: whole() });
}

{
  // …and back while the other Mac is still at it: uploads are retried two minutes after a launch, marks looked at only after four.
  reset();
  on('A'); const s = [take('0958', 'meet-a', { size: 5000 }), take('1049', 'meet-b')]; await retry();
  on('B'); const t = [take('0959', 'meet-c', { size: 1000 }), take('1050', 'meet-d')]; await retry();
  // Drive takes the claim, then nothing more.
  const cutOff = async (parts) => { let claimed = false, cut = false; drive.hook = (op) => { if (cut) throw new Error('offline'); if (op === 'upsert') { if (claimed) { cut = true; throw new Error('offline'); } claimed = true; } }; const r = await mergeInto(parts, 'cal'); await settle(); drive.hook = null; return r.ok; };
  on('A'); const ra = await cutOff(s); time.off += 32 * MIN;
  on('B'); const rb = await cutOff(t), claims = marks().filter(([, b]) => b.includes('claimedAt')).length;
  on('A'); await retry(); const early = whole(), waits = pendings().some((p) => p.endsWith('__cal'));
  on('B'); await retry(); await sync(); on('A'); await sync(); await retry(); const kept = whole(), lost = await missing();
  on('B'); await undo('cal'); await sync(); on('A'); await retry(); await sync();
  check('a merge cut off for over half an hour, back before its marks are looked at while another Mac is merging into the event: it does not go ahead of that one, and follows once that is unmerged',
    ra && rb && claims === 2 && early === '' && waits && kept === 'mac-B' && !lost.length && whole() === 'mac-A' && !(await missing()).length, { claims, early, waits, kept, lost, end: whole() });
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
  on(first); await undo('cal'); await sync(); on(second); const left = (await rowIds()).includes('meet-2') === false; on(first);
  check(`both Macs merged the event, ${first} first: a third sees that one, and unmerging it there leaves the other Mac's merge alone`,
    r1.ok && r2.ok && shown?.hostname === `mac-${first}` && left && (await rowIds()).includes('meet-1') && !(await missing()).length, { shown, left, end: await seenByC() });
}
{
  // a claim another Mac could not take back is not a merge
  reset(); on('A'); const s = [take('0958', 'meet-a'), take('1049', 'meet-b')]; await retry(); await mergeInto(s, 'cal'); await sync(); time.off += 1000;
  on('B'); const t = [take('0959', 'meet-c'), take('1050', 'meet-d')]; await retry();
  drive.hook = (op, n) => { if (op === 'delete' && n.startsWith('note-merge')) throw new Error('offline'); };
  const refused = await mergeInto(t, 'cal'); drive.hook = null;
  on('C'); const at = await MR.mergedOnAnotherMac('cal'); on('A'); await undo('cal'); await sync();
  check('…with a claim left behind by another Mac: the one that merged is still the one named', !refused.ok && at === 'mac-A' && (await seenByC()) === 'meet-a,meet-b,meet-c,meet-d', { at, ids: await seenByC() });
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
  check('merged on two Macs into two accounts: the badge goes by the note that is shown', shown.mergedOn?.hostname === is, { is, shown: shown.mergedOn });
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

// ── a merged note keeps its place while it changes ───────────────────────
const joined = () => [...new Set(body('meet__cal.transcript.txt').match(/_\d{4}__Club__[\w-]+/g) ?? [])].map((x) => x.slice(13)).join();
const auto = (ids, hideSegments = false) => M.mergeSegmentsFor({ dir: REC, eventIds: ids, gapMinutes: Number.MAX_SAFE_INTEGER, overlayNotes: {}, hideSegments });
{
  // yCal merges by itself, then takes in one more recording: until the new summary is made, Drive has the earlier merged note
  reset(); on('A'); const s = [take('1000', 'cal', { size: 1000 }), take('1030', 'meet-a')]; await retry(); auto(s);
  const again = () => MR.resummarizeRecording('cal', path.join(REC, `${s[0]}.m4a`), 'Club', 'acct'); await again(); await settle(); await sync();
  on('B'); take('1001', 'cal', { size: 9000 }); await retry(); const held = pendings().length;
  on('A'); const third = take('1100', 'meet-a2'); await retry(); const plan = auto([...s, third]); await sync();
  on('B'); await retry(); const mid = [from('transcript.txt'), joined(), pendings().length], ids = await seenByC();
  on('A'); await again(); await settle(); await sync(); on('B'); await retry();
  check('a merged note that takes in one more recording keeps its place on Drive until the new one is up: another Mac\'s bigger recording goes on waiting, and every recording is listed meanwhile',
    held === 1 && plan.written && mid.join('|') === 'mac-A|cal,meet-a|1' && ids === 'cal,meet-a,meet-a2' && joined() === 'cal,meet-a,meet-a2' && pendings().length === 1, { held, plan: plan.refused, mid, ids, end: joined(), pend: pendings() });
}
for (const again of [false, true]) {
  // the merged note is half-way up (its transcript is there, the rest is not) when another Mac deletes its own recording
  reset(); on('A'); OV.deleteNoteOverlay('cal'); const s = [take('1000', 'meet-a', { size: 1000 }), take('1100', 'meet-b')]; await retry();
  if (again) { await mergeInto(s, 'cal'); await settle(); await sync(); }
  let cut = false; drive.hook = (op, n) => { if (cut || (op === 'upsert' && n === 'meet__cal.summary.md')) { cut = true; throw new Error('offline'); } };
  if (again) await MR.resummarizeRecording('cal', path.join(REC, fs.readdirSync(REC).find((n) => n.endsWith('__cal.m4a'))), 'Club', 'acct'); else await mergeInto(s, 'cal');
  await settle(); drive.hook = null; const half = joined();
  on('B'); take('1001', 'cal', { size: 900, pending: false }); const d = await N.deleteNote('cal', 'acct');
  check(`another Mac deletes its own recording while the merged note is ${again ? 'going up again' : 'going up'}: nothing of it is taken away`, cut && half === 'meet-a,meet-b' && d.ok && d.driveDeleted === 0 && d.keptOn === 'mac-A' && joined() === half, { cut, half, d, there: joined(), marks: marks() });
}
{
  // …and yCal quits with the new summary made, nothing of it sent
  reset(); on('A'); const s = [take('1000', 'cal', { size: 1000 }), take('1030', 'meet-a')]; await retry(); auto(s, true);
  await MR.resummarizeRecording('cal', path.join(REC, `${s[0]}.m4a`), 'Club', 'acct'); await settle(); await sync(); const before = await seenByC();
  on('A'); const third = take('1100', 'meet-a2'); await retry(); auto([...s, third], true); M.markMergeSummarized(path.join(REC, s[0])); await sync();
  const ids = await seenByC(); on('B'); take('1001', 'cal', { size: 9000 }); await retry();
  check('…or never goes up (yCal quit first): nothing is hidden behind a note that does not have it, and another Mac still waits', before === 'cal' && joined() === 'cal,meet-a' && ids.includes('meet-a2') && pendings().length === 1, { before, ids, there: joined(), pend: pendings() });
}
{
  // two merges of one event on one Mac: the second is not up yet
  reset(); on('A'); const s = [take('0800', 'meet-x'), take('0830', 'meet-y')]; await retry(); await mergeInto(s, 'cal'); await sync(); const mark = marks();
  auto([take('1000', 'cal', { pending: false }), take('1030', 'cal', { pending: false })]); const n = M.localMerges(REC).length; drive.calls.length = 0; await sync(); const wrote = drive.calls.filter((c) => c.startsWith('upsert note-'));
  check('another merge of the same event on that Mac, not up yet, does not take over the mark of the one that is', n === 2 && mark.length === 1 && !wrote.length && JSON.stringify(marks()) === JSON.stringify(mark), { n, mark, wrote, now: marks() });
}
{
  // a quit between two files of the upload: a marker says so from the first one on
  reset(); on('A'); const s = [take('1000', 'cal'), take('1100', 'meet-a')]; await retry(); let owed = null;
  drive.hook = (op, n) => { if (op === 'upsert' && n === 'meet__cal.transcript.txt') owed = pendings().join(); }; await mergePlain(s); await settle(); drive.hook = null;
  check('while a merged note goes up it is marked as unfinished, so that a quit between two files is made good', owed === '_Club__cal' && !pendings().length && joined() === 'cal,meet-a', { owed, pend: pendings() });
}
for (const half of [true, false]) {
  // Drive has the note made from the Meet recording; another Mac's real one is replacing it, its metadata still to come
  reset(); on('C'); const c = take('1002', 'cal', { size: 100, pending: false }); await AR.uploadMeetingArtifacts({ eventId: 'cal', title: 'Club', accountId: 'acct', startedAt: at('10:02'), audioFile: path.join(REC, `${c}.m4a`), transcriptFile: path.join(REC, `${c}.transcript.txt`), summaryFile: path.join(REC, `${c}.summary.md`), uploadAudio: false, origin: 'meet-recording' });
  time.off += 1000; const imported = /"origin": ?"meet-recording"/.test(body('meet__cal.meta.json'));
  if (half) { on('B'); drive.hook = (op, n) => { if (op === 'upsert' && n === 'meet__cal.meta.json') throw new Error('503'); }; take('1001', 'cal', { size: 9000 }); await retry(); drive.hook = null; }
  on('A'); const r = await mergePlain([take('1000', 'cal', { pending: false }), take('1100', 'meet-a', { pending: false })]); const then = from('transcript.txt');
  if (half) { on('B'); await retry(); }
  check(half ? 'another Mac\'s recording is half-way over the note made from the Meet recording: a merge here does not replace it' : '…with nobody else there, the merge replaces the note made from the Meet recording',
    imported && (half ? !r.ok && then === 'mac-B' && whole() === 'mac-B' && !pendings().length : r.ok && then === 'mac-A'), { imported, r, then, end: whole(), pend: pendings() });
}
for (const [size, how] of [[9000, 'here'], [900, 'here'], [9000, 'offline'], [0, 'only there']]) {
  // deleting this Mac's own recording of an event another Mac merged (one process: the Macs share the edits)
  reset(); on('A'); OV.deleteNoteOverlay('cal'); const s = [take('1000', 'meet-a', { size: 1000 }), take('1100', 'meet-b')]; await retry(); await mergeInto(s, 'cal'); await sync();
  on('B'); if (size) { take('1001', 'cal', { size }); await retry(); }
  OV.applyOverlayOps('cal', [{ field: 'summary', value: ['corrected by hand'] }]);
  const edits = () => JSON.stringify(OV.getNotesOverlayFile().notes.cal ?? {}).includes('corrected by hand'), had = edits();
  drive.down = how === 'offline'; const d = await N.deleteNote('cal', 'acct'); drive.down = false;
  const gone = !fs.readdirSync(REC).some((n) => n.includes('__cal.')), there = joined() === 'meet-a,meet-b';
  check(size ? `a Mac deletes its own ${size > 1000 ? 'bigger' : 'smaller'} recording of an event another Mac merged${how === 'offline' ? ', offline' : ''}: the merged note and its edits stay` : '…with no recording of its own, it is the merged note that is deleted, as asked',
    had && d.ok && gone && (size ? there && edits() && d.driveDeleted === 0 && (how === 'offline' ? !!d.kept : d.keptOn === 'mac-A') : !there && !edits() && d.driveDeleted > 0), { had, d, gone, there, edits: edits() });
}

// ── merged with the CLI ──────────────────────────────────────────────────
const cli = (stems) => MR.mergeRecordingsCli(stems, { dryRun: false, force: false, title: 'Club', accountId: 'acct' });
{
  // Two takes of the event and one with an id of its own, as the CLI merged them on 2026-12-22 (0.8.71): its markers never said `hidden`.
  reset(); on('A'); OV.deleteNoteOverlay('cal'); const s = [take('1102', 'cal', { size: 9000 }), take('1129', 'cal', { size: 5000 }), take('1137', 'meet-q')]; await retry();
  const r = await cli(s); await settle(); await sync();
  const marker = JSON.parse(fs.readFileSync(path.join(REC, `${s[2]}.merged-into.json`), 'utf8')), here = await rowIds(), there = await seenByC();
  check('merged with the CLI, one recording with another event id: one note here and on the other Macs, though its marker does not say hidden', r.ok && marker.hidden === undefined && here === 'cal' && there === 'cal', { r: r.text, marker, here, there });
  on('A');
  check('…the automatic merge still sees that recording, as it does one merged in the app', M.hiddenMergedSegments(REC, { retired: false }).size === 0 && M.hiddenMergedSegments(REC).has(s[2]), [...M.hiddenMergedSegments(REC, { retired: false })]);
  await undo('cal'); await sync(); const mine = await rowIds();
  check('…and unmerged, it is listed again, here and there', mine === 'cal,meet-q' && (await seenByC()) === 'cal,meet-q', { mine, there: await seenByC() });
}
{
  // the calendar event's recording is not the first: the note is filed under the ad-hoc one
  reset(); on('A'); const s = [take('1000', 'meet-x'), take('1100', 'cal')]; await retry(); const r = await cli(s); await settle(); await sync();
  check('merged with the CLI under an ad-hoc recording: the calendar event keeps its row, or it would have none', r.ok && (await rowIds()) === 'cal,meet-x' && (await seenByC()) === 'cal,meet-x', { r: r.text, here: (on('A'), await rowIds()) });
}
{
  // an automatic merge has no record of chosen recordings: listed as before; so is one whose marker points at a merge that does not have it
  reset(); on('A'); const s = [take('1000', 'cal'), take('1100', 'meet-a')]; await retry(); auto(s); const listed = await rowIds();
  reset(); on('A'); const t = [take('1000', 'cal'), take('1100', 'meet-a')], u = take('1200', 'meet-b'); await retry(); await cli(t); await settle();
  fs.copyFileSync(path.join(REC, `${t[1]}.merged-into.json`), path.join(REC, `${u}.merged-into.json`));
  check('an automatic merge lists its recordings as before; a marker of a merge that does not hold the recording hides nothing', listed === 'cal,meet-a' && (await rowIds()) === 'cal,meet-b', { listed, now: await rowIds() });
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

// ── a merged note is not replaced, nor deleted, by a Mac that did not make it ──
const audioOf = (id) => path.join(REC, fs.readdirSync(REC).find((n) => n.endsWith(`__${id}.m4a`)));
for (const cutAt of ['meet__cal.summary.md', 'meet__cal.meta.json', 'quit']) for (const gone of [false, true]) {
  // A's merged note is up, B's bigger recording waits. A re-summarizes, and only the transcript gets through.
  reset(); on('A'); const s = [take('1000', 'meet-a', { size: 1000 }), take('1100', 'meet-b')]; await retry(); await mergeInto(s, 'cal'); await settle(); await sync();
  on('B'); take('1001', 'cal', { size: 9000 }); await retry(); const held = pendings().length;
  if (gone) time.off += 50 * 60 * MIN;   // the mark is two days old by then
  on('A'); let cut = false, before = null;
  drive.hook = (op, n) => { if (op === 'upsert' && n === 'meet__cal.transcript.txt') before = marks().map(([, b]) => JSON.parse(b).ready); if (cut || (op === 'upsert' && n === cutAt)) { cut = true; throw new Error('offline'); } };
  if (cutAt === 'quit') drive.after = (n) => { if (n === 'meet__cal.transcript.txt') cut = true; };
  await MR.resummarizeRecording('cal', audioOf('cal'), 'Club', 'acct'); await settle(); drive.hook = drive.after = null;
  on('B'); await retry(); const then = [from('transcript.txt'), joined(), pendings().length];
  time.off += 60 * MIN; on('A'); await retry(); await sync(); on('B'); await retry();
  check(`a merged note is made again${gone ? ' two days later' : ''} and its upload is cut (${cutAt === 'quit' ? 'right after the transcript' : cutAt}): another Mac's bigger recording goes on waiting, and the note is made whole`,
    held === 1 && cut && before?.join() === 'false' && then.join('|') === 'mac-A|meet-a,meet-b|1' && whole() === 'mac-A' && joined() === 'meet-a,meet-b' && pendings().length === 1 && (await seenByC()) === 'cal' && marks().length === 1 && JSON.parse(marks()[0][1]).ready,
    { held, cut, before, then, end: whole(), pend: (on('B'), pendings()), marks: marks() });
}
{
  // the first upload of a merged note, days after the merge
  reset(); on('A'); const s = [take('1000', 'cal', { size: 1000 }), take('1100', 'meet-a')]; await retry(); for (const n of [...drive.keys()]) if (n.includes('cal')) drive.delete(n);
  drive.hook = (op, n) => { if (op === 'upsert' && n.startsWith('meet__')) throw new Error('503'); }; await mergePlain(s); await sync();
  time.off += 50 * 60 * MIN; let cut = false; drive.hook = () => { if (cut) throw new Error('offline'); }; drive.after = (n) => { if (n === 'meet__cal.transcript.txt') cut = true; }; await retry(); drive.hook = drive.after = null;
  on('B'); take('1001', 'cal', { size: 9000 }); await retry();
  check('…the same for a merged note that goes up for the first time, days after the merge', cut && joined() === 'cal,meet-a' && pendings().length === 1, { cut, there: joined(), pend: pendings() });
}
for (const [hours, away] of [[25, '25 hours'], [7 * 24, 'a week']]) {
  // A's upload is cut right after the transcript, and A is off from then on
  reset(); on('A'); const s = [take('1000', 'meet-a', { size: 1000 }), take('1100', 'meet-b')]; await retry(); await mergeInto(s, 'cal'); await settle(); await sync();
  on('B'); take('1001', 'cal', { size: 9000 }); await retry();
  on('A'); let cut = false; drive.hook = () => { if (cut) throw new Error('offline'); }; drive.after = (n) => { if (n === 'meet__cal.transcript.txt') cut = true; };
  await MR.resummarizeRecording('cal', audioOf('cal'), 'Club', 'acct'); await settle(); drive.hook = drive.after = null;
  time.off += hours * 60 * MIN; on('B'); await retry(); const then = [from('transcript.txt'), joined(), pendings().length].join('|');
  on('A'); await retry(); await sync();
  check(`cut short, and that Mac stays away for ${away}: another Mac's bigger recording goes on waiting, and the note is made whole when it is back`, cut && then === 'mac-A|meet-a,meet-b|1' && whole() === 'mac-A' && joined() === 'meet-a,meet-b' && !pendings().length && JSON.parse(marks()[0][1]).ready, { cut, then, end: whole(), pend: pendings(), marks: marks() });
}
{
  // …but a merge of which nothing went up holds for a day only
  reset(); on('A'); const s = [take('1000', 'meet-a', { size: 1000 }), take('1100', 'meet-b')]; await retry();
  drive.hook = (op, n) => { if (op === 'upsert' && n.startsWith('meet__')) throw new Error('503'); }; await mergeInto(s, 'cal'); await settle(); await sync(); drive.hook = null; const none = joined() === '' && marks().length === 1;
  on('B'); take('1001', 'cal', { size: 900 }); time.off += 23 * 60 * MIN; await retry(); const early = [whole(), pendings().length].join();
  time.off += 2 * 60 * MIN; await retry();
  check('…while a merged note of which nothing went up holds it off for a day, and then no longer', none && early === ',1' && whole() === 'mac-B' && !pendings().length, { none, early, end: whole(), pend: pendings() });
}
{
  // the mark can't be written: nothing of the note goes up without it
  reset(); on('A'); const s = [take('1000', 'meet-a'), take('1100', 'meet-b')]; await retry(); await mergeInto(s, 'cal'); await settle(); await sync(); const was = body('meet__cal.summary.md'), at0 = drive.get('meet__cal.transcript.txt').at;
  drive.hook = (op, n) => { if (op === 'upsert' && n.startsWith('note-')) throw new Error('503'); }; await MR.resummarizeRecording('cal', audioOf('cal'), 'Club', 'acct'); await settle(); drive.hook = null;
  const kept = drive.get('meet__cal.transcript.txt').at === at0 && body('meet__cal.summary.md') === was, pend = pendings().length; await retry(); await sync();
  check('the mark can\'t be written before a merged note goes up: the note there is not touched, and it goes up later', kept && pend === 1 && !pendings().length && JSON.parse(marks()[0][1]).ready, { kept, pend, now: pendings(), marks: marks() });
}
{
  // the ten-minute sync is just then writing that the note is whole
  reset(); on('A'); const s = [take('1000', 'meet-a', { size: 1000 }), take('1100', 'meet-b')]; await retry(); await mergeInto(s, 'cal'); await settle(); await sync();
  on('B'); take('1001', 'cal', { size: 9000 }); await retry();
  on('A'); const [name, b] = marks()[0]; drive.put(name, JSON.stringify({ ...JSON.parse(b), ready: false, hides: [] }));
  let slow = true, cut = false; drive.hook = async (op, n) => { if (cut) throw new Error('offline'); if (slow && op === 'upsert' && n === name) { slow = false; await new Promise((r) => setTimeout(r, 1500)); } }; drive.after = (n) => { if (n === 'meet__cal.transcript.txt') cut = true; };
  const running = MR.syncMergeMarks(); await MR.resummarizeRecording('cal', audioOf('cal'), 'Club', 'acct'); await running; await settle(); drive.hook = drive.after = null; const ready = JSON.parse(body(name)).ready;
  on('B'); await retry();
  check('…also when a sync was just writing that the note is whole', !slow && cut && ready === false && joined() === 'meet-a,meet-b' && pendings().length === 1, { slow, cut, ready, there: joined(), pend: pendings() });
}
for (const mark of ['a claim', 'a claim that ran out', 'none']) for (const metaOf of ['A', 'B']) {
  // The merged note is there; its Mac's mark never got past the claim, or that yCal knows no marks. With B's metadata still beside it, the upload was cut short.
  reset(); on('A'); OV.deleteNoteOverlay('cal'); const s = [take('1000', 'meet-a', { size: 1000 }), take('1100', 'meet-b')]; await retry(); await mergeInto(s, 'cal'); await settle(); await sync();
  const [name, b] = marks()[0], { ready, noteAt, ...m } = JSON.parse(b); drive.delete(name); if (mark !== 'none') drive.put(name, JSON.stringify({ ...m, ready: false, hides: [], claimedAt: Date.now() }));
  on('B'); const own = take('1001', 'cal', { size: 900, pending: false });
  if (metaOf === 'B') { const x = JSON.parse(body('meet__cal.meta.json')), t = body('meet__cal.transcript.txt'); drive.put('meet__cal.meta.json', JSON.stringify({ ...x, hostname: 'mac-B', deviceId: '22222222-2222-4222-8222-222222222222', audioBytes: 900 })); time.off += MIN; drive.put('meet__cal.transcript.txt', t); }
  if (mark === 'a claim that ran out') time.off += 40 * MIN;
  const d = await N.deleteNote('cal', 'acct');
  check(`another Mac's merged note, its mark ${mark === 'none' ? 'missing' : mark}${metaOf === 'B' ? ', not all of it up yet' : ''}: deleting this Mac's own recording leaves it there`,
    d.ok && d.driveDeleted === 0 && d.keptOn === (metaOf === 'A' ? 'mac-A' : 'another Mac') && joined() === 'meet-a,meet-b' && !fs.existsSync(path.join(REC, `${own}.m4a`)), { d, there: joined() });
}
{
  // …but a claim alone is not a merged note, and this Mac's own merged one left on Drive is its own to delete
  reset(); on('B'); take('1001', 'cal', { size: 900 }); await retry(); drive.put('note-merge.cal.11111111-1111-4111-8111-111111111111.json', JSON.stringify({ v: 1, eventId: 'cal', mergeId: 'claim', deviceId: '11111111-1111-4111-8111-111111111111', hostname: 'mac-A', ready: false, hides: [], claimedAt: Date.now() }));
  const d = await N.deleteNote('cal', 'acct'), a = [d.driveDeleted > 0, joined()].join();
  reset(); on('A'); const s = [take('1000', 'meet-a'), take('1100', 'meet-b')]; await retry(); await mergeInto(s, 'cal'); await settle(); await sync(); for (const n of fs.readdirSync(REC)) if (n.includes('__cal.')) fs.rmSync(path.join(REC, n)); for (const [n] of marks()) drive.delete(n);
  take('1200', 'cal', { pending: false }); const e = await N.deleteNote('cal', 'acct');
  check('…while another Mac has only said it is about to merge, or the merged note there is this Mac\'s own, deleting works as before', a === 'true,' && !d.keptOn && e.driveDeleted > 0 && !e.keptOn && joined() === '', { d, e, there: joined() });
}
for (const same of [true, false]) {
  // A merged and never got its note up; days later B merged into the same event, and its note is there. A unmerges.
  reset(); if (same) names.A = names.B = 'MacBook-Pro.local'; on('A'); const s = [take('1000', 'meet-a'), take('1100', 'meet-b')]; await retry();
  let off = false; drive.hook = (op, n) => { if (n === 'meet__cal.transcript.txt' && op === 'upsert') off = true; if (off) throw new Error('offline'); }; const r = await mergeInto(s, 'cal'); await settle(); await sync(); drive.hook = null;
  time.off += 25 * 60 * MIN; on('B'); const t = [take('1001', 'meet-c'), take('1101', 'meet-d')]; await retry(); const q = await mergeInto(t, 'cal'); await settle(); await sync(); const was = joined();
  on('A'); await sync(); await retry(); const u = await undo('cal'); await sync(); on('B'); await sync(); await retry();
  check(`${same ? 'two Macs with one name' : 'two Macs'}: unmerging on one leaves the other's merged note on Drive`, r.ok && q.ok && was === 'meet-c,meet-d' && u.ok && joined() === was && (await seenByC()) === 'cal,meet-a,meet-b', { r: r.text, q: q.text, u, was, there: joined() });
}
for (const how of ['merged on A', 'A uploads it meanwhile', 'offline', 'its own', 'nobody merged']) {
  // `ycal recorder rehome` on B: the event is acct2's, a copy is in acct
  reset(); signed.A = signed.B = signed.C = ['acct', 'acct2']; const there = (a) => body(a === 'acct' ? 'meet__cal.transcript.txt' : `${a}|meet__cal.transcript.txt`), late = how === 'A uploads it meanwhile';
  const mergeOn = async (m) => { on(m); const s = [take('1000', 'meet-a'), take('1100', 'meet-b')]; await retry(); await mergeInto(s, 'cal', 'acct'); await settle(); await sync(); };
  if (how === 'its own') await mergeOn('B'); else if (how !== 'nobody merged') await mergeOn('A');
  const files = [...drive].filter(([n]) => n.startsWith('meet__cal.') || n.startsWith('note-merge.cal.'));
  on('B'); if (how !== 'its own') take('1001', 'cal', { size: 9000, pending: false });
  if (late || how === 'nobody merged') { for (const [n] of files) drive.delete(n); await AR.uploadMeetingArtifacts({ eventId: 'cal', title: 'Club', accountId: 'acct', startedAt: at('10:01'), audioFile: audioOf('cal'), transcriptFile: audioOf('cal').replace('.m4a', '.transcript.txt'), summaryFile: audioOf('cal').replace('.m4a', '.summary.md'), uploadAudio: false }); }
  drive.owner = () => 'acct2'; let swapped = false;
  drive.after = (n) => { if (late && !swapped && n === 'meet__cal.meta.json' && drive.has('acct2|meet__cal.meta.json')) { swapped = true; for (const [k, v] of files) drive.set(k, v); } };
  if (how === 'offline') drive.hook = (op, n) => { if (op === 'read' && n === 'meet__cal.transcript.txt') throw new Error('timeout'); };
  const [plan] = await MR.rehomeArchives(['cal']); await settle(); await settle(); drive.hook = drive.after = null; delete drive.owner;
  const kept = there('acct').startsWith('[merged'), moved = there('acct2') !== '(none)';
  check(`rehome, ${how}: ${how === 'its own' || how === 'nobody merged' ? 'moved as before' : 'the other Mac\'s merged note is not deleted'}`, how === 'its own' || how === 'nobody merged' ? plan.action === 'move' && moved && there('acct') === '(none)'
    : late ? swapped && plan.action === 'move' && moved && kept : kept && !moved && plan.action === (how === 'offline' ? 'could-not-check' : 'merged-elsewhere') && (how === 'offline' || plan.mergedOn === 'mac-A'), { plan, acct: there('acct').slice(0, 60), acct2: there('acct2').slice(0, 60), swapped });
}

cleanup();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
