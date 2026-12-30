// yCal ended in the middle of an upload (quit, an update, a crash), and started again.
//
//   npm run test:cut-upload
//
// The way this is wrong: half a note on Drive that nobody finishes, because
// nothing on this Mac says an upload was under way. Two real processes: the
// first is killed at the n-th request, for every n; the second one is the
// relaunch, with only the disk and Drive to go by.
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const [, self, role] = process.argv, KINDS = ['transcript.txt', 'summary.md', 'audio.m4a', 'meta.json', 'note.json'];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

if (role) {
  const { MR, REC, USERDATA, body, drive, on, take } = await import('./macs.mjs');
  const { how, n, bundleOnly } = JSON.parse(process.env.CUT), HOME = process.env.YCAL_MACS_HOME, DRIVE = path.join(HOME, 'drive.json');
  if (bundleOnly) process.exit(0);
  const save = () => fs.writeFileSync(DRIVE, JSON.stringify([...drive].map(([k, v]) => [k, { ...v, body: v.body.toString('base64') }])));
  const load = () => { for (const [k, v] of JSON.parse(fs.readFileSync(DRIVE, 'utf8'))) drive.set(k, { ...v, body: Buffer.from(v.body, 'base64') }); };
  const file = (stem, ext) => path.join(REC, `${stem}.${ext}`), STEM = '2026-12-20_1001__Club__cal';
  const markers = () => fs.readdirSync(REC).filter((x) => /-pending/.test(x));
  const theirs = (size) => { const f = { 'transcript.txt': '[00:01] Me: mac-A\n', 'summary.md': 'by mac-A', 'audio.m4a': 'a'.repeat(size), 'note.json': '{"summary":["by mac-A"]}' }; for (const [k, v] of Object.entries({ ...f, 'meta.json': JSON.stringify({ eventId: 'cal', title: 'Club', accountId: 'acct', sizes: {}, audioBytes: size, hostname: 'mac-A', deviceId: 'A' }) })) drive.put(`meet__cal.${k}`, v); };
  /** The pipeline of a recording that just stopped; `asked`: the user's own Reprocess meeting note. */
  const run = async () => {
    if (how.startsWith('asked')) { await MR.resummarizeRecording('cal', file(STEM, 'm4a'), 'Club', 'acct'); return; }
    fs.writeFileSync(file(STEM, 'post-pending.json'), JSON.stringify({ eventId: 'cal', title: 'Club', accountId: 'acct', summaryOnly: true }));
    MR.resumePendingPostProcess();
    for (let i = 0; i < 400 && (markers().length || drive.running || !drive.has('meet__cal.note.json')); i++) await wait(25);
  };
  on('B');
  if (role === 'first') {
    fs.writeFileSync(path.join(USERDATA, 'settings.json'), JSON.stringify({ ui: { recordingUploadAudio: true } }));
    take('1001', 'cal', { size: 9000, note: true, pending: how === 'asked, one owed' });
    if (how.startsWith('asked')) theirs(20_000);
    let i = 0; drive.hook = () => { if (++i === n) { save(); process.kill(process.pid, 'SIGKILL'); return new Promise(() => {}); } };
    await run(); console.log(`DONE ${JSON.stringify({ requests: i })}`); process.exit(0);
  }
  // The relaunch: what the launch does, in its order.
  load(); if (how === 'other Mac meanwhile') theirs(20_000);
  const left = markers(); drive.calls.length = 0;
  MR.resumePendingPostProcess(); await wait(100); await MR.retryPendingUploads(); await wait(50);
  const by = Object.fromEntries(KINDS.map((k) => [k, k === 'audio.m4a' ? (body(`meet__cal.${k}`)[0] === 'a' ? 'A' : body(`meet__cal.${k}`)[0] === 'x' ? 'B' : '-') : k === 'meta.json' ? (/"hostname": ?"mac-([AB])"/.exec(body(`meet__cal.${k}`))?.[1] ?? '-') : (/mac-([AB])/.exec(body(`meet__cal.${k}`))?.[1] ?? (k === 'summary.md' && /summary of/.test(body(`meet__cal.${k}`)) ? 'B' : '-'))]));
  console.log(`DONE ${JSON.stringify({ left, by: Object.values(by).join(''), markers: markers() })}`); process.exit(0);
}

let pass = 0, fail = 0;
const check = (name, ok, got) => { if (ok) { pass++; console.log(`ok       ${name}`); } else { fail++; console.error(`FAIL     ${name}\n  got ${JSON.stringify(got)}`); } };
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-cut-'));
const child = (which, home, cut, bundle) => new Promise((resolve) => {
  fs.mkdirSync(home, { recursive: true }); let out = '';
  const p = spawn(process.execPath, [self, which], { env: { ...process.env, YCAL_MACS_HOME: home, CUT: JSON.stringify(cut), ...(which === 'relaunch' ? { YCAL_MACS_CUR: 'B' } : {}), ...(bundle ? { YCAL_MACS_BUNDLE: bundle } : {}) }, stdio: ['ignore', 'pipe', 'pipe'] });
  p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
  p.on('exit', (code, signal) => resolve({ signal, done: JSON.parse(/^DONE (.*)$/m.exec(out)?.[1] ?? 'null'), out }));
});
const pool = async (jobs, width = 5) => { const res = []; let i = 0; await Promise.all(Array.from({ length: width }, async () => { while (i < jobs.length) { const k = i++; res[k] = await jobs[k](); } })); return res; };
await child('first', path.join(ROOT, 'bundle'), { bundleOnly: true });
const BUNDLE = path.join(ROOT, 'bundle', 'bundle.mjs');

