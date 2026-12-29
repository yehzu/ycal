// Deleting a note on one of several Macs that share one Drive.
//
//   npm run test:note-delete
//
// The way this is wrong: deleting a worthless recording here takes another
// Mac's note of the same meeting off Drive (there is no trash there), or this
// Mac's own note can no longer be deleted. A recorded the meeting, B deletes.
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as esbuild from 'esbuild';
import { fileURLToPath } from 'node:url';
import { AR, N, OV, REC, USERDATA, body, cleanup, drive, names, on, reset, retry, rows, signed, take, time } from './macs.mjs';

const seenOf = (o) => (o ? o.at ?? '' : null);   // as in @shared/noteDelete, checked at the end
let pass = 0, fail = 0;
const check = (name, ok, got) => { if (ok) { pass++; console.log(`ok       ${name}`); } else { fail++; console.error(`FAIL     ${name}\n  got ${JSON.stringify(got)}`); } };
const F = (k) => `meet__cal.${k}`, KINDS = ['transcript.txt', 'summary.md', 'audio.m4a', 'meta.json'];
const there = () => [...drive.keys()].filter((k) => k.includes('meet__cal.')).map((k) => k.replace('meet__cal.', '')).sort().join();
const uuid = (c) => `${c.repeat(8)}-${c.repeat(4)}-4${c.repeat(3)}-8${c.repeat(3)}-${c.repeat(12)}`;
const meta = (m, over = {}) => JSON.stringify({ eventId: 'cal', title: 'Club', accountId: 'acct', uploadedAt: 'x', sizes: {}, audioBytes: 7777, hostname: `mac-${m}`, deviceId: uuid({ A: '1', B: '2' }[m]), ...over });
const sent = (f) => ({ sizes: { transcript: f['transcript.txt'].length, summary: f['summary.md'].length, audio: f['audio.m4a'].length } });
const theirs = { 'transcript.txt': '[00:01] Me: said on mac-A\n', 'summary.md': 'summary by mac-A', 'audio.m4a': 'a'.repeat(7777), 'meta.json': meta('A') };
const put = (files, kinds = KINDS) => { for (const k of kinds) if (files[k] !== undefined) drive.put(F(k), files[k]); };
const whole = (kinds = KINDS) => kinds.every((k) => body(F(k)) === theirs[k]);
const hereB = () => fs.readdirSync(REC).filter((n) => n.includes('__cal.')).length;
const edited = () => JSON.stringify(OV.getNotesOverlayFile().notes.cal ?? {}).includes('by hand');
const start = () => { reset(); on('B'); OV.deleteNoteOverlay('cal'); OV.applyOverlayOps('cal', [{ field: 'summary', value: ['by hand'] }]); };
/** B's own note, up on Drive with its audio; `m` = what its metadata says instead, `redone` = the text here is another by now. */
const mine = async (m, redone) => { const stem = take('1001', 'cal', { size: 900 }); await retry(); const said = JSON.parse(body(F('meta.json'))); drive.put(F('audio.m4a'), 'x'.repeat(900)); drive.put(F('meta.json'), JSON.stringify({ ...said, sizes: { ...said.sizes, audio: 900 }, ...m })); if (redone) { for (const x of ['transcript.txt', 'summary.md']) fs.writeFileSync(path.join(REC, `${stem}.${x}`), 'done again'); fs.rmSync(path.join(REC, `${stem}.sent.json`), { force: true }); } return stem; };
const stub = (size = 12) => take('1001', 'cal', { size, pending: false });

// ── whose note it is ─────────────────────────────────────────────────────
for (const acct of ['acct', null]) {
  start(); put(theirs); stub(); const d = await N.deleteNote('cal', acct);
  const first = [d.ok, d.keptOn, d.driveDeleted, hereB(), whole(), edited()].join();
  const e = await N.deleteNote('cal', acct);
  check(`another Mac's note, a worthless recording here (${acct ? 'the row knows its account' : 'it does not'}): only the recording goes; deleted again, the note does`,
    first === 'true,mac-A,0,0,true,true' && e.ok && e.driveDeleted === 4 && there() === '' && !edited(), { first, d, e, there: there() });
}
for (const [what, m, redone] of [
  ['this Mac\'s own', {}], ['…under a name this Mac had before', { hostname: 'old-name' }],
  ['…from before the install id, known by this Mac\'s name', { deviceId: undefined, audioBytes: undefined }, true],
  ['…from before it, under another name, known by the size of its recording', { deviceId: undefined, hostname: 'old-name' }, true],
  ['…known by its transcript alone', { deviceId: undefined, hostname: 'old-name', audioBytes: undefined }],
]) {
  start(); await mine(m, redone); const had = there(); const d = await N.deleteNote('cal', 'acct');
  check(`${what}: all of it goes, here and on Drive, with the edits`, had.split(',').length >= 4 && d.ok && !d.keptOn && !d.kept && hereB() === 0 && there() === '' && !edited(), { d, had, there: there() });
}
for (const [what, m] of [['with this Mac\'s name', { hostname: 'mac-B' }], ['with a recording of the very same size', { audioBytes: 900 }], ['from before the install id', { deviceId: undefined }]]) {
  start(); const f = { ...theirs, 'meta.json': meta('A', m) }; put(f); stub(900); const d = await N.deleteNote('cal', 'acct');
  check(`another Mac's note, ${what}: it stays`, d.ok && d.keptOn && d.driveDeleted === 0 && body(F('summary.md')) === theirs['summary.md'] && edited(), { d, there: there() });
}
{
  start(); put(theirs, ['audio.m4a', 'meta.json']); stub(); const d = await N.deleteNote('cal', 'acct');
  check('another Mac could not make a transcript, only its audio is there: it stays', d.keptOn === 'mac-A' && there() === 'audio.m4a,meta.json', { d, there: there() });
}
{
  // The bigger take is the one the note shows; the smaller went up, under an old name and before the install id.
  start(); await mine({ deviceId: undefined, hostname: 'old-name' }); take('1002', 'cal', { size: 5000, pending: false }); const d = await N.deleteNote('cal', 'acct');
  check('recorded twice here, the smaller one is on Drive: both go', d.ok && !d.keptOn && !d.kept && there() === '' && hereB() === 0, { d, there: there() });
}
{
  start(); put(theirs); stub(); const old = path.join(REC, fs.readdirSync(REC).find((n) => n.endsWith('__cal.m4a'))); fs.utimesSync(old, 1000, 1000);
  for (let i = 0; i < 500; i++) fs.writeFileSync(path.join(REC, `2026-12-19_1000__Club__x${i}.m4a`), 'x');
  const r = (await rows()).find((x) => x.eventId === 'cal'), d = await N.deleteNote('cal', 'acct', seenOf(r.driveOnly));
  check('the recording here is older than the 500 newest: the row does not say there is none, the other Mac\'s note stays', r.driveOnly === undefined && d.keptOn === 'mac-A' && whole() && hereB() === 0, { r, d });
}
for (const who of ['A', 'B']) {
  start(); put({ ...theirs, 'meta.json': meta(who, { origin: 'meet-recording', ...sent(theirs) }) }); stub(); const d = await N.deleteNote('cal', 'acct', null);
  check(`a silent recording here beside a note made from the Meet recording by ${who === 'A' ? 'another Mac: that note stays' : 'this Mac: both go'}`, d.ok && (who === 'A' ? d.keptOn === 'mac-A' && there().split(',').length === 4 && edited() : !d.keptOn && !d.kept && there() === ''), { d, there: there() });
}
{
  start(); put({ ...theirs, 'meta.json': meta('A', { deviceId: undefined, hostname: 'mac-B', ...sent(theirs) }) }); stub(); const d = await N.deleteNote('cal', 'acct', null);
  check('another Mac of the same name, from before the install id: its recording has a size this Mac has none of, so it stays', d.ok && !!(d.kept ?? d.keptOn) && d.driveDeleted === 0 && edited(), { d });
}
for (const marked of [false, true]) {
  // B's upload, without a transcript, went over A's; then the times of the transcript that is there are corrected.
  start(); on('A'); take('1000', 'cal', { size: 9000, summary: false }); await retry(); on('B'); const s = take('1001', 'cal', { size: 8900, summary: false }); fs.rmSync(path.join(REC, `${s}.transcript.txt`)); time.off += 5000; await retry(); time.off += 5000;
  const was = body(F('transcript.txt')), h = createHash('sha256').update(was).digest('hex');
  if (marked) await AR.settleArchivedTranscript('cal', 'acct', h, true); else await AR.replaceArchivedTranscript('cal', 'acct', h, was.replace('00:01', '00:02'), { real: true, own: true });
  const now = body(F('transcript.txt')), d = await N.deleteNote('cal', 'acct', null);
  check(`…and its times were ${marked ? 'only marked' : 'corrected'} by this Mac: the other's transcript stays all the same`, /transcriptTimes/.test(body(F('meta.json'))) && now.includes('mac-A') && !!d.kept && body(F('transcript.txt')) === now && edited(), { d, there: there() });
}
{
  // Drive lists the metadata first, and another Mac deletes a file between the look and the delete.
  start(); await mine({}); drive.listing = (l) => [...l].sort((a, b) => Number(b.name.includes('.meta.')) - Number(a.name.includes('.meta.'))); let n = 0;
  drive.hook = (op) => { if (op === 'delete' && ++n === 2) throw new Error('timeout'); }; const d = await N.deleteNote('cal', 'acct', null), left = there();
  drive.hook = (op) => { if (op === 'delete') throw Object.assign(new Error('File not found'), { response: { status: 404 } }); }; const e = await N.deleteNote('cal', 'acct', undefined); drive.hook = drive.listing = null;
  check('the metadata goes last whatever the order of the listing; a file that is gone already is no error', !!d.kept && left.includes('meta.json') && e.ok && !e.kept && !edited(), { d, left, e });
}
{
  start(); take('1001', 'cal', { size: 900 }); let go; const held = new Promise((r) => { go = r; }); drive.hook = (op) => (op === 'upsert' ? held : undefined); const up = retry(); await new Promise((r) => setTimeout(r, 50));
  const d = await N.deleteNote('cal', 'acct', null), still = hereB(); go(); await up; drive.hook = null; const e = await N.deleteNote('cal', 'acct', null);
  check('this Mac is uploading that very note: not deleted until it is done', !d.ok && /being uploaded/.test(d.error) && still > 0 && e.ok && there() === '', { d, e, there: there() });
}