for (const [how, want, name] of [
  ['ordinary', 'BBBBB', 'the relaunch finishes the note'],
  ['asked', 'BBBBB', 'the user\'s own Reprocess over another Mac\'s bigger note: the relaunch still replaces it'],
  ['asked, one owed', 'BBBBB', 'the same, with an earlier upload still pending'],
  ['other Mac meanwhile', 'AAAAA', 'another Mac\'s bigger note got there before the relaunch: it stays whole'],
]) {
  const total = (await child('first', path.join(ROOT, `${how}-0`), { how, n: 0 }, BUNDLE)).done?.requests ?? 0;
  const res = await pool(Array.from({ length: total }, (_, k) => async () => {
    const home = path.join(ROOT, `${how}-${k + 1}`), a = await child('first', home, { how, n: k + 1 }, BUNDLE), b = await child('relaunch', home, { how }, BUNDLE);
    return { n: k + 1, killed: a.signal === 'SIGKILL', ...(b.done ?? { out: b.out.slice(-400) }) };
  }));
  const bad = res.filter((r) => !r.killed || r.by !== want || r.markers.length > 0);
  check(`killed before each of ${total} requests in turn: ${name}`, total > 8 && bad.length === 0, { bad: bad.length, of: total, first: bad.slice(0, 3) });
}

// ── in one process ───────────────────────────────────────────────────────
const { MR, REC, USERDATA, body, cleanup, drive, on, reset, take } = await import('./macs.mjs');
const file = (stem, ext) => path.join(REC, `${stem}.${ext}`), markers = () => fs.readdirSync(REC).filter((x) => /-pending/.test(x));
const start = () => { reset(); on('B'); fs.writeFileSync(path.join(USERDATA, 'settings.json'), JSON.stringify({ ui: { recordingUploadAudio: true } })); };
{
  // Reprocess was at work when yCal ended: the transcript on disk is half of one, and an older upload is still owed.
  start(); const s = take('1001', 'cal', { size: 9000, note: true }); fs.writeFileSync(file(s, 'transcript.txt'), '[00:01] Me: half of mac-B'); fs.writeFileSync(file(s, 'post-pending.json'), JSON.stringify({ eventId: 'cal', title: 'Club', accountId: 'acct', summaryOnly: true }));
  await MR.retryPendingUploads(); const quiet = drive.calls.length === 0 && markers().length === 2;
  MR.resumePendingPostProcess(); for (let i = 0; i < 200 && markers().length; i++) await wait(25);
  check('a recording still to be processed is not uploaded as it is, only once that is done', quiet && markers().length === 0 && drive.has('meet__cal.meta.json'), { quiet, markers: markers(), there: [...drive.keys()] });
}
{
  start(); const s = take('1001', 'cal', { size: 9000, note: true, pending: false }); const sent = []; let swept = null;
  drive.hook = async (op, name) => { if (op !== 'upsert') return; sent.push(name); if (sent.length === 2) swept = await MR.retryPendingUploads(); };
  await MR.resummarizeRecording('cal', file(s, 'm4a'), 'Club', 'acct'); drive.hook = null;
  start(); take('1001', 'cal', { size: 9000, note: true }); const twice = []; let inner = null;
  drive.hook = async (op, name) => { if (op !== 'upsert') return; twice.push(name); if (twice.length === 2) inner = await MR.retryPendingUploads(); };
  await MR.retryPendingUploads(); drive.hook = null;
  check('the sweep comes round while a note is going up: every file goes once', swept?.retried === 0 && inner?.retried === 0 && [sent, twice].every((x) => x.length === 5 && new Set(x).size === 5) && markers().length === 0, { swept, inner, sent, twice });
}
{
  // Left by 0.8.98 or earlier: half a note, and nothing here that says so.
  start(); take('1001', 'cal', { size: 9000, note: true, pending: false }); drive.put('meet__cal.transcript.txt', '[00:01] Me: mac-B\n'); await MR.retryPendingUploads();
  check('half a note an earlier version left is not noticed: it stays until the user reprocesses it', drive.calls.length === 0 && drive.size === 1 && body('meet__cal.meta.json') === '(none)', { calls: drive.calls });
}

if (process.env.CUT_KEEP) { console.log(ROOT); process.exit(0); }
cleanup(); fs.rmSync(ROOT, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