// ── this Mac's upload went over another's, not with every file ───────────
const audioUp = (yes) => { for (const m of ['A', 'B']) { on(m); fs.writeFileSync(path.join(USERDATA, 'settings.json'), JSON.stringify({ ui: { recordingUploadAudio: yes } })); } };
const A = ['transcript.txt', 'summary.md', 'audio.m4a', 'note.json'];
for (const audio of [true, false]) for (const [what, lost, hook] of [
  ['its transcription failed', ['transcript.txt', 'summary.md', 'note.json']],
  ['its summary failed', ['summary.md', 'note.json']],
  ['its transcript did not get through', [], /transcript/], ['its summary did not', [], /summary/], ['its audio did not', [], /audio/],
]) {
  start(); audioUp(audio); on('A'); take('1000', 'cal', { size: 9000, note: true }); await retry(); const was = Object.fromEntries(A.map((k) => [k, body(F(k))]));
  on('B'); const s = take('1001', 'cal', { size: 8900 }); for (const k of lost) fs.rmSync(path.join(REC, `${s}.${k}`), { force: true });
  time.off += 5000; if (hook) drive.hook = (op, n) => { if (op === 'upsert' && hook.test(n)) throw new Error('timeout'); };
  await retry(); drive.hook = null;
  const left = A.filter((k) => drive.has(F(k)) && body(F(k)) === was[k]), overIt = /mac-B/.test(body(F('meta.json')));
  const d = await N.deleteNote('cal', 'acct', null), still = left.every((k) => body(F(k)) === was[k]), text = left.some((k) => k !== 'note.json');
  check(`this Mac's upload went over another's, but ${what}${audio ? '' : ' (no audio is uploaded)'}: what is left of the other's stays, with the edits`,
    overIt && d.ok && (text ? !!d.kept && still && edited() : there() === ''), { left, overIt, d, there: there(), edits: edited() });
}
audioUp(false);
{
  start(); drive.put(F('origin.json'), '{"origin":"meet-recording"}'); stub(); const d = await N.deleteNote('cal', 'acct', null);
  check('another Mac has just begun to import the Meet recording: its marker stays', !!d.kept && there() === 'origin.json', { d, there: there() });
}

// ── two accounts ─────────────────────────────────────────────────────────
for (const how of ['this one\'s is in one', 'nothing of this one\'s went up', 'no recording here']) {
  start(); signed.B = ['acct', 'other']; const o = (k) => `other|${F(k)}`; for (const k of KINDS) drive.put(o(k), theirs[k]);
  take('1001', 'cal', { size: 900, pending: how[0] === 't' || how === 'no recording here' }); await retry();
  let seen = null; if (how === 'no recording here') { for (const f of fs.readdirSync(REC)) fs.rmSync(path.join(REC, f)); seen = drive.get(F('meta.json')).at; }
  const d = await N.deleteNote('cal', 'acct', seen);
  check(`another Mac's note is in the user's other account (${how}): it stays, and so do the edits`, d.ok && /another note of this meeting/.test(d.kept) && KINDS.every((k) => body(o(k)) === theirs[k]) && ![...drive.keys()].some((k) => k.startsWith('meet__')) && edited(), { d, keys: [...drive.keys()] });
}

{
  start(); await mine({}); signed.B = ['acct', 'other']; drive.away.add('other'); const d = await N.deleteNote('cal', 'acct', null);
  check('the user\'s other account does not answer: this Mac\'s note goes, the edits stay, and it says so', d.ok && !d.kept && /could not be checked/.test(d.editsKept) && there() === '' && edited() && drive.declined.includes('cal'), { d });
}

// ── another Mac half-way through ─────────────────────────────────────────
for (const kind of ['transcript.txt', 'summary.md', 'audio.m4a']) {
  start(); await mine({}); put(theirs, [kind]); const d = await N.deleteNote('cal', 'acct');
  check(`another Mac's ${kind} is there, the metadata still this Mac's: nothing is deleted on Drive`, d.ok && d.kept && d.driveDeleted === 0 && whole([kind]) && hereB() === 0 && edited(), { d, there: there() });
  start(); put(theirs, [kind]); stub(); const e = await N.deleteNote('cal', 'acct');
  check(`…${kind} and no metadata at all: the same`, e.ok && e.kept && e.driveDeleted === 0 && whole([kind]), { e, there: there() });
}
{
  start(); await mine({}); const same = body(F('transcript.txt')).replace('mac-B', 'mac-A'); drive.put(F('transcript.txt'), same); const d = await N.deleteNote('cal', 'acct');
  check('another Mac\'s transcript of the very same length came after the metadata: it stays', same.includes('mac-A') && d.kept && body(F('transcript.txt')) === same, { d });
}
{
  start(); await mine({}); drive.delete(F('meta.json')); const d = await N.deleteNote('cal', 'acct');
  check('this Mac\'s own upload, cut short before the metadata: it goes', d.ok && !d.kept && there() === '', { d, there: there() });
  start(); await mine({}); drive.put(`acct|${F('transcript.txt')}`, theirs['transcript.txt']); const e = await N.deleteNote('cal', 'acct');
  check('two transcripts of one name: which is whose can\'t be told, both stay', e.kept && e.driveDeleted === 0 && there().split(',').length >= 5, { e, there: there() });
}

// ── Drive does not answer ────────────────────────────────────────────────
for (const nth of [1, 2, 3, 4, 5]) {
  start(); put(theirs); stub(); let n = 0; drive.hook = () => { if (++n === nth) throw new Error('timeout'); };
  const d = await N.deleteNote('cal', null); drive.hook = null;
  check(`Drive misses its ${nth}. request and answers the next: another Mac's note stays, and it says so`, d.ok && (d.kept || d.keptOn) && whole() && edited(), { d, there: there() });
}
{
  start(); put(theirs); drive.hook = (op) => { if (op === 'list') throw new Error('timeout'); }; const d = await N.deleteNote('cal', null); drive.hook = null;
  check('no recording here and Drive does not answer: not deleted, and it says so', !d.ok && /timeout/.test(d.error) && whole() && edited(), { d });
  start(); signed.B = ['acct', 'other']; drive.away.add('other'); stub(); const e = await N.deleteNote('cal', null);
  check('one of two accounts does not answer, the other has nothing: that is not "nothing on Drive"', e.ok && !!e.kept, { e });
}
{
  start(); await mine({}); let n = 0; drive.hook = (op) => { if (op === 'delete' && ++n === 2) throw new Error('timeout'); }; const d = await N.deleteNote('cal', 'acct'); drive.hook = null;
  const left = there(), e = await N.deleteNote('cal', 'acct');
  check('the network goes in the middle of a delete: it says so, what is left still names its Mac, and deleting again finishes it', d.ok && /timeout/.test(d.kept) && left.includes('meta.json') && e.ok && there() === '' && !edited(), { d, left, e });
}

// ── another Mac uploads meanwhile ────────────────────────────────────────
// Before each request in turn, whatever it is; `delete` itself is the one gap left (Drive has no "delete if unchanged").
for (const [what, kinds] of [['its whole note', KINDS], ['its transcript, the rest later', ['transcript.txt']]]) for (const row of ['a recording here', 'none here']) for (const lag of [false, true]) {
  const prep = async () => { start(); await mine({}); if (row === 'none here') for (const f of fs.readdirSync(REC)) fs.rmSync(path.join(REC, f)); drive.calls.length = 0; };
  // As the window asks: with what its list showed.
  const seen = () => (row === 'none here' ? drive.get(F('meta.json')).at : null);
  await prep(); await N.deleteNote('cal', 'acct', seen()); const ops = drive.calls.filter((c) => /cal\.|^list/.test(c)).length, bad = []; let tried = 0;
  for (let k = 0; k < ops; k++) {
    await prep(); const was = seen(); let n = 0, done = false, skip = false, from = 0;
    const after = () => drive.calls.slice(from).filter((c) => c.startsWith('delete')).length;   // at most the one it was about to do
    const old = [...drive.keys()].map((key) => ({ id: key, name: key, size: String(drive.get(key).body.length), modifiedTime: drive.get(key).at, createdTime: drive.get(key).born }));
    drive.hook = (op, name) => { if (!/cal\./.test(name) && op !== 'list') return; if (n++ !== k || done) return; done = true; if (op === 'delete') { skip = true; return; } time.off += 1000; from = drive.calls.length; put(theirs, kinds); if (lag) drive.listing = (l) => old.filter((o) => l.some((x) => x.id === o.id)); };
    const d = await N.deleteNote('cal', 'acct', was); drive.hook = drive.listing = null;
    if (skip || !done) continue; tried++;
    // A listing that lags shows none of what is new under a new id: only files written in place are known then.
    if (!whole(kinds) || (!lag && (!(d.kept || d.keptOn || d.error) || !edited() || after() > 1))) bad.push({ k, d, there: there(), edits: edited() });
  }
  check(`another Mac uploads ${what} during the delete (${row}${lag ? ', and the listing lags' : ''}), before any of ${tried} requests: every file of it stays${lag ? '' : ', so do the edits, and it stops at once'}`, tried >= 8 && bad.length === 0, { ops, tried, bad });
}

{
  start(); await mine({}); let n = 0; drive.hook = (op) => { if (op === 'delete' && ++n === 2) for (const k of ['audio.m4a', 'summary.md', 'transcript.txt', 'note.json']) drive.delete(F(k)); }; const d = await N.deleteNote('cal', 'acct'); drive.hook = null;
  check('another Mac deletes the same note at the same time: done, no complaint', d.ok && !d.kept && there() === '' && !edited(), { d, there: there() });
}
{
  start(); put(theirs); const [r] = await rows(), d = await N.deleteNote('cal', 'acct', r.driveOnly.at);
  check('a row that is only on Drive, unchanged since the list: the note goes, as asked', d.ok && there() === '', { r, d });
  start(); put(theirs); const e = await N.deleteNote('cal', 'acct', null), still = whole();
  check('the row had a recording here, which is gone by now: the other Mac\'s note is not deleted in its place', !e.ok && /mac-A/.test(e.error) && still && edited(), { e });
  start(); await mine({}); for (const f of fs.readdirSync(REC)) fs.rmSync(path.join(REC, f)); const g = await N.deleteNote('cal', 'acct', null);
  check('…but this Mac\'s own is', g.ok && there() === '', { g });
}

{
  start(); put(theirs); const [r] = await rows(); stub(); const d = await N.deleteNote('cal', 'acct', seenOf(r.driveOnly));
  check('the row was only on Drive, a recording was made here since: neither goes unasked', !d.ok && hereB() > 0 && whole() && edited(), { d });
}
for (const drv of ['nothing', 'another Mac\'s note']) {
  start(); take('1001', 'cal', { size: 900 }); await retry(); const c = path.join(USERDATA, 'meeting-cache', 'cal'), had = fs.existsSync(c);
  for (const k of [...drive.keys()]) drive.delete(k); if (drv !== 'nothing') put(theirs); const d = await N.deleteNote('cal', 'acct', null);
  check(`Drive holds ${drv} by now: this Mac's cached copy of its note goes with the recording`, had && d.ok && !fs.existsSync(c), { had, d });
}

{
  start(); take('1001', 'cal', { size: 900 }); let go, up; const held = new Promise((r) => { go = r; });
  // The upload begins on the delete's own first question.
  drive.hook = async (op) => { if (op === 'upsert') return held; if (!up) { up = true; up = retry(); await new Promise((r) => setTimeout(r, 50)); } };
  const d = await N.deleteNote('cal', 'acct', null), still = hereB(); go(); await up; drive.hook = null;
  const kept = edited(), e = await N.deleteNote('cal', 'acct', null);
  check('…nor when that upload begins while Drive is being asked; once it is done, the note goes', !d.ok && /being uploaded/.test(d.error) && still > 0 && kept && e.ok && !e.kept && there() === '' && !edited(), { d, still, e });
}

// ── what the window says ─────────────────────────────────────────────────
{
  start(); put(theirs); const [r] = await rows(); stub(); const [q] = await rows();
  check('the list says which rows are only on Drive, and from which Mac', r.driveOnly?.from === 'mac-A' && q.driveOnly === undefined, { r, q });
  start(); await mine({}); for (const f of fs.readdirSync(REC)) fs.rmSync(path.join(REC, f)); const [o] = await rows();
  check('…and names no other Mac for this Mac\'s own', !!o.driveOnly && o.driveOnly.from === undefined, { o });
  const built = await esbuild.build({ entryPoints: [path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/shared/noteDelete.ts')], bundle: true, format: 'esm', write: false });
  const { deleteQuestion: Q, deleteOutcome: O, seenOf: S } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`);
  check('before: with a recording here, another Mac\'s note is said to stay; without one, whose note goes', /another Mac's, only this Mac's recording is removed/.test(Q('T', undefined)) && /recorded on mac-A/.test(Q('T', { from: 'mac-A' })) && /for all your Macs/.test(Q('T', {})), [Q('T', undefined), Q('T', { from: 'mac-A' }), Q('T', {})]);
  check('after: says what stayed and why; nothing when all of it is gone', /made on mac-A and stays/.test(O({ removed: 3, keptOn: 'mac-A' })) && /Anything still on Google Drive .* stays, with your edits: because\. It may be another Mac's\./.test(O({ removed: 3, kept: 'because' })) && !/This Mac’s/.test(O({ removed: 0, kept: 'x' })) && O({ removed: 3 }) === null && /The note is deleted. Your edits were kept/.test(O({ removed: 3, editsKept: 'x' })) && S(undefined) === null && S({}) === '' && S({ at: 'x' }) === 'x', [O({ removed: 3, keptOn: 'mac-A' })]);
}

names.B = undefined; cleanup();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
